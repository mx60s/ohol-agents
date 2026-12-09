// Event-driven turns: what wakes an agent, babies not polling, waits ending
// early, wasted turns explained, and the reasoning cap (all with fakes).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { Body } from "../game/body.ts";
import { bodyEvents, speechEvent, birthEvent, deathEvent } from "./salience.ts";
import { Agent } from "./agent.ts";
import type { Config } from "../config.ts";
import type { Llm, LlmResult, ChatMessage } from "./llm.ts";
import type { EventLog } from "../events.ts";

const gd = new GameData();

function family() {
  // mother #1 (20, fertile), her baby #2, an unrelated baby #3 nearby, a man #4
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 0.4, held: 0, female: true, motherId: 1 });
  g.addPlayer({ id: 3, x: 3, y: 0, age: 0.4, held: 0, female: false, motherId: 9 });
  g.addPlayer({ id: 4, x: 2, y: 2, age: 30, held: 0, female: false });
  g.start();
  return g;
}

test("food thresholds: half, quarter (urgent), starving (urgent); only the deepest band reported", () => {
  const g = family();
  const w = g.world;
  const snap = (food: number) => ({ food, cap: 20, carrierId: null });
  assert.deepEqual(bodyEvents(snap(11), snap(10), w).map((e) => [e.reason, e.urgent]), [["your food fell to half (10/20)", false]]);
  assert.deepEqual(bodyEvents(snap(6), snap(5), w).map((e) => e.urgent), [true]);
  assert.match(bodyEvents(snap(11), snap(3), w)[0].reason, /STARVING/);
  assert.equal(bodyEvents(snap(9), snap(8), w).length, 0, "no band crossed");
  assert.equal(bodyEvents(snap(3), snap(9), w).length, 0, "eating is not an alarm");
});

test("being picked up or put down", () => {
  const g = family();
  const s = (carrierId: number | null) => ({ food: 4, cap: 4, carrierId });
  assert.match(bodyEvents(s(null), s(1), g.world)[0].reason, /#1 picked you up/);
  assert.match(bodyEvents(s(1), s(null), g.world)[0].reason, /#1 put you down/);
});

test("speech: own baby's F is urgent, a stranger's baby nearby is not, adult speech nearby wakes, babbling doesn't", () => {
  const g = family();
  const w = g.world;
  const own = speechEvent(w, { t: 0, speakerId: 2, x: 1, y: 0, text: "F" })!;
  assert.ok(own.urgent);
  assert.match(own.reason, /your baby #2 says "F"/);
  const other = speechEvent(w, { t: 0, speakerId: 3, x: 3, y: 0, text: "F" })!;
  assert.equal(other.urgent, false);
  assert.ok(speechEvent(w, { t: 0, speakerId: 4, x: 2, y: 2, text: "HELLO THERE" }));
  assert.equal(speechEvent(w, { t: 0, speakerId: 3, x: 3, y: 0, text: "MA" }), null, "baby babble isn't salient");
  assert.equal(speechEvent(w, { t: 0, speakerId: 1, x: 0, y: 0, text: "ME" }), null, "own speech isn't");
});

test("a baby only wakes for its mother, carrier or its name", () => {
  const g = new FakeGame(gd, 2);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 0.4, held: 0, female: true, motherId: 1 });
  g.addPlayer({ id: 4, x: 2, y: 2, age: 30, held: 0, female: false });
  g.start();
  assert.ok(speechEvent(g.world, { t: 0, speakerId: 1, x: 0, y: 0, text: "YOU ARE LILY" }));
  assert.equal(speechEvent(g.world, { t: 0, speakerId: 4, x: 2, y: 2, text: "NICE WEATHER" }), null);
});

test("births and deaths", () => {
  const g = family();
  const baby = g.world.players.get(2)!;
  assert.ok(birthEvent(g.world, baby)!.urgent);
  assert.equal(birthEvent(g.world, g.world.players.get(3)!), null);
  assert.match(deathEvent(g.world, g.world.players.get(4)!)!.reason, /#4 died 2 tiles away/);
});

// --- the agent loop, with a fake world and a fake LLM

function fakeLog(): EventLog & { events: { kind: string; text: string }[] } {
  const events: { kind: string; text: string }[] = [];
  return { events, emitEvent: (kind: string, e: { text: string }) => events.push({ kind, text: e.text }), write: () => {} } as unknown as EventLog & { events: typeof events };
}

const baseCfg = {
  runId: "t", recipeHints: true, craftMacro: true, llmModel: "fake", llmReasoningCap: true, llmDecisionMaxTokens: 800, llmReasoningMaxTokens: 300,
  decisionIntervalMs: 50, babyDecisionIntervalMs: 50, babyIdleMaxMs: 400, decisionCycleMs: 300, memoryMode: "per-life",
};

function agentFor(g: FakeGame, llm: Partial<Llm> = {}, cfg: Record<string, unknown> = {}) {
  const log = fakeLog();
  const a = new Agent("a1", { ...baseCfg, ...cfg } as unknown as Config, gd, { overBudget: false, ...llm } as unknown as Llm, log);
  const A = a as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd);
  A.body.interrupt = () => A.urgentSinceActionStart();
  return { a, A, log };
}

test("a baby with nothing happening idles instead of polling; a salient event wakes it early", async () => {
  const g = new FakeGame(gd, 2);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: -2, female: true });
  g.addPlayer({ id: 2, x: 0, y: 0, age: 0.4, held: 0, female: true, motherId: 1 });
  g.start();
  const { A } = agentFor(g);
  let t0 = Date.now();
  await A.betweenTurns(t0);
  assert.ok(Date.now() - t0 >= 390, "idled for babyIdleMaxMs, not the 50 ms minimum interval");

  A.cfg.babyIdleMaxMs = 10_000;
  t0 = Date.now();
  setTimeout(() => A.noteSalient({ reason: "#1 put you down", urgent: true, t: Date.now() }), 100);
  await A.betweenTurns(t0);
  const dt = Date.now() - t0;
  assert.ok(dt >= 90 && dt < 1000, `woken by the event (${dt} ms)`);
});

test("the minimum interval holds even when an event arrives at once", async () => {
  const g = family();
  const { A } = agentFor(g, {}, { decisionIntervalMs: 300 });
  const t0 = Date.now();
  A.noteSalient({ reason: "x", urgent: true, t: t0 });
  await A.betweenTurns(t0);
  assert.ok(Date.now() - t0 >= 290);
});

test("wait: no model calls while waiting, ended early by a salient event and says why", async () => {
  const g = family();
  const { A } = agentFor(g);
  setTimeout(() => A.noteSalient({ reason: "your baby #2 says \"F\" (hungry)", urgent: true, t: Date.now() }), 100);
  const t0 = Date.now();
  const r = await A.execute({ type: "wait", turns: 4 });
  assert.ok(Date.now() - t0 < 600, "didn't sit out 4 turns (1.2 s)");
  assert.match(r, /waited 0 of 4 turns; woken: your baby #2 says "F"/);
});

test("a family's own newborn and food thresholds are detected from server messages", () => {
  const g = family();
  const { A } = agentFor(g);
  A.checkWorld(g.world); // first look: baby #2 is new to us
  assert.ok(A.pending.some((p: { reason: string }) => /gave birth to #2/.test(p.reason)));
  A.pending.length = 0;
  g.world.handle({ type: "FX", food: { food: 12, capacity: 20, lastAteId: 0, lastAteFillMax: 0, moveSpeed: 1, responsibleId: -1, yumBonus: 0, yumMultiplier: 1 } });
  A.checkWorld(g.world);
  g.world.handle({ type: "FX", food: { food: 9, capacity: 20, lastAteId: 0, lastAteFillMax: 0, moveSpeed: 1, responsibleId: -1, yumBonus: 0, yumMultiplier: 1 } });
  A.checkWorld(g.world);
  assert.ok(A.pending.some((p: { reason: string }) => /half/.test(p.reason)));
});

test("without PERSON_NAMES the birth alert reads exactly as before, also for a baby that already has a name (a reconnect)", () => {
  const g = family();
  g.world.handle({ type: "NM", names: [{ id: 2, first: "LYRA", last: "STONE" }] } as never);
  const { A } = agentFor(g);
  A.checkWorld(g.world);
  const birth = A.pending.find((p: { reason: string }) => /gave birth/.test(p.reason));
  assert.equal(birth?.reason, 'you gave birth to #2: pick the baby up now, and name her or him while you hold the baby by saying "YOU ARE <FIRST NAME>"');
});

function reply(text: string, finishReason = "stop"): LlmResult {
  return { text, promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason };
}

test("wasted turns are explained in the next observation's history", async () => {
  const g = family();
  const replies = ['{"thought":"hmm"}', '{"action":{"type":"teleport"}}', '{"action":{"type":"use","x":1}}', "I think I will go north", '{"thought":"ok","action":{"type":"craft"}}'];
  const { A } = agentFor(g, { chat: async () => reply(replies.shift()!) });
  for (let i = 0; i < 5; i++) await A.turn();
  const results = A.history.map((h: { result: string }) => h.result);
  assert.match(results[0], /no "action", so you did nothing/);
  assert.match(results[1], /unknown action type "teleport"; valid types: .*craft/);
  assert.match(results[2], /"use" needs numeric "x" and "y"/);
  assert.match(results[3], /wasted turn: your reply had no JSON object/);
  assert.match(results[4], /"craft" needs "item"/);
});

test("reasoning cap: a mild reasoning budget (300) inside 800 tokens, effort low when the budget is 0; a model that ignores it gets one full retry", async () => {
  const g = family();
  const calls: { maxTokens?: number; extra?: Record<string, unknown> }[] = [];
  const queue = [reply('{"thought":"I am thinking a lot', "length"), reply('{"thought":"ok","action":{"type":"wait","turns":1}}')];
  const { A } = agentFor(g, {
    chat: async (_m: ChatMessage[], opts: { maxTokens?: number; extra?: Record<string, unknown> } = {}) => {
      calls.push(opts);
      return queue.shift()!;
    },
  }, { llmModel: "fake-ignores-effort" });
  const r = await A.decide([]);
  assert.deepEqual(calls[0], { maxTokens: 800, extra: { reasoning: { max_tokens: 300 } } });
  assert.deepEqual(calls[1], {}, "retried without the cap");
  assert.match(r.text, /wait/);

  const calls2: { extra?: Record<string, unknown> }[] = [];
  const { A: B } = agentFor(g, {
    chat: async (_m: ChatMessage[], opts: { extra?: Record<string, unknown> } = {}) => {
      calls2.push(opts);
      return reply('{"action":{"type":"eat"}}');
    },
  }, { llmModel: "fake-2", llmReasoningMaxTokens: 0 });
  await B.decide([]);
  assert.deepEqual(calls2[0].extra, { reasoning: { effort: "low" } });
});

test("dangerous animals: one urgent event per kind within the radius, saying what and where; repeated after the cooldown in rounds, when it comes 2 tiles closer, or every round for a chaser within its jump", async () => {
  const { dangerEvents } = await import("./salience.ts");
  const WOLF = gd.idByName("Wolf")!, BOAR = gd.idByName("Wild Boar")!, STONE = gd.idByName("Stone")!;
  const at = (tiles: [number, number, number][]) => {
    const g = new FakeGame(gd);
    g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
    for (const [x, y, id] of tiles) g.setTile(x, y, id);
    g.start();
    return g.world;
  };
  const o = { radius: 5, cooldownRounds: 5 };
  const alerts = new Map();
  assert.deepEqual(dangerEvents(at([[6, 0, WOLF], [1, 0, STONE]]), gd, alerts, 0, o), [], "6 tiles out: beyond the radius; a stone is no animal");
  const e = dangerEvents(at([[4, 0, WOLF], [5, 1, WOLF], [-2, -3, BOAR]]), gd, alerts, 1, o, 1000);
  assert.deepEqual(e.map((x) => x.reason).sort(), ["a wild boar is 3 tiles away to the south-west, at (-2, -3)", "a wolf is 4 tiles away to the east, at (4, 0)"]);
  assert.ok(e.every((x) => x.urgent && x.t === 1000));
  // the same wolf a turn later, a tile closer: no new event (a nearby animal must not interrupt every turn)
  assert.deepEqual(dangerEvents(at([[3, 0, WOLF]]), gd, alerts, 2, o), []);
  // 2 tiles closer than when the agent was warned: warned again
  assert.deepEqual(dangerEvents(at([[0, 2, WOLF]]), gd, alerts, 3, o).map((x) => x.reason), ["a wolf is 2 tiles away to the north, at (0, 2)"]);
  // staying there: nothing until the cooldown (5 rounds of the run) has passed
  assert.deepEqual(dangerEvents(at([[0, 2, WOLF]]), gd, alerts, 7, o), []);
  assert.equal(dangerEvents(at([[0, 2, WOLF]]), gd, alerts, 8, o).length, 1);
  assert.deepEqual(dangerEvents(at([[0, 0, WOLF]]), gd, new Map(), 0, o).map((x) => x.reason), ["a wolf is right here, at (0, 0)"]);
  assert.deepEqual(dangerEvents(at([[1, 0, WOLF]]), gd, new Map(), 0, { ...o, radius: 0 }), [], "radius 0 = off");
  assert.match(dangerEvents(at([[0, -1, gd.idByName("Mosquito Swarm")!]]), gd, new Map(), 0, o)[0].reason, /^a mosquito swarm is 1 tile away to the south/);
  // an animal that chases people (Hungry Grizzly Bear: move type chase), within its jump: every round, never twice in one
  const BEAR = gd.idByName("Hungry Grizzly Bear")!;
  assert.equal(gd.animalMove(BEAR), "chase");
  assert.equal(gd.animalMove(WOLF), "flee");
  assert.equal(gd.animalMove(gd.idByName("Mosquito Swarm")!), "random");
  const bear = new Map();
  assert.equal(dangerEvents(at([[3, 3, BEAR]]), gd, bear, 10, o).length, 1);
  assert.equal(dangerEvents(at([[3, 3, BEAR]]), gd, bear, 10, o).length, 0, "the same round");
  assert.equal(dangerEvents(at([[3, 3, BEAR]]), gd, bear, 11, o).length, 1, "the next round");
  assert.equal(dangerEvents(at([[5, 0, BEAR]]), gd, bear, 12, o).length, 0, "beyond its jump: the cooldown applies");
  // a fleeing wolf staying 3 tiles away: not every round
  const wolf = new Map();
  assert.equal(dangerEvents(at([[3, 0, WOLF]]), gd, wolf, 10, o).length, 1);
  assert.equal(dangerEvents(at([[3, 0, WOLF]]), gd, wolf, 11, o).length, 0);
});

test("your own wound or sickness appearing is urgent: who wounded you and with what, or what you caught; once", async () => {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.start();
  const w = g.world;
  const s0 = { food: 10, cap: 20, carrierId: null, held: 0 };
  const knife = { ...s0, held: gd.idByName("Gushing Knife Wound")! };
  assert.deepEqual(bodyEvents(s0, knife, w, 5, undefined, gd).map((e) => [e.reason, e.urgent]), [["you were wounded: Gushing Knife Wound", true]]);
  assert.deepEqual(bodyEvents(knife, knife, w, 5, undefined, gd), [], "once");
  const fever = { ...s0, held: gd.idByName("Yellow Fever")! };
  assert.deepEqual(bodyEvents(s0, fever, w, 5, undefined, gd).map((e) => [e.reason, e.urgent]), [["you caught Yellow Fever", true]]);
  assert.deepEqual(bodyEvents(s0, { ...s0, held: gd.idByName("Stone")! }, w, 5, undefined, gd), [], "picking something up is no event");
  // with an attacker seen next to us
  const g2 = new FakeGame(gd);
  g2.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: gd.idByName("Bite Wound")!, female: true });
  g2.setTile(1, 0, gd.idByName("Wolf")!);
  g2.start();
  assert.match(bodyEvents(s0, { ...s0, held: gd.idByName("Bite Wound")! }, g2.world, 5, undefined, gd)[0].reason, /^a Wolf wounded you \(Bite Wound\)$/);
});

test("someone starting an attack on you (PJ, sent only to the target) is urgent; giving up is noted; no repeat in a round", async () => {
  const { posseEvent } = await import("./salience.ts");
  const g = family();
  g.players.get(4)!.held = gd.idByName("Knife")!;
  const w = g.world;
  w.handle({ type: "PU", updates: [(g as any).pu(g.players.get(4)!)] });
  const seen = new Map<number, number>();
  assert.deepEqual(posseEvent(w, gd, 4, 1, seen, 3, 9), { reason: "#4 is coming to kill you (holding a Knife)", urgent: true, t: 9, key: "posse:4" });
  assert.equal(posseEvent(w, gd, 4, 1, seen, 3, 9), null, "the same round");
  assert.deepEqual(posseEvent(w, gd, 4, 0, seen, 4, 9), { reason: "#4 is no longer coming at you", urgent: false, t: 9 });
  assert.equal(posseEvent(w, gd, 4, 0, seen, 5, 9), null, "nothing to end");
  assert.equal(posseEvent(w, gd, 4, 2, seen, 5, 9), null, "someone else's target (never sent to us anyway)");
  // the message reaches the world and the event
  const { parseMessage } = await import("../protocol/messages.ts");
  assert.deepEqual(parseMessage({ type: "PJ", lines: ["4 1"] } as any), { type: "PJ", killerId: 4, targetId: 1 });
});

test("a fight nearby: the server's wound notice and a wound appearing in someone's hands are urgent within 5 tiles, noted farther out", async () => {
  const { fightNoticeEvent, othersWoundEvents } = await import("./salience.ts");
  const g = family();
  const w = g.world;
  w.handle({ type: "NM", names: [{ id: 4, name: "TOM SMITH" }] } as any);
  w.players.get(4)!.name = "TOM SMITH";
  const notice = (text: string) => fightNoticeEvent(w, { t: 0, speakerId: null, x: 0, y: 0, text, notice: true }, 7);
  assert.deepEqual(notice("ANA LEE HAS JUST WOUNDED TOM SMITH / WITH THE KNIFE."), { reason: "ANA LEE HAS JUST WOUNDED TOM SMITH WITH THE KNIFE (2 tiles away)", urgent: true, t: 7 });
  assert.deepEqual(notice("ANA LEE HAS JUST WOUNDED BOB ROE / WITH THE KNIFE."), { reason: "ANA LEE HAS JUST WOUNDED BOB ROE WITH THE KNIFE", urgent: false, t: 7 }, "victim not in view");
  assert.equal(notice("YOUR FOLLOWERS: 3"), null);
  const seen = new Map<number, number>();
  assert.deepEqual(othersWoundEvents(w, gd, seen, 12, 7), [], "first look: nothing appeared");
  w.players.get(4)!.held = { id: gd.idByName("Gushing Knife Wound")!, contained: [] } as any;
  assert.deepEqual(othersWoundEvents(w, gd, seen, 12, 7), [{ reason: "#4 was wounded (Gushing Knife Wound), 2 tiles away", urgent: true, t: 7 }]);
  assert.deepEqual(othersWoundEvents(w, gd, seen, 12, 7), [], "once per wound");
});

test("a dangerous animal coming close ends the rest of an action list, and the next turn says what was not done and why", async () => {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.setTile(2, 0, gd.idByName("Stone")!);
  g.setTile(4, 0, gd.idByName("Big Hard Rock")!);
  g.food = 15;
  g.start();
  const replies = ['{"actions":[{"type":"use","x":2,"y":0},{"type":"use","x":4,"y":0},{"type":"drop"}]}', '{"action":{"type":"wait"}}'];
  const seen: string[] = [];
  const llm = {
    overBudget: false,
    chat: async (m: ChatMessage[]) => {
      seen.push(String(m[m.length - 1].content));
      return { text: replies.shift() ?? '{"action":{"type":"wait"}}', promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "m", finishReason: "stop" } as LlmResult;
    },
  } as unknown as Llm;
  const log = { emitEvent: () => {}, write: () => {} } as unknown as EventLog;
  const cfg = { runId: "t", recipeHints: false, llmModel: "m", llmReasoningCap: false, decisionIntervalMs: 0, babyDecisionIntervalMs: 0, babyIdleMaxMs: 400, decisionCycleMs: 0, memoryMode: "per-life", actionListMax: 4, dangerAlertTiles: 5, dangerAlertCooldownTurns: 5 };
  const a = new Agent("a1", cfg as unknown as Config, gd, llm, log);
  const A = a as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd);
  A.body.interrupt = () => A.urgentSinceActionStart();
  A.sleepInterruptible = async () => {};
  const exec = A.execute.bind(A);
  let first = true;
  A.execute = async (x: unknown) => {
    const r = await exec(x);
    if (first) {
      first = false;
      // a wolf comes within 4 tiles while step 1 runs (the agent stands at (1, 0) by then)
      g.setTile(-3, 1, gd.idByName("Wolf")!);
      g.world.handle((g as any).mx(-3, 1));
      A.checkWorld(g.world);
      A.checkWorld(g.world); // more server messages: no second warning
    }
    return r;
  };
  await A.turn();
  const lines = A.history.map((h: { action: string; result: string }) => `${h.action} -> ${h.result}`);
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.equal(lines[1], "(not done: use (4, 0), drop) -> skipped because something happened: a wolf is 4 tiles away to the west, at (-3, 1); ran step 1 of 3");
  assert.equal(A.pending.filter((p: { reason: string }) => /wolf/.test(p.reason)).length, 1);
  await A.turn();
  assert.match(seen[1], /- just now: \(not done: use \(4, 0\), drop\) -> skipped because something happened: a wolf is 4 tiles away to the west, at \(-3, 1\); ran step 1 of 3/);
  assert.match(seen[1], /== JUST HAPPENED ==\n- a wolf is 4 tiles away to the west, at \(-3, 1\)/);
});

/** an agent on a FakeGame whose walks take time, a Hungry Grizzly Bear (chases people) 3 tiles west, told to walk east */
function chased() {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.setTile(-3, 0, gd.idByName("Hungry Grizzly Bear")!);
  g.food = 15;
  g.start();
  g.walkMsPerTile = g.world.walkMs(1);
  const llm = {
    overBudget: false,
    chat: async () => ({ text: '{"action":{"type":"go","x":10,"y":0}}', promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "m", finishReason: "stop" }) as LlmResult,
  } as unknown as Llm;
  const log = { emitEvent: () => {}, write: () => {} } as unknown as EventLog;
  const cfg = { runId: "t", recipeHints: false, llmModel: "m", llmReasoningCap: false, decisionIntervalMs: 0, babyDecisionIntervalMs: 0, babyIdleMaxMs: 400, decisionCycleMs: 0, memoryMode: "per-life", actionListMax: 4, dangerAlertTiles: 5, dangerAlertCooldownRounds: 5 };
  const A = new Agent("a1", cfg as unknown as Config, gd, llm, log) as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd);
  A.body.interrupt = () => A.urgentSinceActionStart();
  A.sleepInterruptible = async () => {};
  let round = 1;
  A.round = () => round;
  A.checkWorld(g.world); // the bear is seen (and the agent warned) before it decides
  // every 150 ms a new round of the run: a chaser within its jump is alerted again each round
  const tick = (each: (n: number) => void) => {
    let n = 0;
    const t = setInterval(() => {
      round++;
      each(++n);
      A.checkWorld(g.world);
    }, 150);
    return () => clearInterval(t);
  };
  return { g, A, tick };
}

test("a chasing animal the agent already knew of, no closer than at the start: its repeat alerts don't stop the walk (a full leg away), but show next turn", async () => {
  const { g, A, tick } = chased();
  const stop = tick(() => {});
  try {
    await A.turn();
  } finally {
    stop();
  }
  const lines = A.history.map((h: { action: string; result: string }) => `${h.action} -> ${h.result}`);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /^go \(10, 0\) -> arrived \(your path passed within 4 tiles of a Hungry Grizzly Bear/);
  assert.equal(g.moves.length, 1, `one leg, never stopped: ${g.moves.join(" | ")}`);
  assert.ok(A.pending.filter((p: { reason: string }) => /hungry grizzly bear is 3 tiles away/.test(p.reason)).length >= 2, "the repeats are still there for JUST HAPPENED");
});

test("the same animal coming closer than at the start does stop the walk", async () => {
  const { g, A, tick } = chased();
  const BEAR = gd.idByName("Hungry Grizzly Bear")!;
  const stop = tick((n) => {
    if (n !== 2) return;
    g.setTile(-3, 0, 0);
    g.setTile(-1, 0, BEAR);
    g.world.handle((g as any).mx(-3, 0));
    g.world.handle((g as any).mx(-1, 0));
  });
  try {
    await A.turn();
  } finally {
    stop();
  }
  const lines = A.history.map((h: { action: string; result: string }) => `${h.action} -> ${h.result}`);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^go \(10, 0\) -> stopped walking at \(\d+,0\): a hungry grizzly bear is 1 tile away to the west, at \(-1, 0\) \(your path passed/);
  assert.equal(g.moves.length, 2, "the walk was replaced by a one-tile stop");
});

test("other repeating urgent events can't pin an agent either: a baby crying again or the same attacker again stops nothing known at the start; a new one does", () => {
  const { A } = chased();
  A.noteSalient({ reason: 'your baby #2 says "F" (hungry; holding it nurses it)', urgent: true, t: 1, key: "cry:2" });
  A.noteSalient({ reason: "#4 is coming to kill you", urgent: true, t: 1, key: "posse:4" });
  // known = in the observation the decision was made from
  A.observed(A.world, A.pending.splice(0));
  A.startAction();
  assert.equal(A.interrupts({ reason: "again", urgent: true, t: 2, key: "cry:2" }), false);
  assert.equal(A.interrupts({ reason: "again", urgent: true, t: 2, key: "posse:4" }), false);
  assert.equal(A.interrupts({ reason: "another baby", urgent: true, t: 2, key: "cry:3" }), true);
  assert.equal(A.interrupts({ reason: "a new attacker", urgent: true, t: 2, key: "posse:5" }), true);
  assert.equal(A.interrupts({ reason: "you are STARVING", urgent: true, t: 2 }), true, "events without a key always stop");
  // seen before but not in the observation the decision was made from: not known, a repeat stops
  A.noteSalient({ reason: 'your baby #7 says "F"', urgent: true, t: 3, key: "cry:7" });
  A.startAction();
  assert.equal(A.interrupts({ reason: "again", urgent: true, t: 4, key: "cry:7" }), true);
});
