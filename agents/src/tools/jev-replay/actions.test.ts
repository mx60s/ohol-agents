import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecisionsRequest, DecisionsResult } from "../../jev.ts";
import { menu, replay, traceSearchMode, type RecordCall } from "./harness.ts";
import { ReplayWorld, scenes } from "./scene.ts";

const [egg, berry, lesson] = scenes;
function prepare(w: ReplayWorld, showEffects = true) {
  const m = menu(w, "actions", showEffects);
  assert.equal(m.mode, "actions");
  return m;
}
function nearby(r: DecisionsRequest) {
  return (r.state as { currentObservation: { nearby: string[] } }).currentObservation.nearby;
}
function criteria(r: DecisionsRequest, q: string) {
  const question = r.questions[q];
  assert.equal(question.type, "choice");
  return question.criteria;
}
// Unused speculative answers can be missing or differ. Only the requested role
// of a target should ever influence the action.
function response(r: DecisionsRequest, values: Record<string, string>): DecisionsResult {
  return {
    model: "mock",
    latencyMs: 0,
    usage: { costUsd: 0, inputTokens: 0, outputTokens: 0 },
    answers: Object.fromEntries(
      Object.entries(values).map(([q, choice]) => {
        const ids = Object.keys(criteria(r, q));
        const probabilities = Object.fromEntries(ids.map((id) => [id, Number(id === choice)]));
        return [q, { type: "choice", choice, probabilities }];
      }),
    ),
  };
}
function matching(r: DecisionsRequest, q: string, pattern: RegExp) {
  const pair = Object.entries(criteria(r, q)).find(([, name]) => pattern.test(name));
  assert.ok(pair, q + " lacks " + pattern.source);
  return pair[0];
}
test("default decisions contain general verbs and promote repairing a faulty method", () => {
  const w = new ReplayWorld(berry);
  const { request: r } = prepare(w);
  assert.deepEqual(r, prepare(w, false).request);
  const a = criteria(r, "action");
  assert.ok(a.speak && a.move && a.search && a.drop && a.feed && a.give);
  assert.ok(!a.use && !r.questions.useTarget && !r.questions.next);
  assert.doesNotMatch(JSON.stringify(a), /Gooseberry|Clay|\(-?\d+,/);
  const instructions = r.questions.action.instructions!;
  assert.ok(instructions.startsWith("Read previousGoal and the plan together."));
  assert.ok(instructions.includes(
    "The person may be wrong about how to get what they want, so use context to understand what they want and why, and choose the next action accordingly.",
  ));
  assert.match(instructions, /Judge progress by observed results.+fallback/);
  assert.doesNotMatch(instructions, /latest plan|Keep their intended outcome/);
  assert.match(String(r.questions.action.instructions), /look up the relevant recipe before giving up/);
  assert.match(JSON.stringify(r.state), /Clay Deposit/);
  assert.ok(matching(r, "recipe", /^Clay Bowl$/));
});

test("joint intent changes only the instructions, including each independent target question", async () => {
  const worlds = scenes.map((scene) => new ReplayWorld(scene));
  const handsFree = new ReplayWorld(egg);
  const start = prepare(handsFree);
  await handsFree.apply(start.resolve(response(start.request, { action: "drop" })).option);
  const seen = new Set<string>();
  for (const world of [...worlds, handsFree]) {
    for (const previews of [true, false]) {
      const joint = menu(world, "actions", previews).request;
      const previous = menu(world, "plan-first", previews).request;
      assert.match(previous.questions.action.instructions!, /latest plan.+Keep their intended outcome/);
      assert.doesNotMatch(JSON.stringify(joint), /"intentMode"/);
      for (const [key, question] of Object.entries(joint.questions)) {
        const text = question.instructions!;
        assert.match(text, /Read previousGoal and the plan together/);
        if (key !== "action") {
          seen.add(key);
          assert.match(text, /current observation and previous outcomes/);
          assert.doesNotMatch(text, /best advances the plan/);
          if (key === "useTarget" && previews) assert.match(text, /\[use\] effect/);
        }
        previous.questions[key].instructions = text;
      }
      assert.equal(JSON.stringify(joint), JSON.stringify(previous));
    }
  }
  assert.deepEqual(seen, new Set(["destination", "useTarget", "foodSource", "feedTo", "giveTo", "recipe"]));
});

test("both prompts retain the same original-goal assessment and handoff", async () => {
  const assessments: DecisionsRequest[] = [];
  const call: RecordCall = async (phase, request) => {
    if (phase === "decision") return response(request, { action: "return" });
    assessments.push(request);
    return response(request, { status: "uncertain" });
  };
  const current = await replay(lesson, call);
  const previous = await replay(lesson, call, 20, "plan-first");
  assert.notEqual(current.decisions[0].hash, previous.decisions[0].hash);
  assert.equal(assessments.length, 2);
  assert.match(assessments[0].questions.status.instructions!, /previousGoal actually been achieved/);
  assert.deepEqual(assessments[0], assessments[1]);
  assert.deepEqual(current.handoff, previous.handoff);
});

test("the clay pit shows what gathering and putting back do before either decision", async () => {
  const w = new ReplayWorld(egg);
  const start = prepare(w);
  await w.apply(start.resolve(response(start.request, { action: "drop" })).option);

  const gather = prepare(w);
  const before = prepare(w, false).request;
  const id = matching(gather.request, "useTarget", /^Clay Pit \(-320, 472\)$/);
  const line = "Clay Pit (-320, 472) [use]";
  assert.ok(nearby(before).includes(line));
  assert.ok(nearby(gather.request).some((s) => s.startsWith(line + " → ") && /Clay/.test(s.slice(line.length))));
  assert.ok(nearby(gather.request).some((s) => s.includes("[food] [use] → ")));
  for (const s of nearby(gather.request)) assert.equal(s.includes(" → "), s.includes("[use]"));
  for (const key of ["useTarget", "destination", "foodSource"])
    assert.deepEqual(gather.request.questions[key].criteria, before.questions[key].criteria);
  const take = gather.resolve(response(gather.request, { action: "use", useTarget: id }));
  assert.equal((await w.apply(take.option)).holding, "Clay");

  const put = prepare(w);
  const target = "Clay Pit (3/4 left) (-320, 472)";
  assert.ok(!put.request.questions.useTarget);
  const effect = criteria(put.request, "action").use;
  assert.ok(effect.startsWith("Use Clay on " + target + " → "));
  assert.match(effect, /put Clay back/i);
  assert.ok(nearby(put.request).includes(target + " [use] → " + effect.split(" → ")[1]));
  const archived = prepare(w, false).request;
  assert.equal(criteria(archived, "action").use, "Use a nearby object or pick it up.");
  assert.ok(nearby(archived).includes(target + " [use]"));
  const choice = put.resolve(response(put.request, { action: "use" }));
  assert.equal(choice.argument?.label, target);
  assert.equal(choice.option.text, "Use Clay on " + target);
  assert.equal((await w.apply(choice.option)).holding, "nothing");
  assert.doesNotMatch(JSON.stringify(w.log), /→/);
});
test("dropping a berry allows gathering clay, but clay on berry is excluded even though the berry remains visible", async () => {
  const w = new ReplayWorld(berry);
  const first = prepare(w);
  const drop = first.resolve(response(first.request, { action: "drop" }));
  assert.equal(drop.argument, null);
  await w.apply(drop.option);
  const gather = prepare(w);
  const id = matching(gather.request, "useTarget", /^Clay Deposit \(-307, 459\)/);
  const use = gather.resolve(
    response(gather.request, {
      action: "use",
      useTarget: id,
      destination: Object.keys(criteria(gather.request, "destination"))[0],
    }),
  );
  assert.equal(use.argument?.id, id);
  assert.equal(use.option.move.kind, "use");
  assert.equal((await w.apply(use.option)).holding, "Clay");
  const next = prepare(w);
  assert.doesNotMatch(JSON.stringify(criteria(next.request, "useTarget")), /Gooseberry/);
  assert.match(JSON.stringify(next.request.state), /Gooseberry/);
  assert.throws(() => gather.resolve(response(gather.request, { action: "use", useTarget: id })), /Stale/);
});
test("a lone eligible object is bound locally, and a stale tile is rejected", async () => {
  const w = new ReplayWorld({ ...egg, held: "Stone", tiles: [{ name: "Clay", x: egg.x + 1, y: egg.y }] });
  const m = prepare(w);
  assert.ok(criteria(m.request, "action").use);
  assert.ok(!m.request.questions.useTarget);
  const choice = m.resolve(response(m.request, { action: "use" }));
  assert.equal(choice.argument?.p, null);
  assert.match(choice.argument!.label, /^Clay /);
  assert.match((await w.apply(choice.option)).result, /Wet Clay Bowl/);
  const other = new ReplayWorld({ ...egg, held: "Stone", tiles: [{ name: "Clay", x: egg.x + 1, y: egg.y }] });
  const stale = prepare(other);
  other.game.setTile(egg.x + 1, egg.y, 0);
  assert.throws(() => stale.resolve(response(stale.request, { action: "use" })), /stale/);
});
test("a selected verb needs its own valid target, and a different answer cannot substitute", () => {
  const m = prepare(new ReplayWorld(lesson)),
    r = m.request;
  const other = Object.keys(criteria(r, "destination"))[0];
  assert.throws(() => m.resolve(response(r, { action: "use", destination: other })), /Invalid Jev choice/);
  assert.throws(
    () => m.resolve(response(r, { action: "use", useTarget: "not_in_view" })),
    /Invalid Jev choice/,
  );
  const speak = response(r, { action: "speak" });
  speak.answers.useTarget = { type: "refusal" };
  assert.equal(m.resolve(speak).option.move.kind, "talk");
});
test("a free step moves on empty ground without using an object", async () => {
  const w = new ReplayWorld({ ...egg, tiles: [], people: [] });
  const m = prepare(w);
  const a = m.resolve(response(m.request, { action: "move", destination: "north" }));
  assert.equal(a.option.move.kind, "walk");
  const result = await w.apply(a.option);
  assert.equal(w.me.x, egg.x);
  assert.equal(w.me.y, egg.y + 1);
  assert.equal(result.holding, egg.held);
});
test("one call per decision resolves lookup then speech and preserves the separate goal assessment", async () => {
  let count = 0;
  const out = await replay(egg, async (phase, r) => {
    count++;
    if (phase === "assessment") return response(r, { status: "uncertain" });
    if (count === 1) return response(r, { action: "search", recipe: matching(r, "recipe", /^Clay Bowl$/) });
    assert.doesNotMatch(JSON.stringify(criteria(r, "recipe")), /"Clay Bowl"/);
    assert.match(JSON.stringify(r.state), /Wet Clay Bowl/);
    return response(r, { action: "speak" });
  });
  assert.equal(count, 3);
  assert.equal(out.stop, "dialogue");
  assert.equal(out.decisions[0].verb, "search");
  assert.equal(out.decisions[0].argument?.label, "Clay Bowl");
  assert.equal(out.handoff.actionsSinceReturn.length, 1);
  assert.match(out.handoff.pendingAction!, /Speak/);
  assert.ok("goalStatusEstimate" in out.handoff);
  assert.equal(out.handoff.goalStatusEstimate, "uncertain");
});

test("new searches explain how to fill a bowl while archived searches reproduce the empty hint", async () => {
  const call: RecordCall = async (phase, r) => {
    assert.doesNotMatch(JSON.stringify(r), /"searchMode"/);
    if (phase === "assessment") return response(r, { status: "not_achieved" });
    return response(r, { action: "search", recipe: matching(r, "recipe", /^Bowl of Gooseberries$/) });
  };
  const current = await replay(berry, call, 1);
  const archived = await replay(berry, call, 1, "actions", "client");
  assert.equal(current.decisions[0].hash, archived.decisions[0].hash);
  const hint = current.handoff.actionsSinceReturn[0].result;
  assert.match(hint, /Wet Bowl in Wooden Tongs on Firing Adobe Kiln/);
  assert.match(hint, /Add one Gooseberry to the Clay Bowl .*Add 5 more/);
  assert.equal(archived.handoff.actionsSinceReturn[0].result, "MAKING BOWL OF GOOSEBERRIES: no steps found");
});

test("only consistently tagged or wholly untagged search traces can be replayed", () => {
  const agent = { searchMode: "agent" };
  const client = { searchMode: "client" };
  assert.equal(traceSearchMode([{}, {}]), "client");
  assert.equal(traceSearchMode([agent, agent]), "agent");
  assert.equal(traceSearchMode([client]), "client");
  assert.throws(() => traceSearchMode([client, {}]), /Inconsistent/);
  assert.throws(() => traceSearchMode([agent, client]), /Inconsistent/);
  assert.throws(() => traceSearchMode([{ searchMode: "other" }]), /Unknown/);
  assert.throws(() => traceSearchMode([{ searchMode: null }]), /Unknown/);
});

test("plan-only removes the goal from every prompt and derives recipe topics from the plan alone", () => {
  for (const scene of scenes) {
    const world = new ReplayWorld(scene);
    const joint = menu(world).request;
    const only = menu(world, "plan-only").request;
    const expected = menu(new ReplayWorld({ ...scene, goal: "" })).request;
    const state = expected.state as { previousGoal?: string };
    delete state.previousGoal;
    for (const q of Object.values(expected.questions))
      q.instructions = q.instructions!.replace("Read previousGoal and the plan together.", "Read the plan.");
    assert.deepEqual(only, expected);
    assert.equal((joint.state as { previousGoal: string }).previousGoal, scene.goal);
    assert.doesNotMatch(JSON.stringify(only), /previousGoal|intentMode/);
    assert.ok(!JSON.stringify(only).includes(scene.goal));
    if (scene === lesson) {
      assert.ok(Object.values(criteria(joint, "recipe")).includes("Wild Gooseberry Bush"));
      assert.deepEqual(Object.values(criteria(only, "recipe")), [
        "Fruiting Milkweed", "Milkweed Stalk", "Burdock", "Wild Carrot",
      ]);
    }
  }
});

test("plan-only keeps unscored observations and search history, and evaluates the plan at handoff", async () => {
  const scene = { ...lesson, goal: "A separate aim involving a Clay Bowl." };
  let count = 0;
  const call: RecordCall = async (phase, request) => {
    const state = request.state as { plan: string; actionsSinceReturn: { action: string }[] };
    assert.equal(state.plan, scene.plan);
    assert.doesNotMatch(JSON.stringify(request), /previousGoal|previous goal|separate aim|Clay Bowl/);
    if (phase === "assessment") {
      assert.match(request.questions.status.instructions!, /intended result of the whole plan/);
      assert.match(criteria(request, "status").achieved, /plan/);
      return response(request, { status: "uncertain" });
    }
    if (count++ === 0) {
      return response(request, { action: "search", recipe: matching(request, "recipe", /^Burdock$/) });
    }
    assert.equal(state.actionsSinceReturn[0].action, "Look up Burdock");
    assert.ok(!Object.values(criteria(request, "recipe")).includes("Burdock"));
    return response(request, { action: "return" });
  };
  const run = await replay(scene, call, 20, "plan-only");
  assert.equal(count, 2);
  assert.equal(run.stop, "return");
  assert.equal(run.assessment.choice, "uncertain");
  assert.ok("planStatusEstimate" in run.handoff);
  assert.equal(run.handoff.planStatusEstimate, "uncertain");
  assert.ok(!("previousGoal" in run.handoff));
  assert.ok(!("goalStatusEstimate" in run.handoff));
  assert.deepEqual(run.handoff.beforeThinking.selectedMemories, scene.memoriesAtPlanning);
});
