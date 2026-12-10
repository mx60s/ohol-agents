// OBS_COMPACT=1 (compact.ts): the edits on a page rendered through the live harness (Agent.observation) with
// PERSON_NAMES on, and the study arms' page unchanged with the switch off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { render, gd, PILOT_CLOCK, type FixtureState } from "../tools/retrofit-fixtures.ts";
import { collapseHistory, compactContext, compactObservation, foodWord, goalYears, heatWord, personAge, plantStageNames } from "./compact.ts";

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
  assert.match(lines.at(-2)!, /^Holding: a baby boy, newborn, with a purple iris \(no first name, STONE family\)\. Wearing: nothing\.$/);
  assert.match(lines.at(-1)!, /^Food: 6 of 20 \(hungry\)\.$/);
  assert.equal(lines.at(-3), "");
  assert.equal(lines.filter((l) => /^(Holding|Food): /.test(l)).length, 2, "moved, not repeated");
  const you = o.slice(0, o.indexOf("== PEOPLE"));
  assert.doesNotMatch(you, /^(Holding|Food): /m);
});

test("OBS_COMPACT: words for heat, age, food and the goal's age; newborns, whole years, flowers in hair; no plant timers, craving or yum", () => {
  const o = render(state({ things: [[1, 2, id("Milkweed")], [-2, -1, id("Stone")]] }), COMPACT).observation;
  assert.match(o, /^Heat: very cold\.$/m);
  assert.match(o, /^Age 20\. At \(0, 0\), grassland\.$/m);
  assert.match(o, /^Your current goal \(set 8 years ago, when you were 12\): Keep my babies fed\.$/m);
  assert.match(o, /- LYRA STONE \(woman, 40, red rose in hair\) \[your mother\]/);
  assert.match(o, /- a baby boy, newborn, with a purple iris \(no first name, STONE family\)/);
  assert.doesNotMatch(o, /Craving|Bonus food|Yum chain|Drains|of at most 60|0\.5 ideal|becomes /);
  // the drain sentence and the numbers' old form are gone, the counts stay
  assert.match(o, /^Food: 6 of 20 \(hungry\)\.$/m);
  // the plant timer as the page without the switch shows it
  const timers = ["== THINGS NEAR YOU ==", "- Milkweed x2: (1, 2) (3, 4) (nearest becomes Flowering Milkweed in less than 1 turn)", "- Fruiting Milkweed: (5, 5) (becomes Milkweed within 8 turns)", "- Unripe Wheat: (7, 7) (becomes Ripe Wheat in about 45 turns)", "- Fire: (6, 6) (becomes Hot Coals in about 20 turns)", "- Hot Coals: (6, 7) (becomes Ashes in about 45 turns)", "- Fresh Grave: (8, 8) (becomes Grave in about 45 turns)", "- Burning Tinder: (9, 9) (gone in 3 turns)"];
  assert.equal(compactObservation(timers.join("\n"), compactContext(PILOT_CLOCK, gd)), "== THINGS NEAR YOU ==\n- Milkweed x2: (1, 2) (3, 4)\n- Fruiting Milkweed: (5, 5)\n- Unripe Wheat: (7, 7)\n" + timers.slice(4).join("\n"));
  const stages = plantStageNames(gd);
  for (const n of ["Milkweed", "Flowering Milkweed", "Fruiting Milkweed", "Wheat Sprouts", "Unripe Wheat"]) assert.ok(stages.has(n), n);
  for (const n of ["Fire", "Hot Coals", "Large Fast Fire", "Fresh Grave", "Bear Cave", "Rabbit Hole", "Firing Adobe Oven", "Burning Tinder"]) assert.ok(!stages.has(n), n);
  assert.deepEqual([0.07, 0.2, 0.35, 0.65, 0.66, 0.81].map((h) => heatWord(h)), ["very cold", "cold", "comfortable", "comfortable", "hot", "very hot"]);
  // the page's own label (from the unrounded heat) decides the side: 0.3499 shows "0.35" but is "too cold"
  assert.equal(heatWord(0.35, "too cold"), "cold");
  assert.equal(heatWord(0.65, "too hot"), "hot");
  assert.equal(heatWord(0.35, "ok"), "comfortable");
  assert.deepEqual([[20, 20], [15, 20], [14, 20], [8, 20], [3, 20]].map(([f, c]) => foodWord(f, c, false)), ["full", "fine", "getting hungry", "hungry", "starving: eat now"]);
  assert.equal(foodWord(2, 10, true), "starving: say F so a woman picks you up");
  assert.deepEqual([0.4, 0.99, 1, 2.9, 30].map(personAge), ["newborn", "newborn", "1", "2", "30"]);
  assert.equal(goalYears(10, 20.5, 25), "(set this year)");
  assert.equal(goalYears(30, 20.5, 25), "(set last year, when you were 19)");
  // floor(age - elapsed): 16.0 - 26/25 = 14.96 -> 14, two whole years before "Age 16."
  assert.equal(goalYears(26, 16.0, 25), "(set 2 years ago, when you were 14)");
  assert.equal(goalYears(189, 20.2, 25), "(set 8 years ago, when you were 12)");
  assert.equal(goalYears(20, 16.9, 25), "(set this year)");
  for (let turns = 0; turns < 400; turns += 7) for (const age of [3.0, 9.4, 16.0, 20.2, 33.9]) {
    const m = /when you were (\d+)/.exec(goalYears(turns, age, 25));
    const then = Math.max(0, Math.floor(age - turns / 25 + 1e-9));
    if (m) assert.equal(Number(m[1]), then, `${turns} ${age}`);
    else assert.equal(then, Math.floor(age), `${turns} ${age}`);
  }
});

test("OBS_COMPACT: no \"said your name\" when HEARD RECENTLY shows the words; kept when it does not", () => {
  const o = render(state(), COMPACT).observation;
  assert.match(o, /^- 5 turns ago, LYRA STONE \(woman, 40\): "MARA COME HERE"$/m);
  assert.doesNotMatch(o, /LYRA STONE said your name/);
  assert.match(o, /^- a man, 30, with a blue daisy said your name$/m, "his words are not in HEARD");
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

test("OBS_COMPACT: empty food keeps its death warning; a nursed baby or child is never told it is starving; the Age line says newborn as the labels do", () => {
  const page = (food: string, age = "20.2") => `== YOU ==\nYou: MARA STONE (woman, 20), generation 2.\nAge ${age} of at most 60. At (0, 0), grassland.\n${food}\nHeat 0.3499 (0.5 ideal; too cold).`;
  const empty = compactObservation(page("Food: 0/20, STARVING - EAT NOW: empty; you starve to death in about 3 turns unless you eat (at the next drain; it drains 1 pip every ~3 turns)."), { turnsPerYear: 25 });
  assert.match(empty, /^Food: 0 of 20 \(empty: you starve to death in about 3 turns unless you eat\)\.$/m);
  assert.match(compactObservation(page("Food: 3/20, STARVING - EAT NOW. Drains 1 pip every ~3 turns."), { turnsPerYear: 25 }), /^Food: 3 of 20 \(starving: eat now\)\.$/m);
  const nursed = compactObservation(page("Food: 1/10, STARVING - say F so a woman picks you up. You are being nursed by KAELA: your food doesn't drain while she holds you.", "0.4"), { turnsPerYear: 25 });
  assert.match(nursed, /^Food: 1 of 10 \(hungry\)\. Your food doesn't drain while she holds you\.$/m);
  assert.doesNotMatch(nursed, /starving/);
  assert.match(nursed, /^Age: newborn\. At \(0, 0\)/m);
  assert.match(compactObservation(page("Food: 2/10.", "2.9"), { turnsPerYear: 25, age: 2.95 }), /starving: say F/);
  assert.match(compactObservation(page("Food: 2/10."), { turnsPerYear: 25 }), /^Heat: cold\.$/m, "the label decides, not the rounded 0.35");
  // through the harness: a baby in its mother's arms
  const s = state();
  const baby = render({ ...s, self: { ...s.self, age: 0.5, held: 0, food: 1, capacity: 10 }, people: s.people.map((p) => (p.id === 5 ? { ...p, x: 0, y: 0, held: -1 } : p)).filter((p) => p.id !== 10) }, COMPACT).observation;
  assert.match(baby, /^Food: 1 of 10 \(hungry\)\. Your food doesn't drain while she holds you\.$/m);
  assert.match(baby, /^You: MARA STONE \(baby girl, newborn\)/m);
  assert.match(baby, /^Age: newborn\./m);
});

test("report tools read the food and age of either page form", async () => {
  const { foodShown, ageShown } = await import("./compact.ts");
  const { conditionsOf } = await import("../tools/think-replay.ts");
  const { ageOf } = await import("../tools/replay/variants.ts");
  const old = render(state(), NAMES).observation;
  const neu = render(state(), COMPACT).observation;
  assert.deepEqual(foodShown(old), { food: 6, capacity: 20 });
  assert.deepEqual(foodShown(neu), { food: 6, capacity: 20 });
  assert.equal(ageShown(old), 20.2);
  assert.equal(ageShown(neu), 20);
  assert.equal(ageShown("Age: newborn. At (0, 0), grassland."), 0);
  assert.equal(ageOf(neu), 20);
  assert.equal(conditionsOf(old).foodBelowHalf, true);
  assert.equal(conditionsOf(neu).foodBelowHalf, true);
});

test("collapseHistory with limits: N different thoughts, the newest M actions; a page already collapsed can be passed again", () => {
  const raw = [
    "Your recent thoughts:",
    '- 9 turns ago: "I am safe."',
    '- 8 turns ago: "Pick me up."',
    '- 7 turns ago: "I am safe."',
    '- 6 turns ago: "Pick me up."',
    '- 5 turns ago: "Find berries."',
    '- 1 turn ago: "I am safe."',
    "- 6 turns ago: go (1, 1) -> arrived",
    "- 5 turns ago: wait 1 turn -> waited 1 turn",
    "- 4 turns ago: wait 1 turn -> waited 1 turn",
    "- 3 turns ago: wait 1 turn -> waited 1 turn",
    "- 1 turn ago: wait 1 turn -> waited 1 turn",
    "- just now: eat -> ate",
    "",
  ];
  // no limits: as before (consecutive repeats only)
  assert.deepEqual(collapseHistory(raw).slice(1, 7), raw.slice(1, 7));
  assert.deepEqual(collapseHistory(raw).slice(7), ["- 6 turns ago: go (1, 1) -> arrived", "- 5 to 1 turns ago: wait 1 turn -> waited 1 turn (×4)", "- just now: eat -> ate", ""]);
  // 2 different thoughts: each once, at its latest time, with its count, in the order of those times
  assert.deepEqual(collapseHistory(raw, { thoughts: 2 }).slice(0, 3), ["Your recent thoughts:", '- 5 turns ago: "Find berries."', '- 1 turn ago: "I am safe." (×3)']);
  assert.deepEqual(collapseHistory(raw, { thoughts: 5 }).slice(1, 4), ['- 6 turns ago: "Pick me up." (×2)', '- 5 turns ago: "Find berries."', '- 1 turn ago: "I am safe." (×3)']);
  // the newest 3 actions: the last two waits (their own times are known) and the eat
  assert.deepEqual(collapseHistory(raw, { actions: 3 }).slice(7), ["- 3 to 1 turns ago: wait 1 turn -> waited 1 turn (×2)", "- just now: eat -> ate", ""]);
  // a page that is already collapsed: counts are read, and a run cut short keeps a range only when it was one action a turn
  const page = [
    "Your recent thoughts:",
    '- 6 turns ago: "Pick me up." (×2)',
    '- 5 turns ago: "Find berries."',
    '- 1 turn ago: "Pick me up."',
    "- 12 to 9 turns ago: wait 1 turn -> waited 1 turn (×4)",
    "- 8 to 3 turns ago: give \"LIRA\" -> not holding anything to give (×3)",
    "- 2 turns ago to just now: eat -> ate (×3)",
  ];
  assert.deepEqual(collapseHistory(page), page, "unchanged without limits");
  assert.deepEqual(collapseHistory(page, { thoughts: 5, actions: 5 }), [
    "Your recent thoughts:",
    '- 5 turns ago: "Find berries."',
    '- 1 turn ago: "Pick me up." (×3)',
    "- 3 turns ago: give \"LIRA\" -> not holding anything to give (×2)",
    "- 2 turns ago to just now: eat -> ate (×3)",
  ]);
  // 0 thoughts: the block goes, heading and all, and so does a lone previous-thought line
  assert.deepEqual(collapseHistory(page, { thoughts: 0 }), page.slice(4));
  assert.deepEqual(collapseHistory(['Your previous thought: "Find berries."', "- just now: eat -> ate"], { thoughts: 0 }), ["- just now: eat -> ate"]);
  assert.deepEqual(collapseHistory(page, { actions: 9 })[4], "- 11 to 9 turns ago: wait 1 turn -> waited 1 turn (×3)");
  assert.deepEqual(collapseHistory(page, { actions: 2 }).slice(4), ["- 1 turn ago to just now: eat -> ate (×2)"]);
});
