import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecisionsRequest } from "../../jev.ts";
import { context, menu, replay, traceIntentMode, traceUsePreviews, type RecordCall, type Status } from "./harness.ts";
import { ReplayWorld, scenes } from "./scene.ts";

const egg = scenes.find((s) => s.id === "R121-P04")!;
const milkweed = scenes.find((s) => s.id === "R689-P07")!;

// Select by meaning, independent of the shuffled option IDs. No HTTP client.
function script(actions: RegExp[], status: Status = "uncertain") {
  const calls: DecisionsRequest[] = [];
  const call: RecordCall = async (phase, request) => {
    const key = phase === "decision" ? "next" : "status";
    const q = request.questions[key];
    assert.equal(q.type, "choice");
    const choice =
      phase === "assessment"
        ? status
        : Object.keys(q.criteria).find((id) => actions[calls.length]?.test(q.criteria[id]));
    assert.ok(choice, "unexpected choice request or missing action");
    const probabilities = Object.fromEntries(
      Object.keys(q.criteria).map((id) => [id, Number(id === choice)]),
    );
    calls.push(request);
    return {
      model: "mock",
      latencyMs: 0,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      answers: { [key]: { type: "choice", choice, probabilities } },
    };
  };
  return { call, calls };
}

test("repair-plan changes only decision instructions and keeps the same menu order and goal check", async () => {
  const original = script([/^Stop and decide/]);
  const repair = script([/^Stop and decide/]);
  await replay(egg, original.call, 20, "original");
  await replay(egg, repair.call, 20, "repair-plan");
  const expected = structuredClone(original.calls);
  const next = expected[0].questions.next;
  assert.doesNotMatch(next.instructions!, /look up the relevant recipe/);
  const revised = repair.calls[0].questions.next.instructions!;
  assert.match(revised, /reasonable prerequisites\. The person may be wrong/);
  assert.match(revised, /look up the relevant recipe before giving up/);
  assert.match(revised, /"unsure" applies only if no relevant lookup or workable next step remains/);
  next.instructions = revised;
  assert.equal(JSON.stringify(repair.calls), JSON.stringify(expected));
});

test("dialogue stays pending and the actor receives only context and the status estimate", async () => {
  const { call, calls } = script([/^Pause to speak/]);
  const result = await replay(egg, call, 20, "original");
  assert.equal(result.stop, "dialogue");
  assert.equal(result.decisions[0].step, null);
  assert.deepEqual(
    calls.map((r) => Object.keys(r.questions)),
    [["next"], ["status"]],
  );
  assert.deepEqual(result.handoff, {
    ...context(new ReplayWorld(egg)),
    pendingAction: result.decisions[0].selected,
    goalStatusEstimate: "uncertain",
  });
  assert.doesNotMatch(JSON.stringify(result.handoff), /\b(jev|qwen|mock|why|probabilities|confidence)\b/i);
});

test("failed steps reach the next choice and a single final check of the previous goal", async () => {
  const fail = /^Use held Cold Goose Egg on Clay Pit at/;
  const { call, calls } = script([fail, fail], "not_achieved");
  const { stop, handoff } = await replay(egg, call, 20, "original");
  assert.equal(stop, "two_failures");
  assert.equal(calls.length, 3);
  const log = handoff.actionsSinceReturn;
  assert.deepEqual(
    log.map((a) => a.failed),
    [true, true],
  );
  assert.match(log[0].result, /nothing happened/);
  assert.deepEqual((calls[1].state as ReturnType<typeof context>).actionsSinceReturn, [log[0]]);
  assert.deepEqual(calls[2].state, {
    previousGoal: egg.goal,
    plan: egg.plan,
    actionsSinceReturn: log,
    currentObservation: handoff.currentObservation,
  });
  assert.ok("goalStatusEstimate" in handoff);
  assert.equal(handoff.goalStatusEstimate, "not_achieved");
  assert.deepEqual(menu(new ReplayWorld(egg), "original").request, calls[0]);
});

test("a third visit to the same state stops the loop without marking waits as failures", async () => {
  const { call } = script([/^Wait one turn/, /^Wait one turn/]);
  const { stop, handoff } = await replay(egg, call, 20, "original");
  assert.equal(stop, "repeated_state");
  assert.deepEqual(
    handoff.actionsSinceReturn.map((a) => a.failed),
    [false, false],
  );
});

test("the recorded fruiting plant changes after three turns and resets between runs", async () => {
  const w = new ReplayWorld(milkweed);
  const atPlant = (world: ReplayWorld) => world.things.find((t) => t.x === -242 && t.y === 508)?.name;
  for (let i = 0; i < 3; i++) {
    assert.equal(atPlant(w), "Fruiting Milkweed");
    await w.apply(w.legacyOptions().find((o) => o.move.kind === "wait")!);
  }
  assert.equal(atPlant(w), "Milkweed");
  assert.equal(atPlant(new ReplayWorld(milkweed)), "Fruiting Milkweed");
});

test("use preview metadata is independent of recipe search and stays outside the prompt", () => {
  const on = { usePreviews: true }, off = { usePreviews: false };
  assert.equal(traceUsePreviews([{}, {}]), false);
  assert.equal(traceUsePreviews([on, on]), true);
  assert.equal(traceUsePreviews([off, off]), false);
  assert.throws(() => traceUsePreviews([]), /Empty/);
  assert.throws(() => traceUsePreviews([on, off]), /Inconsistent/);
  assert.throws(() => traceUsePreviews([off, {}]), /Inconsistent/);
  assert.throws(() => traceUsePreviews([{ usePreviews: "false" }]), /Unknown/);
  assert.throws(() => traceUsePreviews([{ usePreviews: null }]), /Unknown/);
  const world = new ReplayWorld(milkweed);
  const current = menu(world).request;
  const prior = menu(world, "actions", false).request;
  assert.notDeepEqual(current, prior);
  assert.doesNotMatch(JSON.stringify(current), /"usePreviews"/);
  assert.deepEqual(menu(world, "original", false).request, menu(world, "original").request);
});

test("untagged actions use the original plan-first prompt and new traces must agree throughout", () => {
  const joint = { intentMode: "joint" };
  const old = { intentMode: "plan-first" };
  assert.equal(traceIntentMode([{}, {}]), "plan-first");
  assert.equal(traceIntentMode([old]), "plan-first");
  assert.equal(traceIntentMode([joint, joint]), "joint");
  const only = { intentMode: "plan-only" };
  assert.equal(traceIntentMode([only, only]), "plan-only");
  assert.throws(() => traceIntentMode([only, joint]), /Inconsistent/);
  assert.throws(() => traceIntentMode([]), /Empty/);
  assert.throws(() => traceIntentMode([joint, old]), /Inconsistent/);
  assert.throws(() => traceIntentMode([old, {}]), /Inconsistent/);
  assert.throws(() => traceIntentMode([{ intentMode: null }]), /Unknown/);
  assert.throws(() => traceIntentMode([{ intentMode: "goal-only" }]), /Unknown/);
});
