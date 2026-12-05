// The harness's port of the scaling rule (scaling.ts) against vectors written by the one implementation
// (~/ohol-traits/serving/lora_mix/scaling.py: python -m lora_mix.scaling vectors --spec adapters/scaling.json), and the
// pinned identity's parsing and check against a mixer's /health (mixed-identity.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseScalingSpec, scaleWeights, sha256Text, weightDifferences } from "./scaling.ts";
import { mixedIdentityProblems, parseMixedIdentity } from "./mixed-identity.ts";
import { poleCoefficients } from "../traits.ts";
import { startFakeMixer } from "../tools/fake-mixer.ts";
import { fetchMixerHealth, mixedServedProblem } from "./mixed-identity.ts";
import { HEX, PIN_ENV, POLES, SPEC_TEXT } from "./mixed-fixture.ts";

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const VECTORS = JSON.parse(readFileSync(path.join(fx, "scaling-vectors.json"), "utf8"));

test("the port gives the Python implementation's results exactly, on the repository's spec", () => {
  const spec = parseScalingSpec(SPEC_TEXT);
  assert.equal(spec.sha256, VECTORS.sha256, "the fixture is the file the vectors were written from");
  assert.ok(VECTORS.cases.length >= 10);
  for (const c of VECTORS.cases) {
    const coefs = poleCoefficients(Object.keys(c.genome), Object.values(c.genome) as number[]);
    const r = scaleWeights(coefs, spec);
    assert.deepEqual(weightDifferences(r.weights, c.result.weights, 1e-15), [], JSON.stringify(c.genome));
    assert.equal(r.cap_bound, c.result.cap_bound, JSON.stringify(c.genome));
    assert.ok(Math.abs(r.scale - c.result.scale) <= 1e-15 && Math.abs(r.total_cost - c.result.total_cost) <= 1e-12);
    assert.deepEqual(r.clipped, c.result.clipped);
    assert.equal(r.floor_fallback, c.result.floor_fallback);
    assert.ok(Math.abs(r.floor_scale - c.result.floor_scale) <= 1e-12);
  }
});

test("the rule (v2): sign picks the pole, piecewise linear through the floor, the cap shrinks only the part above floors, zero is empty", () => {
  const spec = parseScalingSpec(SPEC_TEXT);
  const eLow = spec.poles.E_low;
  assert.ok(Math.abs(scaleWeights(poleCoefficients(["E"], [-0.5]), spec).weights.E_low - (eLow.floor! + ((eLow.multiplier - eLow.floor!) * 0.2) / 0.7)) < 1e-12);
  assert.ok(Math.abs(scaleWeights({ C_low: 0.05 }, spec).weights.C_low - (spec.poles.C_low.floor! * 0.05) / 0.3) < 1e-12, "linear below the floor point");
  // all five high poles at 1: their floors alone cost 0.66 x 1.47 + 1.1 + 0.66 + 0.66 + 0.9 x 1.32 = 4.58 > 4.5: the fallback
  assert.equal(scaleWeights({ O_high: 1, C_high: 1, E_high: 1, A_high: 1, N_high: 1 }, spec).floor_fallback, true);
  const all = scaleWeights({ O_low: 1, C_low: 1, E_low: 1, A_low: 1 }, spec);
  assert.equal(all.cap_bound, true);
  assert.equal(all.floor_fallback, false);
  assert.ok(Math.abs(all.total_cost_applied - spec.total_cap!) < 1e-12);
  for (const [p, w] of Object.entries(all.weights)) assert.ok(w >= spec.poles[p].floor! - 1e-12, `${p} kept its floor`);
  assert.deepEqual(scaleWeights({}, spec).weights, {});
  const tight = parseScalingSpec(JSON.stringify({ ...JSON.parse(SPEC_TEXT), total_cap: 2 }));
  const fb = scaleWeights({ C_high: 0.3, C_low: 0, N_low: 0.3, A_low: 0.3 }, tight);
  assert.equal(fb.floor_fallback, true, "the floors alone exceed the cap");
  assert.ok(Math.abs(fb.total_cost_applied - 2) < 1e-12);
  assert.throws(() => scaleWeights({ X_high: 1 }, spec), /not in scaling spec/);
  assert.throws(() => parseScalingSpec(JSON.stringify({ format: "x" })), /format/);
});

test("the rule (v1, still accepted): power law and clip", () => {
  const v1 = parseScalingSpec(JSON.stringify({ format: "ohol-scaling/1", version: "t", total_cap: null, poles: { E_high: { multiplier: 2.2, exponent: 1, clip: 1.3, cost: 1 }, C_high: { multiplier: 3, exponent: 0.5, clip: null, cost: 1 } } }));
  assert.deepEqual(scaleWeights({ E_high: 1 }, v1).weights, { E_high: 1.3 });
  assert.ok(Math.abs(scaleWeights({ C_high: 0.25 }, v1).weights.C_high - 1.5) < 1e-12);
});

test("the pinned identity: parsed from the settings; all ten poles, both poles per trait, hex hashes; empty = none", () => {
  const pin = parseMixedIdentity(PIN_ENV)!;
  assert.equal(pin.set, "raw");
  assert.equal(Object.keys(pin.poles).length, 10);
  assert.equal(parseMixedIdentity({}), null);
  assert.throws(() => parseMixedIdentity({ ...PIN_ENV, MIXED_POLES_B_SHA256: "E_high:" + HEX("1") }), /trait E needs both poles/);
  assert.throws(() => parseMixedIdentity({ ...PIN_ENV, MIXED_POLES_B_SHA256: "E_high:xyz" }), /not <trait>_high\|low:<64 hex>/);
  assert.throws(() => parseMixedIdentity({ ...PIN_ENV, MIXED_A0_SHA256: "" }), /MIXED_A0_SHA256/);
  assert.throws(() => parseMixedIdentity({ ...PIN_ENV, MIXED_SCALING_SHA256: "x" }), /MIXED_SCALING_SHA256/);
});

test("a mixer's /health against the pin: every field that must match, hard vs not-ready problems, what was found", async () => {
  const pin = parseMixedIdentity(PIN_ENV)!;
  const m = await startFakeMixer({ scalingText: SPEC_TEXT, pin: { set: "raw", poles: POLES, a0Sha256: HEX("a") } });
  try {
    const ok = mixedIdentityProblems(await fetchMixerHealth(m.url), pin);
    assert.deepEqual([ok.hard, ok.soft], [[], []]);
    assert.ok(ok.spec && ok.found.some((l) => /worker pid 4242 alive, 448 layers attached, dual stream off/.test(l)));
    assert.equal(await mixedServedProblem([{ name: "p1", mixer: m.url }], pin), null);
    const cases: [Record<string, any>, RegExp, "hard" | "soft"][] = [
      [{ base_adapters: { concise: 1 }, identity: { base_adapters: { concise: 1 } } }, /base adapters must be none/, "hard"],
      [{ mode: "stock", identity: { mode: "stock" } }, /not "dense"/, "hard"],
      [{ identity: { set: "cleaned" } }, /pole set "cleaned", not the pinned raw/, "hard"],
      [{ identity: { poles: Object.keys(POLES).slice(1) } }, /poles .* not the pinned/, "hard"],
      [{ identity: { expected: { a0_sha256: HEX("b"), b_sha256: POLES } } }, /manifest on the pod has A0/, "hard"],
      [{ identity: { expected: { a0_sha256: HEX("a"), b_sha256: { ...POLES, O_low: HEX("f") } } } }, /manifest on the pod has O_low B/, "hard"],
      [{ identity: { worker: { ok: true, alive: true, dual_stream: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES } } } }, /DUAL_STREAM is on/, "hard"],
      [{ identity: { worker: { ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: { ...POLES, E_high: HEX("e") } } } } }, /worker loaded E_high B/, "hard"],
      [{ identity: { worker: { ok: false, state: "the process that wrote it (pid 1) is gone", verified: {} } } }, /worker status is not ok: the process/, "soft"],
      [{ identity: { signature: "s1", current_signature: "s2" } }, /changed after the server started/, "hard"],
      [{ scaling: { version: "other", sha256: sha256Text(SPEC_TEXT), text: SPEC_TEXT } }, /scaling spec version "other"/, "hard"],
      [{ scaling: { version: PIN_ENV.MIXED_SCALING_VERSION, sha256: PIN_ENV.MIXED_SCALING_SHA256, text: SPEC_TEXT + " " } }, /scaling spec sha256 .*text/, "hard"],
      [{ scaling: null }, /no scaling spec/, "hard"],
      [{ identity: { scaling: { version: "old", sha256: HEX("0") } } }, /dense config was made with scaling spec old/, "hard"],
      [{ canary: { ok: false, state: "adapter has no effect" }, ok: false }, /canary is not passing \(adapter has no effect\)/, "soft"],
      [{ vllm: "down" }, /vLLM is down/, "soft"],
      [{ identity: { worker: { ...{ ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES }, serve_iter: "1", flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false } }, flags: { test_knobs: true } } } }, /LORA_MIX_TEST_KNOBS=1/, "hard"],
      [{ identity: { worker: { ...{ ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES }, serve_iter: "1", flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false } }, flags: { debug_dump: true } } } }, /debug dump on/, "hard"],
      [{ identity: { worker: { ...{ ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES }, serve_iter: "1", flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false } }, flags: { also_stock: true } } } }, /stock LoRA path too/, "hard"],
      [{ identity: { worker: { ...{ ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES }, serve_iter: "1", flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false } }, flags: { dual_stream: true } } } }, /DUAL_STREAM is on/, "hard"],
      [{ identity: { worker: { ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES } } } }, /reports no switches/, "soft"],
      [{ identity: { audit: null } }, /no isolation audit on the pod/, "soft"],
      [{ identity: { worker: { ...{ ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES }, serve_iter: "1", flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false } }, flags: { batch_invariant: true } } } }, /VLLM_BATCH_INVARIANT on/, "soft"],
      [{ identity: { worker: { ...{ ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES }, serve_iter: "1", flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false } }, invalid_requests: 2, last_invalid: { error: "x" } } } }, /2 request\(s\) .* WITHOUT their adapter/, "hard"],
      [{ identity: { audit: { ok: false, iter: "1", attempt: 1, attempts: 3, final: false, summary: { token_mismatch: 1, logprob_mismatch: 1 } } } }, /attempt 1 of 3.*another attempt is running/, "soft"],
      [{ identity: { audit: { ok: false, iter: "1", attempt: 3, attempts: 3, final: true, failed_to_run: true, error: "exited 2" } } }, /isolation audit failed to run \(attempt 3 of 3\): exited 2/, "hard"],
      [{ identity: { audit: { ok: false, iter: "1", summary: { token_mismatch: 3, logprob_mismatch: 5 } } } }, /isolation audit failed: 3 token and 5 log-prob/, "hard"],
      [{ identity: { audit: { ok: true, iter: "1", signature: "other" } } }, /audit was made on other pole files/, "hard"],
      [{ identity: { audit: { ok: true, iter: "1", signature: "s1" }, worker: { ...{ ok: true, alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES }, serve_iter: "1", flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false } }, serve_iter: "2" } } }, /audit is for serve iteration 1, the running vLLM is iteration 2/, "soft"],
    ];
    for (const [patch, re, kind] of cases) {
      m.setHealth(patch);
      const c = mixedIdentityProblems(await fetchMixerHealth(m.url), pin);
      assert.ok(c[kind].some((p) => re.test(p)), `${JSON.stringify(patch).slice(0, 80)}: ${JSON.stringify(c)}`);
      assert.match((await mixedServedProblem([{ name: "p1", mixer: m.url }], pin))!, /^p1: /);
    }
    assert.match((await mixedServedProblem([{ name: "p1", mixer: null }], pin))!, /no pod with a mixer/);
  } finally {
    await m.close();
  }
});

test("without MIXED_ISOLATION_AUDIT a pod without an audit is fine; the pin records the setting", async () => {
  const pin = parseMixedIdentity({ ...PIN_ENV, MIXED_ISOLATION_AUDIT: "0" })!;
  assert.equal(pin.isolationAudit, false);
  const m = await startFakeMixer({ scalingText: SPEC_TEXT, pin: { set: "raw", poles: POLES, a0Sha256: HEX("a") } });
  try {
    m.setHealth({ identity: { audit: null } });
    const c = mixedIdentityProblems(await fetchMixerHealth(m.url), pin);
    assert.deepEqual([c.hard, c.soft], [[], []]);
    assert.equal(parseMixedIdentity(PIN_ENV)!.isolationAudit, true);
  } finally {
    await m.close();
  }
});

test("v3: walking a genome across the point where the floors alone reach the cap moves no weight by more than 0.02 per 0.001 step", () => {
  const spec = parseScalingSpec(SPEC_TEXT);
  let prev: Record<string, number> | null = null, worst = 0, crossed = false;
  for (let i = 0; i <= 170; i++) {
    const a = 0.15 + 0.001 * i;
    const r = scaleWeights(poleCoefficients(["O", "C", "E", "A", "N"], [0.5, 0.3, 0.3, a, 0.3]), spec);
    crossed ||= r.floor_fallback;
    if (prev) for (const [p, w] of Object.entries(r.weights)) worst = Math.max(worst, Math.abs(w - prev[p]));
    prev = r.weights;
  }
  assert.ok(crossed);
  assert.ok(worst < 0.02, String(worst));
});

test("an honest /health: ok false (503) with reasons is not ready, and its reasons are shown; the mixer client reads the 503 body", async () => {
  const { MixerClient } = await import("./router.ts");
  const pin = parseMixedIdentity(PIN_ENV)!;
  const m = await startFakeMixer({ scalingText: SPEC_TEXT, pin: { set: "raw", poles: POLES, a0Sha256: HEX("a") } });
  try {
    m.setHealth({ ok: false, reasons: ["switch on in the worker: test_knobs"], identity: { worker: { ok: false, state: "LORA_MIX_TEST_KNOBS=1 (clients can send internal weight fields) in the worker", alive: true, verified: { a0_sha256: HEX("a"), b_sha256: POLES }, serve_iter: "1", flags: { test_knobs: true } } } });
    const h = await new MixerClient(m.url, "", 5000).health();
    assert.equal(h.ok, false, "the 503 body, not an exception");
    const c = mixedIdentityProblems(h, pin);
    assert.ok(c.hard.some((x) => /LORA_MIX_TEST_KNOBS=1/.test(x)), "test knobs: refused");
    assert.ok(c.soft.some((x) => /\/health is not ok.*test_knobs/.test(x)) || c.soft.some((x) => /worker status is not ok/.test(x)));
    assert.ok(c.found.some((x) => /mixer reasons: switch on in the worker: test_knobs/.test(x)));
    // no worker block at all: never ok
    m.setHealth({ ok: true, identity: { worker: null } });
    const c2 = mixedIdentityProblems(await fetchMixerHealth(m.url), pin);
    assert.ok(c2.soft.some((x) => /no worker status/.test(x)));
  } finally {
    await m.close();
  }
});

test("a pod whose vLLM will not start: the reason is a problem (not ready while it retries, refused once parked)", async () => {
  const pin = parseMixedIdentity(PIN_ENV)!;
  const m = await startFakeMixer({ scalingText: SPEC_TEXT, pin: { set: "raw", poles: POLES, a0Sha256: HEX("a") } });
  try {
    const start = { ok: false, failed_starts: 2, same_error: 2, parked: false, last_error: ["ValueError: raw/E_low: a canonical pole needs lora_alpha = r; adapter_config.json has r 64, lora_alpha 128"] };
    m.setHealth({ vllm: "down", ok: false, identity: { start } });
    let c = mixedIdentityProblems(await fetchMixerHealth(m.url), pin);
    assert.ok(c.soft.some((x) => /vLLM failed to start \(2 in a row\): .*lora_alpha 128/.test(x)));
    m.setHealth({ vllm: "down", ok: false, identity: { start: { ...start, failed_starts: 3, parked: true } } });
    c = mixedIdentityProblems(await fetchMixerHealth(m.url), pin);
    assert.ok(c.hard.some((x) => /vLLM will not start on this pod \(3 failed starts .*\): .*lora_alpha 128/.test(x)));
    assert.match((await mixedServedProblem([{ name: "p1", mixer: m.url }], pin))!, /will not start.*lora_alpha 128/, "the alert text carries the reason");
  } finally {
    await m.close();
  }
});
