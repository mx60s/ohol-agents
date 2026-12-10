// PERSON_NAMES=1: no "#N" player numbers anywhere an agent reads or writes; people by name or flower,
// and person-targeted actions resolved from a name or a flower (people.ts resolvePerson).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import type { PlayerUpdate, ServerMessage } from "../protocol/types.ts";
import { Acquaintances, PeopleView, resolvePerson } from "./people.ts";
import { buildObservation } from "./observe.ts";
import { birthEvent, speechEvent } from "./salience.ts";
import { Body } from "../game/body.ts";
import { checkAction, checkActions, checkExclusiveAction } from "./reply.ts";
import { Agent, describeAction } from "./agent.ts";
import { systemPromptFor } from "./prompt.ts";

const gd = new GameData();
const EMPTY = { id: 0, contained: [] };
function pu(id: number, x: number, y: number, age: number, female: boolean, held = 0): PlayerUpdate {
  return {
    id, displayId: female ? 19 : 347, facing: 0, action: false, actionTarget: [0, 0], held: { id: held, contained: [] }, heldOriginValid: false, heldOrigin: [0, 0],
    heldTransitionSourceId: 0, heat: 0.5, doneMovingSeq: 0, forced: false, x, y, age, ageRate: 60, moveSpeed: 3.75, clothing: [EMPTY, EMPTY, EMPTY, EMPTY, EMPTY, EMPTY],
    justAte: false, lastAteId: 0, responsibleId: -1, heldYum: false, heldLearned: false,
  };
}

// unique flowers, as lives.ts now guarantees among the living
const FLOWERS: Record<number, string> = { 1: "yellow tulip", 2: "blue daisy", 3: "red poppy", 4: "white lily", 6: "red rose", 7: "pink wild rose", 10: "purple iris" };
const flowerOf = (id: number) => FLOWERS[id] ?? null;

/**
 * Me (#1 MARA STONE, woman 30), my sister #2 ANNA STONE, my unnamed baby #10 on the ground, strangers of other
 * families: #3 LIRA TIDEWICK (woman 30, red poppy) carrying #5 an unnamed baby girl (no flower), #4 ASH TIDEWICK
 * (man 25), #6 WREN OAK (woman 30, red rose), #7 a boy of 6 (pink wild rose), no name.
 */
function world() {
  let t = 1_000_000;
  const w = new World(gd, {}, () => t);
  const send = (m: ServerMessage) => w.handle(m);
  send({ type: "MC", chunk: { x: -30, y: -30, w: 61, h: 61, cells: Array.from({ length: 61 * 61 }, () => ({ biome: 0, floor: 0, obj: EMPTY })) } });
  send({ type: "PU", updates: [pu(2, 1, 0, 28, true), pu(3, 4, 4, 30, true, -5), pu(4, -5, 2, 25, false), pu(5, 4, 4, 0.5, true), pu(6, -4, -4, 30, true), pu(7, 2, -3, 6, false), pu(10, 0, 1, 0.4, false), pu(1, 0, 0, 30, true)] });
  send({
    type: "LN",
    lineages: [
      { id: 1, ancestors: [100], eveId: 100 },
      { id: 2, ancestors: [100], eveId: 100 },
      { id: 10, ancestors: [1, 100], eveId: 100 },
      { id: 3, ancestors: [200], eveId: 200 },
      { id: 4, ancestors: [200], eveId: 200 },
      { id: 5, ancestors: [3, 200], eveId: 200 },
      { id: 6, ancestors: [300], eveId: 300 },
      { id: 7, ancestors: [6, 300], eveId: 300 },
    ],
  });
  send({ type: "NM", names: [{ id: 1, first: "MARA", last: "STONE" }, { id: 2, first: "ANNA", last: "STONE" }, { id: 3, first: "LIRA", last: "TIDEWICK" }, { id: 4, first: "ASH", last: "TIDEWICK" }, { id: 6, first: "WREN", last: "OAK" }] });
  const acq = new Acquaintances();
  acq.reset(1);
  w.leaders.set(2, 1);
  return { w, acq, send, now: () => t };
}

const others = (w: World) => [...w.players.values()].filter((p) => p.id !== w.selfId);

export function sampleObservation(): string {
  const { w, acq, now } = world();
  acq.learn(4, "ASH");
  return buildObservation(w, gd, { recipeHints: false, history: [{ t: now() - 4000, action: describeAction({ type: "pick_up_baby", who: "the baby boy with the purple iris" }), result: "picked up the baby boy with the purple iris" }], pastLifeNotes: [], goal: null, now: now(), flowerOf, people: acq, personNames: true });
}

test("PERSON_NAMES: the observation shows no #N; names, and flowers for the unnamed", () => {
  const { w, acq, now } = world();
  acq.learn(4, "ASH");
  const o = buildObservation(w, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null, now: now(), flowerOf, people: acq, personNames: true });
  assert.doesNotMatch(o, /#\d/);
  assert.match(o, /^You: MARA STONE \(woman, 30\), generation 2\.$/m);
  assert.match(o, /- ANNA STONE \(woman, 28, blue daisy\)/);
  assert.match(o, /- ASH \(man, 25, white lily\)|- ASH, /);
  assert.match(o, /a baby boy, 0\.4, with a purple iris \(no first name, STONE family\)|a baby boy, 0\.4, with a purple iris \(no name\)/);
  assert.match(o, /Your followers: ANNA STONE\./);
  assert.match(o, /Your babies: the baby boy with the purple iris on the ground at \(0, 1\)\./);
  // ids mode is unchanged
  const old = buildObservation(w, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null, now: now(), flowerOf, people: acq });
  assert.match(old, /#2 ANNA STONE/);
  assert.match(old, /Your babies: #10 on the ground/);
});

test("PERSON_NAMES: refs in results and alerts", () => {
  const { w, acq, send } = world();
  const v = new PeopleView(w, gd, acq, flowerOf, false, true);
  assert.equal(v.ref(2), "ANNA STONE");
  assert.equal(v.ref(10), "the baby boy with the purple iris");
  assert.equal(v.ref(3), "a woman, 30, with a red poppy");
  acq.learn(6, "ROBIN", true);
  assert.equal(v.ref(6), "ROBIN (as you know her)");
  const ref = (id: number) => v.ref(id);
  assert.equal(birthEvent(w, w.players.get(10)!, 0, ref)!.reason.startsWith("you gave birth to the baby boy with the purple iris:"), true);
  send({ type: "PS", says: [{ id: 10, isCurse: false, text: "F" }] });
  const cry = speechEvent(w, w.heard.at(-1)!, 0, ref)!;
  assert.match(cry.reason, /^your baby \(the baby boy with the purple iris\) says "F"/);
  assert.equal(describeAction({ type: "give", who: "red poppy" }), 'give "red poppy"');
});

test("resolvePerson: names, first names, flowers, with extra words, case-insensitive", () => {
  const { w, acq } = world();
  acq.learn(4, "ASH");
  const v = new PeopleView(w, gd, acq, flowerOf, false, true);
  const r = (s: string) => resolvePerson(v, s, others(w));
  assert.deepEqual(r("ANNA STONE"), { id: 2 });
  assert.deepEqual(r("anna"), { id: 2 });
  assert.deepEqual(r("my sister Anna Stone"), { id: 2 });
  assert.deepEqual(r("red poppy"), { id: 3 });
  assert.deepEqual(r("the woman with the red poppy"), { id: 3 });
  assert.deepEqual(r("Red Poppy Woman"), { id: 3 });
  assert.deepEqual(r("the baby boy with the purple iris"), { id: 10 });
  assert.deepEqual(r("iris"), { id: 10 }, "a shape only one person wears");
  assert.deepEqual(r("ASH"), { id: 4 });
  assert.deepEqual(r("pink wild rose"), { id: 7 });
  assert.deepEqual(r("red rose"), { id: 6 }, "not the pink wild rose");
  // a name this character never learned does not match: strangers are known only by what it sees
  const unknown = r("LIRA TIDEWICK");
  assert.ok("error" in unknown);
  assert.match(unknown.error, /nobody in view is "LIRA TIDEWICK"; people in view: /);
  assert.match(unknown.error, /"ANNA STONE"/);
  assert.match(unknown.error, /"the woman with the red poppy"/);
  assert.doesNotMatch(unknown.error, /#\d|people in view: .*LIRA/);
  // a flower without its colour is the whole flower name: "rose" is the red rose, not the wild rose
  assert.deepEqual(r("rose"), { id: 6 });
  assert.deepEqual(r("wild rose"), { id: 7 });
  // a woman's own remembered name
  acq.learn(6, "ROBIN", true);
  assert.deepEqual(r("Robin"), { id: 6 });
  assert.deepEqual(r("ROBIN (as you know her)"), { id: 6 });
});

test("resolvePerson: ambiguous words are narrowed by sex and age, else named back", () => {
  const { w, acq } = world();
  const v = new PeopleView(w, gd, acq, flowerOf, false, true);
  const r = (s: string) => resolvePerson(v, s, others(w));
  // "red" alone is not enough (colour only is never matched); the error lists the choices
  const red = r("red");
  assert.ok("error" in red);
  // two flower labels of the same length: named back with references that resolve
  const both = r("white lily or blue daisy");
  assert.ok("error" in both && /fits more than one person: "ANNA STONE", "the man with the white lily"; use one of these/.test(both.error), JSON.stringify(both));
  // sex and age words pick one of several matches
  assert.deepEqual(r("the boy: pink wild rose, not red rose"), { id: 7 });
  assert.ok("error" in r(""));
});

test("PERSON_NAMES: the checks take a name or flower for person, and refuse numbers", () => {
  const ex = (a: Record<string, unknown>) => checkExclusiveAction({ action: a }, false, false, false, true);
  assert.deepEqual(ex({ type: "pick_up_baby", person: "the baby boy with the purple iris" }), { action: { type: "pick_up_baby", who: "the baby boy with the purple iris" } });
  assert.deepEqual(ex({ type: "give", person: "ANNA STONE" }), { action: { type: "give", who: "ANNA STONE" } });
  assert.deepEqual(ex({ type: "feed", x: 3, y: 4 }), { action: { type: "feed", x: 3, y: 4 } });
  const num = ex({ type: "give", person: 10 });
  assert.ok("error" in num && /not a number/.test(num.error));
  const hash = ex({ type: "pick_up_baby", person: "#10" });
  assert.ok("error" in hash && /not a number/.test(hash.error));
  const none = ex({ type: "give" });
  assert.ok("error" in none && /their name as you know it, or their flower/.test(none.error));
  // a number with coordinates: the coordinates say who; the number is dropped, never echoed as "#N"
  // (the exclusive format refuses two targets anyway)
  assert.deepEqual(ex({ type: "feed", person: 10, x: 0, y: 1 }), { error: 'choose only one target for "feed"' });
  const withXY = checkAction({ action: { type: "feed", person: 10, x: 0, y: 1 } }, false, false, true);
  assert.deepEqual(withXY, { action: { type: "feed", x: 0, y: 1 } });
  assert.doesNotMatch(describeAction((withXY as { action: Parameters<typeof describeAction>[0] }).action), /#\d/);
  const listed = checkActions({ action: { type: "pick_up_baby", person: 10, x: 0, y: 1 } }, false, 1, false, true, true);
  assert.deepEqual(listed, { steps: [{ type: "pick_up_baby", x: 0, y: 1 }], notes: [] });
  // the list format too
  const l = checkActions({ action: { type: "give", person: "red poppy" } }, false, 1, false, true, true);
  assert.deepEqual(l, { steps: [{ type: "give", who: "red poppy" }], notes: [] });
  // ids mode: as before, a name is not a person
  const old = checkExclusiveAction({ action: { type: "give", person: "ANNA STONE" } }, false);
  assert.ok("error" in old && /number after #/.test(old.error));
  assert.deepEqual(checkExclusiveAction({ action: { type: "give", person: 7 } }, false), { action: { type: "give", person: 7 } });
});

test("PERSON_NAMES: the system prompt asks for names or flowers, never # numbers", () => {
  const base = { exclusiveActions: true, actionList: false, promptFacts: true, obsTrims: true } as const;
  const p = systemPromptFor({ ...base, personNames: true });
  assert.doesNotMatch(p, /#|"person":ID|number after/);
  assert.match(p, /\{"type":"pick_up_baby","person":"NAME"\}/);
  assert.match(p, /"person" is the person's name as you know it, or for someone whose name you don't know, their flower, as in \{"type":"give","person":"red poppy"\}/);
  assert.match(p, /Everyone wears a different flower in their hair\. Call someone whose name you don't know by their flower\./);
  const old = systemPromptFor(base);
  assert.match(old, /use the number after # as ID/);
});

test("PERSON_NAMES audit: a varied world through every agent-facing path shows no #<digits>", async () => {
  const { w, acq, send, now } = world();
  // the agent's own hookup (agent.ts): pointer notices name people as this character does
  const v = new PeopleView(w, gd, acq, flowerOf, false, true);
  w.personRef = (id) => v.ref(id, "someone");
  // game pointer notices: leader, mother, a new baby in the family, an expert, a visitor
  send({ type: "PS", says: [{ id: 1, isCurse: false, text: "MY LADY *leader 2 *map 1 0" }] });
  send({ type: "PS", says: [{ id: 1, isCurse: false, text: "MY MOTHER ANNA *mother 2" }] });
  send({ type: "PS", says: [{ id: 1, isCurse: false, text: "+FAMILY+ *baby 10 *map 0 1" }] });
  send({ type: "PS", says: [{ id: 1, isCurse: false, text: "*expert 3 *map 4 4" }] });
  send({ type: "PS", says: [{ id: 1, isCurse: false, text: "*visitor 6 *map -4 -4" }] });
  // speech, a naming heard, someone carrying a baby, a death nearby
  send({ type: "PS", says: [{ id: 2, isCurse: false, text: "HELLO SISTER" }] });
  send({ type: "PS", says: [{ id: 3, isCurse: false, text: "YOU ARE MIRA" }] });
  send({ type: "NM", names: [{ id: 5, first: "MIRA", last: "TIDEWICK" }] });
  acq.sync(w);
  const notices = w.heard.filter((h) => h.notice).map((h) => h.text);
  assert.ok(notices.length >= 4, notices.join(" | "));
  assert.match(notices.join(" | "), /Your leader is ANNA STONE \(your lady\)/);
  assert.match(notices.join(" | "), /a new baby in your family: the baby boy with the purple iris/);
  const ref = (id: number) => v.ref(id);
  const texts: string[] = [
    buildObservation(w, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null, now: now(), flowerOf, people: acq, personNames: true, obsTrims: true, resultHints: true }),
    buildObservation(w, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null, now: now(), flowerOf, people: acq, personNames: true }),
    ...notices,
    ...w.heard.map((h) => v.quotedSpeech(h)),
    ...w.heard.map((h) => speechEvent(w, h, 0, ref)?.reason ?? ""),
    birthEvent(w, w.players.get(10)!, 0, ref)?.reason ?? "",
    ...[2, 3, 4, 5, 6, 7, 10, 99].map((id) => v.ref(id)),
    ...[2, 3, 5, 7, 10].map((id) => v.label(w.players.get(id)!, true)),
  ];
  // result lines from the body, with the agent's person naming
  const body = new Body({ send: () => {} } as never, w, gd);
  body.who = (id, fallback) => v.ref(id, fallback ?? "someone");
  body.resultHints = true;
  const b = body as unknown as { babyName(id: number): string; person(id: number): string };
  texts.push(b.babyName(10), b.babyName(5), b.person(2), b.person(3));
  for (const t of texts) assert.doesNotMatch(t, /#\d/, t);
});

test("resolvePerson: exact and longest matches win; every listed reference resolves; a newborn without a flower", () => {
  const { w, acq, send } = world();
  // ANNA STONE II (a niece, unnamed flower), a man named ROSE wearing a blue lily... (new people in view)
  send({ type: "PU", updates: [pu(20, 1, 1, 20, true), pu(21, -1, 1, 30, false), pu(22, 0, -1, 0.1, true)] });
  send({ type: "LN", lineages: [{ id: 20, ancestors: [2, 100], eveId: 100 }, { id: 21, ancestors: [300], eveId: 300 }, { id: 22, ancestors: [1, 100], eveId: 100 }] });
  send({ type: "NM", names: [{ id: 20, first: "ANNA II", last: "STONE" }, { id: 21, first: "ROSE", last: "" }] });
  const flowers: Record<number, string> = { ...FLOWERS, 20: "white daisy", 21: "blue lily" };
  const fo = (id: number) => flowers[id] ?? null; // 22: a newborn, no life record yet
  acq.learn(21, "ROSE");
  acq.learn(4, "ANNA", true); // this character calls ASH "ANNA"
  const v = new PeopleView(w, gd, acq, fo, false, true);
  const r = (s: string) => resolvePerson(v, s, others(w));
  assert.deepEqual(r("ANNA II STONE"), { id: 20 }, "the longer full name");
  assert.deepEqual(r("ANNA STONE"), { id: 2 }, "exact, not her namesake");
  assert.deepEqual(r("ANNA"), { id: 4 }, "this character's own name for him, exactly");
  assert.deepEqual(r("ROSE"), { id: 21 }, "the man named ROSE");
  assert.deepEqual(r("red rose"), { id: 6 }, "the red rose, not the man named ROSE");
  assert.deepEqual(r("the woman with the red rose"), { id: 6 });
  // the newborn: listed by a reference that resolves
  assert.equal(v.handle(w.players.get(22)!), "your newborn baby");
  assert.deepEqual(r("your newborn baby"), { id: 22 });
  assert.deepEqual(r("my baby"), { id: 22 });
  // every reference in a "nobody" list resolves back to its person
  const err = r("somebody else");
  assert.ok("error" in err);
  for (const p of others(w)) {
    const h = v.handle(p);
    assert.ok(err.error.includes(`"${h}"`) || others(w).indexOf(p) >= 8, h);
    assert.deepEqual(r(h), { id: p.id }, `"${h}" resolves`);
  }
});

/** an agent on `w` with PERSON_NAMES on, for targetPerson */
function namesAgent(w: World, acq: Acquaintances, fo: (id: number) => string | null = flowerOf) {
  const llm = { overBudget: false, async complete() { throw new Error("no calls"); } };
  const log = { emitEvent: () => ({}), write: () => {} };
  const cfg = { runId: "t", recipeHints: false, craftMacro: false, llmModel: "fake", decisionIntervalMs: 50, memoryMode: "per-life", memorySummary: false, actionListMax: 3, personNames: true };
  const a = new Agent("a1", cfg as never, gd, llm as never, log as never, undefined, { flowerOf: fo });
  const A = a as unknown as Record<string, any>;
  A.world = w;
  A.acq = acq;
  const target = (who: string): number | string => A.targetPerson({ type: "give", who }, false, 0, 0);
  return Object.assign(target, { A });
}

test("PERSON_NAMES: a name resolves only among the people the observation shows (not a relative far away the client still tracks)", () => {
  const { w, acq, send, now } = world();
  // #30 LYRA STONE, my sister, 300 tiles away (still in the client's players: they leave only at death); #31 LYRA OAK
  // near me; #32 KESTREL STONE, 40 tiles away
  send({ type: "PU", updates: [pu(30, 300, 0, 30, true), pu(31, 2, 2, 30, true), pu(32, 40, 0, 20, false)] });
  send({ type: "LN", lineages: [{ id: 30, ancestors: [100], eveId: 100 }, { id: 31, ancestors: [300], eveId: 300 }, { id: 32, ancestors: [100], eveId: 100 }] });
  send({ type: "NM", names: [{ id: 30, first: "LYRA", last: "STONE" }, { id: 31, first: "LYRA", last: "OAK" }, { id: 32, first: "KESTREL", last: "STONE" }] });
  acq.learn(31, "LYRA OAK", true);
  const target = namesAgent(w, acq);
  const o = buildObservation(w, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null, now: now(), flowerOf, people: acq, personNames: true });
  assert.doesNotMatch(o, /KESTREL|LYRA STONE/);
  assert.equal(target("LYRA"), 31, "the LYRA in view, not the sister 300 tiles away");
  const far = target("KESTREL STONE");
  assert.equal(typeof far, "string");
  assert.equal(far, "KESTREL STONE is not in view", "a relative it knows by name but has not seen: no place is given");
  assert.match(target("NOBODY HERE") as string, /nobody in view is "NOBODY HERE"; people in view: /);
  assert.doesNotMatch((target("NOBODY HERE") as string).split("people in view:")[1], /KESTREL|LYRA STONE/, "the list has only the people shown");
  // my baby far away is on the "Your babies" line, so it can be named
  send({ type: "PU", updates: [pu(33, 200, 0, 1, false)] });
  send({ type: "LN", lineages: [{ id: 33, ancestors: [1, 100], eveId: 100 }] });
  send({ type: "NM", names: [{ id: 33, first: "PIP", last: "STONE" }] });
  assert.equal(target("PIP"), 33);
});

test("resolvePerson property: in varied worlds every reference an error lists resolves to exactly the person it was listed for", () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const FLOWER_POOL = ["red rose", "pink wild rose", "white lily", "blue daisy", "yellow tulip", "purple iris", "red poppy", "white daisy"];
  const NAMES = ["LYRA", "ASH", "WREN", "ANNA", "ANNA II"];
  let checked = 0;
  for (let round = 0; round < 300; round++) {
    const { w, acq, send } = world();
    // drop the fixed people but me; add 2..10 random ones close together (collisions on and next to tiles)
    for (const id of [...w.players.keys()]) if (id !== 1) w.players.delete(id);
    const flowers: Record<number, string> = {};
    const free = [...FLOWER_POOL];
    const n = 2 + Math.floor(rnd() * 9);
    for (let i = 0; i < n; i++) {
      const id = 40 + i;
      const kind = pick(["newborn", "family", "stranger", "named-by-me"] as const);
      const age = kind === "newborn" ? 0.1 + rnd() * 2 : 1 + Math.floor(rnd() * 50);
      send({ type: "PU", updates: [pu(id, Math.floor(rnd() * 5) - 2, Math.floor(rnd() * 5) - 2, age, rnd() < 0.5)] });
      const mine = kind === "newborn" || kind === "family";
      send({ type: "LN", lineages: [{ id, ancestors: kind === "newborn" ? [1, 100] : mine ? [100] : [300], eveId: mine ? 100 : 300 }] });
      if (kind === "family" || kind === "stranger") send({ type: "NM", names: [{ id, first: pick(NAMES), last: kind === "family" ? "STONE" : "OAK" }] });
      if (kind === "named-by-me") acq.learn(id, pick([...NAMES, "STONE"]), true);
      if (kind !== "newborn" && free.length && rnd() < 0.5) flowers[id] = free.splice(Math.floor(rnd() * free.length), 1)[0];
    }
    const fo = (id: number) => flowers[id] ?? null;
    const v = new PeopleView(w, gd, acq, fo, false, true);
    const people = others(w);
    const r = (s: string) => resolvePerson(v, s, people);
    const quoted = (e: string) => [...e.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const nobody = r("zzz qqq");
    assert.ok("error" in nobody);
    const listedAll = quoted(nobody.error.split("people in view: ")[1]);
    assert.equal(listedAll.length, Math.min(8, people.length));
    listedAll.forEach((h, i) => {
      assert.deepEqual(r(h), { id: people[i].id }, `round ${round}: "${h}" was listed for #${people[i].id}; ${nobody.error}`);
      checked++;
    });
    // the lists of an ambiguous text too
    for (const q of ["the woman", "the man", "the baby", "your newborn baby", "my baby", ...NAMES]) {
      const res = r(q);
      if (!("error" in res) || !res.error.includes("fits more than one person")) continue;
      const hs = quoted(res.error.split(" fits more than one person: ")[1]);
      assert.equal(new Set(hs).size, hs.length, res.error);
      for (const h of hs) {
        const back = r(h);
        assert.ok("id" in back, `round ${round}: "${h}" does not resolve: ${JSON.stringify(back)}`);
        checked++;
      }
    }
    // the speaker's own full name is never a stranger it calls STONE
    const me = r("MARA STONE");
    assert.ok(!("id" in me) || v.knownName(w.players.get(me.id)!) === "MARA STONE", `round ${round}: MARA STONE -> ${JSON.stringify(me)}`);
  }
  assert.ok(checked > 1000, String(checked));
});

test("resolvePerson: two look-alikes on and next to a tile, two newborns, and the speaker's own name", () => {
  const { w, acq, send } = world();
  for (const id of [...w.players.keys()]) if (id !== 1) w.players.delete(id);
  // two flowerless women of another family at (4, 4) and (5, 4); two own newborns, no flowers; a stranger I call STONE
  send({ type: "PU", updates: [pu(50, 4, 4, 30, true), pu(51, 5, 4, 30, true), pu(52, 0, 1, 0.2, true), pu(53, 1, 1, 0.5, false), pu(54, -2, 0, 30, false)] });
  send({ type: "LN", lineages: [{ id: 50, ancestors: [300], eveId: 300 }, { id: 51, ancestors: [300], eveId: 300 }, { id: 52, ancestors: [1, 100], eveId: 100 }, { id: 53, ancestors: [1, 100], eveId: 100 }, { id: 54, ancestors: [300], eveId: 300 }] });
  acq.learn(54, "STONE", true);
  const v = new PeopleView(w, gd, acq, () => null, false, true);
  const r = (s: string) => resolvePerson(v, s, others(w));
  assert.deepEqual(r("the woman at (4, 4)"), { id: 50 }, "exactly there first");
  assert.deepEqual(r("the woman at (5,4)"), { id: 51 });
  const hs = v.handles(others(w));
  assert.equal(hs.get(53), "your first newborn baby", "the older one first");
  assert.equal(hs.get(52), "your second newborn baby");
  assert.deepEqual(r("your first newborn baby"), { id: 53 });
  assert.deepEqual(r("my second newborn baby"), { id: 52 });
  assert.match((r("my baby") as { error: string }).error, /fits more than one person: "your (first|second) newborn baby", "your (first|second) newborn baby"/);
  assert.deepEqual(r("STONE"), { id: 54 });
  assert.match((r("MARA STONE") as { error: string }).error, /^"MARA STONE" is you; /);
});

// --- the pilot of 9 Dec: mothers named a child who had walked out of view ("nobody in view is ...") and then searched
// for the child's name ("nothing is called ...")

test("a mother's named child reads the same everywhere on her page, and by that name she can pick it up", () => {
  const { w, acq, send, now } = world();
  send({ type: "NM", names: [{ id: 10, first: "PIP", last: "STONE" }] });
  const o = buildObservation(w, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null, now: now(), flowerOf, people: acq, personNames: true });
  assert.match(o, /^- PIP STONE \(baby boy, 0\.4, purple iris\) \[your child\] at \(0, 1\)/m);
  assert.match(o, /^Your babies: PIP STONE on the ground at \(0, 1\)\.$/m);
  assert.doesNotMatch(o, /baby boy, 0\.4, with a purple iris|the baby boy with the purple iris/);
  const target = namesAgent(w, acq);
  for (const who of ["PIP STONE", "pip", "my baby PIP STONE", "purple iris"]) assert.equal(target(who), 10, who);
});

test("a person known by name who is not in view: the result says so, and where they were last seen; a search for a person says it is a person", async () => {
  const { w, acq, send, now } = world();
  // my daughter TESSA STONE (#40, 6) stands 3 tiles away, then walks out of view
  send({ type: "PU", updates: [pu(40, 3, 0, 6, true)] });
  send({ type: "LN", lineages: [{ id: 40, ancestors: [1, 100], eveId: 100 }] });
  send({ type: "NM", names: [{ id: 40, first: "TESSA", last: "STONE" }] });
  const target = namesAgent(w, acq);
  assert.equal(target("TESSA STONE"), 40);
  const search = (what: string) => target.A.execute({ type: "search", what }) as Promise<string>;
  assert.equal(await search("TESSA STONE"), '"TESSA STONE" is a person (at (3, 0), 3 tiles E); search looks up how things are made');
  send({ type: "PU", updates: [{ ...pu(40, 20, 0, 6, true), doneMovingSeq: 1 }] });
  assert.equal(target("TESSA STONE"), "TESSA STONE is not in view; last seen at (20, 0), just now");
  assert.equal(target("tessa"), "TESSA STONE is not in view; last seen at (20, 0), just now", "her first name too");
  assert.equal(await search("TESSA STONE"), '"TESSA STONE" is a person (not in view; last seen at (20, 0), just now); search looks up how things are made');
  // the server stops sending her (PO): still known, still the place she left our view at
  send({ type: "PO", ids: [40] } as never);
  assert.equal(target("TESSA STONE"), "TESSA STONE is not in view; last seen at (20, 0), just now");
  // our own name; a stranger's name we never learned; a thing
  assert.equal(await search("MARA STONE"), '"MARA STONE" is you; search looks up how things are made');
  assert.equal(await search("WREN OAK"), 'nothing is called "WREN OAK"', "a name this character has not learned is not given away");
  assert.match(await search("Sharp Stone"), /^MAKING SHARP STONE/);
  // someone in view whose name is not known keeps the list of who is there
  assert.match(target("WREN OAK") as string, /^nobody in view is "WREN OAK"; people in view: /);
});
