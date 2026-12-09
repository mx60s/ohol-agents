// Server metadata on speech lines (*leader, *follower, *baby, *map) is for the client's arrows, not words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readSpeechTags } from "./world.ts";
import { spawnSync } from "node:child_process";

test("an order keeps its words and names the nearest follower; tags are stripped", () => {
  assert.deepEqual(readSpeechTags("ORDER, PICK UP BABY *follower 3 *map 82 15 0"), { text: "ORDER, PICK UP BABY", notice: null, followerId: 3, map: { x: 82, y: 15, ageS: 0 } });
  assert.deepEqual(readSpeechTags("HELLO THERE"), { text: "HELLO THERE", notice: null, followerId: null });
  assert.deepEqual(readSpeechTags("THIS WAY *map 4 -9 1794900000"), { text: "THIS WAY", notice: null, followerId: null, map: { x: 4, y: -9, ageS: 1794900000 } });
  assert.equal(readSpeechTags("MY LADY *leader 2 *map 82 15").pointerId, 2);
});

test("private pointer lines become notices: leader, new baby, others", () => {
  assert.equal(readSpeechTags("MY LADY *leader 2 *map 82 15").notice, "Your leader is #2 (your lady).");
  assert.equal(readSpeechTags("MY BARON *leader 17 *map -3 4\n#").notice, "Your leader is #17 (your baron).");
  assert.equal(readSpeechTags("A NEW OFFSPRING BABY *baby 43 *map -279 -17").notice, "A NEW OFFSPRING BABY (a new baby in your family: #43)");
  assert.equal(readSpeechTags("EXPERT *expert 9 *map 1 2").notice, "EXPERT (an expert: #9)");
});

import { FakeGame } from "./fakeGame.ts";
import { GameData } from "./gameData.ts";

test("a heard naming line is marked with who it named once the name arrives", () => {
  const g = new FakeGame(new GameData());
  g.addPlayer({ id: 1, x: 0, y: 0, age: 10, held: 0, female: false });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 22, held: -3, female: true });
  g.addPlayer({ id: 3, x: 1, y: 0, age: 0.1, held: 0, female: true, motherId: 2 });
  g.start();
  g.world.handle({ type: "PS", says: [{ id: 2, isCurse: false, text: "YOU ARE AURORA BREEZE" }] });
  g.world.handle({ type: "PS", says: [{ id: 2, isCurse: false, text: "AURORA IS HUNGRY" }] });
  g.world.handle({ type: "NM", names: [{ id: 3, first: "AURORA", last: "BREEZE" }] });
  const texts = g.world.heard.map((h) => h.text);
  assert.ok(texts.includes("YOU ARE AURORA BREEZE"), texts.join(" | "));
  assert.ok(texts.includes("AURORA IS HUNGRY"), "a later line that only mentions the name is left alone");
  assert.deepEqual(g.world.heard.filter((h) => h.named != null).map((h) => [h.text, h.named]), [["YOU ARE AURORA BREEZE", 3]]);
  // a renamed (already named) player doesn't mark anything
  g.world.handle({ type: "NM", names: [{ id: 3, first: "AURORA", last: "BREEZE" }] });
  assert.equal(g.world.heard.filter((h) => h.named != null).length, 1);
});

test("someone else's identical self-introduction or a translated line cannot name the founder", () => {
  const g = new FakeGame(new GameData());
  g.addPlayer({ id: 1, x: 0, y: 0, age: 14, held: 0, female: true });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 14, held: 0, female: true });
  g.start();
  const w = g.world;
  w.handle({ type: "NM", names: [{ id: 1, first: "?", last: "HALL" }, { id: 2, first: "?", last: "BIRCH" }] });
  w.handle({ type: "PS", says: [
    { id: 1, isCurse: false, text: "I AM LUNA" },
    { id: 2, isCurse: false, text: "SKOO EM ASH" },
    { id: 1, isCurse: false, text: "YOU ARE LUNA" },
  ] });
  w.handle({ type: "NM", names: [{ id: 2, first: "LUNA", last: "BIRCH" }] });
  assert.ok(w.heard.every((h) => h.named == null));
  w.handle({ type: "NM", names: [{ id: 1, first: "LUNA", last: "HALL" }] });
  assert.deepEqual(w.heard.map((h) => h.named), [1, undefined, undefined]);
  assert.equal(w.self!.name, "LUNA HALL");
});

test("a naming report leaves the speaker unmarked when the words fit two speakers or two targets", () => {
  const g = new FakeGame(new GameData());
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 20, held: 0, female: true });
  g.start();
  const w = g.world;
  w.handle({ type: "PS", says: [{ id: 1, isCurse: false, text: "YOU ARE ADA" }, { id: 2, isCurse: false, text: "YOU ARE ADA" }] });
  w.handle({ type: "NM", names: [{ id: 3, first: "ADA", last: "HALL" }] });
  w.handle({ type: "PS", says: [{ id: 1, isCurse: false, text: "YOU ARE KAI" }] });
  w.handle({ type: "NM", names: [{ id: 4, first: "KAI", last: "HALL" }, { id: 5, first: "KAI", last: "BIRCH" }] });
  assert.ok(w.heard.every((h) => h.named == null));
});

test("a map's mark survives parsing: place and age (server: ' *map x y age_seconds' on the reader's own line)", () => {
  assert.deepEqual(readSpeechTags(":BERRIES HERE *map -120 45 3600").map, { x: -120, y: 45, ageS: 3600 });
  assert.equal(readSpeechTags(":BERRIES HERE *map -120 45 3600").text, ":BERRIES HERE");
  assert.deepEqual(readSpeechTags("MY MOTHER LIRA *mother 7 *map 30 -2").map, { x: 30, y: -2, ageS: null });
  assert.equal(readSpeechTags("MY MOTHER LIRA *mother 7 *map 30 -2").notice, "Your mother is #7 (LIRA).");
  assert.equal(readSpeechTags("MY 'OAK HILL' PROPERTY *prop 0 *map 5 5").notice, "Your property 'OAK HILL'.");
  assert.equal(readSpeechTags("MY 'OAK HILL' PROPERTY *prop 0 *map 5 5").pointerId, null);
});

test("reading aloud (':TEXT') is reading, not speech: from what, the map's place; others' readings; nobody is named by it", () => {
  const gd = new GameData();
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 30, held: gd.idByName("Written Paper")!, female: false });
  g.addPlayer({ id: 2, x: 3, y: 0, age: 22, held: 0, female: true });
  g.start();
  g.world.handle({ type: "PS", says: [{ id: 1, isCurse: false, text: ":BERRIES BY THE POND *map 10 -20 7200" }] });
  const mine = g.world.heard.at(-1)!;
  assert.equal(mine.read, true);
  assert.equal(mine.text, "BERRIES BY THE POND");
  assert.equal(mine.readFrom, "Written Paper");
  assert.deepEqual(mine.map, { x: 10, y: -20, ageS: 7200 });
  g.world.handle({ type: "PS", says: [{ id: 2, isCurse: false, text: ":I AM LIRA STONE" }] });
  const hers = g.world.heard.at(-1)!;
  assert.equal(hers.read, true);
  assert.equal(hers.map, undefined);
  g.world.handle({ type: "NM", names: [{ id: 2, first: "LIRA", last: "STONE" }] });
  assert.ok(!g.world.heard.some((h) => h.named != null), "a read line never names anyone");
});

test("pointer answers (MOTH, LEAD, PROP) say where, from the server's mark when the person is out of view; +CUE+ answers are notices", () => {
  const g = new FakeGame(new GameData());
  g.addPlayer({ id: 1, x: 0, y: 0, age: 5, held: 0, female: false });
  g.start();
  g.world.handle({ type: "PS", says: [{ id: 1, isCurse: false, text: "MY MOTHER LIRA *mother 7 *map 30 -2" }] });
  assert.equal(g.world.heard.at(-1)!.text, "Your mother is #7 (LIRA). They are at (30, -2), 30 tiles from you.");
  g.world.handle({ type: "PS", says: [{ id: 1, isCurse: false, text: "MY 'OAK HILL' PROPERTY *prop 0 *map 4 5" }] });
  assert.equal(g.world.heard.at(-1)!.text, "Your property 'OAK HILL'. It is at (4, 5), 5 tiles from you.");
  for (const cue of ["NO MOTHER", "NO LEADER", "EXILED", "NO PROPERTY"]) {
    g.world.handle({ type: "PS", says: [{ id: 1, isCurse: false, text: `+${cue}+` }] });
    assert.equal(g.world.heard.at(-1)!.text, cue);
    assert.equal(g.world.heard.at(-1)!.notice, true);
  }
});

test("OBS_LEGACY=1 with PERSON_NAMES: pointer notices name people as the character does, never #id; without a namer as before", () => {
  const world = new URL("./world.ts", import.meta.url).href;
  const code = `import { readSpeechTags } from ${JSON.stringify(world)};
const who = (id) => id === 2 ? "LYRA STONE" : "the woman with the red rose";
console.log(JSON.stringify([
  readSpeechTags("MY LADY *leader 2 *map 82 15", who).notice,
  readSpeechTags("A NEW OFFSPRING BABY *baby 43 *map -279 -17", who).notice,
  readSpeechTags("MY LADY *leader 2 *map 82 15").notice,
]));`;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { env: { ...process.env, OBS_LEGACY: "1" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const [leader, baby, old] = JSON.parse(r.stdout) as string[];
  assert.equal(leader, "Your leader is LYRA STONE (your lady).");
  assert.match(baby, /the woman with the red rose/);
  assert.doesNotMatch(leader + baby, /#\d/);
  assert.equal(old, "Your leader is #2 (your lady).");
});
