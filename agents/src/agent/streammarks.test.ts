// The stream's marks (viewer only): AgentView.thinking and AgentView.emote. Nothing here reaches an agent's prompt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { World, EMOTE_NAMES, EMOTE_WORDS } from "../game/world.ts";
import { Agent, emoteView } from "./agent.ts";
import type { PlayerUpdate } from "../protocol/types.ts";

const gd = new GameData();

test("EMOTE_WORDS: one entry per emote index; homesick/home relief and the hidden ones are not shown", () => {
  assert.equal(EMOTE_WORDS.length, EMOTE_NAMES.length);
  for (const i of [19, 28, 33, 39]) assert.equal(EMOTE_WORDS[i], null, String(i));
  assert.equal(EMOTE_WORDS[36], "wave");
  assert.equal(EMOTE_WORDS[31], "starving");
});

test("emoteView: the latest emote the game showed on a character, with the wall time it arrived; cleared by the server", () => {
  const w = new World(gd, {});
  assert.deepEqual(emoteView(w, 7), {});
  const before = Date.now();
  w.handle({ type: "PE", emotes: [{ id: 7, emot: 36 }] });
  const v = emoteView(w, 7).emote!;
  assert.equal(v.word, "wave");
  assert.ok(v.at >= before && v.at <= Date.now());
  w.handle({ type: "PE", emotes: [{ id: 7, emot: 28 }] });
  assert.deepEqual(emoteView(w, 7), {}, "homesick is the stream's cue already");
  w.handle({ type: "PE", emotes: [{ id: 7, emot: 0 }] });
  assert.equal(emoteView(w, 7).emote!.word, "happy");
  w.handle({ type: "PE", emotes: [{ id: 7, emot: -1 }] });
  assert.deepEqual(emoteView(w, 7), {});
});

test("AgentView.thinking: set only while a thinking turn runs; the emote rides along", () => {
  const EMPTY = { id: 0, contained: [] };
  const pu = (id: number): PlayerUpdate => ({
    id, displayId: 19, facing: 0, action: false, actionTarget: [0, 0], held: EMPTY, heldOriginValid: false, heldOrigin: [0, 0], heldTransitionSourceId: 0, heat: 0.5,
    doneMovingSeq: 0, forced: false, x: 0, y: 0, age: 20, ageRate: 60, moveSpeed: 3.75, clothing: [EMPTY, EMPTY, EMPTY, EMPTY, EMPTY, EMPTY], justAte: false, lastAteId: 0, responsibleId: -1, heldYum: false, heldLearned: false,
  });
  const w = new World(gd, {});
  w.handle({ type: "PU", updates: [pu(3)] });
  assert.equal(w.selfId, 3);
  const a = Object.create(Agent.prototype) as Agent;
  const set = (v: Record<string, unknown>) => Object.assign(a as unknown as Record<string, unknown>, v);
  set({ id: "a01", lifeIndex: 1, status: "alive", world: w, body: { heldName: () => "nothing" }, goal: null, lastThought: null, lastAction: null, lastSaid: null, thinkJob: null });
  assert.equal(a.view().thinking, undefined);
  set({ thinkJob: { ended: false } });
  assert.equal(a.view().thinking, true);
  set({ thinkJob: { ended: true } });
  assert.equal(a.view().thinking, undefined);
  w.handle({ type: "PE", emotes: [{ id: 3, emot: 35 }] });
  assert.equal(a.view().emote?.word, "wait");
});
