// RESULT_HINTS: what a mother is told about her baby's food (agent/babycare.ts), and what a fed baby on the ground is told
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { Body } from "../game/body.ts";
import { buildObservation, foodLine } from "./observe.ts";
import { compactFoodLine } from "./compact.ts";
import { babyFoodCapacity, fedSecondsLeft, REFUSE_FOOD_EMOTE } from "./babycare.ts";

const gd = new GameData();
// a turn of 800 ms; the server says a pip drains every 1.6 s here (2 turns)
const clock = { cycleMs: 800, timeScale: 0.33 };
const obsOf = (g: FakeGame, hints: boolean) => buildObservation(g.world, gd, { recipeHints: false, obsTrims: true, resultHints: hints, history: [], pastLifeNotes: [], goal: null, clock });

function motherAndBaby() {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 0.5, held: 0, female: true, motherId: 1 });
  g.start();
  g.world.handle({ type: "HX", heat: { heat: 0.1, foodTime: 1.6, indoorBonus: 0 } });
  const body = new Body(g.conn, g.world, gd);
  body.resultHints = true;
  body.turnMs = clock.cycleMs;
  return { g, body };
}

test("capacity of the young is 4 plus the age in whole years (server computeFoodCapacity)", () => {
  assert.deepEqual([0.2, 0.6, 1.4, 2.9].map(babyFoodCapacity), [4, 5, 5, 7]);
});

test("pick_up_baby says whether the baby nursed, how long it stays fed set down, and the cost; the babies line follows", async () => {
  const { g, body } = motherAndBaby();
  // nothing known yet: the line is as before
  assert.match(obsOf(g, true), /^Your babies: #2 on the ground at \(1, 0\) \(it cries "F" when hungry\)\.$/m);
  assert.match(obsOf(g, false), /^Your babies: #2 on the ground at \(1, 0\)\.$/m);
  // no refusal shown: it nursed. Capacity lrint(0.5) + 4; (cap - 2) pips at 2 turns each
  const cap = babyFoodCapacity(g.world.currentAge(g.world.players.get(2)!));
  const r = await body.pickUpBaby(2);
  assert.equal(r, `picked up baby #2: it was hungry and fed, and is full now. On the ground it stays full for about ${(cap - 2) * 2} turns. The pick-up cost you 1 food.`);
  assert.match(obsOf(g, true), /^Your babies: #2 in your arms \(its food doesn't drain while you hold it\)\.$/m);
  assert.match(obsOf(g, false), /^Your babies: #2 in your arms\.$/m, "without RESULT_HINTS the line is unchanged");
  assert.match(await body.drop(), /holding baby/);
  assert.match(obsOf(g, true), new RegExp(`^Your babies: #2 on the ground at \\(-?\\d+, -?\\d+\\) \\(full for about ${(cap - 2) * 2} turns more; it cries "F" when hungry\\)\\.$`, "m"));
  // picked up again while fed: the server shows the refusal on the baby
  const again = body.pickUpBaby(2);
  setTimeout(() => g.world.handle({ type: "PE", emotes: [{ id: 2, emot: REFUSE_FOOD_EMOTE, ttl: 5 }] }), 50);
  assert.match(await again, /^picked up baby #2: it is full and will not feed right now\. On the ground it stays full for about \d+ turns\. The pick-up cost you 1 food\.$/);
  await body.drop();
  obsOf(g, true);
  // long enough on the ground: hungry
  g.world.babyCare.get(2)!.downAt = g.world.now() - 60_000;
  assert.ok(fedSecondsLeft(g.world, 2)! < 0);
  assert.match(obsOf(g, true), /^Your babies: #2 on the ground at \(-?\d+, -?\d+\) \(hungry now: pick it up to feed it\)\.$/m);
});

test("without RESULT_HINTS the pick-up result is the plain one", async () => {
  const { g, body } = motherAndBaby();
  body.resultHints = false;
  assert.equal(await body.pickUpBaby(2), "picked up baby #2");
  assert.equal(g.world.babyCare.size, 0);
});

test("a fed baby on the ground reads that it is fine there for a while; a held or hungry one doesn't", () => {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 0.5, held: 0, female: true });
  g.food = 4;
  g.start();
  g.world.handle({ type: "HX", heat: { heat: 0.1, foodTime: 1.6, indoorBonus: 0 } });
  const line = foodLine(g.world, clock, undefined, true, true);
  assert.match(line, / On the ground you are fine for about 4 turns\.$/);
  assert.equal(compactFoodLine(line.replace(/\/\d+/, "/4"), true), "Food: 4 of 4 (full). On the ground you are fine for about 4 turns.");
  assert.doesNotMatch(foodLine(g.world, clock, undefined, true, false), /On the ground you are fine/);
  g.world.food = 2;
  assert.doesNotMatch(foodLine(g.world, clock, undefined, true, true), /On the ground you are fine/);
});
