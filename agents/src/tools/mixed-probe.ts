// Before a mixed launch: does every pod serve exactly the pinned adapter identity, and do personality adapters reach
// the model through the real request path (an agent registered with the pod's mixer, requests by its model name)?
// Without this, a pod started with other pole files, another scaling spec, a base adapter, dual stream or a broken
// dense path would let the mixed civilisation play on the wrong adapters, or on plain base, without anyone noticing.
//
//   npx tsx src/tools/mixed-probe.ts --pods '<LLM_PODS json>' --key-file <LLM_API_KEY_FILE> --mixer-key-file <MIXER_API_KEY_FILE>
//        --set raw --poles-b-sha256 '<MIXED_POLES_B_SHA256>' --a0-sha256 <hex> --scaling-version <v> --scaling-sha256 <hex>
//        [--log-dir <LOG_DIR> [--new-run 1]] [--model base] [--timeout-s 180]
// deploy/study/launch-checks.sh runs it for STUDY_ARM=mixed with shared.env's MIXER_SET and MIXED_*. Refused, with the
// reason, when:
// 0. --log-dir (unless --no-resume-check 1: the launch's study-config.ts resume-check compares it then, with the same
//    rule): the run a start would resume (LOG_DIR/research/current-run.json, not halted, unless --new-run 1) recorded
//    another pinned identity (or none) in its settings.json (effective.config.mixedIdentity);
// 1. identity, per pod, from its mixer's GET /health (agent/mixed-identity.ts mixedIdentityProblems): vLLM up; the
//    mixer's canary passing (a fixed agent differs from base: weights reach the model); mode "dense"; no base adapters;
//    the pinned pole set with exactly the pinned poles; the manifest on the pod and the vLLM worker's own record of the
//    files it verified and attached both give the pinned B sha256 for every pole and the pinned A0 sha256; the worker
//    alive, written for this config, dual stream off; the pole files unchanged since the server started; the scaling
//    spec's version and sha256 (of its text, recomputed here) the pinned ones. What was found is printed;
// 2. behaviour, per pod, through the real path (POST /agents on its mixer, then /v1/completions by the returned model
//    name; the adapter-probe.ts method: greedy, 16 tokens, the sampled tokens' log-probs, seed 0), thresholds below:
//    a. zero genome: the mixer must answer model "base" (the zero rule: an exactly zero genome plays the base model;
//       with no base adapters the mixer agrees), and that model's completion must be within noise of base;
//    b. one strong pole (E_high at 1.0) must differ from base beyond the noise between two base runs;
//    c. two different genomes (G1, G2 below) must differ from each other beyond the larger of the base noise and the
//       noise between two runs of G1;
//    d. the weights the mixer returns for every probe genome equal the scaling spec's rule computed here
//       (agent/scaling.ts, relative 1e-12), with the spec's version and hash, and the A0 and B hashes, the pinned ones;
//    e. an over-cap genome (O, C, E, A at -1: over the cap, floors well under it) comes back scaled: cap_bound,
//       scale < 1, the cost-weighted total equal to the cap (1e-9), every weight below its unscaled value and none
//       below its floor (the cap shrinks only the part above floors), floor_fallback as the spec gives.
//    G1 is registered as "launch-probe:<pod>", the id and genome mode-probe.ts uses next (the mixer's registration is
//    idempotent). Probe agents left by a crashed earlier probe are deleted first; every probe agent is deleted at the
//    end, and the probe fails if any is still listed.
// Exit 0 when nothing is refused; else 1. Keys are read from files and never printed.

import { readFileSync } from "node:fs";
import { fetchMixerHealth, mixedIdentityProblems, parseMixedIdentity, type MixedIdentity } from "../agent/mixed-identity.ts";
import { scaleWeights, weightDifferences, type ScalingSpec } from "../agent/scaling.ts";
import { adapterEffect, resumedSettingsProblems, type Completion } from "./adapter-probe.ts";

/** within noise: mean |d log-prob| at most this, or at most NOISE_FACTOR x the base-repeat noise */
export const ZERO_MAX_ABS = 0.05;
/** an effect: mean |d log-prob| above EFFECT_MIN_ABS and above NOISE_FACTOR x the relevant noise (adapter-probe.ts) */
export const EFFECT_MIN_ABS = 0.05;
export const NOISE_FACTOR = 3;
export const WEIGHT_REL_TOL = 1e-12;
export const CAP_ABS_TOL = 1e-9;

export const STRONG: Record<string, number> = { E_high: 1.0 };
export const G1: Record<string, number> = { O_high: 0.4, E_high: 0.5, A_low: 0.3 };
export const G2: Record<string, number> = { O_low: 0.4, E_low: 0.5, A_high: 0.3 };
/** four low poles at 1: over the cap, with floors (3.17) well under it, so the floor-protecting scale-down is exercised */
export const OVER_CAP: Record<string, number> = { O_low: 1, C_low: 1, E_low: 1, A_low: 1 };

const PROMPT =
  "<|im_start|>user\nYou are hungry and a berry bush is two tiles away. What do you do? Think briefly, then reply with JSON.<|im_end|>\n<|im_start|>assistant\n<think>\n";

const meanAbsDiff = (a: number[], b: number[]) => {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) s += Math.abs(a[i] - b[i]);
  return s / n;
};

/** a. the zero genome's completion against base: identical text, or within noise */
export function zeroWithinNoise(base1: Completion, base2: Completion, zero: Completion): { ok: boolean; detail: string } {
  const d = meanAbsDiff(zero.logprobs, base1.logprobs), noise = meanAbsDiff(base2.logprobs, base1.logprobs);
  const ok = zero.text === base1.text || d <= Math.max(ZERO_MAX_ABS, NOISE_FACTOR * noise);
  return { ok, detail: `${zero.text === base1.text ? "same text as base" : "text differs from base"}; mean |d log-prob| ${d.toFixed(4)} vs base repeat ${noise.toFixed(4)}` };
}

/** c. two genomes differ: different text while G1's repeat agrees with itself, or log-probs beyond the larger noise */
export function genomesDiffer(base1: Completion, base2: Completion, g1a: Completion, g1b: Completion, g2: Completion): { ok: boolean; detail: string } {
  if (g1a.text === g1b.text && g2.text !== g1a.text) return { ok: true, detail: `text differs (${JSON.stringify(g2.text.slice(0, 40))} vs ${JSON.stringify(g1a.text.slice(0, 40))})` };
  const d = meanAbsDiff(g2.logprobs, g1a.logprobs);
  const noise = Math.max(meanAbsDiff(base2.logprobs, base1.logprobs), meanAbsDiff(g1b.logprobs, g1a.logprobs));
  const ok = d > EFFECT_MIN_ABS && d > NOISE_FACTOR * noise;
  return { ok, detail: `mean |d log-prob| G2 vs G1 ${d.toFixed(4)} vs noise ${noise.toFixed(4)}${ok ? "" : ": the two genomes behave alike"}` };
}

/** d (and e for an over-cap genome). A registration reply against the spec and the pin: problems, empty = fine */
export function registrationProblems(reply: any, coefficients: Record<string, number>, spec: ScalingSpec, pin: MixedIdentity, overCap = false): string[] {
  const out: string[] = [];
  const want = scaleWeights(coefficients, spec);
  out.push(...weightDifferences(reply?.weights ?? {}, want.weights, WEIGHT_REL_TOL).map((d) => `weights: ${d}`));
  const sc = reply?.scaling;
  if (!sc) out.push("the reply has no scaling block");
  else {
    if (sc.version !== pin.scalingVersion || sc.sha256 !== pin.scalingSha256) out.push(`the reply's scaling spec is ${sc.version} (${String(sc.sha256).slice(0, 12)}...), not the pinned one`);
    if (!!sc.cap_bound !== want.cap_bound || Math.abs(Number(sc.scale) - want.scale) > WEIGHT_REL_TOL) out.push(`cap: the reply says bound ${sc.cap_bound}, scale ${sc.scale}; the spec gives bound ${want.cap_bound}, scale ${want.scale}`);
  }
  const id = reply?.identity ?? {};
  if (id.set !== pin.set) out.push(`the reply's pole set is ${JSON.stringify(id.set ?? null)}`);
  if (id.a0_sha256 !== pin.a0Sha256) out.push("the reply's A0 hash is not the pinned one");
  for (const p of Object.keys(coefficients)) if ((id.b_sha256 ?? {})[p] !== pin.poles[p]) out.push(`the reply's ${p} B hash is not the pinned one`);
  if (overCap) {
    if (!want.cap_bound) out.push(`the over-cap genome does not exceed the spec's cap (${want.total_cost} <= ${want.cap}): pick another`);
    if (!sc?.cap_bound || !(Number(sc?.scale) < 1)) out.push(`the over-cap genome came back unscaled (cap_bound ${sc?.cap_bound}, scale ${sc?.scale})`);
    else if (Math.abs(Number(sc.total_cost_applied) - Number(want.cap)) > CAP_ABS_TOL) out.push(`the over-cap genome's cost-weighted total is ${sc.total_cost_applied}, not the cap ${want.cap}`);
    for (const [p, w] of Object.entries(reply?.weights ?? {})) if (!(Number(w) < want.unscaled[p])) out.push(`the over-cap genome's ${p} weight ${w} is not below its unscaled ${want.unscaled[p]}`);
    if (sc && !!sc.floor_fallback !== want.floor_fallback) out.push(`the reply's floor_fallback ${sc.floor_fallback} differs from the spec's ${want.floor_fallback}`);
    const floor = (p: string) => spec.poles[p].floor;
    if (!want.floor_fallback) for (const [p, w] of Object.entries(reply?.weights ?? {})) if (floor(p) != null && Number(w) < Math.min(want.unscaled[p], floor(p)!) - CAP_ABS_TOL) out.push(`the over-cap genome's ${p} weight ${w} fell below its floor ${floor(p)}`);
  }
  return out;
}

/**
 * The run a start would resume and the identity its settings.json recorded; problems when it is not `want`. The same
 * comparison as study-config.ts resume-check (adapter-probe.ts resumedSettingsProblems, field mixedIdentity).
 */
export function resumedIdentityProblems(logDir: string, want: MixedIdentity, newRun: boolean): { note: string; problems: string[] } {
  const r = resumedSettingsProblems(logDir, { mixedIdentity: want }, newRun);
  return { note: r.note, problems: r.problems.map((p) => p.replace(/^run (\S+) \((\S+)\) was started with mixedIdentity (.*); the settings now say (.*)$/, "run $1 ($2) was started with mixed identity $3; the settings now pin $4: resuming it would change the adapters or the scaling mid-run (start a new run, or restore the run's values)")) };
}

/** the launch probe agent's id on a pod: mixed-probe.ts registers it with G1, mode-probe.ts reuses the id and genome */
export const launchProbeId = (pod: string) => `launch-probe:${pod}`;
/** ids of probe agents a launch registers; any left on a mixer (a probe that crashed) is deleted before probing */
export const PROBE_ID_RE = /^(launch-probe:|mixed-probe:|mode-probe-|cut-probe-)/;

export interface ProbeOptions {
  pods: { name: string; llm: string; mixer: string | null }[];
  pin: MixedIdentity;
  llmKey: string;
  mixerKey: string;
  model?: string;
  timeoutMs?: number;
  logDir?: string;
  newRun?: boolean;
  /** the launch's resume-check (study-config.ts) compares the recorded identity instead */
  noResumeCheck?: boolean;
  fetchFn?: typeof fetch;
  /** probe agent id prefix (unique per run of the probe) */
  idPrefix?: string;
}

/** The whole probe; lines to print and the number of failures. */
export async function runMixedProbe(o: ProbeOptions): Promise<{ lines: string[]; failed: number }> {
  const lines: string[] = [];
  let failed = 0;
  const fail = (m: string) => {
    failed++;
    lines.push(`FAIL ${m}`);
  };
  const f = o.fetchFn ?? fetch;
  const timeoutMs = o.timeoutMs ?? 180_000;
  const model = o.model ?? "base";
  const pin = o.pin;
  lines.push(`pinned: set ${pin.set}, ${Object.keys(pin.poles).length} poles, A0 ${pin.a0Sha256.slice(0, 12)}..., scaling ${pin.scalingVersion} (${pin.scalingSha256.slice(0, 12)}...)`);
  if (o.logDir && !o.noResumeCheck) {
    const r = resumedIdentityProblems(o.logDir, pin, !!o.newRun);
    if (r.note) lines.push(r.note);
    for (const p of r.problems) fail(p);
  }
  const call = async (url: string, key: string, method: string, body?: unknown) => {
    const res = await f(url, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.replace(/^https?:\/\/[^/]+/, "")}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  const mixers = o.pods.filter((p) => p.mixer);
  if (!mixers.length) fail("no pod in LLM_PODS has a mixer");
  for (const pod of mixers) {
    const tag = `${pod.name}:`;
    let spec: ScalingSpec | null = null;
    try {
      const c = mixedIdentityProblems(await fetchMixerHealth(pod.mixer!, f, timeoutMs), pin);
      for (const x of c.found) lines.push(`${tag} found ${x}`);
      for (const p of [...c.hard, ...c.soft]) fail(`${tag} ${p}`);
      if (c.hard.length || c.soft.length) continue;
      spec = c.spec;
      lines.push(`${tag} identity matches the pin`);
    } catch (e) {
      fail(`${tag} GET /health: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    if (!spec) {
      fail(`${tag} no scaling spec to check weights with`);
      continue;
    }
    const prefix = `${o.idPrefix ?? `mixed-probe:${Date.now()}`}:${pod.name}`;
    const ids: string[] = [];
    // leftovers of a probe that crashed earlier: deleted first, so no probe agent stays registered on a study pod
    try {
      const rows = ((await call(`${pod.mixer}/agents`, o.mixerKey, "GET"))?.agents ?? []) as { id: string }[];
      for (const r of rows.filter((x) => PROBE_ID_RE.test(x.id))) {
        await call(`${pod.mixer}/agents/${encodeURIComponent(r.id)}`, o.mixerKey, "DELETE");
        lines.push(`${tag} deleted a leftover probe agent ${r.id}`);
      }
    } catch (e) {
      fail(`${tag} GET /agents: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    const register = async (name: string, coefficients: Record<string, number>) => {
      // G1 under the launch probe id, the one mode-probe.ts uses too (the same id and genome: one registration)
      const id = name === "g1" ? launchProbeId(pod.name) : `${prefix}:${name}`;
      ids.push(id);
      return call(`${pod.mixer}/agents`, o.mixerKey, "POST", { id, coefficients, set: pin.set });
    };
    const complete = async (m: string): Promise<Completion> => {
      const j = await call(`${pod.llm}/completions`, o.llmKey, "POST", { model: m, prompt: PROMPT, max_tokens: 16, temperature: 0, logprobs: 1, seed: 0 });
      const ch = j?.choices?.[0] ?? {};
      return { text: String(ch.text ?? ""), logprobs: (ch.logprobs?.token_logprobs ?? []).map(Number) };
    };
    try {
      const zero = await register("zero", {});
      if (zero?.model !== "base") fail(`${tag} the zero genome got model ${JSON.stringify(zero?.model)} from the mixer, not "base" (base adapters configured?)`);
      const regs: [string, Record<string, number>, boolean][] = [["strong", STRONG, false], ["g1", G1, false], ["g2", G2, false], ["overcap", OVER_CAP, true]];
      const models: Record<string, string> = {};
      for (const [name, coefs, over] of regs) {
        const r = await register(name, coefs);
        const ps = registrationProblems(r, coefs, spec, pin, over);
        for (const p of ps) fail(`${tag} ${name} ${JSON.stringify(coefs)}: ${p}`);
        if (!ps.length) lines.push(`${tag} ${name}: weights ${JSON.stringify(r.weights)} = the spec's${r.scaling?.cap_bound ? `; cap bound, scale ${Number(r.scaling.scale).toFixed(4)}` : ""}`);
        if (typeof r?.model !== "string" || !r.model || r.model === "base") fail(`${tag} ${name}: the mixer answered model ${JSON.stringify(r?.model)} for a non-zero genome`);
        models[name] = r?.model;
      }
      const b1 = await complete(model), b2 = await complete(model);
      const z = await complete(zero?.model ?? model);
      const zr = zeroWithinNoise(b1, b2, z);
      (zr.ok ? lines.push.bind(lines) : fail)(`${tag} a. zero genome vs base: ${zr.detail}`);
      const s = await complete(models.strong);
      const sr = adapterEffect(b1, b2, s);
      (sr.ok ? lines.push.bind(lines) : fail)(`${tag} b. strong pole E_high 1.0 vs base: ${sr.detail}`);
      const g1a = await complete(models.g1), g1b = await complete(models.g1), g2 = await complete(models.g2);
      const gr = genomesDiffer(b1, b2, g1a, g1b, g2);
      (gr.ok ? lines.push.bind(lines) : fail)(`${tag} c. G1 vs G2: ${gr.detail}`);
    } catch (e) {
      fail(`${tag} ${String((e as Error)?.message ?? e).slice(0, 300)}`);
    } finally {
      for (const id of ids) await call(`${pod.mixer}/agents/${encodeURIComponent(id)}`, o.mixerKey, "DELETE").catch(() => {});
      const left = (((await call(`${pod.mixer}/agents`, o.mixerKey, "GET").catch(() => null))?.agents ?? []) as { id: string }[]).filter((x) => ids.includes(x.id));
      if (left.length) fail(`${tag} probe agents still registered after the probe: ${left.map((x) => x.id).join(", ")}`);
    }
  }
  lines.push(failed ? `MIXED PROBE FAILED (${failed})` : `MIXED PROBE OK: ${mixers.length} pod${mixers.length > 1 ? "s" : ""} serve the pinned identity; adapters reach the model, the zero genome is base, genomes differ, weights follow the spec and the cap binds`);
  return { lines, failed };
}

async function main() {
  const arg = (k: string, d?: string) => {
    const i = process.argv.indexOf(`--${k}`);
    return i > 0 ? process.argv[i + 1] : d;
  };
  const home = (f: string) => f.replace(/^~(?=\/)/, process.env.HOME ?? "~");
  const trim = (u: string) => u.replace(/\/+$/, "");
  let pods: { name: string; llm: string; mixer: string | null }[] = [];
  try {
    pods = (JSON.parse(arg("pods") || "[]") as any[]).map((p, i) => ({ name: String(p.name ?? `pod${i}`), llm: trim(String(p.llm ?? "")), mixer: p.mixer ? trim(String(p.mixer)) : null }));
  } catch {
    console.log("FAIL --pods is not JSON");
    process.exit(1);
  }
  if (!pods.length && arg("base") && arg("mixer")) pods = [{ name: "default", llm: trim(arg("base")!), mixer: trim(arg("mixer")!) }];
  let pin: MixedIdentity | null;
  try {
    pin = parseMixedIdentity({ MIXER_SET: arg("set"), MIXED_POLES_B_SHA256: arg("poles-b-sha256"), MIXED_A0_SHA256: arg("a0-sha256"), MIXED_SCALING_VERSION: arg("scaling-version"), MIXED_SCALING_SHA256: arg("scaling-sha256") });
  } catch (e) {
    console.log(`FAIL ${(e as Error).message}`);
    process.exit(1);
  }
  if (!pin) {
    console.log("FAIL no pinned identity (MIXED_POLES_B_SHA256 and the other MIXED_* settings in shared.env): the mixed arm does not start unpinned");
    process.exit(1);
  }
  const keyOf = (k: string) => {
    const f = arg(k);
    return f ? readFileSync(home(f), "utf8").trim() : "";
  };
  const { lines, failed } = await runMixedProbe({
    pods, pin, llmKey: keyOf("key-file"), mixerKey: keyOf("mixer-key-file") || keyOf("key-file"), model: arg("model", "base"),
    timeoutMs: Number(arg("timeout-s", "180")) * 1000, logDir: arg("log-dir") ? home(arg("log-dir")!) : undefined, newRun: arg("new-run", "0") === "1",
    noResumeCheck: arg("no-resume-check", "0") === "1",
  });
  for (const l of lines) console.log(l);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1]?.endsWith("mixed-probe.ts")) await main();
