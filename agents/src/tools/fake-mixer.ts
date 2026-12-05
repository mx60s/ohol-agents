// A local stand-in for the serving pod's mixer service (~/ohol-traits/serving/lora_mix/mixer.py), for tests
// and for running a whole local world in the mixed arm without a GPU:
//
//   npx tsx src/tools/fake-mixer.ts [--port 8792] [--latency-ms 200] [--fail 503] [--key k] [--traits O,C,E,A,N]
//
// Same HTTP contract: POST /agents {"id", "coefficients", "set"} -> {"model", "rank", "norm", "ms", "created"}
// ("base" for an all-zero genome; same id and genome again -> the same entry, created false; a different genome
// -> 409; unknown pole or bad value -> 400), DELETE /agents/<id> -> {"deleted"}, GET /agents, GET /health.
// Errors are {"error", "transient"} (503: transient; 400 / 409 / 422: not); coefficients must be in [0, 1], one
// pole per trait. A registry entry with stale: true answers a re-POST with 409 {"stale": true}.
// Bearer key when --key is set (/health open). Faults for tests: --fail <status> answers every POST with it;
// POST /fault?status=503&count=3 fails the next 3 POSTs (count 0 = until changed; status 200 = off).
// Model names look like the real ones: agent-<id>-<10 hex>. The fake LLM (fake-llm.ts) accepts any model name.
// With `scalingText` (a scaling spec's text) and `pin` (set, pole B hashes, A0 hash) it also speaks the dense contract
// of the real mixer: POST replies carry weights (the spec's rule, agent/scaling.ts), coefficients, a scaling block and
// identity; GET /health carries mode "dense", the canary, base adapters, the spec (version, sha256, text) and identity
// with a healthy worker. setHealth() patches the health body (tests break one field at a time); forget() empties the
// registry (a pod restarted without its registry).

import http from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { parseScalingSpec, scaleWeights } from "../agent/scaling.ts";

export interface FakeMixerOptions {
  port?: number;
  latencyMs?: number;
  /** every POST /agents answers this status (e.g. 503) */
  failStatus?: number;
  /** only the first n POSTs fail with failStatus (default: all) */
  failCount?: number;
  key?: string;
  /** trait names; poles are <trait>_high and <trait>_low (default O,C,E,A,N) */
  traits?: string[];
  sets?: string[];
  /** a scaling spec's text: weights follow its rule and /health reports it */
  scalingText?: string;
  /** what /health identity and POST identity report: the pole set, pole B hashes and A0 hash */
  pin?: { set: string; poles: Record<string, string>; a0Sha256: string };
}

export interface FakeMixerCall {
  method: string;
  path: string;
  body: any;
  status: number;
}

const SAFE = /[^A-Za-z0-9_.-]/g;

export async function startFakeMixer(o: FakeMixerOptions = {}) {
  const traits = o.traits ?? ["O", "C", "E", "A", "N"];
  const poles = new Set(traits.flatMap((t) => [`${t}_high`, `${t}_low`]));
  const sets = new Set(o.sets ?? ["cleaned", "raw"]);
  const registry = new Map<string, { id: string; model: string; set: string; coefficients: Record<string, number>; stale?: boolean; load_error?: string | null }>();
  const calls: FakeMixerCall[] = [];
  let fail = { status: o.failStatus ?? 200, left: o.failCount ?? 0 };
  let latency = o.latencyMs ?? 0;
  /** the pole files' signature GET /health reports (setPoleSignature: the pole files changed on disk) */
  let poleSignature = "sig-1";
  const spec = o.scalingText ? parseScalingSpec(o.scalingText) : null;
  /** patched into GET /health (setHealth), deep-merged one level for "identity" */
  let healthPatch: Record<string, any> = {};
  /** applied to every 200 reply to POST /agents (setReplyPatch: a mixer that applies other weights) */
  let replyPatch: ((r: Record<string, any>) => Record<string, any>) | null = null;
  const denseHealth = () => {
    if (!spec || !o.pin) return {};
    const pin = o.pin;
    const identity = {
      mode: "dense", base_adapters: {}, manifest_sha256: "f".repeat(64), set: pin.set, poles: Object.keys(pin.poles), signature: "s1", current_signature: "s1",
      scaling: { version: spec.version, sha256: spec.sha256 }, expected: { a0_sha256: pin.a0Sha256, b_sha256: pin.poles },
      worker: {
        ok: true, state: "ok", pid: 4242, alive: true, signature: "s1", poles: Object.keys(pin.poles), attached_layers: 448, dual_stream: false, verified: { a0_sha256: pin.a0Sha256, b_sha256: pin.poles },
        flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false }, serve_iter: "1",
      },
      audit: { ok: true, iter: "1", signature: "s1", seconds: 41, summary: { requests: 16, tokens: 1024, token_mismatch: 0, logprob_mismatch: 0, top5_mismatch: 0, max_logprob_diff: 0, ok: true } },
    };
    return {
      ok: true, mode: "dense", canary: { ok: true, state: "ok", effect_vs_base: 0.4 }, base_adapters: {},
      scaling: { version: spec.version, sha256: spec.sha256, text: o.scalingText }, ...healthPatch, identity: { ...identity, ...(healthPatch.identity ?? {}) },
    };
  };
  const reply200 = (model: string, canon: Record<string, number>, created: boolean) => {
    const r = reply200raw(model, canon, created);
    return replyPatch ? replyPatch(r) : r;
  };
  const reply200raw = (model: string, canon: Record<string, number>, created: boolean): Record<string, any> => {
    if (!spec || !o.pin || model === "base") return { model, rank: model === "base" ? 0 : 16, norm: 0, ms: 1, created, ...(spec && model === "base" ? { weights: {}, coefficients: {} } : {}) };
    const r = scaleWeights(canon, spec);
    return {
      model, rank: 16, norm: 0, ms: 1, created, weights: r.weights, coefficients: canon,
      scaling: { version: r.version, sha256: r.sha256, cap: r.cap, cap_bound: r.cap_bound, scale: r.scale, floor_fallback: r.floor_fallback, floor_scale: r.floor_scale, total_cost: r.total_cost, total_cost_applied: r.total_cost_applied, unscaled: r.unscaled, clipped: r.clipped },
      identity: { set: o.pin.set, a0_sha256: o.pin.a0Sha256, b_sha256: Object.fromEntries(Object.keys(canon).map((p) => [p, o.pin!.poles[p]])) },
    };
  };

  const send = (res: http.ServerResponse, code: number, obj: unknown) => {
    const b = JSON.stringify(obj);
    res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(b) });
    res.end(b);
  };

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const url = new URL(req.url ?? "/", "http://x");
      let body: any = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = undefined;
      }
      const reply = (code: number, obj: unknown) => {
        calls.push({ method: req.method ?? "", path: url.pathname, body, status: code });
        send(res, code, obj);
      };
      if (latency > 0) await new Promise((r) => setTimeout(r, latency));
      if (req.method === "POST" && url.pathname === "/fault") {
        fail = { status: Number(url.searchParams.get("status") ?? 200), left: Number(url.searchParams.get("count") ?? 0) };
        if (url.searchParams.has("latency")) latency = Number(url.searchParams.get("latency"));
        return reply(200, { fail, latency });
      }
      if (req.method === "GET" && url.pathname === "/health") {
        const body = {
          vllm: "up", agents: registry.size, loaded: [...registry.values()].filter((e) => e.model !== "base").length, fake: true,
          pole_sets: Object.fromEntries([...sets].map((name) => [name, { poles: [...poles], rank: 16, signature: poleSignature }])),
          ...denseHealth(),
        };
        return reply(spec && o.pin && (body as any).ok === false ? 503 : 200, body);
      }
      if (o.key && req.headers.authorization !== `Bearer ${o.key}`) return reply(401, { error: "unauthorized", transient: false });
      if (req.method === "GET" && url.pathname === "/agents") {
        return reply(200, { agents: [...registry.values()].map((e) => ({ ...e, norm: 0, loaded: true, stale: e.stale ?? false, load_error: e.load_error ?? null })) });
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/agents/")) {
        const id = decodeURIComponent(url.pathname.slice("/agents/".length));
        const e = registry.get(id);
        registry.delete(id);
        return reply(200, e ? { deleted: true, model: e.model } : { deleted: false });
      }
      if (req.method === "POST" && url.pathname === "/agents") {
        if (fail.status !== 200) {
          const status = fail.status;
          if (fail.left > 0 && --fail.left === 0) fail = { status: 200, left: 0 };
          return reply(status, { error: `fake mixer fault ${status}`, transient: status === 503 });
        }
        if (!body || typeof body !== "object") return reply(400, { error: "body must be an object" });
        const id = body.id;
        if (typeof id !== "string" || !id || id.length > 128) return reply(400, { error: "id must be a non-empty string (<= 128 chars)" });
        const set = body.set ?? "cleaned";
        if (!sets.has(set)) return reply(400, { error: `unknown set ${set}` });
        const canon: Record<string, number> = {};
        for (const [k, v] of Object.entries(body.coefficients ?? {})) {
          if (!poles.has(k)) return reply(400, { error: `unknown pole '${k}' in set '${set}'`, transient: false });
          if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) return reply(400, { error: `coefficient for '${k}' must be in [0, 1], got ${v}`, transient: false });
          if (v !== 0) canon[k] = v;
        }
        const perTrait = Object.keys(canon).map((k) => k.replace(/_(high|low)$/, ""));
        if (new Set(perTrait).size !== perTrait.length) return reply(400, { error: "use one pole per trait", transient: false });
        const sorted = Object.fromEntries(Object.entries(canon).sort(([a], [b]) => (a < b ? -1 : 1)));
        const old = registry.get(id);
        if (old) {
          if (old.set !== set || JSON.stringify(old.coefficients) !== JSON.stringify(sorted)) {
            return reply(409, { error: `agent '${id}' exists with a different genome; DELETE it first`, transient: false, model: old.model });
          }
          if (old.stale) return reply(409, { error: `agent '${id}' is stale (pole files changed); DELETE it and POST again to rebuild`, transient: false, model: old.model, stale: true });
          return reply(200, reply200(old.model, sorted, false));
        }
        const key = JSON.stringify({ set, c: sorted });
        const model = Object.keys(sorted).length ? `agent-${id.replace(SAFE, "_").slice(0, 64)}-${createHash("sha256").update(key).digest("hex").slice(0, 10)}` : "base";
        registry.set(id, { id, model, set, coefficients: sorted });
        return reply(200, reply200(model, sorted, true));
      }
      reply(404, { error: "not found", transient: false });
    });
  });
  server.listen(o.port ?? 0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    registry,
    calls,
    /** fail the next `count` POSTs with `status` (count 0 = until changed; 200 = off) */
    fault(status: number, count = 0) {
      fail = { status, left: count };
    },
    setLatency(ms: number) {
      latency = ms;
    },
    /** patch GET /health (dense contract): e.g. {canary: {ok: false}}, {identity: {base_adapters: {concise: 1}}}; {} resets */
    setHealth(patch: Record<string, any>) {
      healthPatch = patch;
    },
    /** change every POST /agents 200 reply (null = off) */
    setReplyPatch(fn: ((r: Record<string, any>) => Record<string, any>) | null) {
      replyPatch = fn;
    },
    /** the pod restarted without its registry: every registration is gone */
    forget() {
      registry.clear();
    },
    /** the pole files changed: new signature, and every registered agent becomes stale (a re-POST answers 409) */
    setPoleSignature(sig: string) {
      poleSignature = sig;
      for (const e of registry.values()) if (e.model !== "base") e.stale = true;
    },
    close: () => new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
  };
}

// CLI
if (process.argv[1]?.endsWith("fake-mixer.ts")) {
  const arg = (k: string) => {
    const i = process.argv.indexOf(k);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const m = await startFakeMixer({
    port: Number(arg("--port") ?? 8792),
    latencyMs: Number(arg("--latency-ms") ?? 0),
    failStatus: arg("--fail") ? Number(arg("--fail")) : undefined,
    key: arg("--key"),
    traits: arg("--traits")?.split(","),
  });
  console.log(`fake mixer on ${m.url} (POST /fault?status=503&count=3 to inject failures)`);
}
