// OBS_COMPACT=1 (compact.ts): the edits on a page rendered through the live harness (Agent.observation) with
// PERSON_NAMES on, and the study arms' page unchanged with the switch off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { render, gd, type FixtureState } from "../tools/retrofit-fixtures.ts";
import { compactObservation } from "./compact.ts";

const id = (n: string) => gd.idByName(n)!;
const NAMES = { personNames: true, obsCompact: false };
const COMPACT = { personNames: true, obsCompact: true };

/** a mother of 20 holding her newborn, her own mother, a namesake sister, a stranger; repeats in her history */
function state(over: Partial<FixtureState> = {}): FixtureState {
  return {
    name: "compact",
    self: { id: 1, x: 0, y: 0, age: 20.24, female: true, name: ["MARA", "STONE"], flower: "pink milkweed", ancestors: [5], eveId: 5, food: 6, capacity: 20, heat: 0.07, foodTime: 4, yumBonus: 2, yumMultiplier: 2, craving: id("Gooseberry"), held: -10 },
    people: [
      { id: 5, x: 3, y: 1, age: 40, female: true, name: ["LYRA", "STONE"], flower: "red rose", ancestors: [], eveId: 5 },
      { id: 10, x: 0, y: 0, age: 0.4, female: false, flower: "purple iris", ancestors: [1, 5], eveId: 5 },
      { id: 12, x: -3, y: 2, age: 22, female: true, name: ["LIRA II", "STONE"], flower: "white lily", ancestors: [5], eveId: 5 },
      { id: 20, x: 5, y: 5, age: 30, female: false, name: ["ASH", "OAK"], flower: "blue daisy", ancestors: [], eveId: 20 },
    ],
    leaders: [[1, 5]],
    heard: [{ ago: 5, id: 5, text: "MARA COME HERE" }],
    history: [
      { ago: 7, action: { type: "give", person: 12 }, result: () => "not holding anything to give" },
      { ago: 6, action: { type: "give", person: 12 }, result: () => "not holding anything to give" },
      { ago: 5, action: { type: "give", person: 12 }, result: () => "not holding anything to give" },
      { ago: 4, action: { type: "give", person: 12 }, result: () => "not holding anything to give" },
      { ago: 3, action: { type: "go", x: 1, y: 1 }, result: () => "arrived" },
      { ago: 1, action: { type: "give", person: 12 }, result: () => "not holding anything to give" },
      { ago: 0, action: { type: "pick_up_baby", person: 10 }, result: (_r, b) => `picked up ${b(10)}` },
    ],
    thoughts: [{ ago: 4, text: "Feed the baby." }, { ago: 3, text: "Feed the baby." }, { ago: 2, text: "Feed the baby." }, { ago: 1, text: "Find water." }],
    goal: { ago: 189, text: "Keep my babies fed." },
    alerts: (r) => [`${r(5)} said your name`, `${r(20)} said your name`],
    things: [[1, 2, id("Milkweed")], [-2, -1, id("Stone")]],
    ...over,
  };
}

test("OBS_COMPACT: consecutive identical actions and thoughts collapse with a count; the last time is kept for thoughts", () => {
  const o = render(state(), COMPACT).observation;
  assert.match(o, /^- 7 to 4 turns ago: give "LIRA II STONE" -> not holding anything to give \(×4\)$/m);
  assert.match(o, /^- 1 turn ago: give "LIRA II STONE" -> not holding anything to give$/m, "not consecutive: its own line");
  assert.match(o, /^- 2 turns ago: "Feed the baby\." \(×3\)$/m);
  assert.match(o, /^- 1 turn ago: "Find water\."$/m);
  assert.doesNotMatch(o, /^- [67] turns ago: give/m);
  const lines = ["== YOUR LAST ACTIONS ==", "- 2 turns ago: wait 1 turn -> waited 1 turn", "- 1 turn ago: wait 1 turn -> waited 1 turn", "- just now: wait 1 turn -> waited 1 turn"];
  assert.equal(compactObservation(lines.join("\n"), { turnsPerYear: 25 }), "== YOUR LAST ACTIONS ==\n- 2 turns ago to just now: wait 1 turn -> waited 1 turn (×3)");
});

test("OBS_COMPACT: the Holding and Food lines move to the very end, above the reply instruction", () => {
  const o = render(state(), COMPACT).observation;
  const lines = o.split("\n");
  assert.match(lines.at(-2)!, /^Holding: a baby boy, 0\.4, with a purple iris \(no first name, STONE family\)\. Wearing: nothing\.$/);
  assert.match(lines.at(-1)!, /^Food: 6\/20, hungry\. Drains /);
  assert.equal(lines.at(-3), "");
  assert.equal(lines.filter((l) => /^(Holding|Food): /.test(l)).length, 2, "moved, not repeated");
  const you = o.slice(0, o.indexOf("== PEOPLE"));
  assert.doesNotMatch(you, /^(Holding|Food): /m);
});

test("OBS_COMPACT=0 (the study arms): the page is as before", () => {
  const o = render(state(), NAMES).observation;
  assert.match(o, /^Heat 0\.07 \(0\.5 ideal; too cold\)\.$/m);
  assert.match(o, /^Age 20\.2 of at most 60\./m);
  assert.match(o, /^Food: 6\/20, hungry\. Drains/m);
  assert.match(o, /^Craving: Gooseberry/m);
  assert.match(o, /^- 7 turns ago: give "LIRA II STONE" -> not holding anything to give$/m);
  assert.match(o, /^- LYRA STONE said your name$/m);
  assert.match(o, /^== JUST HAPPENED ==$/m);
});
