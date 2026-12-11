// The trace format, fixes after the second run on the real model (212 turns, six founders, both babies starved) and its
// second review: a hungry baby is told to the people near it; her own child by "your baby"; naming with empty arms; a
// drop whose target is the thing in hand; a go's cap, its arrivals and its stops; speech cut by age; deaths and graves;
// hunger notices worded from her food now; a go to a person who walked on; the token gauge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import type { Heard, SeenEvent, World } from "../game/world.ts";
import { dangerEvents } from "./salience.ts";
import { emptyTrace, readTrace, TokenGauge, traceTools } from "./trace.ts";
import { heardText, NOTICE, newInView, alertText, babyLines, deathText, kinTarget, meanwhileText, namedText, noticesDue, personText, resultText, emptyMemory, keptMarked, speechLetters, tellNotices, type ViewCtx } from "./traceview.ts";
import { call, sleep, traceRig, type TraceRig } from "./trace-rig.ts";

const gd = new GameData();
const FLOWERS: Record<number, string> = { 1: "purple lily", 2: "orange iris", 3: "blue milkweed", 4: "white poppy", 5: "pink iris" };
type More = Partial<Parameters<typeof traceRig>[0]> & { names?: [number, string][] };

/** LENA (23) with her daughter LENA II (4, 8 east), her baby LENA III (1, on her tile) and a stranger 9 west */
function lena(decisions: Parameters<typeof traceRig>[0]["decisions"], more: More = {}): TraceRig {
  const { names, hooks, ...rest } = more;
  const R = traceRig({
    gd,
    players: [{ id: 1, x: 0, y: 0, age: 23, held: 0, female: true }, { id: 2, x: 8, y: 0, age: 4, held: 0, female: true, motherId: 1 }, { id: 3, x: 0, y: 0, age: 1, held: 0, female: true, motherId: 1 }, { id: 4, x: -9, y: 0, age: 23, held: 0, female: true }],
    tiles: [[0, 1, "Stone"], [5, -5, "Big Hard Rock"], [4, 3, "Wild Onion"], [0, -2, "Maple Tree"]],
    food: 13, hooks: { flowerOf: (id: number) => FLOWERS[id] ?? null, ...(hooks ?? {}) }, decisions, ...rest,
  });
  const w = R.game.world;
  for (const [id, name] of names ?? ([[1, "LENA KRETZSCHMER"], [2, "LENA II KRETZSCHMER"], [3, "LENA III KRETZSCHMER"]] as [number, string][])) {
    w.players.get(id)!.name = name;
    w.names.set(id, name);
  }
  R.A.acq.sync(w);
  return R;
}
const body = (R: TraceRig, i: number) => R.world(i).replace(/^<tool_response>\n|\n<\/tool_response>$/g, "");
const ctx = (R: TraceRig): ViewCtx => R.A.viewCtx(R.game.world);
const heard = (speakerId: number, text: string): Heard => ({ t: 0, speakerId, x: 0, y: 0, text });
const place = (w: World, id: number, x: number, y: number) => Object.assign(w.players.get(id)!, { x, y });

// --- 1. a hungry baby

test("a mother is told when her baby becomes hungry, again every few rounds within hearing, and not while it is full", () => {
  const food: Record<number, number> = { 3: 5 };
  const R = lena([], { hooks: { foodOf: (id: number) => (id in food ? { food: food[id], cap: 5 } : null) } });
  const w = R.game.world, c = ctx(R);
  place(w, 3, 3, 0);
  const told = { cry: {}, ground: {} };
  assert.deepEqual(babyLines(c, told, { heard: [], seen: [], round: 10 }).lines, [], "a full baby: nothing");
  // her food reaches the level at which a pick-up feeds her (the server's babyFeedingLevel, 2)
  food[3] = 2;
  const first = babyLines(c, told, { heard: [], seen: [], round: 10 });
  assert.deepEqual(first.lines, ["Your baby LENA III is crying with hunger, 3 tiles east. Pick her up to feed her."]);
  assert.equal(first.cry["3"], 10);
  assert.deepEqual(babyLines(c, first, { heard: [], seen: [], round: 12 }).lines, [], "not every round");
  assert.equal(babyLines(c, first, { heard: [], seen: [], round: 13 }).lines.length, 1, "again after 3 rounds");
  // out of hearing: the first telling still comes, without the crying; no repeats from there
  place(w, 3, 20, 0);
  assert.deepEqual(babyLines(c, told, { heard: [], seen: [], round: 10 }).lines, ["Your baby LENA III is hungry, 20 tiles east. Pick her up to feed her."]);
  assert.deepEqual(babyLines(c, first, { heard: [], seen: [], round: 30 }).lines, []);
  // fed again: the telling starts over
  food[3] = 5;
  assert.deepEqual(babyLines(c, first, { heard: [], seen: [], round: 14 }).cry, {});
  // the look says it too
  place(w, 3, 3, 0);
  food[3] = 1;
  assert.match(personText(c, w.players.get(3)!), /^LENA III \(your baby, 1, blue milkweed in hair\) on the ground 3 tiles east, crying with hunger\.$/);
  // a mother past 40 cannot nurse: she is not told to pick her up
  w.players.get(1)!.age = 45;
  assert.deepEqual(babyLines(c, told, { heard: [], seen: [], round: 10 }).lines, ["Your baby LENA III is crying with hunger, 3 tiles east. You cannot nurse her: a woman of 14 to 40 must pick her up."]);
});

test("any sound a hungry baby makes is told as hungry crying, not quoted; other adults get a shorter line", () => {
  const food: Record<number, number> = { 3: 1, 5: 2 };
  const R = lena([], {
    players: [{ id: 1, x: 0, y: 0, age: 23, held: 0, female: true }, { id: 3, x: 2, y: 0, age: 1, held: 0, female: true, motherId: 1 }, { id: 4, x: -9, y: 0, age: 23, held: 0, female: true }, { id: 5, x: -5, y: 0, age: 1, held: 0, female: true, motherId: 4 }],
    names: [[1, "LENA KRETZSCHMER"], [3, "LENA III KRETZSCHMER"]],
    hooks: { foodOf: (id: number) => (id in food ? { food: food[id], cap: 5 } : null) },
  });
  const w = R.game.world, c = ctx(R);
  const fe = heard(3, "FE"), m = heard(3, "M");
  const ill: SeenEvent = { t: 0, kind: "emote", text: '{0} made the "ill" emote', people: [w.players.get(3)!] };
  const told = { cry: { "3": 10, "5": 10 }, ground: {} };
  // one round after she was told: a sound is the crying, at once
  const b = babyLines(c, told, { heard: [fe, m], seen: [ill], round: 11 });
  assert.deepEqual(b.lines, ["Your baby LENA III is crying with hunger, 2 tiles east. Pick her up to feed her."]);
  const mw = meanwhileText(c, { heard: [fe, m], seen: [ill], alerts: [], othersActions: false, babies: b })!;
  assert.equal(mw, "Meanwhile: Your baby LENA III is crying with hunger, 2 tiles east. Pick her up to feed her.");
  assert.doesNotMatch(mw, /"FE"|"M"|ill/);
  // another woman's baby: a shorter line, every 5 rounds
  assert.deepEqual(babyLines(c, { cry: { "3": 14 }, ground: {} }, { heard: [], seen: [], round: 15 }).lines, ["The baby girl with the pink iris is crying with hunger, 5 tiles west."]);
  assert.deepEqual(babyLines(c, { cry: { "3": 14, "5": 12 }, ground: {} }, { heard: [], seen: [], round: 15 }).lines, []);
  assert.equal(babyLines(c, { cry: { "3": 14, "5": 10 }, ground: {} }, { heard: [], seen: [], round: 15 }).lines.length, 1);
  // a baby that is not hungry is quoted as anyone is
  food[3] = 5;
  const full = babyLines(c, told, { heard: [m], seen: [], round: 11 });
  assert.equal(meanwhileText(c, { heard: [m], seen: [], alerts: [], othersActions: false, babies: full }), 'Meanwhile: LENA III said "M", 2 tiles east.');
  // a baby whose food nobody here knows: a food cry is the sign
  delete food[3];
  food[5] = 5;
  assert.deepEqual(babyLines(c, { cry: {}, ground: {} }, { heard: [heard(3, "FEE")], seen: [], round: 11 }).lines, ["Your baby LENA III is crying for food, 2 tiles east. Pick her up to feed her."], "worded as a cry, not as a fact");
  assert.deepEqual(babyLines(c, { cry: {}, ground: {} }, { heard: [heard(3, "MAMA")], seen: [], round: 11 }).lines, []);
});

test("when her estimate of how long her baby stays full runs out she is told once; in trace mode the estimate counts down", async () => {
  const R = lena([]);
  const w = R.game.world, c = ctx(R);
  (w as unknown as { foodTime: number }).foodTime = 10;
  // set down 50 s ago with 3 pips over the feeding level: 30 s of fullness, gone
  w.babyCare.set(3, { food: 5, cap: 5, downAt: w.now() - 50_000 });
  const b = babyLines(c, { cry: {}, ground: {} }, { heard: [], seen: [], round: 5 });
  assert.equal(b.lines.length, 1);
  assert.match(b.lines[0], /^LENA III has been on the ground for about \d+ turns and will be getting hungry\.$/);
  assert.deepEqual(babyLines(c, b, { heard: [], seen: [], round: 6 }).lines, [], "once per time she is set down");
  // the life in play: after her pick-up and drop the look's "full for about N turns" comes from a record that is kept
  // current in trace mode (it was only kept current when a page was built, so it never ran out)
  const L = lena([call("pick_up_baby", { person: "LENA III" }), call("drop", {}), call("wait", { turns: 1 }), call("wait", { turns: 1 })]);
  await L.until(() => L.calls.length >= 4, 30_000);
  assert.notEqual(L.game.world.babyCare.get(3)?.downAt ?? null, null, "the time she was set down is recorded");
});

test("a baby is told it is hungry each time its food drops to 2 or lower, and a full baby is not told to cry", () => {
  const R = traceRig({ gd, players: [{ id: 1, x: 0, y: 0, age: 1.2, held: 0, female: true, motherId: 2 }, { id: 2, x: 3, y: 0, age: 25, held: 0, female: true }], food: 3, decisions: [] });
  const w = R.game.world, c = ctx(R);
  const due = (food: number, last: number | null, alerts: string[] = []) => {
    (w as unknown as { food: number; foodCapacity: number }).food = food;
    (w as unknown as { foodCapacity: number }).foodCapacity = 5;
    return noticesDue(c, { ...emptyMemory(), told: ["start"], food: last, age: 1, cap: 5, heat: 0 }, { newLife: false, alerts, heard: [], foreign: () => false, assignedSurnames: true }).notices.map((n) => n.text);
  };
  assert.deepEqual(due(3, 4, ["your food fell to half (3/5)"]), [], "above the feeding level: crying would not get her fed");
  assert.deepEqual(due(2, 3, ["you are STARVING (2/5)"]), ["You are hungry: your food is down to 2 of 5. Cry F so someone feeds you."]);
  assert.deepEqual(due(2, 2), [], "no drop, no repeat");
  assert.deepEqual(due(1, 2), ["You are starving: 1 of 5. Cry F so someone feeds you."]);
  assert.deepEqual(due(0, 1), ["You are starving: 0 of 5. Cry F so someone feeds you."]);
});

// --- 2. her own child by the words the look uses

test("'your baby', 'my baby', 'baby', 'my daughter' pick out her own child; several are listed; a named child shows her name", async () => {
  const R = lena([call("pick_up_baby", { person: "your baby" }), call("use", { target: "Stone" }), call("drop", { target: "your baby" }), call("go", { target: "my daughter" })]);
  const w = R.game.world, c = ctx(R);
  const others = [...w.players.values()].filter((p) => p.id !== 1);
  assert.deepEqual(kinTarget(c, "your baby", others), { kind: "one", id: 3 });
  assert.deepEqual(kinTarget(c, "my baby", others), { kind: "one", id: 3 });
  assert.deepEqual(kinTarget(c, "Baby", others), { kind: "one", id: 3 });
  assert.deepEqual(kinTarget(c, "my daughter", others).kind, "several", "LENA II and LENA III are both her daughters");
  assert.deepEqual(kinTarget(c, "my son", others), { kind: "none" });
  assert.deepEqual(kinTarget(c, "the girl", others), { kind: "none" }, "a description, not a kin word");
  assert.deepEqual(kinTarget(c, "Stone", others), { kind: "none" });
  await R.until(() => R.calls.length >= 5, 30_000);
  assert.match(body(R, 0), /People: LENA III \(your baby, 1, blue milkweed in hair\) on the ground beside you/, "the look shows her name");
  assert.match(body(R, 1), /^You picked up LENA III\./);
  // with her in her arms: the refusal names her plainly, and a drop that names her sets her down
  assert.match(body(R, 2), /^Nothing happened: your arms are full: you are carrying baby LENA III; put the baby down first\./);
  assert.match(body(R, 3), /^You set LENA III down at \(0, 0\)\./);
  assert.match(body(R, 4), /^Nothing happened: "my daughter" fits more than one person: LENA III, LENA II; say which\./);
});

test("an unnamed baby is 'your baby' in every result, never 'baby your baby'", async () => {
  const R = lena([call("pick_up_baby", { person: "your baby" }), call("use", { target: "Stone" }), call("drop", { target: "my baby" })], { names: [[1, "LENA KRETZSCHMER"], [2, "LENA II KRETZSCHMER"]] });
  await R.until(() => R.calls.length >= 4, 30_000);
  assert.match(body(R, 1), /^You picked up your baby\./);
  assert.match(body(R, 2), /^Nothing happened: your arms are full: you are carrying your baby; put the baby down first\./);
  assert.match(body(R, 3), /^You set your baby down at \(0, 0\)\./);
  assert.doesNotMatch(R.calls.at(-1)!.messages.map((m) => m.content).join("\n"), /baby your baby|nobody in view is/);
});

// --- 3. naming with empty arms

test("a naming phrase says who was named and where the child is", () => {
  const R = lena([], { names: [[1, "LENA KRETZSCHMER"], [3, "ELIRA KRETZSCHMER"]] });
  const w = R.game.world, c = ctx(R);
  place(w, 3, 1, 0);
  assert.equal(namedText(c, [3]), "You named your baby ELIRA. She is on the ground 1 tile east, not in your arms.");
  assert.equal(
    resultText('say "YOU ARE ELIRA"', 'said "YOU ARE ELIRA"; this named ELIRA KRETZSCHMER', { action: { type: "say" }, named: namedText(c, [3]) }),
    'You said "YOU ARE ELIRA". You named your baby ELIRA. She is on the ground 1 tile east, not in your arms.',
  );
  w.players.get(1)!.held = { id: -3, contained: [] } as never;
  if (w.carrierOf(w.players.get(3)!)?.id === 1) assert.equal(namedText(c, [3]), "You named your baby ELIRA. She is in your arms.");
});

// --- 4. drop

test("drop: a target that names what she holds is a plain drop next to her, and the description says what a target is", async () => {
  const R = lena([call("use", { target: "Stone" }), call("drop", { target: "Stone" }), call("use", { target: "Stone" }), call("drop", { target: "the stone", x: 0, y: 0 })]);
  await R.until(() => R.calls.length >= 5, 30_000);
  assert.match(body(R, 2), /^You put the Stone down at \(-?\d, -?\d\)\./);
  assert.match(body(R, 4), /^You put the Stone down at \(-?\d, -?\d\)\./);
  assert.doesNotMatch(body(R, 2) + body(R, 4), /Nothing happened|nothing called/);
  const drop = traceTools({ age: 23, thinkTurns: 6 }).find((t) => t.function.name === "drop")!.function.description;
  assert.match(drop, /the target is the container or place it goes to, not the thing you hold/);
});

// --- 5. go

test("go: one call walks at most 20 tiles and says how far is left", async () => {
  const R = lena([call("go", { x: 70, y: 0 }), call("go", { x: 70, y: 0 }), call("go", { x: 70, y: 0 }), call("go", { x: 70, y: 0 })], { over: { thinkNudgeOnRepeat: 3, thinkNudgeRepeatWording: "b", thinkNudgeRepeatGap: 15 } });
  await R.until(() => R.calls.length >= 5, 60_000);
  assert.equal(body(R, 1).split("\n")[0], "You walked 20 tiles toward (70, 0). 50 tiles to go.");
  assert.equal(body(R, 2).split("\n")[0], "You walked 20 tiles toward (70, 0). 30 tiles to go.");
  assert.equal(body(R, 3).split("\n")[0], "You walked 20 tiles toward (70, 0). 10 tiles to go.");
  assert.equal(body(R, 4).split("\n")[0], "You walked 10 tiles to (70, 0).");
  assert.doesNotMatch(R.calls.at(-1)!.messages.map((m) => m.content).join("\n"), /same thing/, "walking on is not a repeat that changed nothing");
});

test("go: arriving next to a thing that cannot be walked on is an arrival; a stop says how far she got, why, and what is left", () => {
  const go = { action: { type: "go" } };
  assert.equal(resultText('go "Canada Goose Pond"', "the Canada Goose Pond with Egg at (-312,480) blocks walking; you're next to it at (-311,480)", { ...go, from: [-304, 472], to: [-311, 480], reached: "the Canada Goose Pond with Egg", goal: [-312, 480] }),
    "You walked 8 tiles to the Canada Goose Pond with Egg. You are next to it, at (-311, 480).");
  assert.equal(resultText("go", "the Maple Tree (with branch) at (0,-2) blocks walking; you're next to it at (0,-1)", { ...go, from: [0, -1], to: [0, -1], goal: [0, -2] }), "You are already next to the Maple Tree with a branch.");
  // a wound on the way, with the body's notes about the animals the way passed
  assert.equal(
    resultText("go (0,-1)", "stopped: a Wolf wounded you at (-224,394) (Bite Wound) (your path passed within 2 tiles of a Wolf at (-237,405); no safer way around; your path passed through a Wolf at (-228,398); no safer way around)", { ...go, from: [-250, 420], to: [-224, 394], goal: [0, -1] }),
    "You walked 26 tiles toward (0, -1) and stopped. A Wolf wounded you (Bite Wound). 395 tiles to go.",
  );
  assert.equal(resultText("go", "arrived (your path passed within 2 tiles of a Wolf at (5,5); no safer way around)", { ...go, from: [0, 0], to: [9, 9] }), "You walked 9 tiles to (9, 9). Your way passed within 2 tiles of a Wolf.");
  // she could not get next to it: an unfinished walk, not "Nothing happened"
  assert.equal(
    resultText("go", "the Tule Reeds at (-317,471) blocks walking, and you couldn't get next to it: stopped walking at (-299,460): your food fell to a quarter (5/20)", { ...go, from: [-298, 460], to: [-299, 460], reached: "the Tule Reeds", goal: [-317, 471] }),
    "You walked 1 tile toward the Tule Reeds and stopped. Your food fell to a quarter (5/20). 18 tiles to go.",
  );
  // F: a carried baby's move is not her walk, and it did not "stop"
  assert.equal(resultText("go", "stopped walking at (3,-3): a wolf is 2 tiles away to the east, at (5, -3)", { ...go, from: [0, 0], to: [3, -3], carriedBy: "LENA", goal: [9, -3], alert: () => "A wolf is 2 tiles away, to the east." }), "LENA carried you 3 tiles to (3, -3). A wolf is 2 tiles away, to the east. 6 tiles to go.");
});

test("a dangerous animal is told from where she stands, and a walk under way is warned from where she is on it", () => {
  const wolf = gd.idByName("Wolf")!;
  const R = lena([]);
  const g = R.game, w = g.world, c = ctx(R);
  g.setTile(15, 0, wolf);
  w.handle({ type: "MX", changes: [{ x: 15, y: 0, floor: 0, obj: { id: wolf, contained: [] }, responsibleId: -1 }] });
  // on a walk east the client holds the leg's end (14, 0) as her place: the wolf would be "1 tile away" while she is 15 off
  place(w, 1, 14, 0);
  const stale = dangerEvents(w, gd, new Map(), 1, { radius: 5, cooldownRounds: 5 });
  assert.match(stale[0].reason, /^a wolf is 1 tile away to the east, at \(15, 0\)$/);
  assert.deepEqual(dangerEvents(w, gd, new Map(), 1, { radius: 5, cooldownRounds: 5, from: [2, 0] }), [], "from where she really is, it is not near yet");
  assert.match(dangerEvents(w, gd, new Map(), 1, { radius: 5, cooldownRounds: 5, from: [11, 0] })[0].reason, /^a wolf is 4 tiles away to the east/);
  // and whatever the alert said, the message words it from where she stands when it is built
  place(w, 1, 9, 0);
  assert.equal(alertText(c, stale[0].reason), "A wolf is 6 tiles away, to the east.");
  place(w, 1, -20, 0);
  assert.equal(alertText(c, stale[0].reason), "A wolf came near and is out of sight now.");
  assert.equal(alertText(c, "your food fell to half (10/20)"), "Your food fell to half (10 of 20).");
  // a walk stopped by her baby's cry says it in the same words as Meanwhile
  assert.equal(alertText(c, 'your baby LENA III says "F" (hungry; holding it nurses it)'), "Your baby LENA III is crying for food.");
});

// --- 6. speech cut by age, every time

test("a line cut by her age shows what was said and the limit each time, and the limit is kept for recall once", async () => {
  const long = "Elara, would you like to collect more clay or explore the forest with me today?";
  const R = lena([call("say", { text: long }), call("say", { text: long }), call("recall")], { players: [{ id: 1, x: 0, y: 0, age: 14.2, held: 0, female: true }] , names: [[1, "LENA KRETZSCHMER"]] });
  await R.until(() => R.calls.length >= 4, 30_000);
  // the limit every time; "You will remember this." with the first cut only (the limit is the same at the second)
  assert.match(body(R, 1), /^You said: "ELARA, WOULD YOU LIKE TO COLLECT MORE CLAY OR EXPLORE THE F[A-Z ]*"\. You can say about \d+ letters at a time at your age\. You will remember this\.\n/);
  // (the same words as her previous say: "again")
  assert.match(body(R, 2), /^You said: "ELARA, WOULD YOU LIKE TO COLLECT MORE CLAY OR EXPLORE THE F[A-Z ]*" again\. You can say about \d+ letters at a time at your age\.\n/);
  assert.doesNotMatch(body(R, 1) + body(R, 2), /cut short|for now/);
  assert.equal(body(R, 3).split("you can say about").length - 1, 1, "one line in what she has learned");
});

// --- 7. recall

test("recall's description leads with looking a thing up; the system prompt's sentence about recall is unchanged", () => {
  const recall = traceTools({ age: 23, thinkTurns: 6 }).find((t) => t.function.name === "recall")!.function.description;
  assert.match(recall, /^Look up how a thing is made, and bring back what you know: /);
  assert.match(recall, /With no topic, bring to mind all of your memories/);
});

// --- 8. a death and its grave

test("a child's death is told plainly, with the cause and the grave; the grave is not something the dead child put down", () => {
  const R = lena([], { names: [[1, "LENA KRETZSCHMER"], [3, "ELIRA KRETZSCHMER"]] });
  const w = R.game.world, c = ctx(R);
  const grave = gd.idByName("Fresh Grave")!;
  R.game.setTile(-4, -4, grave);
  w.handle({ type: "MX", changes: [{ x: -4, y: -4, floor: 0, obj: { id: grave, contained: [] }, responsibleId: 3 }] });
  const baby = { ...w.players.get(3)!, x: -4, y: -4 };
  const died: SeenEvent = { t: 2, kind: "died", text: "{0} died at (-4, -4): starved", people: [baby] };
  const put: SeenEvent = { t: 1, kind: "did", text: "{0} put down a Fresh Grave at (-4, -4)", people: [baby] };
  assert.equal(deathText(c, died), "Your baby ELIRA died. She starved. A grave marks the spot, 4 tiles south-west.");
  const mw = meanwhileText(c, { heard: [], seen: [put, died], alerts: ["ELIRA died 4 tiles away"], othersActions: false })!;
  assert.equal(mw, "Meanwhile: Your baby ELIRA died. She starved. A grave marks the spot, 4 tiles south-west.");
  // a death out of sight has only its alert, as a sentence
  assert.equal(meanwhileText(c, { heard: [], seen: [], alerts: ["ELIRA died 14 tiles away"], othersActions: false }), "Meanwhile: ELIRA died, 14 tiles away.");
});

// --- A. the hunger notice is of her food now

test("a hunger notice is worded from her food at the moment of the message, and dropped when she has eaten past the band", () => {
  const R = lena([]);
  const w = R.game.world, c = ctx(R);
  const due = (food: number, alerts: string[]) => {
    (w as unknown as { food: number }).food = food;
    (w as unknown as { foodCapacity: number }).foodCapacity = 20;
    const d = noticesDue(c, { ...emptyMemory(), told: ["start", "carrying"], food: null, age: 23, cap: 20, heat: 0 }, { newLife: false, alerts, heard: [], foreign: () => false, assignedSurnames: true });
    return { texts: d.notices.map((n) => n.text), skip: d.skip };
  };
  assert.deepEqual(due(10, ["your food fell to half (10/20)"]).texts, ["You are getting hungry: your food is down to 10 of 20. eat picks and eats the nearest food."]);
  // she ate in the same window: the alert's numbers are stale
  assert.deepEqual(due(14, ["your food fell to half (10/20)"]).texts, []);
  // the reflex fed her from 2 to 6: not "starving: 2 of 20" above "Food: 6 of 20"
  assert.deepEqual(due(6, ["you are STARVING (2/20)"]).texts, ["You are getting hungry: your food is down to 6 of 20. eat picks and eats the nearest food."]);
  assert.deepEqual(due(2, ["you are STARVING (2/20)"]).texts, ["You are starving: 2 of 20. Eat now."]);
  // and the stale alert itself stays out of Meanwhile
  assert.equal(meanwhileText(c, { heard: [], seen: [], alerts: ["you are STARVING (2/20)"], othersActions: false, skip: due(14, ["you are STARVING (2/20)"]).skip }), null);
});

// --- B. a go to a person who walked on

test("go to a person who walked on meanwhile says where she was and where she is now", async () => {
  const R = lena([call("go", { target: "LENA II" }), call("go", { target: "LENA III" })]);
  const w = R.game.world;
  R.coord.start();
  // LENA II walks 7 tiles north while her mother is on the way
  const end = Date.now() + 20_000;
  while (!R.game.sent.some((s) => s.startsWith("MOVE")) && Date.now() < end) await sleep(2);
  place(w, 2, 8, 7);
  while (R.calls.length < 3 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  assert.equal(body(R, 1).split("\n")[0], "You walked 8 tiles to where LENA II was, at (8, 0). She is now 7 tiles north.");
  assert.equal(body(R, 2).split("\n")[0], "You walked 8 tiles to LENA III at (0, 0).", "someone who stayed is reached");
  assert.equal(resultText('go "LENA II"', "arrived", { action: { type: "go" }, from: [0, 0], to: [8, 0], reached: "LENA II" }), "You walked 8 tiles to LENA II at (8, 0).");
});

// --- C, D, E. the window and the token gauge

test("the token gauge keeps its wider margin after a refusal, and is saved with the conversation", () => {
  const g = new TokenGauge();
  const before = g.estimate(10_000);
  g.refused();
  g.observe(10_000, 3200);
  assert.ok(g.estimate(10_000) > before * 1.05, "the next reply's token count does not erase the margin");
  const t = emptyTrace();
  t.gauge = { ratio: 0.27, margin: g.margin };
  assert.deepEqual(readTrace(JSON.parse(JSON.stringify(t)))!.gauge, { ratio: 0.27, margin: g.margin });
  assert.equal(readTrace(JSON.parse(JSON.stringify(emptyTrace())))!.gauge, undefined);
});

test("after a cut for the token budget the kinds she was told of start again, as after a cut for the turn cap", async () => {
  const steps = Array.from({ length: 14 }, () => call("wait", { turns: 1 }));
  const R = lena(steps, { over: { llmMaxModelLen: 2600 }, server: { limit: 2600, tokensPerChar: 0.3 } });
  await R.until(() => R.calls.length >= 14 || R.A.trace.cuts > 0, 60_000);
  assert.ok(R.A.trace.cuts > 0, "the budget cut the window");
  assert.equal(R.refused, 0);
  // right after the answered message that followed the cut, only that message's kinds are held as told
  assert.equal(R.A.traceBudgetCut, false);
  assert.deepEqual(R.A.trace.mem.kinds, [], "the kinds told before the cut are no longer held as told");
});

test("'where you left it' is said of things she put down, not of a tree she took a branch from", () => {
  const R = lena([]);
  const g = R.game, w = g.world, c = ctx(R);
  const tree = gd.idByName("Maple Tree")!, stone = gd.idByName("Stone")!;
  for (const [x, y, id] of [[3, 3, tree], [4, 3, stone]] as const) {
    g.setTile(x, y, id);
    w.handle({ type: "MX", changes: [{ x, y, floor: 0, obj: { id, contained: [] }, responsibleId: 1 }] });
  }
  const nv = newInView(c, [], [])!.text!;
  assert.match(nv, /Stone 4 north-east, where you left it\./);
  assert.doesNotMatch(nv, /Maple Tree[^.]*where you left it/);
  assert.match(nv, /Maple Tree/);
});

test("go's description says x,y is a place, not a number of steps", () => {
  const go = traceTools({ age: 23, thinkTurns: 6 }).find((t) => t.function.name === "go")!.function.description;
  assert.equal(go, "Walk to a thing or person by name, or to x,y. x,y is a place on the map, not a number of steps. You can walk to places you cannot see yet.");
});

test("her baby becoming hungry ends a mother's wait early and stops her thinking turn, once per hungry spell", async () => {
  const food: Record<number, number> = { 3: 5 };
  const R = lena([call("wait", { turns: 4 }), call("wait", { turns: 4 }), call("wait", { turns: 4 }), call("think"), call("wait", { turns: 1 })], { thinks: [{ hang: true, text: "" }], hooks: { foodOf: (id: number) => (id in food ? { food: food[id], cap: 5 } : null) } });
  const g = R.game, w = g.world;
  place(w, 3, 4, 0);
  const cries: { urgent: boolean }[] = [];
  const note = R.A.noteSalient.bind(R.A);
  R.A.noteSalient = (s: { reason: string; urgent: boolean } | null) => {
    note(s);
    if (s && /crying with hunger/.test(s.reason)) cries.push({ urgent: R.A.pending.at(-1)?.urgent ?? s.urgent });
  };
  // (the rig's world is not wired to the agent as a login's is: this is what runs after each server message)
  const tick = () => R.A.cryCheck(w, w.self);
  void g;
  R.coord.start();
  const end = Date.now() + 40_000;
  const upTo = async (n: number) => {
    while (R.calls.length < n && Date.now() < end) await sleep(5);
  };
  try {
  await upTo(1);
  // she waits; her baby's food falls to the feeding level
  await sleep(5);
  food[3] = 2;
  while (R.calls.length < 2 && Date.now() < end) {
    tick();
    await sleep(3);
  }
  assert.match(body(R, 1), /^You waited \d of 4 turns and were woken\.\nMeanwhile: Your baby LENA III is crying with hunger, 4 tiles east\. Pick her up to feed her\.\n\nHands/);
  assert.equal(cries.length, 1);
  // the same spell goes on: more news from the world does not make it urgent again
  tick();
  tick();
  assert.equal(cries.length, 1, "once per hungry spell");
  // fed; some rounds later her mother thinks, and the baby becomes hungry again: the thinking turn ends at once
  food[3] = 5;
  tick();
  while (!R.thinkCalls.length && Date.now() < end) await sleep(5);
  await sleep(40);
  food[3] = 2;
  tick();
  await upTo(5);
  } finally {
    await R.coord.stop();
    for (const th of R.thinkCalls) (th.opts.signal as AbortSignal | undefined)?.dispatchEvent?.(new Event("abort"));
  }
  assert.equal(cries.length, 2, "a new spell is urgent again");
  assert.ok(cries.every((c) => c.urgent));
  assert.match(body(R, 4), /Meanwhile: Your baby LENA III is crying with hunger, 4 tiles east\. Pick her up to feed her\./);
  assert.doesNotMatch(body(R, 4), /^You thought for 6 turns/);
  assert.match(body(R, 4), /^(Interrupted|You were interrupted|Your thoughts)/i);
});

// --- after the third run on the real model (402 turns): a fed baby said "F" and its mother was told it was hungry

test("a fed baby that cries F is not hungry: its mother is told so, nothing is urgent, and she is not sent to pick it up", async () => {
  const food: Record<number, number> = { 3: 4 };
  const R = lena([call("wait", { turns: 4 }), call("wait", { turns: 1 })], { hooks: { foodOf: (id: number) => (id in food ? { food: food[id], cap: 4 } : null) } });
  const w = R.game.world, c = ctx(R);
  place(w, 3, 2, 0);
  const f = heard(3, "F");
  // her real food is known and above the feeding level: no hunger line, and the cry is speech
  const b = babyLines(c, { cry: {}, ground: {} }, { heard: [f], seen: [], round: 5 });
  assert.deepEqual(b.lines, []);
  assert.equal(heardText(c, f), 'LENA III said "F", 2 tiles east. She is not hungry.');
  assert.equal(meanwhileText(c, { heard: [f], seen: [], alerts: [], othersActions: false, babies: b }), 'Meanwhile: LENA III said "F", 2 tiles east. She is not hungry.');
  // in play: the cry is no event for her mother, so it ends no wait and stops no walk
  const before = R.A.salientCount;
  R.A.heardLine(w, f);
  assert.equal(R.A.salientCount, before, "no event at all");
  assert.equal(R.A.pending.some((p: { urgent: boolean }) => p.urgent), false);
  // at 2 or lower the same cry is hunger, from her food
  food[3] = 2;
  assert.deepEqual(babyLines(c, { cry: {}, ground: {} }, { heard: [f], seen: [], round: 5 }).lines, ["Your baby LENA III is crying with hunger, 2 tiles east. Pick her up to feed her."]);
  assert.equal(heardText(c, f), 'LENA III cried "F", 2 tiles east.');
  R.A.heardLine(w, f);
  assert.equal(R.A.pending.filter((p: { urgent: boolean }) => p.urgent).length, 1);
  await R.coord.stop();
});

test("a baby that has been fed is told so once, and a full baby is never told to cry", () => {
  const R = traceRig({ gd, players: [{ id: 1, x: 0, y: 0, age: 1.2, held: 0, female: true, motherId: 2 }, { id: 2, x: 3, y: 0, age: 25, held: 0, female: true }], food: 3, decisions: [] });
  const w = R.game.world, c = ctx(R);
  const due = (food: number, last: number | null) => {
    (w as unknown as { food: number }).food = food;
    (w as unknown as { foodCapacity: number }).foodCapacity = 4;
    return noticesDue(c, { ...emptyMemory(), told: ["start"], food: last, age: 1, cap: 4, heat: 0 }, { newLife: false, alerts: [], heard: [], foreign: () => false, assignedSurnames: true }).notices.map((n) => n.text);
  };
  assert.deepEqual(due(4, 2), ["You were fed: your food is 4 of 4. You are not hungry now, and crying F will not get you more."]);
  assert.deepEqual(due(4, 4), []);
  assert.deepEqual(due(3, 4), [], "above the feeding level nothing nudges her to cry");
  assert.doesNotMatch(NOTICE.babyFed(4, 4), /Cry F so/);
});

test("drop on 'ground' or 'beside you' is a plain drop; pick_up_baby on a thing says what it is for", async () => {
  const R = lena([call("use", { target: "Stone" }), call("drop", { target: "ground" }), call("use", { target: "Stone" }), call("drop", { target: "beside you" }), call("pick_up_baby", { person: "Stone" }), call("pick_up_baby", { person: "Unicorn" })]);
  await R.until(() => R.calls.length >= 7, 30_000);
  assert.match(body(R, 2), /^You put the Stone down at /);
  assert.match(body(R, 4), /^You put the Stone down at /);
  assert.equal(body(R, 5).split("\n")[0], "Nothing happened: pick_up_baby is only for a baby or a small child. The Stone is a thing: use picks up a thing.");
  assert.match(body(R, 6), /^Nothing happened: nobody in view is "Unicorn"/, "a name that is no thing keeps the ordinary refusal");
});

test("after a use that does nothing she is pointed to recall, at most once every five rounds", async () => {
  const steps = Array.from({ length: 5 }, () => call("use", { target: "Big Hard Rock" }));
  const R = lena(steps);
  await R.until(() => R.calls.length >= 6, 40_000);
  const all = [1, 2, 3, 4, 5].map((i) => body(R, i));
  assert.match(all[0], /^(You walked [^\n]*\. )?Nothing happened: bare hands do nothing on a Big Hard Rock[^\n]*\nrecall "Big Hard Rock" shows how a thing is made\.\n/);
  const rounds = R.calls.slice(1, 6).map((x) => x.turn);
  const told = all.map((t, i) => (/\nrecall "Big Hard Rock" shows/.test(t) ? rounds[i] : null)).filter((x): x is number => x != null);
  for (let i = 1; i < told.length; i++) assert.ok(told[i] - told[i - 1] >= 5, `pointers ${told.join(", ")} are at least five rounds apart`);
  assert.ok(told.length < 5, "not after every failure");
});

// --- births: told from the world, with the naming line every time

const dueBirths = (R: TraceRig, mem: Partial<ReturnType<typeof emptyMemory>>, alerts: string[] = []) => {
  const w = R.game.world;
  (w as unknown as { foodCapacity: number }).foodCapacity = 20;
  return noticesDue(ctx(R), { ...emptyMemory(), told: ["start", "carrying"], age: 23, cap: 20, heat: 0, ...mem }, { newLife: false, alerts, heard: [], foreign: () => false, assignedSurnames: true });
};
const BIRTH_ALERT_TEXT = 'you gave birth to LENA III: pick the baby up now, and name her or him while you hold the baby by saying "YOU ARE <FIRST NAME>"';

test("every birth says how to name the baby; the first keeps its long notice", () => {
  assert.equal(NOTICE.birth(true), 'You gave birth to a baby girl. Name her by saying "YOU ARE" and one word while you hold her.');
  assert.equal(NOTICE.birth(false), 'You gave birth to a baby boy. Name him by saying "YOU ARE" and one word while you hold him.');
  assert.equal(NOTICE.firstBirth(true), 'You gave birth to a baby girl. Name her by saying "YOU ARE" and one word while you hold her. Her food stops draining while you hold her. Once fed she can lie beside you while you work; on the ground her food drains again, and she cries F when hungry.');
  const R = lena([]);
  // she knows of her daughter (2); the baby (3) is new: a later birth
  const later = dueBirths(R, { kids: [2], births: 1, told: ["start", "carrying", "firstBirth"] }, [BIRTH_ALERT_TEXT]);
  assert.deepEqual(later.notices, [{ key: "", text: NOTICE.birth(true) }]);
  assert.deepEqual([later.kids, later.births], [[2, 3], 2]);
  R.game.world.players.get(3)!.female = false;
  assert.deepEqual(dueBirths(R, { kids: [2], births: 1 }).notices.map((n) => n.text), [NOTICE.birth(false)]);
  R.game.world.players.get(3)!.female = true;
  // her first: the long notice, kept for recall; the older child she had not been told of is no birth
  const first = dueBirths(R, { kids: [], births: 0 });
  assert.deepEqual(first.notices, [{ key: "firstBirth", text: NOTICE.firstBirth(true), learn: "firstBirth" }]);
  assert.deepEqual(first.kids, [2, 3]);
});

test("a birth is told only for a live baby she does not know of: not again after a restart, and a baby that died at once is told as both", () => {
  const R = lena([]);
  const w = R.game.world;
  // after a restart the game shows her every living child anew and the birth alert fires for each (in the run this
  // comes from, a mother of a six-year-old read "You gave birth to a baby girl."): she knows them, so nothing is told
  const again = dueBirths(R, { kids: [2, 3], births: 2 }, [BIRTH_ALERT_TEXT, BIRTH_ALERT_TEXT.replace("LENA III", "LENA II")]);
  assert.deepEqual(again.notices, []);
  assert.deepEqual([again.kids, again.births], [[2, 3], 2]);
  assert.equal(meanwhileText(ctx(R), { heard: [], seen: [], alerts: [BIRTH_ALERT_TEXT], othersActions: false, skip: again.skip }), null, "nor is the alert told in its own words");
  // a conversation saved before the children were kept: they are noted, not told
  const old = dueBirths(R, { kids: null, births: 0 }, [BIRTH_ALERT_TEXT]);
  assert.deepEqual([old.notices, old.kids], [[], [2, 3]]);
  // the alert alone, with no baby of hers in the world, tells nothing
  const baby = w.players.get(3)!;
  w.players.delete(3);
  assert.deepEqual(dueBirths(R, { kids: [2], births: 1 }, [BIRTH_ALERT_TEXT]).notices, []);
  // born and dead before her next message: both, plainly; her first live birth still gets the long notice later
  w.deaths.push({ t: 0, id: 3, name: null, female: true, age: 0.1, x: 0, y: 0, ancestors: [1], eveId: baby.eveId });
  const dead = dueBirths(R, { kids: [2], births: 0 }, [BIRTH_ALERT_TEXT]);
  assert.deepEqual(dead.notices, [{ key: "", text: "You gave birth to a baby girl. She died straight away." }]);
  assert.deepEqual([dead.kids, dead.births], [[2, 3], 0]);
  assert.equal(NOTICE.bornDead(false), "You gave birth to a baby boy. He died straight away.");
  // a child she knew who dies later is a death, not a birth
  assert.deepEqual(dueBirths(R, { kids: [2, 3], births: 2 }).notices, []);
});

test("the first message of a conversation tells no birth for the children she already has; a baby born later is told once, and one that died at once as both", async () => {
  const R = lena([]);
  const run = R.until(() => R.calls.length >= 6, 30_000);
  while (R.calls.length < 2) await sleep(5);
  const w = R.game.world;
  // she had a daughter and a baby when the conversation began (as after a restart): noted, not told
  assert.doesNotMatch(String(R.calls[0].messages.at(-1)!.content), /gave birth/);
  assert.doesNotMatch(body(R, 1), /gave birth/);
  assert.deepEqual([...R.A.trace.mem.kids].sort(), [2, 3]);
  // the game sends a newborn girl of hers, and a newborn boy who dies at once
  const g = R.game as unknown as { addPlayer(p: object): void; pu(p: object): Record<string, unknown> };
  const born = (id: number, female: boolean) => {
    const p = { id, x: 0, y: 0, age: 0, held: 0, female, motherId: 1 };
    g.addPlayer(p);
    w.handle({ type: "LN", lineages: [{ id, ancestors: [1], eveId: 1 }] });
    w.handle({ type: "PU", updates: [g.pu(p)] } as never);
    return p;
  };
  born(9, true);
  const boy = born(10, false);
  w.handle({ type: "PU", updates: [{ ...g.pu(boy), x: null, y: null, deathReason: "reason_hunger" }] } as never);
  await run;
  const all = R.calls.at(-1)!.messages.map((m) => m.content).join("\n");
  // her first live birth in this conversation: the long notice, kept; then the one that did not live
  assert.match(all, /\nYou gave birth to a baby girl\. Name her by saying "YOU ARE" and one word while you hold her\. Her food stops draining[^\n]*cries F when hungry\. You will remember this\.\nYou gave birth to a baby boy\. He died straight away\.\n/);
  assert.equal(all.split("You gave birth to").length - 1, 2, "each once in the conversation");
  assert.deepEqual([...R.A.trace.mem.kids].sort((a: number, b: number) => a - b), [2, 3, 9, 10]);
});

// --- a line kept for her recall says so

test("a notice that is kept for recall ends with 'You will remember this.'; several in one message say it once, after the last", () => {
  const kept = (text: string) => ({ key: "", text, learn: "k" });
  const plain = (text: string) => ({ key: "", text });
  assert.deepEqual(keptMarked(["You picked up the Stone."], [kept("You are now 7.")]), ["You picked up the Stone.", "You are now 7. You will remember this."]);
  assert.deepEqual(keptMarked([], [kept("You are now 14, and can give birth to children."), plain("You are no longer cold."), kept("You can now hold 20 food, up from 19."), plain(NOTICE.birth(true))]),
    ["You are now 14, and can give birth to children.", "You are no longer cold.", "You can now hold 20 food, up from 19. You will remember these.", NOTICE.birth(true)]);
  assert.deepEqual(keptMarked(["You walked 1 tile."], [plain("You are very hungry: 5 of 20. Eat now.")]), ["You walked 1 tile.", "You are very hungry: 5 of 20. Eat now."], "lines that are not kept get nothing");
  // the length of her speech is kept from the result of a say that was cut
  const cut = 'You said: "HELLO THERE". You can say about 59 letters at a time at your age.';
  assert.deepEqual(keptMarked([cut], []), [`${cut} You will remember this.`]);
  assert.deepEqual(keptMarked([cut], [kept("You are now 15.")]), [cut, "You are now 15. You will remember these."]);
  // only when the length differs from the one she was last told: the first cut, and again when the limit has grown
  assert.deepEqual(keptMarked([cut], [], 59), [cut], "the same limit again: the result alone");
  assert.deepEqual(keptMarked([cut], [kept("You are now 15.")], 59), [cut, "You are now 15. You will remember this."]);
  assert.deepEqual(keptMarked([cut], [], 57), [`${cut} You will remember this.`], "the limit has grown");
  assert.equal(speechLetters([cut]), 59);
  assert.equal(speechLetters(["You waited 1 turn."]), null);
  // what recall gives back is the line itself
  const mem = emptyMemory();
  tellNotices(mem, [kept("You are now 7.")]);
  assert.deepEqual(mem.learned, [{ key: "k", text: "You are now 7." }]);
});
