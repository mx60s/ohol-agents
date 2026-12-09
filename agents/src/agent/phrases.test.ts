// Who a special phrase applied to (phrases.ts; agent.ts phraseOutcome): the "phrase" event and the speaker's result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import { parseMessage } from "../protocol/messages.ts";
import { exileChanges, exileSnapshot, phraseKind } from "./phrases.ts";
import { Agent } from "./agent.ts";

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

/** a world whose own player is `self`, named `name` */
function lifeWorld(self: number, name: string) {
  const w = new World(gd, {});
  w.selfId = self;
  w.players.set(self, { id: self, name, ancestors: [], held: { id: 0, contained: [] } } as never);
  return w;
}

test("a phrase said on a life's last turn (study arms): written with that life's id and name when it ends, never in the next life", async () => {
  const events: { kind: string; playerId: number | null; name: string | null; text: string; data: { phrase: Record<string, unknown> } }[] = [];
  const log = { emitEvent: (kind: string, e: Record<string, unknown>) => { events.push({ kind, ...e } as (typeof events)[number]); return {}; }, write: () => {} };
  const cfg = { runId: "t", recipeHints: false, llmModel: "fake", decisionIntervalMs: 50, memoryMode: "per-life", memorySummary: false, resultHints: false, oholHost: "127.0.0.1", oholPort: 1 };
  const llm = { overBudget: false, async complete() { throw new Error("no calls"); } };
  const a = new Agent("a1", cfg as never, gd, llm as never, log as never, undefined, {});
  const A = a as unknown as Record<string, any>;
  // life 1: #5 MARA STONE redeems; #7 had been exiled by her
  const w1 = lifeWorld(5, "MARA STONE");
  w1.handle(ex("7 -1", "7 5"));
  A.world = w1;
  const before = { leaderBefore: undefined, exBefore: exileSnapshot(w1.exiledBy), orderSeq: 0, heardBefore: new Set() };
  assert.equal(await A.phraseOutcome("redeem", "I REDEEM YOU", 5, before), "", "no wait in the study arms");
  assert.equal(events.filter((e) => e.kind === "phrase").length, 0);
  // the server's answer arrives, then she dies: the record is written as the life ends, as hers
  w1.handle(ex("7 -1"));
  w1.dead = true;
  A.hooks.loginFailed = () => {};
  A.cfg.turnClock = true; // no pause after the life
  await A.playLife(w1, { closed: true, close() {} });
  const ph = events.filter((e) => e.kind === "phrase");
  assert.equal(ph.length, 1);
  assert.equal(ph[0].playerId, 5);
  assert.equal(ph[0].name, "MARA STONE");
  assert.deepEqual((ph[0].data.phrase.targets as { playerId: number }[]).map((t) => t.playerId), [7]);
  assert.equal(ph[0].data.phrase.unresolved, undefined);
  // life 2 (#9, a world where many are exiled): a decision there writes nothing for the old phrase
  const w2 = lifeWorld(9, "LYRA OAK");
  w2.handle(ex("11 -1", "11 3", "12 -1", "12 4"));
  A.world = w2;
  A.flushPhrase();
  assert.equal(events.filter((e) => e.kind === "phrase").length, 1);
  // a phrase whose life ended with no end of play (the process went on to a new login): unresolved, as its own life's
  A.world = w1;
  w1.dead = false;
  await A.phraseOutcome("redeem", "I REDEEM YOU", 5, { ...before, exBefore: exileSnapshot(w2.exiledBy) });
  A.world = w2;
  await assert.rejects(A.live());
  const ph2 = events.filter((e) => e.kind === "phrase");
  assert.equal(ph2.length, 2);
  assert.equal(ph2[1].playerId, 5);
  assert.equal(ph2[1].name, "MARA STONE");
  assert.equal(ph2[1].data.phrase.unresolved, true);
  assert.deepEqual(ph2[1].data.phrase.targets, []);
  assert.match(ph2[1].text, /unresolved/);
  assert.equal(A.pendingPhrase, null);
});
