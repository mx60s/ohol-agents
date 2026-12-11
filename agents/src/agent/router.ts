// Which model serves each life (study design §6.3, §6.5): the study arm's per-life routing.
//
// STUDY_ARM=mixed   at birth the life's genome becomes pole-adapter coefficients (traits.ts poleCoefficients);
//                   the life is pinned to one serving pod and registered with that pod's mixer service
//                   (POST /agents), and every model call of the life uses the model name the mixer returns,
//                   on that pod. At death the registration is deleted (DELETE /agents/<id>). The zero rule:
//                   only an exactly all-zero genome (every trait value 0, so no pole coefficient at all) uses the base
//                   model without asking the mixer; any non-zero value, however small, goes through the mixer. The
//                   life record says which (adapter.routeKind "base-zero-genome" | "mixer").
//                   With a pinned identity (config.mixedIdentity, MIXED_* in shared.env; agent/mixed-identity.ts)
//                   every registration first checks the pod's mixer /health against the pin (a pinned value that
//                   differs fails the life for good with an alert; a pod not ready is retried), then checks the
//                   reply: its scaling spec and hashes must be the pinned ones and its weights must equal the spec's
//                   rule computed here (agent/scaling.ts) for the life's coefficients. The life record carries the
//                   weights, the cap's scale factor, the spec's version and hash and the B hashes of its poles.
//                   A registration the pod has lost (a 404 for the life's model on a call, or reverify() after a pause
//                   finding it missing from GET /agents) is made again before the life's next call.
// STUDY_ARM=control the base model for everyone; the life is only pinned to a pod (when LLM_PODS lists
//                   several). Never calls a mixer.
// no arm            no routing at all: calls go out exactly as before this file existed.
//
// The mixer being slow or down: registration retries with backoff for as long as the life lasts; until it
// succeeds the life's model calls are held (agent.ts: no call, nothing shown to the agent), never sent to the
// base model. Every attempt, success, failure and release is logged to adapters.jsonl; failures and
// recoveries also go out as system events, and /api/state shows the pending lives (summary()).
//
// Mixer contract (~/ohol-traits/serving/SERVING.md, lora_mix/mixer.py): POST /agents {"id", "coefficients":
// {pole: c in [0, 1]}, "set"} with at most one pole per trait -> 200 {"model", ...} ("base" for an all-zero
// genome); same id and genome again -> the same entry (idempotent). Errors are {"error", "transient", ...}:
//   503 transient   vLLM unreachable or starting: retry (the mixer keeps the agent)      -> retried, turns held
//   409             same id with another genome, or the pole files changed ("stale")     -> DELETE, POST again (logged "rebuild")
//   400 / 422       bad request / vLLM rejected the adapter (permanent)                  -> no retry: alert, the life stays held
// The pole set is frozen for a run: the mixer's pole-file signature (GET /health pole_sets[set].signature) is
// recorded at the run's first registration (RouterDeps.poleFile) and checked before every registration and
// every 409 rebuild; a different signature is a permanent failure (no adapter from other pole files). A life
// whose adapter fails permanently is never played (never on another model): with the turn clock the world waits for it
// at most TURN_STUCK_HOLD_S, then goes on without it, so it misses its turns and will starve: alerted at once, listed in
// summary().failed.
// No answer, a timeout or a 5xx without "transient": false (a proxy error) counts as transient.
// DELETE /agents/<id>; GET /agents (rows carry "stale" and "load_error"); GET /health. Bearer MIXER_API_KEY.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { LifeAdapter, LifeRecord } from "../api-types.ts";
import { poleCoefficients } from "../traits.ts";
import type { ControlAdapter, Pod, StudyArm } from "./pods.ts";
import { fetchMixerHealth, mixedIdentityProblems, type MixedIdentity } from "./mixed-identity.ts";
import { scaleWeights, weightDifferences, type ScalingSpec } from "./scaling.ts";

/** Where one life's model calls go. */
/** adapters.jsonl: why a control-arm life plays on `model` ("base" is the base model's served name) */
export function controlReason(fixedAdapter: boolean, model: string): string {
  if (fixedAdapter) return "control arm";
  return model === "base" ? "control arm, no control adapter: plain base" : `control arm, no control adapter: LLM_MODEL=${model}, a served model other than "base"`;
}

export interface LifeRoute {
  /** model name for every call of this life */
  model: string;
  /** base URL of the pod; null = the configured LLM_BASE_URL (single pod, LLM_PODS unset) */
  baseUrl: string | null;
  /** pod name, for logs */
  pod: string | null;
  /** the control arm's fixed adapter (CONTROL_ADAPTER*) when `model` is its name: logged with every call */
  adapter?: ControlAdapter;
  /** which route this is (logged with every call): the life's own adapter, an exactly zero genome on base, the control arm */
  kind?: "mixer" | "base-zero-genome" | "control";
  /** mixer routes: "dense" = the pinned dense shared-A path (the pod's mixer was checked to be in dense mode with the pin),
   * the life's weights applied per request; "mixer" = a mixer route without a pin (mode not checked) */
  via?: "dense" | "mixer";
}

export interface RouterConfig {
  studyArm: StudyArm | null;
  llmModel: string;
  /** control arm: every life requests this adapter's model name instead of llmModel (null/absent = llmModel) */
  controlAdapter?: ControlAdapter | null;
  /** mixed arm: the pinned adapter identity every registration is checked against (null/absent = the pole-file signature only) */
  mixedIdentity?: MixedIdentity | null;
  pods: { pods: Pod[]; explicit: boolean };
  mixerApiKey: string;
  mixerSet: string;
  mixerTimeoutMs: number;
  mixerRetryMaxMs: number;
  motherWaitMs: number;
  /** first retry delay (default 1000; tests use less) */
  mixerRetryBaseMs?: number;
}

/** What the router needs from the life records (LifeStore). */
export interface RouterLives {
  get(lifeId: string): LifeRecord | null;
  ensureGenome(lifeId: string, noMother?: boolean): LifeRecord | null;
  setAdapter(lifeId: string, patch: Partial<LifeAdapter> & Pick<LifeAdapter, "arm">): LifeAdapter | null;
  flush?(): void;
}

export interface RouterDeps {
  lives: RouterLives;
  /** append a record to the run's adapters.jsonl */
  write?(rec: Record<string, unknown>): void;
  /** a system event (shown on the site and in events.jsonl) */
  event?(text: string, data?: Record<string, unknown>): void;
  fetch?: typeof fetch;
  now?: () => number;
  /** where the run's pole-set signatures are kept ({pod: {set: signature}}), so a restart keeps checking against the run's start */
  poleFile?: string | null;
  /**
   * a pod-level problem found at a registration (the pod does not serve the pinned identity, or its mixer applies other
   * weights than the pinned spec's): the world pauses (population.ts pauseServing) and the life is held and retried,
   * instead of failing each life for good. Without it such a problem fails the life.
   */
  podProblem?(pod: string, problem: string): void;
}

/** A live life's routing: the route once known, and a way to wait for it. */
export interface LifeRouteHandle {
  readonly lifeId: string;
  /** the route if ready, else null */
  route(): LifeRoute | null;
  /** the route, waiting at most `ms` for it; null = not ready (hold the call) */
  wait(ms: number): Promise<LifeRoute | null>;
  /** a model call was held because the route was not ready */
  held(): void;
  /** a call on `model` got 404 from the pod (the pod no longer knows it, e.g. after a restart): register the life again */
  lost?(model: string): void;
  /** why the route is not ready (a permanent failure, the last registration error), for alerts; null = nothing known */
  problem?(): string | null;
}

/** A vLLM error that means the pod no longer knows an agent model (the dense middleware's 404 text) */
export function isLostModelError(e: unknown): boolean {
  const err = e as { status?: number; message?: string } | null;
  return err?.status === 404 && /not registered with the mixer|unknown agent model|does not exist/i.test(String(err?.message ?? ""));
}

class MixerError extends Error {
  /** the error body's "transient" flag, if it had one; body: the parsed error body */
  constructor(readonly status: number, message: string, readonly transientFlag: boolean | null = null, readonly body: unknown = null) {
    super(message);
  }
  /** worth retrying: no answer, a 503 / transient error, or a 5xx without an explicit "transient": false */
  get transient(): boolean {
    if (this.transientFlag != null) return this.transientFlag;
    return this.status === 0 || this.status >= 500;
  }
}

/** How many DELETE + POST rebuilds one life gets after 409s before it is treated as failed. */
const MAX_REBUILDS = 3;

/**
 * The mixer's rules for coefficients (§6.3): each in (0, 1], at most one pole per trait, pole names
 * <trait>_high / <trait>_low. Returns the problem, or null. poleCoefficients satisfies it whenever |p| <= 1.
 */
export function coefficientProblem(coefficients: Record<string, number>): string | null {
  const traits = new Set<string>();
  for (const [k, v] of Object.entries(coefficients)) {
    const m = /^(.+)_(high|low)$/.exec(k);
    if (!m) return `pole name ${k} is not <trait>_high or <trait>_low`;
    if (traits.has(m[1])) return `two poles for trait ${m[1]}`;
    traits.add(m[1]);
    if (!(typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1)) return `coefficient ${k}=${v} is not in (0, 1]`;
  }
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** HTTP client for one pod's mixer. */
export class MixerClient {
  constructor(readonly base: string, private key: string, private timeoutMs: number, private f: typeof fetch = fetch) {}

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.f(`${this.base}${path}`, {
        method,
        headers: { "content-type": "application/json", ...(this.key ? { authorization: `Bearer ${this.key}` } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ctl.signal,
      });
      const text = await res.text();
      let j: any = null;
      try {
        j = text ? JSON.parse(text) : null;
      } catch {
        // not JSON
      }
      if (!res.ok) throw new MixerError(res.status, String(j?.error ?? (j?.reasons ? j.reasons.join("; ") : text)).slice(0, 300), typeof j?.transient === "boolean" ? j.transient : null, j);
      return j;
    } catch (e) {
      if (e instanceof MixerError) throw e;
      const err = e as { name?: string; message?: string; cause?: { code?: string } };
      throw new MixerError(0, err?.name === "AbortError" ? `timed out after ${this.timeoutMs} ms` : err?.cause?.code ?? err?.message ?? String(e));
    } finally {
      clearTimeout(timer);
    }
  }

  register(id: string, coefficients: Record<string, number>, set: string): Promise<{ model: string; [k: string]: unknown }> {
    return this.call("POST", "/agents", { id, coefficients, set });
  }
  release(id: string): Promise<{ deleted: boolean }> {
    return this.call("DELETE", `/agents/${encodeURIComponent(id)}`);
  }
  list(): Promise<{ agents: { id: string; model: string; set: string; coefficients: Record<string, number>; loaded?: boolean; stale?: boolean; load_error?: string | null }[] }> {
    return this.call("GET", "/agents");
  }
  /** GET /health, its body also when it answers 503 (not ok: the same body with "ok": false and "reasons") */
  async health(): Promise<Record<string, unknown>> {
    try {
      return await this.call("GET", "/health");
    } catch (e) {
      if (e instanceof MixerError && e.status === 503 && e.body && typeof e.body === "object") return e.body as Record<string, unknown>;
      throw e;
    }
  }
}

interface Entry {
  lifeId: string;
  route: LifeRoute | null;
  ready: Promise<LifeRoute | null>;
  resolve: (r: LifeRoute | null) => void;
  /** the life ended (death) or the router stopped: background work stops */
  closed: boolean;
  /** a permanent failure: held for good */
  failed?: string;
  /** a registration being made again (lost on the pod) */
  reregistering?: boolean;
}

export class LifeRouter {
  private entries = new Map<string, Entry>();
  private clients = new Map<string, MixerClient>();
  private stopped = false;
  private readonly now: () => number;
  /** mixer row problems already reported (reconcile) */
  private reported = new Set<string>();
  /** the run's pole-set signatures: pod -> set -> signature */
  private poles: Record<string, Record<string, string>> = {};

  private loadPoles() {
    const f = this.deps.poleFile;
    if (!f || !existsSync(f)) return;
    try {
      this.poles = JSON.parse(readFileSync(f, "utf8"));
    } catch (err) {
      console.error("router: unreadable pole file", f, err);
    }
  }

  /** the mixer's current signature of a pole set, or null if it doesn't say (set not loaded yet, old mixer, down) */
  private async poleSignature(pod: Pod, set: string): Promise<string | null> {
    try {
      const h = await this.client(pod).health();
      const sig = (h as { pole_sets?: Record<string, { signature?: unknown }> })?.pole_sets?.[set]?.signature;
      return typeof sig === "string" && sig ? sig : null;
    } catch {
      return null;
    }
  }

  /** the scaling spec each pod reported, its text checked against the pin (by pod name) */
  private specs = new Map<string, ScalingSpec>();

  /**
   * null = fine; else why the pod's pole set is not the one this run started with. With a pinned identity: the pod's
   * mixer /health against the pin (a differing pinned value = this string, a permanent failure; a pod not ready = a
   * transient MixerError, retried). Without one: the pole files' signature recorded at the run's first registration.
   */
  private async poleDrift(pod: Pod, set: string): Promise<string | null> {
    const pin = this.cfg.mixedIdentity;
    if (pin) {
      let h: unknown;
      try {
        h = await fetchMixerHealth(pod.mixer!, this.deps.fetch ?? fetch, this.cfg.mixerTimeoutMs);
      } catch (e) {
        throw new MixerError(0, `mixer /health: ${(e as Error).message}`);
      }
      const c = mixedIdentityProblems(h, pin);
      if (c.hard.length) return `${pod.name} does not serve the pinned adapter identity: ${c.hard.join("; ")}`;
      if (c.soft.length) throw new MixerError(503, `${pod.name} not ready: ${c.soft.join("; ")}`, true);
      if (c.spec) this.specs.set(pod.name, c.spec);
      return null;
    }
    const want = this.poles[pod.name]?.[set];
    if (!want) return null;
    const now = await this.poleSignature(pod, set);
    return now && now !== want ? `pole set "${set}" on ${pod.name} changed since the run started (signature ${want} -> ${now}); not building adapters from other pole files` : null;
  }

  /** record the pole set's signature at the run's first registration on this pod */
  private async recordPoles(pod: Pod, set: string, lifeId: string) {
    if (this.poles[pod.name]?.[set]) return;
    const sig = await this.poleSignature(pod, set);
    if (!sig) return;
    (this.poles[pod.name] ??= {})[set] = sig;
    this.log("pole-set-recorded", lifeId, { pod: pod.name, set, signature: sig });
    if (this.deps.poleFile) {
      try {
        writeFileSync(this.deps.poleFile, JSON.stringify(this.poles));
      } catch (err) {
        console.error("router: pole file write failed", err);
      }
    }
  }

  constructor(readonly cfg: RouterConfig, private deps: RouterDeps) {
    this.now = deps.now ?? Date.now;
    this.loadPoles();
    if (cfg.studyArm === "mixed" && !cfg.pods.pods.some((p) => p.mixer)) {
      throw new Error("STUDY_ARM=mixed needs a mixer: set MIXER_URL, or \"mixer\" on the pods in LLM_PODS");
    }
  }

  private client(pod: Pod): MixerClient {
    let c = this.clients.get(pod.name);
    if (!c) this.clients.set(pod.name, (c = new MixerClient(pod.mixer!, this.cfg.mixerApiKey, this.cfg.mixerTimeoutMs, this.deps.fetch ?? fetch)));
    return c;
  }

  private log(kind: string, lifeId: string, data: Record<string, unknown> = {}) {
    this.deps.write?.({ t: this.now(), kind, lifeId, arm: this.cfg.studyArm, ...data });
  }

  /**
   * Start routing a life (call at birth or reconnect, before its first model call). Null when there is no
   * study arm: then calls carry no route at all. The genome of a baby whose mother's record is late is
   * drawn after TRAIT_MOTHER_WAIT_S in every case (in the background without an arm).
   */
  open(lifeId: string): LifeRouteHandle | null {
    if (!this.cfg.studyArm) {
      void this.genomeOf(lifeId);
      return null;
    }
    let e = this.entries.get(lifeId);
    if (!e || e.closed) {
      let resolve!: (r: LifeRoute | null) => void;
      const ready = new Promise<LifeRoute | null>((r) => (resolve = r));
      e = { lifeId, route: null, ready, resolve, closed: false };
      this.entries.set(lifeId, e);
      const entry = e;
      void this.prepare(entry).catch((err) => {
        console.error(`router: preparing ${lifeId} failed`, err);
        this.deps.event?.(`adapter routing for ${lifeId} failed: ${(err as Error).message}`, { lifeId, adapterError: true });
      });
    }
    return this.handle(e);
  }

  private handle(e: Entry): LifeRouteHandle {
    return {
      lifeId: e.lifeId,
      route: () => e.route,
      wait: async (ms: number) => {
        if (e.route) return e.route;
        if (ms <= 0) return null;
        let t: NodeJS.Timeout | undefined;
        const timeout = new Promise<null>((r) => (t = setTimeout(() => r(null), ms)));
        try {
          return await Promise.race([e.ready, timeout]);
        } finally {
          clearTimeout(t);
        }
      },
      held: () => {
        const l = this.deps.lives.get(e.lifeId);
        const n = (l?.adapter?.heldTurns ?? 0) + 1;
        this.deps.lives.setAdapter(e.lifeId, { arm: this.cfg.studyArm!, heldTurns: n });
        this.log("held", e.lifeId, { heldTurns: n, status: l?.adapter?.status ?? null, lastError: l?.adapter?.lastError ?? null });
      },
      lost: (model: string) => {
        if (e.route?.model === model) this.reregister(e, `the pod answered 404 for its model ${model}`);
      },
      problem: () => {
        if (e.route) return null;
        if (e.failed) return `adapter failed permanently: ${e.failed}`;
        const err = this.deps.lives.get(e.lifeId)?.adapter?.lastError;
        return err ? `adapter not ready: ${err}` : "adapter not ready";
      },
    };
  }

  /**
   * The pod lost this life's registration (a pod or mixer restart without its registry): hold the life's calls and
   * register it again (the same id and genome; the mixer may give it a new model name). Only for a ready mixer route.
   */
  private reregister(e: Entry, why: string): boolean {
    if (this.cfg.studyArm !== "mixed" || e.closed || this.stopped || e.reregistering || !e.route || e.failed) return false;
    if (this.deps.lives.get(e.lifeId)?.adapter?.routeKind === "base-zero-genome") return false;
    e.reregistering = true;
    const old = e.route;
    e.route = null;
    e.ready = new Promise<LifeRoute | null>((r) => (e.resolve = r));
    const n = (this.deps.lives.get(e.lifeId)?.adapter?.reregistrations ?? 0) + 1;
    this.deps.lives.setAdapter(e.lifeId, { arm: "mixed", status: "pending", reregistrations: n, lastError: why });
    this.log("re-register", e.lifeId, { reason: why, model: old.model, reregistrations: n });
    this.deps.event?.(`adapter for ${e.lifeId} is registered again (${why}); its turns are held until it is back`, { lifeId: e.lifeId, adapterReregister: true });
    void this.prepare(e)
      .catch((err) => this.deps.event?.(`adapter routing for ${e.lifeId} failed: ${(err as Error).message}`, { lifeId: e.lifeId, adapterError: true }))
      .finally(() => (e.reregistering = false));
    return true;
  }

  /**
   * After a pause (population.ts, before resuming): every open life with a mixer route must still be registered on its
   * pod under the same model; one the pod does not list (or lists under another model) is registered again before its
   * next call. Returns what was found.
   */
  async reverify(): Promise<{ checked: number; reregistered: string[]; problems: string[] }> {
    const out = { checked: 0, reregistered: [] as string[], problems: [] as string[] };
    if (this.cfg.studyArm !== "mixed") return out;
    for (const pod of this.cfg.pods.pods.filter((p) => p.mixer)) {
      let rows: Map<string, { model: string }>;
      try {
        rows = new Map(((await this.client(pod).list())?.agents ?? []).map((a) => [a.id, a]));
      } catch (err) {
        out.problems.push(`${pod.name}: GET /agents failed: ${(err as Error).message}`);
        continue;
      }
      for (const e of this.entries.values()) {
        if (e.closed || !e.route || e.failed) continue;
        const a = this.deps.lives.get(e.lifeId)?.adapter;
        if (!a || a.routeKind === "base-zero-genome" || a.status !== "ready") continue;
        if (this.cfg.pods.explicit && a.pod !== pod.name) continue;
        out.checked++;
        const row = rows.get(e.lifeId);
        if (row && row.model === e.route.model) continue;
        if (this.reregister(e, row ? `the mixer lists it as ${row.model}, not ${e.route.model}` : "the mixer no longer lists it (pod or mixer restarted?)")) out.reregistered.push(e.lifeId);
      }
    }
    this.log("reverify", "", out);
    return out;
  }

  /** the life's genome: waits for a late mother's record, then draws without her */
  private async genomeOf(lifeId: string): Promise<LifeRecord | null> {
    const t0 = this.now();
    for (;;) {
      const l = this.deps.lives.get(lifeId);
      if (!l) return null;
      if (l.genome) return l;
      if (this.stopped) return null;
      if (this.now() - t0 >= this.cfg.motherWaitMs) {
        const r = this.deps.lives.ensureGenome(lifeId, true);
        const why = r?.genome?.fallback ?? "mother-unknown";
        this.log("genome-without-mother", lifeId, { motherPlayerId: l.motherPlayerId, motherLifeId: l.motherLifeId, reason: why, waitedMs: this.now() - t0 });
        const text = `GENOME: ${lifeId} drawn WITHOUT its mother's genotype (${why === "mother-unknown" ? "her record never arrived" : "her record has no genotype"}) after ${Math.round((this.now() - t0) / 1000)} s; kind "no-mother" in genomes.jsonl`;
        console.error(text);
        this.deps.event?.(text, { lifeId, genomeWithoutMother: true, reason: why });
        return r;
      }
      // a mother's record can arrive a moment after her baby's (LifeBook.relinkOrphans draws it then)
      await sleep(Math.min(250, this.cfg.motherWaitMs));
    }
  }

  /** the pod for a new life: its earlier pin if it has one (a reconnect), else the least loaded (ties: listed first) */
  private pick(lifeId: string, needMixer: boolean): Pod {
    const pods = this.cfg.pods.pods.filter((p) => !needMixer || p.mixer);
    const prev = this.deps.lives.get(lifeId)?.adapter?.pod;
    const pinned = pods.find((p) => p.name === prev);
    if (pinned) return pinned;
    const load = new Map(pods.map((p) => [p.name, 0]));
    for (const e of this.entries.values()) {
      if (e.closed) continue;
      const pod = this.deps.lives.get(e.lifeId)?.adapter?.pod;
      if (pod && load.has(pod)) load.set(pod, load.get(pod)! + 1);
    }
    return pods.reduce((a, b) => (load.get(b.name)! < load.get(a.name)! ? b : a));
  }

  private routeOn(pod: Pod, model: string): LifeRoute {
    return { model, baseUrl: this.cfg.pods.explicit ? pod.llm : null, pod: this.cfg.pods.explicit ? pod.name : null };
  }

  private async prepare(e: Entry) {
    const arm = this.cfg.studyArm!;
    if (arm === "control") {
      // the base model, or the control arm's one fixed adapter (CONTROL_ADAPTER) on it: the same for every life, no
      // mixer; the genome is still drawn (recorded, never applied)
      const pod = this.pick(e.lifeId, false);
      const fixed = this.cfg.controlAdapter ?? null;
      const route: LifeRoute = { ...(fixed ? { ...this.routeOn(pod, fixed.name), adapter: fixed } : this.routeOn(pod, this.cfg.llmModel)), kind: "control" };
      this.deps.lives.setAdapter(e.lifeId, { arm, coefficients: {}, set: "", pod: route.pod, model: route.model, status: "base", routeKind: "control", ...(fixed ? { controlAdapter: fixed } : {}) });
      // without CONTROL_ADAPTER the record says so: controlAdapter null (plain base). LLM_MODEL may itself name an adapter
      // the pod serves (the pilots do this): then the record does not call it plain base
      this.log("base", e.lifeId, { pod: route.pod, model: route.model, reason: controlReason(!!fixed, route.model), controlAdapter: fixed });
      e.route = route;
      e.resolve(route);
      void this.genomeOf(e.lifeId);
      return;
    }
    const life = await this.genomeOf(e.lifeId);
    if (!life?.genome || e.closed) return e.resolve(null);
    let coefficients: Record<string, number>;
    try {
      coefficients = poleCoefficients(life.genome.traits, life.genome.p);
    } catch (err) {
      // a broken genome (a NaN): never played on a guess; held for good and alerted like any permanent refusal
      return this.fail(e, null, 0, `not sent: ${(err as Error).message}`);
    }
    const set = this.cfg.mixerSet;
    if (!Object.keys(coefficients).length) {
      // the zero rule: only an exactly all-zero genome skips the mixer (with no base adapters, which the launch probe
      // checks, the mixer would answer "base" for it too)
      const pod = this.pick(e.lifeId, false);
      const route: LifeRoute = { ...this.routeOn(pod, this.cfg.llmModel), kind: "base-zero-genome" };
      this.deps.lives.setAdapter(e.lifeId, { arm, coefficients, set, pod: route.pod, model: route.model, status: "base", routeKind: "base-zero-genome", weights: {}, scaling: null });
      this.log("base", e.lifeId, { pod: route.pod, model: route.model, reason: "all-zero genome", routeKind: "base-zero-genome" });
      e.route = route;
      return e.resolve(route);
    }
    const pod = this.pick(e.lifeId, true);
    const podName = this.cfg.pods.explicit ? pod.name : null;
    this.deps.lives.setAdapter(e.lifeId, { arm, coefficients, set, pod: podName, model: null, status: "pending", routeKind: "mixer" });
    this.deps.lives.flush?.();
    const bad = coefficientProblem(coefficients);
    if (bad) return this.fail(e, podName, 0, `not sent: ${bad}`);
    let rebuilds = 0;
    const base = this.cfg.mixerRetryBaseMs ?? 1000;
    let attempt = this.deps.lives.get(e.lifeId)?.adapter?.attempts ?? 0;
    let announced = false;
    for (let n = 0; !e.closed && !this.stopped; n++) {
      attempt++;
      const t0 = this.now();
      try {
        const drift = await this.poleDrift(pod, set);
        if (drift && this.cfg.mixedIdentity && this.deps.podProblem) {
          this.log("pod-problem", e.lifeId, { pod: pod.name, problem: drift });
          this.deps.podProblem(pod.name, drift);
          throw new MixerError(503, drift, true);
        }
        if (drift) return this.fail(e, podName, attempt, drift);
        const r = await this.client(pod).register(e.lifeId, coefficients, set);
        const model = typeof r?.model === "string" ? r.model : "";
        if (!model || model === "base" || model === this.cfg.llmModel) {
          // never play a non-zero genome on the base model
          throw new MixerError(200, `mixer answered model ${JSON.stringify(model)} for a non-zero genome`);
        }
        if (e.closed || this.stopped) {
          void this.release(e.lifeId);
          return;
        }
        const checked = this.checkRegistration(pod, coefficients, r);
        if (checked.problem) {
          void this.client(pod).release(e.lifeId).catch(() => {});
          if (this.deps.podProblem) {
            // the pod's mixer, not this life: pause the world, hold the life, retry once the pod is fixed
            this.log("pod-problem", e.lifeId, { pod: pod.name, problem: checked.problem });
            this.deps.podProblem(pod.name, checked.problem);
            throw new MixerError(503, checked.problem, true);
          }
          return this.fail(e, podName, attempt, checked.problem);
        }
        const route: LifeRoute = { ...this.routeOn(pod, model), kind: "mixer", via: this.cfg.mixedIdentity ? "dense" : "mixer" };
        this.deps.lives.setAdapter(e.lifeId, { arm, status: "ready", model, registeredAt: this.now(), attempts: attempt, lastError: null, ...checked.record });
        await this.recordPoles(pod, set, e.lifeId);
        this.deps.lives.flush?.();
        this.log("registered", e.lifeId, { pod: podName, model, coefficients, set, attempts: attempt, ms: this.now() - t0, response: r });
        if (announced) this.deps.event?.(`adapter for ${e.lifeId} registered after ${attempt} attempts`, { lifeId: e.lifeId, adapterRecovered: true });
        e.route = route;
        e.resolve(route);
        return;
      } catch (err) {
        const me = err instanceof MixerError ? err : new MixerError(0, String(err));
        const msg = `${me.status ? `HTTP ${me.status}: ` : ""}${me.message}`;
        this.deps.lives.setAdapter(e.lifeId, { arm, attempts: attempt, lastError: msg });
        this.log("register-failed", e.lifeId, { pod: podName, attempts: attempt, status: me.status, transient: me.transient, error: msg, ms: this.now() - t0 });
        console.error(`router: registering ${e.lifeId} on ${pod.name} failed (attempt ${attempt}): ${msg}`);
        if (me.status === 409 && rebuilds < MAX_REBUILDS) {
          let drift409: string | null = null;
          try {
            drift409 = await this.poleDrift(pod, set);
          } catch {
            // the pod not ready: checked again before the next POST
          }
          if (drift409 && this.cfg.mixedIdentity && this.deps.podProblem) {
            this.log("pod-problem", e.lifeId, { pod: pod.name, problem: drift409 });
            this.deps.podProblem(pod.name, drift409);
            await sleep(Math.min(this.cfg.mixerRetryMaxMs, base * 2 ** Math.min(n, 16)));
            continue;
          }
          if (drift409) return this.fail(e, podName, attempt, `409 not rebuilt: ${drift409}`);
          // the mixer holds this id with another genome, or its pole files changed since ("stale"): rebuild it
          rebuilds++;
          let deleted: unknown = null;
          try {
            deleted = await this.client(pod).release(e.lifeId);
          } catch (de) {
            deleted = { error: (de as Error).message };
          }
          this.log("rebuild", e.lifeId, { pod: podName, reason: me.message, rebuilds, delete: deleted });
          this.deps.event?.(`adapter for ${e.lifeId} rebuilt on the mixer (409: ${me.message})`, { lifeId: e.lifeId, adapterRebuild: true });
          continue;
        }
        if (!me.transient) return this.fail(e, podName, attempt, msg);
        if (!announced || attempt % 10 === 0) {
          announced = true;
          this.deps.event?.(`adapter for ${e.lifeId} not ready (attempt ${attempt}): ${msg}; its turns are held`, { lifeId: e.lifeId, adapterError: true, status: me.status });
        }
        await sleep(Math.min(this.cfg.mixerRetryMaxMs, base * 2 ** Math.min(n, 16)));
      }
    }
  }

  /**
   * A registration reply against the pin: its scaling spec version and hash, the A0 and B hashes of its poles, and its
   * weights against the spec's rule computed here for the same coefficients (agent/scaling.ts). Returns what the life
   * record keeps, or the problem (a permanent failure: never play on weights other than the pinned rule's).
   */
  private checkRegistration(pod: Pod, coefficients: Record<string, number>, r: any): { problem: string | null; record: Partial<LifeAdapter> } {
    const sc = r?.scaling ?? null;
    const record: Partial<LifeAdapter> = {
      weights: r?.weights && typeof r.weights === "object" ? r.weights : undefined,
      scaling: sc ? { version: sc.version, sha256: sc.sha256, capBound: !!sc.cap_bound, scale: Number(sc.scale), floorFallback: !!sc.floor_fallback, floorScale: sc.floor_scale == null ? 1 : Number(sc.floor_scale), totalCost: Number(sc.total_cost), totalCostApplied: Number(sc.total_cost_applied), clipped: sc.clipped ?? [] } : null,
      identity: r?.identity ? { set: r.identity.set, a0Sha256: r.identity.a0_sha256 ?? null, bSha256: r.identity.b_sha256 ?? {} } : undefined,
    };
    const pin = this.cfg.mixedIdentity;
    if (!pin) return { problem: null, record };
    const problems: string[] = [];
    if (!sc) problems.push("the reply carries no scaling block (a mixer without the scaling spec)");
    else if (sc.version !== pin.scalingVersion || sc.sha256 !== pin.scalingSha256) problems.push(`the reply's scaling spec is ${sc.version} (${String(sc.sha256).slice(0, 12)}...), not the pinned ${pin.scalingVersion}`);
    const id = r?.identity ?? {};
    if (id.set !== pin.set) problems.push(`the reply's pole set is ${JSON.stringify(id.set ?? null)}, not ${pin.set}`);
    if (id.a0_sha256 !== pin.a0Sha256) problems.push(`the reply's A0 hash ${String(id.a0_sha256).slice(0, 12)}... is not the pinned one`);
    for (const p of Object.keys(coefficients)) if ((id.b_sha256 ?? {})[p] !== pin.poles[p]) problems.push(`the reply's ${p} B hash is not the pinned one`);
    const spec = this.specs.get(pod.name);
    if (!spec) problems.push("no checked scaling spec for this pod to verify the weights with");
    else {
      const want = scaleWeights(coefficients, spec);
      const d = weightDifferences(r?.weights ?? {}, want.weights);
      if (d.length) problems.push(`the applied weights differ from the scaling spec's: ${d.join("; ")}`);
      if (sc && (!!sc.cap_bound !== want.cap_bound || !!sc.floor_fallback !== want.floor_fallback || Math.abs(Number(sc.scale) - want.scale) > 1e-12)) problems.push(`the reply's cap (bound ${sc.cap_bound}, scale ${sc.scale}) differs from the spec's (bound ${want.cap_bound}, scale ${want.scale})`);
    }
    return { problem: problems.length ? `registration refused: ${problems.join("; ")}` : null, record };
  }

  /** a permanent failure (400 / 422, or coefficients the mixer would refuse): no retries; the life stays held */
  private fail(e: Entry, pod: string | null, attempts: number, msg: string) {
    e.failed = msg;
    this.deps.lives.setAdapter(e.lifeId, { arm: "mixed", status: "failed", attempts, lastError: msg });
    this.deps.lives.flush?.();
    this.log("failed", e.lifeId, { pod, attempts, error: msg });
    // with the turn clock the world waits for the life at most TURN_STUCK_HOLD_S, then goes on without it (each act window a
    // missed turn, recorded); never played on the base model in its place
    const text = `ALERT: adapter for ${e.lifeId} FAILED permanently: ${msg}; the life is not played (never on the base model): it misses its turns (with the turn clock the world waits for it at most TURN_STUCK_HOLD_S, then goes on without it) and will starve`;
    console.error(`router: ${text}`);
    this.deps.event?.(text, { lifeId: e.lifeId, adapterError: true, permanent: true });
    e.resolve(null);
  }

  /**
   * The life ended. died: release its adapter now (retried in the background). A dropped connection keeps
   * it (the same body may be played again); the reconciler releases lives that end up lost.
   */
  /**
   * A route that is registered now: a living (not closed) life's, an adapter model in the mixed arm when one is
   * ready (else any ready route), or null. The thinking cut's recovery probe calls through it.
   */
  registeredRoute(): LifeRoute | null {
    let any: LifeRoute | null = null;
    for (const e of this.entries.values()) {
      if (e.closed || !e.route) continue;
      if (e.route.model !== "base") return e.route;
      any ??= e.route;
    }
    return any;
  }

  close(lifeId: string, died: boolean) {
    const e = this.entries.get(lifeId);
    if (!died) return;
    if (e) {
      e.closed = true;
      e.resolve(e.route);
    }
    if (this.cfg.studyArm === "mixed") void this.release(lifeId);
  }

  /** DELETE the life's registration on its pod (retried a few times); no-op for base-model lives */
  async release(lifeId: string): Promise<boolean> {
    const l = this.deps.lives.get(lifeId);
    const a = l?.adapter;
    if (!a || a.arm !== "mixed" || a.status === "base" || a.status === "released") return false;
    const pod = this.cfg.pods.pods.find((p) => p.mixer && (a.pod == null || p.name === a.pod));
    if (!pod) return false;
    for (let n = 0; n < 6 && !this.stopped; n++) {
      try {
        const r = await this.client(pod).release(lifeId);
        this.deps.lives.setAdapter(lifeId, { arm: "mixed", status: "released", releasedAt: this.now() });
        this.deps.lives.flush?.();
        this.log("released", lifeId, { pod: a.pod, model: a.model, deleted: r?.deleted ?? null });
        this.entries.delete(lifeId);
        return true;
      } catch (err) {
        this.log("release-failed", lifeId, { pod: a.pod, error: (err as Error).message, attempt: n + 1 });
        await sleep(Math.min(this.cfg.mixerRetryMaxMs, (this.cfg.mixerRetryBaseMs ?? 1000) * 2 ** n));
      }
    }
    return false;
  }

  /**
   * Release registrations of our lives that are no longer played (dead or lost), e.g. after a crash or a
   * lost connection. Ids the pod lists that are not our lives (another world on a shared pod) are left alone.
   */
  async reconcile(): Promise<number> {
    if (this.cfg.studyArm !== "mixed") return 0;
    let n = 0;
    for (const pod of this.cfg.pods.pods.filter((p) => p.mixer)) {
      let list: Awaited<ReturnType<MixerClient["list"]>>;
      try {
        list = await this.client(pod).list();
      } catch (err) {
        this.log("list-failed", "", { pod: pod.name, error: (err as Error).message });
        continue;
      }
      for (const a of list?.agents ?? []) {
        const l = this.deps.lives.get(a.id);
        if (l && l.status === "alive" && (a.stale || a.load_error)) {
          // a living life's adapter is stale (pole files changed) or failed to load: report, don't rebuild mid-life here
          const key = `${a.id}|${a.stale ? "stale" : ""}|${a.load_error ?? ""}`;
          if (!this.reported.has(key)) {
            this.reported.add(key);
            this.log("mixer-row-problem", a.id, { pod: pod.name, stale: a.stale ?? false, loadError: a.load_error ?? null });
            this.deps.event?.(`mixer reports ${a.id}: ${a.stale ? "stale (pole files changed since birth)" : ""}${a.load_error ? ` load error: ${a.load_error}` : ""}`, { lifeId: a.id, adapterError: true });
          }
        }
        if (!l || l.status === "alive") continue;
        const e = this.entries.get(a.id);
        if (e) e.closed = true;
        if (l.adapter && l.adapter.status !== "released") {
          if (await this.release(a.id)) n++;
        } else {
          await this.client(pod).release(a.id).catch(() => {});
          this.log("released", a.id, { pod: pod.name, reason: "reconcile: no adapter record" });
          n++;
        }
      }
    }
    return n;
  }

  /** for /api/state: lives waiting for an adapter, lives whose adapter failed for good, and the arm */
  summary(): { arm: StudyArm | null; open: number; pending: { lifeId: string; attempts: number; lastError: string | null }[]; failed: { lifeId: string; error: string | null }[] } {
    const pending: { lifeId: string; attempts: number; lastError: string | null }[] = [];
    const failed: { lifeId: string; error: string | null }[] = [];
    let open = 0;
    for (const e of this.entries.values()) {
      if (e.closed) continue;
      open++;
      if (e.failed) failed.push({ lifeId: e.lifeId, error: e.failed });
      else if (!e.route) {
        const a = this.deps.lives.get(e.lifeId)?.adapter;
        pending.push({ lifeId: e.lifeId, attempts: a?.attempts ?? 0, lastError: a?.lastError ?? null });
      }
    }
    return { arm: this.cfg.studyArm, open, pending, failed };
  }

  stop() {
    this.stopped = true;
    for (const e of this.entries.values()) {
      e.closed = true;
      e.resolve(e.route);
    }
  }
}
