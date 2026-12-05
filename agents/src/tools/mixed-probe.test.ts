// The mixed arm's launch probe (mixed-probe.ts) against the fake mixer (dense contract) and a fake vLLM: identity
// refusals, the behavioural checks and their thresholds, the weights against the spec, the over-cap genome, and the
// run a start would resume.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { G1, OVER_CAP, POLES, genomesDiffer, launchProbeId, registrationProblems, resumedIdentityProblems, runMixedProbe } from "./mixed-probe.ts";
import { startFakeMixer } from "./fake-mixer.ts";
import { parseScalingSpec, scaleWeights } from "../agent/scaling.ts";
import { FAKE_PIN, HEX, PIN, SPEC_TEXT } from "../agent/mixed-fixture.ts";

/** completions: base text for "base" (and for every model when inert), else a text and log-probs of the model's own */
async function fakeVllm() {
  let inert = false;
  const models: string[] = [];
  const s = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const m = String(JSON.parse(b || "{}").model);
      models.push(m);
      if (m === "base" || inert) return res.end(JSON.stringify({ choices: [{ text: "Okay, the user", logprobs: { tokens: ["Okay", ",", " the"], token_logprobs: [-0.1, -0.3, -0.2] } }] }));
      const h = createHash("sha256").update(m).digest();
      res.end(JSON.stringify({ choices: [{ text: `Okay, berries ${h.toString("hex").slice(0, 6)}`, logprobs: { tokens: ["Okay", ",", ` b${h[0]}`], token_logprobs: [-0.1, -(h[1] / 64), -(h[2] / 64)] } }] }));
    });
  });
  s.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`, models, setInert: (x: boolean) => (inert = x), close: () => (s.closeAllConnections(), s.close()) };
}

async function rig() {
  const mixer = await startFakeMixer({ scalingText: SPEC_TEXT, pin: FAKE_PIN, key: "mk" });
  const vllm = await fakeVllm();
  const run = (over: Record<string, unknown> = {}) =>
    runMixedProbe({ pods: [{ name: "p1", llm: vllm.base, mixer: mixer.url }], pin: PIN, llmKey: "k", mixerKey: "mk", idPrefix: "t", timeoutMs: 5000, ...over });
  return { mixer, vllm, run, close: async () => (await mixer.close(), vllm.close()) };
}

test("a pod that serves the pinned identity passes: found lines printed, every behavioural check, probe agents deleted", async () => {
  const r = await rig();
  try {
    const out = await r.run();
    assert.equal(out.failed, 0, out.lines.join("\n"));
    const text = out.lines.join("\n");
    assert.match(text, /p1: found base adapters \{\}/);
    assert.match(text, /p1: identity matches the pin/);
    assert.match(text, /a\. zero genome: model "base"/);
    for (const p of POLES) assert.match(text, new RegExp(`b\\. ${p} at 1\\.0 vs base: text differs from base.*; first differing token #\\d+ of \\d+, mean \\|d log-prob\\| \\d`));
    assert.ok(r.mixer.calls.some((c) => c.method === "POST" && JSON.stringify(c.body?.coefficients) === '{"E_high":0.01}'), "the tiny genome went through the mixer");
    assert.match(text, /c\. G1 vs G2: text differs/);
    assert.match(text, /overcap: weights .* = the spec's; cap bound, scale 0\.\d+/);
    assert.match(text, /MIXED PROBE OK/);
    assert.equal(r.mixer.registry.size, 0, "every probe agent deleted");
    assert.ok(r.vllm.models.some((m) => /^agent-t_p1_pole-E_high-/.test(m)), "requests by the agents' model names (the real path)");
  } finally {
    await r.close();
  }
});

test("refused: a base adapter, a failing canary, dual stream, another scaling spec; adapters that don't reach the model", async () => {
  const r = await rig();
  try {
    for (const [patch, re] of [
      [{ base_adapters: { concise: 1 }, identity: { base_adapters: { concise: 1 } } }, /base adapters must be none/],
      [{ canary: { ok: false, state: "adapter has no effect" }, ok: false }, /canary is not passing/],
      [{ identity: { worker: { ok: false, state: "VLLM_LORA_ENABLE_DUAL_STREAM is on in the worker", dual_stream: true, verified: {} } } }, /DUAL_STREAM is on/],
      [{ scaling: { version: "provisional-0", sha256: HEX("c"), text: "{}" } }, /scaling spec version "provisional-0"/],
    ] as [Record<string, unknown>, RegExp][]) {
      r.mixer.setHealth(patch);
      const out = await r.run();
      assert.ok(out.failed > 0 && out.lines.some((l) => re.test(l)), `${JSON.stringify(patch)}:\n${out.lines.join("\n")}`);
      assert.match(out.lines.at(-1)!, /MIXED PROBE FAILED/);
      assert.ok(!r.vllm.models.length, "no behavioural probe on a pod whose identity is off");
    }
    r.mixer.setHealth({});
    r.vllm.setInert(true);
    const inert = await r.run();
    assert.equal(inert.lines.filter((l) => /FAIL p1: b\. \w+ at 1\.0 vs base: .*behaves like the base model/.test(l)).length, 10, inert.lines.join("\n"));
    assert.ok(inert.lines.some((l) => /FAIL p1: c\. G1 vs G2: .*behave alike/.test(l)), inert.lines.join("\n"));
  } finally {
    await r.close();
  }
});

test("the checks' thresholds: genomes apart beyond 3x the larger noise and 0.05", () => {
  const c = (text: string, lp: number[]) => ({ text, logprobs: lp });
  const b1 = c("a", [-1, -1]), b2 = c("a", [-1.01, -1]);
  assert.equal(genomesDiffer(b1, b2, c("x", [-2, -2]), c("x", [-2, -2]), c("y", [-2, -2])).ok, true, "texts differ, G1 repeat agrees");
  assert.equal(genomesDiffer(b1, b2, c("x", [-2, -2]), c("z", [-2.2, -2]), c("y", [-2.2, -2])).ok, false, "0.1 < 3 x G1 noise 0.1");
  assert.equal(genomesDiffer(b1, b2, c("x", [-2, -2]), c("x", [-2.01, -2]), c("x", [-2.5, -2])).ok, true, "0.25 > 0.05 and > 3 x 0.005");
});

test("registration replies: weights off the spec, another spec, wrong hashes, an over-cap genome not scaled", () => {
  const spec = parseScalingSpec(SPEC_TEXT);
  const good = (coefs: Record<string, number>) => {
    const w = scaleWeights(coefs, spec);
    return {
      weights: w.weights, scaling: { version: PIN.scalingVersion, sha256: PIN.scalingSha256, cap_bound: w.cap_bound, scale: w.scale, floor_fallback: w.floor_fallback, total_cost_applied: w.total_cost_applied },
      identity: { set: "raw", a0_sha256: PIN.a0Sha256, b_sha256: Object.fromEntries(Object.keys(coefs).map((p) => [p, PIN.poles[p]])) },
    };
  };
  assert.deepEqual(registrationProblems(good(G1), G1, spec, PIN), []);
  assert.deepEqual(registrationProblems(good(OVER_CAP), OVER_CAP, spec, PIN, true), []);
  const off = good(G1);
  off.weights = { ...off.weights, E_high: off.weights.E_high * 1.01 };
  assert.match(registrationProblems(off, G1, spec, PIN).join(), /weights: E_high: mixer .* vs spec/);
  assert.match(registrationProblems({ ...good(G1), scaling: { ...good(G1).scaling, sha256: HEX("d") } }, G1, spec, PIN).join(), /not the pinned one/);
  assert.match(registrationProblems({ ...good(G1), identity: { ...good(G1).identity, a0_sha256: HEX("b") } }, G1, spec, PIN).join(), /A0 hash/);
  const unscaled = Object.fromEntries(Object.keys(OVER_CAP).map((p) => [p, spec.poles[p].multiplier]));
  const notCapped = { ...good(OVER_CAP), weights: unscaled, scaling: { ...good(OVER_CAP).scaling, cap_bound: false, scale: 1 } };
  const ps = registrationProblems(notCapped, OVER_CAP, spec, PIN, true).join("\n");
  assert.match(ps, /came back unscaled/);
  assert.match(ps, /not below its unscaled/);
});

test("the run a start would resume: refused when it recorded another identity, or none", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedresume-"));
  try {
    assert.deepEqual(resumedIdentityProblems(dir, PIN, false).problems, []);
    mkdirSync(path.join(dir, "research"), { recursive: true });
    writeFileSync(path.join(dir, "research", "current-run.json"), JSON.stringify({ runId: "study-mixed" }));
    mkdirSync(path.join(dir, "study-mixed-1"));
    const settings = (mixedIdentity: unknown) => writeFileSync(path.join(dir, "study-mixed-1", "settings.json"), JSON.stringify({ effective: { config: { mixedIdentity } } }));
    settings(PIN);
    assert.deepEqual(resumedIdentityProblems(dir, PIN, false).problems, []);
    settings({ ...PIN, scalingVersion: "provisional-0" });
    assert.match(resumedIdentityProblems(dir, PIN, false).problems[0], /was started with mixed identity .*provisional-0.*change the adapters or the scaling mid-run/);
    settings(null);
    assert.match(resumedIdentityProblems(dir, PIN, false).problems[0], /was started with mixed identity null/);
    assert.deepEqual(resumedIdentityProblems(dir, PIN, true).problems, [], "NEW_RUN=1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("probe agents: a crashed earlier probe's leftovers are deleted first; G1 is registered as the launch probe id mode-probe reuses; nothing is left after", async () => {
  const r = await rig();
  try {
    const call = (id: string, coefficients: Record<string, number>) =>
      fetch(`${r.mixer.url}/agents`, { method: "POST", headers: { authorization: "Bearer mk", "content-type": "application/json" }, body: JSON.stringify({ id, coefficients, set: "raw" }) });
    await call("mode-probe-123", { O_high: 0.5 });
    await call("launch-probe:p1", { E_high: 0.2 });
    await call("run1:10", { E_high: 0.2 });
    const out = await r.run();
    assert.equal(out.failed, 0, out.lines.join("\n"));
    assert.ok(out.lines.some((l) => /deleted a leftover probe agent mode-probe-123/.test(l)));
    assert.ok(out.lines.some((l) => /deleted a leftover probe agent launch-probe:p1/.test(l)), "a leftover with another genome would 409 the G1 registration");
    assert.ok(r.mixer.calls.some((c) => c.method === "POST" && c.body?.id === launchProbeId("p1") && JSON.stringify(c.body.coefficients) === JSON.stringify(Object.fromEntries(Object.entries(G1).sort()))) || r.mixer.calls.some((c) => c.method === "POST" && c.body?.id === launchProbeId("p1")));
    assert.deepEqual([...r.mixer.registry.keys()], ["run1:10"], "a life's registration is left alone; every probe agent is gone");
  } finally {
    await r.close();
  }
});

test("movement: the first differing token and the log-prob change against the noise", async () => {
  const { movement } = await import("./mixed-probe.ts");
  const c = (tokens: string[], lp: number[]) => ({ text: tokens.join(""), tokens, logprobs: lp });
  assert.match(movement(c(["a", "b", "c"], [-1, -1, -1]), c(["a", "b", "c"], [-1, -1, -1]), c(["a", "b", "x"], [-1, -1, -2])), /first differing token #2 of 3, mean \|d log-prob\| 0\.3333 \(base noise 0\.0000\)/);
  assert.match(movement(c(["a"], [-1]), c(["a"], [-1]), c(["a"], [-1])), /first differing token none/);
  assert.match(movement({ text: "a", logprobs: [-1] }, { text: "a", logprobs: [-1] }, { text: "b", logprobs: [-2] }), /unknown \(no tokens returned\)/);
});
