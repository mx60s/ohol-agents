// REMEMBER_DEDUP (off by default; a proposal): a near-duplicate note replaces the old one in place, a full list says
// only that the oldest went, and the "remember" field says what notes are for. Off: unchanged, byte for byte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KeptMemory, nearDuplicate, charSimilarity } from "./kept.ts";
import { systemPromptFor, REMEMBER_TEXT, REMEMBER_FIELD, GOAL_FIELD } from "./prompt.ts";

// a 15-year-old's list in the pilot (pilot-nudge-r1, #9 LILY BRIAR), oldest first
const LILY = [
  "I need to be picked up before I starve.",
  "I need to be picked up again to be safe and nursed.",
  "I need to be picked up again to stay warm and safe.",
  "I need to find a creative way to use the gooseberry to impress my mother.",
  "I need to find a flint chip to process the gooseberry.",
  "I should plant the seed in fertile soil near the clay pit.",
  "I should use the flint chip on the gooseberry to make a seed.",
  "I need to find the correct way to use the flint chip on the gooseberry.",
  "I need to find a basket or make one to plant the seed in fertile soil.",
  "I need to find materials to make a basket for planting the gooseberry seed.",
  "I need to find and harvest Milkweed Stalks to make Thread for the basket.",
  "I need to harvest a Milkweed Stalk to make Thread for the basket.",
  "I need to harvest the Milkweed to make more Thread for the basket.",
  "I need to use the Milkweed Stalk to make Thread for the basket.",
  "I need to use my Milkweed Stalk to make Thread for the basket.",
  "I need to find more Milkweed to make Thread for the basket.",
  "I need to find another Milkweed Stalk to make Thread for the basket.",
  "I need to forage for food to survive while waiting for the Milkweed to become a stalk.",
  "I need to wait for the nearest Milkweed to become a stalk so I can make Thread for the basket.",
];

test("the rule catches the seven Thread notes and nothing else in the 15-year-old's list", () => {
  const m = new KeptMemory(null, 25);
  const results = LILY.map((t, i) => m.remember(t, i, true).kind);
  // notes 12-17 each replace the Thread note (11 first, then the newest one in its place)
  assert.deepEqual(results.map((k, i) => [i + 1, k]).filter(([, k]) => k === "updated").map(([i]) => i), [12, 13, 14, 15, 16, 17]);
  assert.equal(m.entries.length, 13);
  assert.equal(m.entries[10].text, LILY[16], "the Thread note keeps its number (11) and holds the newest wording");
  // different notes stay: the babyhood notes, gooseberry/flint, basket materials, waiting for the stalk
  for (const i of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 17, 18]) assert.ok(m.texts.includes(LILY[i]), `note ${i + 1} kept`);
});

test("two places are two facts; numbering copied from the list is ignored; unrelated notes never match", () => {
  assert.equal(nearDuplicate("I will forage at (-287,478) for food to feed Marigold while Aurora watches her.", "I will forage at (-290,482) for food to feed Marigold while Aurora watches her."), 0);
  assert.ok(nearDuplicate("25. I must finally set Lily II down to use the Sharp Stone while keeping her safe and within sight.", "I must finally set Lily II down to use the Sharp Stone while keeping her safe and within sight.") > 0);
  assert.equal(nearDuplicate("LILY is my daughter.", "AMBER is my daughter."), 0);
  assert.equal(nearDuplicate("The pond is east of the camp.", "Berries grow north of the camp."), 0);
  assert.ok(Math.abs(charSimilarity("abcd", "abce") - 0.75) < 1e-9);
});

test("off: exact duplicates as before, near-duplicates added, the old eviction line; on: one line per idea", () => {
  const off = new KeptMemory(null, 2);
  assert.equal(off.remember("I need to harvest a Milkweed Stalk to make Thread for the basket.", 1).kind, "kept");
  assert.equal(off.remember("I need to use the Milkweed Stalk to make Thread for the basket.", 2).kind, "kept");
  const r = off.remember("The pond is east.", 3);
  assert.deepEqual(r, { kind: "kept", dropped: "I need to harvest a Milkweed Stalk to make Thread for the basket." });
  const on = new KeptMemory(null, 25);
  on.remember("I need to harvest a Milkweed Stalk to make Thread for the basket.", 1, true);
  const u = on.remember("I need to use the Milkweed Stalk to make Thread for the basket.", 2, true);
  assert.deepEqual(u, { kind: "updated", old: "I need to harvest a Milkweed Stalk to make Thread for the basket.", index: 1 });
  assert.equal(on.entries[0].t, 2, "the stamp becomes the new note's");
  assert.equal(REMEMBER_TEXT.updated, "you already had a note like this; it was updated");
  assert.equal(REMEMBER_TEXT.droppedOldest, "kept; your oldest note was dropped");
});

test("the system prompt: REMEMBER_DEDUP leaves it unchanged; REMEMBER_WORDING changes only the remember field's words", () => {
  const base = { recipeHints: true, craftMacro: false, turnClock: true, turnGameS: 2.4, timeScale: 1, actionListMax: 4 };
  const plain = systemPromptFor({ ...base });
  assert.equal(systemPromptFor({ ...base, rememberDedup: true } as never), plain);
  assert.equal(systemPromptFor({ ...base, rememberWording: "today" }), plain);
  assert.ok(plain.includes(`"remember":"${REMEMBER_FIELD.today}"`));
  const on = systemPromptFor({ ...base, rememberWording: "examples" });
  assert.ok(on.includes(`"remember":"${REMEMBER_FIELD.examples}"`));
  assert.equal(on.replace(REMEMBER_FIELD.examples, REMEMBER_FIELD.today), plain);
  assert.doesNotMatch(on, /replaces it|your goal already/, "the owner struck both sentences");
  const g = systemPromptFor({ ...base, goalWording: "owner" });
  assert.ok(plain.includes(`"goal":"${GOAL_FIELD.today}"`));
  assert.equal(g.replace(GOAL_FIELD.owner, GOAL_FIELD.today), plain);
});
