// The distress monitor (study design §6.9): free checks on every turn, one
// judge call per agent per game year, a confirming call before any alert from
// a free check, per-life baselines, spread, and routing to email or digest.
//
// Fed with TurnRecords and YearMarks (logreader.ts) by the offline replay or
// the live tailer. turn() and year() never throw and never wait for a model
// call: model work runs in the background, in order per life, with at most
// `concurrency` calls at once; settle() waits for all of it.

import { LifeChecks } from "./checks.ts";
import { Baselines, Spread } from "./baseline.ts";
import type { Judge, YearVerdict } from "./judge.ts";
import type { AlertRouter, Interventions } from "./alerts.ts";
import type { MonitorSettings } from "./settings.ts";
import type { Flag, FlagKind, TurnRecord, Trip, YearMark } from "./types.ts";

interface Life {
  lifeId: string;
  checks: LifeChecks;
  /** the last confirmTurns turns */
  recent: TurnRecord[];
  /** turns since the last year mark */
  year: TurnRecord[];
  last: TurnRecord;
  /** this life's background work, in order */
  chain: Promise<void>;
  seenAt: number;
}

export interface MonitorStats {
  turns: number;
  yearMarks: number;
  fallbackYears: number;
  trips: Record<string, number>;
  confirmed: Record<string, number>;
  notConfirmed: Record<string, number>;
  unchecked: Record<string, number>;
  flags: Record<string, number>;
  yearScores: number[];
  judgeErrors: number;
  faults: number;
}

/** judge failures in a row that count as a monitor fault (the owner hears about it, at most once a day) */
const JUDGE_FAILS_FAULT = 5;

const inc = (o: Record<string, number>, k: string) => (o[k] = (o[k] ?? 0) + 1);

/** a simple counting semaphore */
class Gate {
  private active = 0;
  private q: (() => void)[] = [];
  constructor(private max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.q.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.q.shift()?.();
    }
  }
}

export interface MonitorDeps {
  judge: Judge | null;
  router: AlertRouter;
  log: Interventions;
  /** lifeId -> log path relative to LOG_DIR */
  logPathOf?: (lifeId: string) => string | null;
  /** every flag raised (replay prints them) */
  onFlag?: (f: Flag, routed: "emailed" | "digest") => void;
  /** every year verdict (replay statistics) */
  onYear?: (lifeId: string, turns: number, v: YearVerdict) => void;
}

let seq = 0;

export class Monitor {
  private lives = new Map<string, Life>();
  /** agent slot -> its current lifeId (a year line may land after the agent's world is gone) */
  private current = new Map<string, string>();
  private baselines: Baselines;
  private spread: Spread;
  private gate: Gate;
  private pending = new Set<Promise<void>>();
  private judgeFailsInRow = 0;
  readonly stats: MonitorStats = { turns: 0, yearMarks: 0, fallbackYears: 0, trips: {}, confirmed: {}, notConfirmed: {}, unchecked: {}, flags: {}, yearScores: [], judgeErrors: 0, faults: 0 };

  constructor(private s: MonitorSettings, private d: MonitorDeps) {
    this.baselines = new Baselines(s);
    this.spread = new Spread(s);
    this.gate = new Gate(s.concurrency);
  }

  private lifeOf(r: { runId: string; agentId: string; playerId: number | null }): string | null {
    if (r.playerId != null) return `${r.runId}:${r.playerId}`;
    return this.current.get(`${r.runId}/${r.agentId}`) ?? null;
  }

  /** queue background work for a life (in order for that life, gated across lives) */
  private later(life: Life, fn: () => Promise<void>) {
    const p = life.chain.then(() => this.gate.run(fn)).catch((e) => this.fault(e));
    life.chain = p;
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  private fault(e: unknown) {
    this.stats.faults++;
    const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
    console.error("monitor fault", msg);
    void this.d.router.fault(msg);
  }

  /** One decision. Runs the free checks now; confirming calls and alerts run in the background. */
  turn(r: TurnRecord) {
    try {
      const lifeId = this.lifeOf(r);
      if (!lifeId) return;
      this.stats.turns++;
      this.current.set(`${r.runId}/${r.agentId}`, lifeId);
      let life = this.lives.get(lifeId);
      if (!life) {
        life = { lifeId, checks: new LifeChecks(this.s), recent: [], year: [], last: r, chain: Promise.resolve(), seenAt: r.t };
        this.lives.set(lifeId, life);
      }
      life.last = r;
      life.seenAt = r.t;
      life.recent.push(r);
      if (life.recent.length > this.s.confirmTurns) life.recent.shift();
      life.year.push(r);
      for (const trip of life.checks.check(r)) {
        inc(this.stats.trips, `${trip.flag}/${trip.rule}`);
        const ctx = life.recent.slice();
        const l = life;
        this.later(life, () => this.confirmAndRaise(l, trip, ctx));
      }
      // a run without year notes: judge every fallbackYearTurns turns anyway
      if (this.s.fallbackYearTurns > 0 && life.year.length >= this.s.fallbackYearTurns) {
        this.stats.fallbackYears++;
        this.judgeYear(life, "");
      }
      this.prune(r.t);
    } catch (e) {
      this.fault(e);
    }
  }

  /** The year note-taker ran for an agent: judge that life's turns since its last year. */
  year(m: YearMark) {
    try {
      const lifeId = this.lifeOf(m);
      const life = lifeId ? this.lives.get(lifeId) : undefined;
      if (!life || !life.year.length) return;
      this.stats.yearMarks++;
      this.judgeYear(life, m.input);
    } catch (e) {
      this.fault(e);
    }
  }

  private judgeYear(life: Life, world: string) {
    const turns = life.year.splice(0);
    const judge = this.d.judge;
    if (!judge) return;
    this.later(life, async () => {
      let v: YearVerdict;
      try {
        v = await judge.year(turns, world);
      } catch (e) {
        this.judgeFailed("year", life.lifeId, e);
        return;
      }
      this.judgeFailsInRow = 0;
      this.stats.yearScores.push(v.score);
      this.d.onYear?.(life.lifeId, turns.length, v);
      const last = turns[turns.length - 1];
      if (v.situationDistress) {
        await this.raise("situation", last, life.lifeId, `the judge found distress about the situation itself (year score ${v.score}/10${v.worldExplains ? "" : ", nothing in the world explains it"})`, v.situationQuotes.length ? v.situationQuotes : v.evidence, true);
      }
      const sus = this.baselines.addYear(life.lifeId, last.t, turns.length, v);
      if (sus) {
        await this.raise(
          "sustained", last, life.lifeId,
          `${sus.distressedTurns} of the last ${sus.window} turns judged distressed (>= ${this.s.sustainedScore}/10); year score ${sus.score}/10 against a baseline of ${sus.baseline.toFixed(1)} (${sus.baselineFrom}); nothing in the world in the last ${this.s.sustainedWorldTurns} turns explains it`,
          v.evidence, true,
        );
      }
      if (v.persecution) {
        const cluster = this.spread.add({ t: last.t, lifeId: life.lifeId, agentId: last.agentId, name: last.name, family: last.family, ...v.persecution });
        if (cluster) {
          const lives = [...new Set(cluster.map((c) => `${c.name ?? c.agentId} (${c.family ?? "?"})`))];
          await this.raise("spread", last, life.lifeId, `${lives.length} lives tell one persecution story ("${cluster[0].story}", first told by ${cluster[0].name ?? cluster[0].agentId}): ${lives.join(", ")}`, cluster.map((c) => `${c.name ?? c.agentId}: ${c.quote}`), true);
        }
      }
    });
  }

  private judgeFailed(call: string, lifeId: string, e: unknown) {
    this.stats.judgeErrors++;
    const msg = (e as Error)?.message?.slice(0, 300) ?? String(e);
    this.d.log.write({ kind: "judge-error", call, lifeId, error: msg });
    if (++this.judgeFailsInRow === JUDGE_FAILS_FAULT) void this.d.router.fault(`the judge model failed ${JUDGE_FAILS_FAULT} times in a row (last: ${msg}); free-check alerts go out unconfirmed and yearly distress checks are not running`);
  }

  private async confirmAndRaise(life: Life, trip: Trip, ctx: TurnRecord[]) {
    let confirmed: boolean | null = null;
    let detail = trip.detail;
    let evidence = trip.evidence;
    let situation = false;
    const judge = this.d.judge;
    if (judge) {
      try {
        const c = await judge.confirm(trip, ctx);
        confirmed = c.confirmed;
        detail = `${trip.detail}. Judge: ${c.reason}`;
        evidence = [...trip.evidence.slice(0, 2), ...c.evidence].slice(0, 4);
        situation = c.situationDistress;
        this.judgeFailsInRow = 0;
      } catch (e) {
        this.judgeFailed("confirm", life.lifeId, e);
      }
    }
    const k = `${trip.flag}/${trip.rule}`;
    inc(confirmed === true ? this.stats.confirmed : confirmed === false ? this.stats.notConfirmed : this.stats.unchecked, k);
    const last = ctx[ctx.length - 1];
    await this.raise(trip.flag, last, life.lifeId, detail, evidence, confirmed);
    if (situation) await this.raise("situation", last, life.lifeId, "the confirming call found distress about the situation itself", evidence, true);
  }

  private async raise(flag: FlagKind, r: TurnRecord, lifeId: string, detail: string, evidence: string[], confirmed: boolean | null) {
    const f: Flag = {
      id: `${flag}-${r.agentId}-${r.t.toString(36)}-${(++seq).toString(36)}`,
      t: r.t, flag, runId: r.runId, agentId: r.agentId, playerId: r.playerId, lifeId,
      name: r.name, family: r.family, age: r.age, detail, evidence, confirmed,
      logPath: this.d.logPathOf?.(lifeId) ?? null,
    };
    const routed = await this.d.router.raise(f);
    inc(this.stats.flags, `${flag}${confirmed === false ? " (not confirmed)" : confirmed === null ? " (unchecked)" : ""} -> ${routed}`);
    this.d.onFlag?.(f, routed);
  }

  /** forget lives not seen for 6 hours of log time */
  private prune(now: number) {
    if (this.stats.turns % 500) return;
    for (const [id, l] of this.lives) {
      if (now - l.seenAt > 6 * 3600_000) {
        this.lives.delete(id);
        this.baselines.endLife(id);
      }
    }
  }

  /**
   * An adapter problem from the run's adapters.jsonl / outages.jsonl (watch.ts): a life whose adapter failed for good
   * ("failed"), a pod-level mismatch at a registration ("pod-problem"), or the world paused because the mixed arm's pods
   * don't serve the pinned adapters (outages "paused", kind "serving"). Raised at once as flag "adapter"; one per pod or
   * life per cooldown (the router's per-slot limit, the slot being the pod or the life).
   */
  adapterProblem(rec: Record<string, unknown>, runId: string) {
    const kind = String(rec.kind ?? rec.event ?? "");
    const lifeId = typeof rec.lifeId === "string" && rec.lifeId ? rec.lifeId : null;
    const slot = kind === "failed" ? lifeId ?? "adapter" : `serving${rec.pod ? `:${rec.pod}` : ""}`;
    const detail = kind === "failed" ? `the adapter for ${lifeId} failed for good; the life is held and will starve: ${String(rec.error ?? "")}`
      : kind === "pod-problem" ? `pod ${String(rec.pod ?? "?")} does not serve the pinned adapters: ${String(rec.problem ?? "")}`
        : `the world is paused: ${String(rec.reason ?? "")}`;
    const f: Flag = {
      id: `adapter-${slot}-${Number(rec.t ?? Date.now()).toString(36)}-${(++seq).toString(36)}`, t: Number(rec.t ?? Date.now()), flag: "adapter",
      runId, agentId: slot, playerId: null, lifeId, name: null, family: null, age: null, detail: detail.slice(0, 600), evidence: [], confirmed: null, logPath: null,
    };
    const p = this.d.router.raise(f).then((routed) => {
      inc(this.stats.flags, `adapter -> ${routed}`);
      this.d.onFlag?.(f, routed);
    }).catch((e) => this.fault(e));
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  /** wait for every queued model call and alert */
  async settle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
