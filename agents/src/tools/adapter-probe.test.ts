// The control adapter's launch probe (tools/adapter-probe.ts, agent/served-adapter.ts): what counts as the pinned build
// being served, a manifest that agrees, a run that may resume, a change of output and a free-text reply. The probe
// against a fake pod through launch-checks.sh is in thinkcut-alarm.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { adapterEffect, freeTextProblem, manifestProblems, parseServedDir, resumedRunProblems, servedAdapter } from "./adapter-probe.ts";
import { servedIdentityProblem } from "../agent/served-adapter.ts";

const sha = "ab".repeat(32);
const pin = { bSha256: sha, scale: 2.2 };
const o = { name: "concise", source: "concise/entry_a", base: "base", pin };
const base = { id: "base", root: "/root/qwen3-32b-fp8" };
const at = (root: string, parent?: string) => [base, { id: "concise", root, ...(parent ? { parent } : {}) }];

test("served: the name is listed, on the base model, from the directory bake_adapter.py wrote for the entry, with exactly the pinned B hash and scale", () => {
  assert.deepEqual(parseServedDir(`/root/agents/served/entry_a_x2.2_${sha}`, "concise/entry_a"), { scale: 2.2, bSha256: sha });
  assert.equal(parseServedDir(`/x/entry_an_x2.2_${sha}`, "concise/entry_a"), null, "another entry whose name starts the same");
  assert.equal(parseServedDir(`/x/entry_a_x2.2_${sha.slice(0, 12)}`, "concise/entry_a"), null, "the whole hash is in the name");
  assert.deepEqual(servedAdapter(at(`/root/agents/served/entry_a_x2.2_${sha}`, "base"), o), { served: { scale: 2.2, bSha256: sha }, problems: [] });
  assert.deepEqual(servedAdapter(at(`/root/agents/served/entry_a_x2.2_${sha}/`), o).problems, [], "no parent reported, trailing slash");
  assert.match(servedAdapter([base], o).problems[0], /does not list concise/);
  assert.match(servedAdapter(at("/workspace/adapters/concise/entry_a"), o).problems[0], /not from a directory bake_adapter.py wrote for CONTROL_ADAPTER_SOURCE concise\/entry_a/, "the unscaled published directory");
  assert.match(servedAdapter(at(`/x/entry_b_x2.2_${sha}`), o).problems[0], /not from a directory bake_adapter.py wrote/, "another entry");
  assert.match(servedAdapter(at(`/x/entry_a_x2.2_${sha}`, "other"), o).problems[0], /served on other/);
  assert.match(servedAdapter(at(`/x/entry_a_x2.2_${"cd".repeat(32)}`), o).problems[0], /built from B cdcdcdcdcdcd\.\.\., not the pinned CONTROL_ADAPTER_EXPECT_B_SHA256 abababababab/);
  assert.match(servedAdapter(at(`/x/entry_a_x3_${sha}`), o).problems[0], /built at scale 3, not the pinned CONTROL_ADAPTER_EXPECT_SCALE 2.2/);
});

test("manifest: must agree with the pins; only status final, a candidate with the allow setting, never superseded", () => {
  const man = (e: Record<string, unknown>) => ({ adapters: { "concise/entry_a": { B_sha256: sha, calibration_multiplier: 2.2, status: "final", ...e } } });
  assert.deepEqual(manifestProblems(man({}), "concise/entry_a", pin, false), { status: "final", problems: [] });
  assert.match(manifestProblems(man({ status: "candidate" }), "concise/entry_a", pin, false).problems[0], /status "candidate".*CONTROL_ADAPTER_ALLOW_CANDIDATE=1 allows/);
  assert.deepEqual(manifestProblems(man({ status: "candidate" }), "concise/entry_a", pin, true).problems, []);
  assert.match(manifestProblems(man({ status: "superseded" }), "concise/entry_a", pin, true).problems[0], /status "superseded"/);
  assert.match(manifestProblems(man({ status: undefined }), "concise/entry_a", pin, true).problems[0], /status null/);
  assert.match(manifestProblems(man({ B_sha256: "cd".repeat(32) }), "concise/entry_a", pin, false).problems[0], /has B cdcdcdcdcdcd\.\.\., not the pinned/);
  assert.match(manifestProblems(man({ calibration_multiplier: 3 }), "concise/entry_a", pin, false).problems[0], /calibration_multiplier 3, not the pinned CONTROL_ADAPTER_EXPECT_SCALE 2.2/);
  assert.match(manifestProblems(man({}), "concise/entry_b", pin, false).problems[0], /not in the manifest/);
});

test("resuming a run: refused when its settings.json recorded another control adapter (or none); nothing to compare for a new or halted run", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "resume-"));
  const want = { name: "concise", source: "concise/entry_a", ...pin };
  try {
    assert.equal(resumedRunProblems(dir, want, false).problems.length, 0, "no current run");
    mkdirSync(path.join(dir, "research"), { recursive: true });
    writeFileSync(path.join(dir, "research", "current-run.json"), JSON.stringify({ runId: "study-control-r1-x", halted: false }));
    assert.match(resumedRunProblems(dir, want, false).note, /no settings.json yet/);
    const write = (d: string, ca: unknown) => {
      mkdirSync(path.join(dir, d), { recursive: true });
      writeFileSync(path.join(dir, d, "settings.json"), JSON.stringify({ effective: { config: { controlAdapter: ca } } }));
    };
    write("study-control-r1-x-20261205", want);
    assert.deepEqual(resumedRunProblems(dir, want, false).problems, []);
    write("study-control-r1-x-20261206", { ...want, scale: 1.5 });
    assert.match(resumedRunProblems(dir, want, false).problems[0], /was started with control adapter .*"scale":1.5.*the settings now pin/);
    write("study-control-r1-x-20261206", null);
    assert.match(resumedRunProblems(dir, want, false).problems[0], /started with control adapter null/);
    assert.deepEqual(resumedRunProblems(dir, want, true).problems, [], "NEW_RUN=1");
    writeFileSync(path.join(dir, "research", "current-run.json"), JSON.stringify({ runId: "study-control-r1-x", halted: true }));
    assert.deepEqual(resumedRunProblems(dir, want, false).problems, [], "a halted run is not resumed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("effect: other text passes only when the two base runs agree; else the log-probs decide, beyond the base repeat's noise", () => {
  const b = { text: "Okay", logprobs: [-0.1, -0.2, -0.3] };
  assert.equal(adapterEffect(b, b, { text: "Go", logprobs: [-0.1] }).ok, true);
  assert.equal(adapterEffect(b, { text: "Okay then", logprobs: [-0.1, -0.2, -0.3] }, { text: "Go", logprobs: [-0.1, -0.2, -0.3] }).ok, false, "base itself varies in text: no proof");
  assert.equal(adapterEffect(b, { text: "Okay then", logprobs: [-0.1, -0.2, -0.3] }, { text: "Go", logprobs: [-0.5, -0.6, -0.7] }).ok, true, "log-probs moved");
  assert.equal(adapterEffect(b, b, b).ok, false, "identical to base: an alias of the base model");
  assert.equal(adapterEffect(b, b, { text: "Okay", logprobs: [-0.2, -0.3, -0.4] }).ok, true, "0.1 apart, base repeat exact");
  assert.equal(adapterEffect(b, { text: "Okay", logprobs: [-0.15, -0.25, -0.35] }, { text: "Okay", logprobs: [-0.2, -0.3, -0.4] }).ok, false, "within 3x the base noise");
  assert.equal(adapterEffect(b, b, { text: "Okay", logprobs: [-0.12, -0.22, -0.32] }).ok, false, "below 0.05");
});

test("free text: a reply that opens with { fails (after any thinking block); empty fails; text passes", () => {
  assert.equal(freeTextProblem("You gathered berries and fed Ana."), null);
  assert.match(freeTextProblem('\n{"thought": "x"}')!, /begins with "\{"/);
  assert.match(freeTextProblem('<think>hm</think>\n\n{"line": "x"}')!, /begins with "\{"/);
  assert.match(freeTextProblem("")!, /no text/);
  assert.match(freeTextProblem("<think>x</think>  ")!, /no text/);
  assert.match(freeTextProblem(null)!, /no text/);
  assert.match(freeTextProblem("<think>planning</think>\nYou ate.", { finishReason: "stop" })!, /reasoning/);
  assert.match(freeTextProblem("You ate.", { finishReason: "stop", reasoningText: "planning" })!, /reasoning/);
  assert.match(freeTextProblem("You ate.", { finishReason: "length" })!, /cut short/);
  assert.equal(freeTextProblem("<think> </think>\nYou ate.", { finishReason: "stop" }), null);
});

test("the run's identity check before resuming: every pod must still serve the pinned build", async () => {
  const fixed = { name: "concise", source: "concise/entry_a", ...pin };
  const pod = (root: string, status = 200) => (async () => new Response(JSON.stringify({ data: at(root) }), { status })) as unknown as typeof fetch;
  assert.equal(await servedIdentityProblem(["http://p/v1"], "k", fixed, "base", pod(`/r/entry_a_x2.2_${sha}`)), null);
  assert.match((await servedIdentityProblem(["http://p/v1"], "k", fixed, "base", pod(`/r/entry_a_x3_${sha}`)))!, /scale 3, not the pinned/);
  assert.match((await servedIdentityProblem(["http://p/v1"], "k", fixed, "base", pod(`/r/entry_a_x2.2_${sha}`, 502)))!, /HTTP 502: the served adapter can't be confirmed/);
  const down = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
  assert.match((await servedIdentityProblem(["http://p/v1"], "k", fixed, "base", down))!, /can't be confirmed/);
});
