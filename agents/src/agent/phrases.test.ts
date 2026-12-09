// Who a special phrase applied to (phrases.ts; agent.ts phraseOutcome): the "phrase" event and the speaker's result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import { parseMessage } from "../protocol/messages.ts";
import { exileChanges, exileSnapshot, phraseKind } from "./phrases.ts";

const gd = new GameData();
const ex = (...lines: string[]) => parseMessage({ type: "EX", lines } as never);

test("phraseKind: follow, exile, redeem, order (with the comma), naming, self-naming; anything else none", () => {
  assert.equal(phraseKind("I FOLLOW YOU"), "follow");
  assert.equal(phraseKind("I FOLLOW LIRA SIRGO"), "follow");
  assert.equal(phraseKind("I EXILE YOU"), "exile");
  assert.equal(phraseKind("I REDEEM YOU"), "redeem");
  assert.equal(phraseKind("ORDER, GATHER BERRIES"), "order");
  assert.equal(phraseKind("ORDER"), null, "no comma: plain speech");
  assert.equal(phraseKind("YOU ARE MIRA"), "naming");
  assert.equal(phraseKind("I AM TASHA"), "self-naming");
  assert.equal(phraseKind("HELLO"), null);
  assert.equal(phraseKind("I EXILED NOBODY"), null);
});

test("EX messages: who exiled whom; exileChanges finds the speaker's exile and a redemption", () => {
  const w = new World(gd, {});
  w.handle(ex("7 -1", "7 3"));
  assert.deepEqual([...w.exiledBy.get(7)!], [3]);
  const before = exileSnapshot(w.exiledBy);
  w.handle(ex("7 -1", "7 3", "7 1", "9 -1", "9 1"));
  assert.deepEqual(exileChanges("exile", 1, before, w.exiledBy), [7, 9]);
  assert.deepEqual(exileChanges("exile", 3, before, w.exiledBy), [], "3's exile was there before");
  const mid = exileSnapshot(w.exiledBy);
  w.handle(ex("7 -1", "7 3"));
  assert.deepEqual(exileChanges("redeem", 1, mid, w.exiledBy), [7]);
  w.handle(ex("9 -1"));
  assert.deepEqual(exileChanges("redeem", 1, mid, w.exiledBy), [7, 9]);
});

test("the order notice to its issuer is kept as the order's outcome (follower count), still not shown as heard", () => {
  const w = new World(gd, {});
  w.handle({ type: "MS", text: "AS LADY, YOU ISSUED AN ORDER TO YOUR 3 FOLLOWERS: / GATHER BERRIES" });
  assert.deepEqual(w.orderIssued, { followers: 3, seq: 1 });
  w.handle({ type: "MS", text: "AS LADY, YOU ISSUED AN ORDER TO YOUR 1 FOLLOWER: / COME HOME" });
  assert.deepEqual(w.orderIssued, { followers: 1, seq: 2 });
  assert.equal(w.heard.length, 0);
});
