// The replay's text transformers checked against the harness: recordedToV2 on a current-layout view built by observe.ts
// gives exactly observe.ts's own v2 view of the same state; the trims, sections and hints behave as the live switches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../../game/gameData.ts";
import { FakeGame } from "../../game/fakeGame.ts";
import { buildObservation } from "../../agent/observe.ts";
import { trimObservation } from "../../agent/trims.ts";
import { dropSection, hasNearbyCarriedChild, joinUser, keepActions, recordedToV2, splitUser, withGoal, withHint, withLifeStage, withResultHints, withoutNursedCries, StampMemory, QUESTION } from "./variants.ts";

const gd = new GameData();

test("near-held replay sampling reads current and old people lists, excluding past events", () => {
  const child = "- #7 ROSE (baby girl, 1) at (1, 0)";
  assert.equal(hasNearbyCarriedChild(`== PEOPLE ==\n${child}, 1 away, carried by #14 LILY`), true);
  assert.equal(hasNearbyCarriedChild(`== PEOPLE NEAR YOU ==\n${child}, carried by #14 LILY`), true);
  assert.equal(hasNearbyCarriedChild(`== PEOPLE NEAR YOU ==\n${child}\n\n== SEEN RECENTLY ==\n- 2 turns ago: #7 was carried by #14`), false);
});

function scene(age: number) {
  const g = new FakeGame(gd, 1, 5, () => 0);
  g.addPlayer({ id: 1, x: 0, y: 0, age, held: 0, female: true });
  g.addPlayer({ id: 2, x: 2, y: 1, age: 30, held: 0, female: false });
  g.setTile(1, 0, gd.idByName("Wild Gooseberry Bush")!);
  g.start();
  for (const p of g.world.players.values()) p.ageRate = 0;
  g.world.self!.age = age;
  return g;
}

test("recordedToV2 on observe.ts's current view equals observe.ts's v2 view, for several states", () => {
  const cyc = 2400;
  const clock = { cycleMs: cyc, timeScale: 1 };
  for (const [age, nHist, goalAgo, noteAgo] of [[20, 12, 8, 100], [33.4, 28, 2, 40], [16, 5, 1, 3], [45, 30, 50, 300]] as const) {
    const g = scene(age);
    const now = 5_000_000;
    const lifeTurn0 = now - age * 25 * cyc;
    const history = Array.from({ length: nHist }, (_, i) => ({ t: now - (nHist - i) * cyc, action: `go (${i}, 0)`, result: "arrived", n: i + 1 }));
    const o = { recipeHints: true, history, pastLifeNotes: [], goal: "find berries", goalSetAt: now - goalAgo * cyc, kept: [{ t: now - noteAgo * cyc, text: "the pond is east" }], recentThoughts: [{ t: now - 2 * cyc, text: "berries first" }], clock, now };
    const cur = buildObservation(g.world, gd, o);
    const v2 = buildObservation(g.world, gd, { ...o, layout: "v2", lifeTurn0 });
    assert.equal(recordedToV2(cur), v2, `age ${age}, ${nHist} actions`);
  }
});

test("stamps stay the same along a stream though the log's relative stamps jitter by a turn", () => {
  const s = new StampMemory();
  s.view();
  assert.equal(s.get("go (1, 0) -> arrived", 100, true), 100);
  assert.equal(s.get("wait 1 turn -> waited 1 turn", 101, true), 101);
  assert.equal(s.get("go (1, 0) -> arrived", 101, true), 101, "the same text again in one view is another event, never earlier");
  s.view();
  assert.equal(s.get("go (1, 0) -> arrived", 101, true), 100, "next view: the jittered stamp comes back as it was written");
  assert.equal(s.get("wait 1 turn -> waited 1 turn", 102, true), 101);
  assert.equal(s.get("go (1, 0) -> arrived", 102, true), 101);
  assert.equal(s.get("go (1, 0) -> arrived", 140, true), 140, "a later repeat of the same text is a new event");
});

test("the user message's parts, sections, action window, hint line", () => {
  const body = "== YOU ==\n#1 A (woman, 20), an Eve.\nAge 20.0 of at most 60.\n\n== YOU COULD (with what you hold) ==\n- x\n\n== YOUR LAST ACTIONS ==\n(You see your last 30 actions and last 10 thoughts.)\nYour recent thoughts:\n- 1 turn ago: \"think\"\n- 3 turns ago: go (1, 0) -> arrived\n- 2 turns ago: go (2, 0) -> arrived\n- 1 turn ago: go (3, 0) -> arrived";
  const u = joinUser(body, "When you have finished something");
  assert.deepEqual(splitUser(u), { body, hint: "When you have finished something" });
  assert.deepEqual(splitUser(joinUser(body, null)), { body, hint: null });
  assert.doesNotMatch(dropSection(body, /^== YOU COULD/), /YOU COULD/);
  const k = keepActions(body, 2);
  assert.doesNotMatch(k, /go \(1, 0\)/);
  assert.match(k, /go \(2, 0\)[\s\S]*go \(3, 0\)/);
  assert.match(k, /- 1 turn ago: "think"/, "thoughts stay");
  assert.ok(withHint(u, "It may be time").endsWith(`\n\nIt may be time\n\n${QUESTION}`));
  assert.equal(trimObservation("x"), "x");
});

test("life stage, inserted goal, result hints and quiet cries on recorded text", () => {
  const child = joinUser("== YOU ==\n#9 L (girl, 6), generation 2.\nYour current goal (set 3 turns ago): be picked up\nAge 6.2 of at most 60.\n\n== YOUR LAST ACTIONS ==\nYour recent thoughts:\n- 1 turn ago: \"mother\"\n- 1 turn ago: wait 1 turn -> waited 1 turn\n\n== THINGS YOU CHOSE TO REMEMBER ==\n1. (300 turns ago) I need to be picked up", null);
  const ls = withLifeStage(child, true, false);
  assert.doesNotMatch(ls, /Your current goal|"mother"/);
  assert.match(ls, /== JUST HAPPENED ==\n- Today, you are no longer a baby/);
  assert.match(ls, /I need to be picked up/);
  assert.doesNotMatch(withLifeStage(child, true, true), /THINGS YOU CHOSE TO REMEMBER/);
  const g = withGoal(child, "find my own food");
  assert.match(g, /Your current goal \(just set\): find my own food/);
  assert.match(g, /- just now: think -> you thought for 6 turns; goal set: "find my own food"/);
  // the pilot's scene from the grandmother's and the mother's side
  const gran = joinUser("== YOU ==\n#5 AURORA MAPLE (woman, 40), generation 1.\nAge 40.6 of at most 60.\n\n== PEOPLE ==\n- #14 LILY II MAPLE (woman, 18, blue rose) [your child] at (1, 0), 1 away, holding baby #40 SERAPHINA MAPLE\n- #40 SERAPHINA MAPLE (baby girl, 1, pink lily) at (1, 0), 1 away, carried by #14 LILY II MAPLE\n\n== HEARD ==\n- 1 turn ago, #40 SERAPHINA MAPLE (baby girl, 1): \"F\"\n\n== YOUR LAST ACTIONS ==\n- 1 turn ago: pick_up_baby #40 -> tried to pick up #40 SERAPHINA MAPLE: nothing happened (#40 SERAPHINA MAPLE is being carried by #14 LILY II MAPLE)", null);
  assert.match(withResultHints(gran), /a carried baby can't be taken; #14 LILY II MAPLE would have to put the baby down first/);
  assert.doesNotMatch(withoutNursedCries(gran), /"F"/, "the nursed baby's cry is not heard");
  const mother = joinUser("== YOU ==\n#14 LILY II MAPLE (woman, 18), generation 2.\nAge 18.3 of at most 60.\nHolding: baby #40 SERAPHINA MAPLE (baby girl, 1). Wearing: nothing.\n\n== PEOPLE ==\n- #5 AURORA MAPLE (woman, 40, red rose) [your mother] at (1, 0), 1 away\n\n== YOUR LAST ACTIONS ==\n- 2 turns ago: feed #40 -> used held item on #40 SERAPHINA MAPLE: nothing happened (your arms are full: you're carrying baby #40 SERAPHINA MAPLE; put the baby down first)\n- 1 turn ago: pick_up_baby #5 -> tried to pick up #5 AURORA MAPLE: your arms are full (carrying baby #40 SERAPHINA MAPLE); put them down first\n\n== JUST HAPPENED ==\n- your baby #40 says \"F\" (hungry; holding it nurses it)", null);
  const h = withResultHints(mother);
  assert.match(h, /holding a baby is what nurses it/);
  assert.match(h, /#5 AURORA MAPLE is 40, and only someone under 5 can be carried\. A baby can't be handed over/);
  assert.match(h, /your baby #40 says "F" in your arms \(you are nursing it: holding it is all it needs\)/);
  assert.doesNotMatch(withoutNursedCries(mother), /says "F"/);
});
