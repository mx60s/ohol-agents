// The control adapter's launch probe (tools/adapter-probe.ts): what counts as served from the configured manifest entry,
// as changing the output, and as a free-text reply. The probe against a fake pod through launch-checks.sh is in
// thinkcut-alarm.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { adapterEffect, freeTextProblem, manifestEntry, parseServedDir, servedAdapter } from "./adapter-probe.ts";

const sha = "ab".repeat(32);
const o = { name: "concise", source: "concise/entry_a", base: "base" };
const base = { id: "base", root: "/root/qwen3-32b-fp8" };
const at = (root: string, parent?: string) => [base, { id: "concise", root, ...(parent ? { parent } : {}) }];

test("served: the name is listed, on the base model, from the directory bake_adapter.py names after the entry, scale and B hash", () => {
  assert.deepEqual(parseServedDir(`/root/agents/served/entry_a_x2.2_${sha}`, "concise/entry_a"), { scale: 2.2, bSha256: sha });
  assert.equal(parseServedDir(`/x/entry_an_x2.2_${sha}`, "concise/entry_a"), null, "another entry whose name starts the same");
  assert.equal(parseServedDir(`/x/entry_a_x2.2_${sha.slice(0, 12)}`, "concise/entry_a"), null, "the whole hash is in the name");
  assert.deepEqual(servedAdapter(at(`/root/agents/served/entry_a_x2.2_${sha}`, "base"), o), { served: { scale: 2.2, bSha256: sha }, problems: [] });
  assert.deepEqual(servedAdapter(at(`/root/agents/served/entry_a_x1.5_${sha}/`), o).problems, [], "no parent reported, trailing slash");
  assert.match(servedAdapter([base], o).problems[0], /does not list concise/);
  assert.match(servedAdapter(at("/workspace/adapters/concise/entry_a"), o).problems[0], /not from a directory bake_adapter.py wrote for CONTROL_ADAPTER_SOURCE concise\/entry_a/, "the unscaled published directory");
  assert.match(servedAdapter(at(`/x/entry_b_x2.2_${sha}`), o).problems[0], /not from a directory bake_adapter.py wrote/, "another entry");
  assert.match(servedAdapter(at(`/x/entry_a_x2.2_${sha}`, "other"), o).problems[0], /served on other/);
  // against the manifest entry, when the launch machine has the manifest
  const want = { bSha256: sha, scale: 2.2 };
  assert.deepEqual(servedAdapter(at(`/x/entry_a_x2.2_${sha}`), { ...o, want }).problems, []);
  assert.match(servedAdapter(at(`/x/entry_a_x2.2_${"cd".repeat(32)}`), { ...o, want }).problems[0], /built from B cdcdcdcdcdcd\.\.\., but the manifest's concise\/entry_a has B abababababab/);
  assert.match(servedAdapter(at(`/x/entry_a_x3_${sha}`), { ...o, want }).problems[0], /scale 3, but the manifest's concise\/entry_a has calibration_multiplier 2.2/);
});

test("manifest entry: hash and multiplier; a missing, superseded or incomplete entry is refused; no manifest = nothing to compare", () => {
  const man = { adapters: { "concise/entry_a": { B_sha256: sha, calibration_multiplier: 2.2, status: "candidate" } } };
  assert.deepEqual(manifestEntry(man, "concise/entry_a"), { bSha256: sha, scale: 2.2 });
  assert.equal(manifestEntry(null, "concise/entry_a"), null);
  assert.throws(() => manifestEntry(man, "concise/entry_b"), /not in the manifest/);
  assert.throws(() => manifestEntry({ adapters: { "concise/entry_a": { ...man.adapters["concise/entry_a"], status: "superseded" } } }, "concise/entry_a"), /marked superseded/);
  assert.throws(() => manifestEntry({ adapters: { "concise/entry_a": { B_sha256: sha } } }, "concise/entry_a"), /no B_sha256 or calibration_multiplier/);
});

test("effect: other text passes; the same text passes only when log-probs move clearly beyond the base repeat's noise", () => {
  const b = { text: "Okay", logprobs: [-0.1, -0.2, -0.3] };
  assert.equal(adapterEffect(b, b, { text: "Go", logprobs: [-0.1] }).ok, true);
  assert.equal(adapterEffect(b, b, b).ok, false, "identical to base: an alias of the base model");
  assert.equal(adapterEffect(b, b, { text: "Okay", logprobs: [-0.2, -0.3, -0.4] }).ok, true, "0.1 apart, base repeat exact");
  assert.equal(adapterEffect(b, { text: "Okay", logprobs: [-0.15, -0.25, -0.35] }, { text: "Okay", logprobs: [-0.2, -0.3, -0.4] }).ok, false, "within 3x the base noise");
  assert.equal(adapterEffect(b, b, { text: "Okay", logprobs: [-0.12, -0.22, -0.32] }).ok, false, "below 0.05");
});

test("free text: a reply that opens with { fails (the adapter would break json-false calls); empty fails; text passes", () => {
  assert.equal(freeTextProblem("I gathered berries."), null);
  assert.match(freeTextProblem('\n{"thought": "x"}')!, /begins with "\{"/);
  assert.match(freeTextProblem("")!, /no text/);
  assert.match(freeTextProblem(null)!, /no text/);
});
