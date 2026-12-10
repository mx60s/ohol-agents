// The retrofit of a page rendered with the 9 Dec pilot's switches ("#N", no OBS_COMPACT) must give exactly the page the
// harness renders for the same world with the next pilot's (PERSON_NAMES=1, OBS_COMPACT=1); replies' person numbers
// become the handles PERSON_NAMES resolves; what the page can't tell is reported.
import { test } from "node:test";
import assert from "node:assert/strict";
import { render, OLD, NEW, handleIn, randomState } from "./retrofit-fixtures.ts";
import { babyLines, brokenJoins, lastYears, retrofitObservation, retrofitReply, retrofitTurn, selfShown, splitEnding, readPage } from "./retrofit-turn.ts";
import { resolvePerson } from "../agent/people.ts";
import { peopleShown } from "../agent/observe.ts";
import { systemPromptFor } from "../agent/prompt.ts";

// the fixtures' strangers are of a family outside the founders: their speech is not understood, as in a world without
// shared founder languages (the language problem is tested on its own)
const CFG = { obsCompact: true, turnClock: true, turnGameS: 2.4, timeScale: 0.33, founderLanguagesShared: false };

test("retrofit: 100 varied states rendered both ways: the retrofit of the old page is exactly the new page", () => {
  const failures: string[] = [];
  for (let seed = 1; seed <= 100; seed++) {
    const s = randomState(seed);
    const old = render(s, OLD).observation;
    const want = render(s, NEW).observation;
    const r = retrofitObservation(old, CFG);
    if (r.problems.length) failures.push(`${s.name}: problems ${r.problems.join("; ")}`);
    if (r.text !== want) {
      const a = r.text.split("\n"), b = want.split("\n");
      const i = a.findIndex((l, k) => l !== b[k]);
      failures.push(`${s.name}: line ${i}\n  got:  ${a[i]}\n  want: ${b[i]}`);
    }
    assert.doesNotMatch(want, /#\d/);
  }
  assert.deepEqual(failures, []);
});

test("retrofit: the states cover held babies, unnamed people, namesakes, followers, notices and own names", () => {
  const pages = Array.from({ length: 40 }, (_, i) => render(randomState(i + 1), OLD).observation).join("\n");
  for (const re of [/^Holding: baby #\d+/m, /\(no first name, STONE family, baby (girl|boy)/, /#\d+ LIRA II STONE/, /#\d+ LIRA STONE/, /^Your followers: /m, /notice from the game: "Your leader is #5/, /a new baby in your family: #\d+/, /\(as you know (her|him)\)/, /carried by #/, /^Your babies: /m, /holding baby #/]) assert.match(pages, re);
});

test("retrofit: a reply's person number becomes the handle the new harness resolves to the same person", () => {
  for (let seed = 1; seed <= 40; seed++) {
    const s = randomState(seed);
    const old = render(s, OLD);
    const neu = render(s, NEW);
    const model = readPage(splitEnding(old.observation).page);
    const w = neu.world;
    for (const p of peopleShown(w)) {
      if (!old.agent.people()!.known(p.id)) continue;
      const problems: string[] = [];
      const reply = retrofitReply(`{"thought":"t","action":{"type":"give","person":${p.id}}}`, model, problems) as string;
      assert.deepEqual(problems, [], `${s.name} #${p.id}`);
      const who = JSON.parse(reply).action.person as string;
      assert.equal(who, handleIn(neu.agent, p.id), `${s.name} #${p.id}`);
      const r = resolvePerson(neu.agent.people(w)!, who, peopleShown(w));
      assert.deepEqual(r, { id: p.id }, `${s.name}: "${who}"`);
    }
  }
});

test("retrofit: strict: an unnamed person not in view, a number nowhere on the page, spoken #N are reported", () => {
  const page = "== YOU ==\n#1 MARA STONE (woman, 30), generation 2.\nAge 30.2 of at most 60. At (0, 0), grassland.\n\n== HEARD RECENTLY ==\n- 2 turns ago, #9 (no name, baby boy, 0.4): \"F\"\n- 1 turn ago, notice from the game: \"Your leader is #44 (your lady).\"";
  const r = retrofitObservation(page, CFG);
  assert.ok(r.problems.some((p) => /#9 has no name and the page does not show their flower/.test(p)), r.problems.join("; "));
  assert.ok(r.problems.some((p) => /#44 is not on the page/.test(p)));
  const problems: string[] = [];
  retrofitReply('{"say":"HELLO #4","action":{"type":"give","person":77}}', r.model, problems);
  assert.ok(problems.some((p) => /spoken words contain #N/.test(p)));
  assert.ok(problems.some((p) => /"person" 77 is not in view/.test(p)));
});

test("retrofit-turn: the system prompt is today's pilot prompt for the record's kind; the closing instruction is kept", async () => {
  const s = randomState(3);
  const old = render(s, OLD).observation;
  const ending = "\n\nChoose one action for this turn from the options above. Reply with a JSON object only.";
  const cfg = { ...CFG, exclusiveActions: true, thinkTurn: true, thinkTurns: 6, personNames: true, obsTrims: true, assignedFounderSurnames: true, actionList: false };
  const adult = 'You are a person in a world.\n- {"type":"think"}  spend this turn thinking.';
  const out = await retrofitTurn({ id: "x", system: adult, observation: old + ending, reply: '{"action":{"type":"go","x":1,"y":2}}', extra: 7 }, cfg);
  assert.equal(out.system, systemPromptFor(cfg as never, null, { child: false, thinking: false, assignedFounderSurnames: true }));
  assert.equal(out.observation, render(s, NEW).observation + ending);
  assert.equal(out.reply, '{"action":{"type":"go","x":1,"y":2}}');
  assert.equal(out.extra, 7);
  const child = await retrofitTurn({ id: "y", system: "You are a person in a world.\nno think here", observation: old + ending, reply: "{}" }, cfg);
  assert.equal(child.system, systemPromptFor(cfg as never, null, { child: true, assignedFounderSurnames: true }));
});

test("OBS_TRIMS under PERSON_NAMES: the arms-full result is shortened with the baby as named, as the retrofit of \"(baby #N)\" gives", async () => {
  const { trimLine } = await import("../agent/trims.ts");
  assert.equal(trimLine("- 1 turn ago: use (1, 2) -> use at (1,2): nothing happened (your arms are full: you're carrying baby #7 LIRA; put the baby down first)"), "- 1 turn ago: use (1, 2) -> use at (1,2): nothing happened: your arms are full (baby #7)");
  assert.equal(trimLine("- 1 turn ago: use (1, 2) -> use at (1,2): nothing happened (your arms are full: you're carrying baby LIRA; put the baby down first)"), "- 1 turn ago: use (1, 2) -> use at (1,2): nothing happened: your arms are full (baby LIRA)");
  assert.equal(trimLine("- x: nothing happened (your arms are full: you're carrying the baby boy with the red rose; put the baby down first)"), "- x: nothing happened: your arms are full (the baby boy with the red rose)");
  const page = "== YOU ==\n#1 MARA STONE (woman, 30), generation 2.\nAge 30.2 of at most 60. At (0, 0), grassland.\n\n== PEOPLE NEAR YOU ==\n- #7 LIRA STONE (baby girl, 1.0, red rose) [your child] at (0, 0), carried by #1 MARA STONE\n\n== YOUR LAST ACTIONS ==\n- 1 turn ago: use (1, 2) -> use at (1,2): nothing happened: your arms are full (baby #7)";
  assert.match(retrofitObservation(page, CFG).text, /nothing happened: your arms are full \(baby LIRA STONE\)$/m);
});

const PAGE = (extra = "", history = "") => `== YOU ==
#1 MARA STONE (woman, 30), generation 2.
Age 30.2 of at most 60. At (0, 0), grassland.

== PEOPLE NEAR YOU ==
- #7 (no first name, STONE family, baby girl, 0.4, orange milkweed) [your child] at (1, 0)
- #8 LIRA STONE (girl, 4, red rose) [your child] at (2, 0)
- a man, 30, with a blue daisy (name unknown) at (5, 5)
${extra}
== YOUR LAST ACTIONS ==
${history}`;

test("retrofit: the closing paragraphs are converted too; a #N left anywhere (page, closing, system, replies) is a problem", async () => {
  const ending = "\n\nYou have done the same thing (feed #8) 5 times in a row. You could choose \"think\" to step back. Reply with a JSON object only.";
  const out = await retrofitTurn({ id: 1, system: "You are a person in a world.\n- {\"type\":\"think\"}", observation: PAGE("", "- 1 turn ago: feed #8 -> nothing happened") + ending, reply: "{}" }, CFG);
  assert.match(out.observation as string, /You have done the same thing \(feed "LIRA STONE"\) 5 times in a row\./);
  assert.deepEqual(out.problems, []);
  const bad = await retrofitTurn({ id: 2, system: "You are a person in a world.", observation: PAGE() + "\n\nYou have done the same thing (feed #99) 5 times.", reply: "{}" }, CFG);
  assert.ok((bad.problems as string[]).includes("person: a #N remains in the observation"), (bad.problems as string[]).join("; "));
  assert.ok((bad.problemCategories as string[]).includes("person"));
});

test("retrofit: \"your baby #N\" joins as the harness writes it; a broken join is a problem", () => {
  const r = retrofitObservation(PAGE("", "- 1 turn ago: think -> interrupted after 2 turns: your baby #7 says \"F\" (hungry)\n- just now: wait 1 turn -> woken: your baby #8 LIRA STONE says \"F\""), CFG);
  assert.match(r.text, /interrupted after 2 turns: your baby \(the baby girl with the orange milkweed\) says "F"/);
  assert.match(r.text, /woken: your baby LIRA STONE says "F"/);
  assert.doesNotMatch(r.text, /your the|baby the/);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(brokenJoins("a b", "your the baby  x"), ['join: a conversion made "your the "', 'join: a conversion made "  "']);
  assert.deepEqual(brokenJoins("x  y", "x  y"), [], "already in the input: not the conversion's");
});

test("retrofit: old wordings: the person-number errors become today's; others with no exact equivalent are reported as wording", () => {
  const hist = [
    '- 3 turns ago: (no valid action) -> "feed" needs "person": the number after # in the people list, or "x" and "y" of where the person stands; you did nothing',
    '- 2 turns ago: (no valid action) -> use a numeric person ID or put coordinates next to "type", like {"type":"give","x":X,"y":Y}. Omit "person" when using coordinates',
  ].join("\n");
  const r = retrofitObservation(PAGE("", hist), CFG);
  assert.match(r.text, /"feed" needs "person": their name as you know it, or their flower like "red poppy" \(or "x" and "y" of where they stand\); you did nothing/);
  assert.match(r.text, /"person" is one text: the person's name, or their flower like "red poppy"; or put coordinates next to "type", like \{"type":"give","x":X,"y":Y\}/);
  assert.deepEqual(r.problems, []);
  assert.doesNotMatch(r.text, /number after #|numeric person ID/);
  for (const [line, why] of [
    ['- 1 turn ago: (no valid action) -> choose one listed action type. Reply with one JSON object like {"thought":"...","action":{"type":"go","x":3,"y":4}}', /invalid-action/],
    ["- 1 turn ago: command ORDER -> /ORDER: no order to repeat", /ORDER/],
    ["- 1 turn ago: forage (reflex: starving) -> no food you can pick by hand within 20 tiles", /no-food/],
    ["- 1 turn ago: forage (3, 4) -> the Flint at (3,4) is not food: nothing there can be eaten by hand. No food you can pick by hand within 20 tiles.", /no-food/],
  ] as const) {
    const p = retrofitObservation(PAGE("", line), CFG).problems;
    assert.ok(p.some((x) => x.startsWith("wording: ") && why.test(x)), `${line}: ${p.join("; ")}`);
  }
});

test("retrofit: a language-difference tag is a \"language\" problem unless --founder-languages off; that flag also words the prompt off", async () => {
  const heard = '\n== HEARD RECENTLY ==\n- 1 turn ago, a man, 30, with a blue daisy (name unknown) [their language differs from yours]: "HELLO"\n';
  const on = { ...CFG, founderLanguagesShared: true };
  assert.ok(retrofitObservation(PAGE(heard), on).problems.includes("language: the page shows speech not understood between founding families"));
  assert.deepEqual(retrofitObservation(PAGE(heard), CFG).problems, []);
  const cfg = { ...CFG, exclusiveActions: true, thinkTurn: true, personNames: true, obsTrims: true, assignedFounderSurnames: true, actionList: false };
  const sys = async (shared: boolean) => (await retrofitTurn({ id: 1, system: 'You are a person in a world.\n- {"type":"think"}', observation: PAGE(), reply: "{}" }, { ...cfg, founderLanguagesShared: shared })).system as string;
  assert.match(await sys(true), /the founding families, and everyone born into them, have understood each other's languages from the start/);
  assert.doesNotMatch(await sys(false), /founding families/);
});

test("retrofit: a history target is named as it was at the time, and the choice is noted", () => {
  const hist = [
    "- 3 turns ago: pick_up_baby #8 -> picked up baby #8",
    "- 2 turns ago: pick_up_baby #8 -> picked up baby #8",
    "- 1 turn ago: give #8 -> put the Stone down next to #8 LIRA STONE at (2,0); they can pick it up",
    "- just now: give #8 -> not holding anything to give",
  ].join("\n");
  const r = retrofitObservation(PAGE("", hist), CFG);
  assert.match(r.text, /^- 3 to 2 turns ago: pick_up_baby "the girl with the red rose" -> picked up the girl with the red rose \(×2\)$/m, r.text);
  assert.match(r.text, /^- 1 turn ago: give "LIRA STONE" -> put the Stone down next to LIRA STONE/m);
  assert.match(r.text, /^- just now: give "LIRA STONE" -> not holding anything to give$/m);
  assert.ok(r.notes.some((n) => /#8 had no name yet at the time: written as "the girl with the red rose"/.test(n)), r.notes.join("; "));
  assert.ok(r.notes.some((n) => /shows no name for #8: written with today's "LIRA STONE"/.test(n)));
  assert.deepEqual(r.problems, []);
});

// --- the next pilot's page (9 Dec decisions): 5 thoughts and 10 actions, the baby lines, at most 2 past-year lines

const PILOT = { ...CFG, founderLanguagesShared: true, resultHints: true, obsThoughts: 5, obsActions: 10, memoryYearLines: 2 };

test("retrofit: a page recorded with PERSON_NAMES and OBS_COMPACT is taken as it is for the persons and trimmed to 5 different thoughts and 10 actions", () => {
  const thoughts = ['- 9 turns ago: "I am safe."', '- 8 turns ago: "Pick her up." (×2)', '- 6 turns ago: "I am safe."', '- 5 turns ago: "one"', '- 4 turns ago: "two"', '- 3 turns ago: "three"', '- 2 turns ago: "four"', '- 1 turn ago: "Pick her up."'];
  const actions = ["- 20 to 13 turns ago: wait 1 turn -> waited 1 turn (×8)", '- 12 turns ago: pick_up_baby "LILY GOESCH" -> nobody in view is "LILY GOESCH"; nobody is in view', "- 11 to 9 turns ago: drop -> nothing to drop (×3)", "- 8 turns ago: go (1, 2) -> arrived", "- 7 turns ago to just now: forage -> no food (×4)"];
  const page = ["== YOU ==", "You: DYLANNE GOESCH (woman, 24), the first of the Goesch family.", "Age 24. At (-309, 453), grassland.", "Your babies: SOPHIE GOESCH on the ground at (-309, 453); LILY II GOESCH in your arms.", "", "== YOUR LAST ACTIONS ==", "Your recent thoughts:", ...thoughts, ...actions, "", "== YOUR PAST YEARS ==", "- Age 21-22: one", "- Age 22-23: two", "- Age 23-24: three", "", "Holding: baby LILY II GOESCH (baby girl, 1). Wearing: nothing.", "Food: 19 of 20 (fine)."].join("\n");
  const r = retrofitObservation(page, PILOT);
  assert.deepEqual(r.problems, []);
  const out = r.text.split("\n");
  assert.deepEqual(out.slice(out.indexOf("Your recent thoughts:") + 1, out.indexOf("== YOUR PAST YEARS ==") - 1), [
    '- 5 turns ago: "one"', '- 4 turns ago: "two"', '- 3 turns ago: "three"', '- 2 turns ago: "four"', '- 1 turn ago: "Pick her up." (×3)',
    // 9 actions fit whole; the tenth is the newest of the 8 waits, whose own time the page gives (one a turn)
    "- 13 turns ago: wait 1 turn -> waited 1 turn",
    '- 12 turns ago: pick_up_baby "LILY GOESCH" -> nobody in view is "LILY GOESCH"; nobody is in view', "- 11 to 9 turns ago: drop -> nothing to drop (×3)", "- 8 turns ago: go (1, 2) -> arrived", "- 7 turns ago to just now: forage -> no food (×4)",
  ]);
  assert.match(r.text, /^Your babies: SOPHIE GOESCH on the ground at \(-309, 453\) \(it cries "F" when hungry\); LILY II GOESCH in your arms \(its food doesn't drain while you hold it\)\.$/m);
  assert.match(r.text, /== YOUR PAST YEARS ==\n- Age 22-23: two\n- Age 23-24: three\n\nHolding/);
  // run again on its own output: nothing changes
  assert.equal(retrofitObservation(r.text, PILOT).text, r.text);
  // OBS_THOUGHTS=0 (the pilot now): no thoughts block; the actions as above
  const none = retrofitObservation(page, { ...PILOT, obsThoughts: 0 }).text;
  assert.doesNotMatch(none, /Your recent thoughts|"one"|Pick her up/);
  assert.match(none, /== YOUR LAST ACTIONS ==\n- 13 turns ago: wait 1 turn -> waited 1 turn\n- 12 turns ago: pick_up_baby/);
});

test("retrofit: baby lines: only a woman of 14 to 40 gets the mother's line; a fed baby on the ground gets its time from the page's drain rate, a held or hungry one nothing", () => {
  const notes: string[] = [];
  const mother = (who: string) => `== YOU ==\n${who}\nYour babies: #9 on the ground at (1, 0).`;
  assert.match(babyLines(mother("#1 MARA STONE (woman, 30), generation 2."), PILOT, notes), /\(it cries "F" when hungry\)\.$/);
  for (const who of ["#1 MARA STONE (woman, 41), generation 2.", "#1 MARA STONE (girl, 12), generation 2."]) assert.equal(babyLines(mother(who), PILOT, notes), mother(who));
  assert.equal(babyLines(mother("#1 MARA STONE (woman, 30), generation 2."), { ...PILOT, resultHints: false }, notes), mother("#1 MARA STONE (woman, 30), generation 2."));
  assert.deepEqual(selfShown("== YOU ==\nYou: LENA LAGRO (baby girl, newborn), generation 2.\nAge: newborn. At (1, 1), grassland."), { sex: "baby girl", age: 0, named: true });
  // the pilot's clock: a turn is 0.8 wall s; a pip every ~4 turns, 2 pips above the nursing level
  const baby = (food: string, at = "At (1, 1), grassland.") => `== YOU ==\n#8 PIP STONE (baby girl, 1.2), generation 3.\nAge 1.2 of at most 60. ${at}\n${food}`;
  assert.match(babyLines(baby("Food: 4/5. Drains 1 pip every ~4 turns (faster because you are cold)."), PILOT, notes), /cold\)\. On the ground you are fine for about 8 turns\.$/);
  assert.equal(babyLines(baby("Food: 2/5, STARVING - say F so a woman picks you up. Drains 1 pip every ~4 turns."), PILOT, notes), baby("Food: 2/5, STARVING - say F so a woman picks you up. Drains 1 pip every ~4 turns."));
  assert.equal(babyLines(baby("Food: 5/5. Your food doesn't drain while she holds you.", "At (1, 1), carried by #1 MARA STONE, grassland."), PILOT, notes), baby("Food: 5/5. Your food doesn't drain while she holds you.", "At (1, 1), carried by #1 MARA STONE, grassland."));
  assert.deepEqual(notes, []);
  // through the whole conversion the compact food line keeps it
  const whole = retrofitObservation(baby("Food: 4/5. Drains 1 pip every ~4 turns."), PILOT);
  assert.match(whole.text, /^Food: 4 of 5 \(fine\)\. On the ground you are fine for about 8 turns\.$/m);
  // a page recorded with OBS_COMPACT has no drain rate: nothing added, and a note
  const compact = "== YOU ==\nYou: LENA LAGRO (baby girl, 1), generation 2.\nAge 1. At (1, 1), grassland.\n\nHolding: nothing. Wearing: nothing.\nFood: 4 of 5 (full).";
  const c = retrofitObservation(compact, PILOT);
  assert.equal(c.text, compact);
  assert.match(c.notes.join("\n"), /^baby: the food line has no drain rate/);
  assert.equal(lastYears("== YOUR PAST YEARS ==\n- Age 1: a\n- Age 2: b\n- Age 3: c", 2), "== YOUR PAST YEARS ==\n- Age 2: b\n- Age 3: c");
});
