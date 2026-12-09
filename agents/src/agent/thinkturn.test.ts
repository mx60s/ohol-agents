// Thinking turns (THINK_TURN=1; thinkturn.ts): the action, its prompt text, and the turn itself under the turn clock
// (TurnCoordinator + fake server clock + FakeGame + a scripted model): the fixed return round, applying goal /
// remember / thought, the cooldown, the cap, the food and wound gates, interrupts, the deadline drop, death while
// thinking, other agents' decide phases, and THINK_TURN=0 changing nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { FakeClockPort } from "../game/fakeClock.ts";
import { Body } from "../game/body.ts";
import { Agent } from "./agent.ts";
import { TurnCoordinator } from "../turnclock.ts";
import { checkActions, parseReply, validActionTypes } from "./reply.ts";
import { systemPromptFor, thinkPromptOptions, thinkSuffix, THINK_TEXT } from "./prompt.ts";
import { ThinkCooldown, ThinkGate, readThinkReply, thinkTurnProblems } from "./thinkturn.ts";
import { speechEvent } from "./salience.ts";
import { THINKING_MARK } from "./observe.ts";
import { LlmAbortedError, type ChatMessage, type ChatOptions, type Llm } from "./llm.ts";
import type { Config } from "../config.ts";
import type { EventLog } from "../events.ts";

const gd = new GameData();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const base = {
  runId: "t", recipeHints: true, craftMacro: false, llmModel: "fake", llmReasoningCap: false, llmDecisionMaxTokens: 800, llmReasoningMaxTokens: 300,
  decisionIntervalMs: 8000, babyDecisionIntervalMs: 8000, babyIdleMaxMs: 60000, decisionCycleMs: 8000, memoryMode: "per-life", actionListMax: 3,
  turnClock: true, turnGameS: 2.4, timeScale: 1, babyIdleTurns: 10,
};
const thinkCfg = {
  ...base, thinkTurn: true, thinkTurns: 3, thinkTokens: 1800, thinkAnswerTokens: 500, thinkCooldownTurns: 25, thinkMaxConcurrent: 0,
  thinkDeadlineMs: 5000, thinkModel: "route", thinkRememberMax: 2, llmThinkCutIdleMs: 60000,
};

// --- the action and its text

test("reply: think only with the feature on; plan/reflect are aliases; alone or last in a list; off = the same errors as before", () => {
  const r = (v: unknown) => v as Record<string, unknown>;
  assert.deepEqual(checkActions(r({ action: { type: "think" } }), false, 4, true), { steps: [{ type: "think" }], notes: [] });
  for (const t of ["plan", "reflect", "Think"]) assert.equal((checkActions(r({ action: { type: t } }), false, 4, true) as { steps: { type: string }[] }).steps[0].type, "think");
  assert.equal((checkActions(r({ action: { think: {} } }), false, 4, true) as { steps: { type: string }[] }).steps[0].type, "think");
  // last in a list: the steps before it run first
  const last = checkActions(r({ actions: [{ type: "go", x: 1, y: 0 }, { type: "think" }] }), false, 4, true) as { steps: { type: string }[] };
  assert.deepEqual(last.steps.map((s) => s.type), ["go", "think"]);
  // not last: cut there
  const mid = checkActions(r({ actions: [{ type: "go", x: 1, y: 0 }, { type: "think" }, { type: "eat" }] }), false, 4, true) as { steps: { type: string }[]; notes: string[] };
  assert.deepEqual(mid.steps.map((s) => s.type), ["go"]);
  assert.match(mid.notes[0], /step 2 and later not done: "think" can only be the only action or the last one/);
  assert.match((checkActions(r({ actions: [{ type: "think" }, { type: "eat" }] }), false, 4, true) as { error: string }).error, /^step 1: "think" can only be/);
  // off: exactly the old messages
  assert.deepEqual(validActionTypes(false), validActionTypes(false, false));
  assert.ok(!validActionTypes(false).includes("think"));
  assert.ok(validActionTypes(false, true).includes("think"));
  assert.match((checkActions(r({ action: { type: "think" } }), false, 4) as { error: string }).error, /^unknown action type "think"; valid types: use, drop/);
  assert.match((checkActions(r({ action: { type: "plan" } }), false, 4) as { error: string }).error, /^unknown action type "plan"/);
  assert.match((checkActions(r({ action: { think: {} } }), false, 4) as { error: string }).error, /^"action" needs a "type"/);
});

test("prompt: THINK_TURN=0 leaves the system prompt byte-identical; on, one line is added to the action list", () => {
  const plain = systemPromptFor({ ...base });
  const off = systemPromptFor({ ...thinkCfg, thinkTurn: false });
  assert.equal(off, plain);
  // no turn clock: off too
  assert.equal(systemPromptFor({ ...thinkCfg, turnClock: false }), systemPromptFor({ ...base, turnClock: false }));
  const on = systemPromptFor({ ...thinkCfg });
  const added = on.split("\n").filter((l) => !plain.split("\n").includes(l));
  assert.equal(added.length, 1);
  assert.match(added[0], /^- \{"type":"think"\}  spend this turn thinking\. Your body stands still for 3 turns/);
  assert.match(added[0], /less time than one food pip/);
  assert.match(added[0], /a dangerous animal close by/);
  assert.equal(on.replace(`${added[0]}\n`, ""), plain);
  // danger alerts off: not promised
  assert.doesNotMatch(systemPromptFor({ ...thinkCfg, dangerAlertTiles: 0 }), /think".*dangerous animal/);
  const t = thinkPromptOptions(thinkCfg)!;
  assert.match(thinkSuffix(t), /Reply with JSON only: \{"thought":"one short sentence","goal":"[^"]+","remember":"[^"]+up to 2 things\)"\}$/);
  assert.doesNotMatch(thinkSuffix({ ...t, rememberMax: 0 }), /remember/);
});

test("the pilot invites detailed goals but reserves memory and action choices for ordinary turns", () => {
  const common = { ...thinkCfg, actionList: false, actionListMax: 1, goalWording: "owner", rememberWording: "examples" };
  const legacy = systemPromptFor(common);
  const pilot = { ...common, exclusiveActions: true, thinkRememberMax: 0 };
  const prompt = systemPromptFor(pilot);
  assert.match(prompt, /Choose one action for this turn/);
  assert.match(prompt, /You may include one short thought/);
  assert.ok(prompt.includes('{"type":"give","x":X,"y":Y}'));
  const thinking = systemPromptFor(pilot, null, { thinking: true });
  for (const text of [prompt, thinking]) {
    assert.match(text, /one goal or several goals for the foreseeable future/);
    assert.match(text, /why they matter to you and what success would look like/);
    assert.match(text, /spend time in peace near someone from another family/);
    assert.match(text, /co-owner of your nearest owned gate/);
    assert.match(text, /detailed plan with several steps/);
    assert.match(text, /priorities or alternatives/);
  }
  assert.match(prompt, /useful to you years from now/);
  assert.ok(prompt.includes("A stranger whose name you don't know may already have one."));
  assert.doesNotMatch(prompt, /Name yourself as soon as|you are fed only while|1 letter per year/);
  assert.doesNotMatch(prompt, /"goal":"optional|"remember":"optional|"say":"optional|"actions":|It is good to end/);
  assert.ok(prompt.includes("spend this turn thinking. This is a good thing to do when you need a new goal or are facing a complicated situation."));
  assert.ok(prompt.includes("End your thinking turn by setting a goal."));
  assert.doesNotMatch(prompt, /You won't run out of food while thinking|At most once every|takes a separate turn/);
  for (const t of ["say", "goal", "remember", "forget", "think"]) assert.ok(prompt.includes(`- {"type":"${t}"`));
  assert.ok(!systemPromptFor(pilot, null, { child: true }).includes('{"type":"think"}'));
  assert.match(thinking, /This is a thinking turn/);
  assert.match(thinking, /On later turns.*look up recipes/);
  assert.doesNotMatch(thinking, /Choose one action|"action":|"type":|spend this turn thinking|save one memory/);
  assert.equal(systemPromptFor(pilot), prompt);
  assert.equal(systemPromptFor(common, null, { thinking: true }), legacy);
  const suffix = thinkSuffix(thinkPromptOptions(pilot)!);
  assert.deepEqual(Object.keys(JSON.parse(suffix.split("\n").at(-1)!)), ["thought", "goal"]);
  assert.match(suffix, /End this turn by writing what you want to work toward in "goal"/);
  assert.match(suffix, /repeat it exactly/);
  assert.match(suffix, /Include "goal". You may also include a short "thought"/);
  assert.doesNotMatch(suffix, /"action"|"remember"|already chose|stands still/);
  const withNotes = { ...pilot, thinkRememberMax: 1 };
  assert.match(thinkSuffix(thinkPromptOptions(withNotes)!), /"remember":"one memory"/);
  assert.match(systemPromptFor(withNotes), /setting a new goal and\/or saving a memory/);
  assert.match(thinkSuffix(thinkPromptOptions({ ...pilot, thinkRememberMax: 2 })!), /"remember":\["up to 2 memories"\]/);
  assert.equal(systemPromptFor(pilot), prompt);
  assert.equal(systemPromptFor(common), legacy);
  assert.match(legacy, /"goal":"optional/);
});

test("the thinking reply: goal, thought, remember capped, actions noticed; settings that don't fit", () => {
  const r = readThinkReply('{"thought":"slow down","goal":"fire","remember":["a","b","c"],"action":{"type":"go","x":1,"y":1}}', 2);
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual([r.thought, r.goal, r.remember, r.rememberDropped, r.notDone], ["slow down", "fire", ["a", "b"], 1, ["actions"]]);
  }
  const r2 = readThinkReply('{"thought":"x","say":"HELLO","forget":2}', 2);
  assert.ok(r2.ok);
  if (r2.ok) {
    assert.deepEqual(r2.notDone, ["say", "forget"]);
    assert.equal(THINK_TEXT.notDone(r2.notDone), "the words to say and the memories to forget in your reply were not done (you were thinking)");
  }
  assert.equal(readThinkReply("hmm", 2).ok, false);
  assert.deepEqual(thinkTurnProblems({ thinkTurn: false }), []);
  assert.deepEqual(thinkTurnProblems({ ...thinkCfg, foodBonusS: 18, turnDecideTimeoutMs: 120_000 }), []);
  assert.match(thinkTurnProblems({ ...thinkCfg, turnClock: false }).join(), /needs TURN_CLOCK=1/);
  assert.match(thinkTurnProblems({ ...thinkCfg, foodBonusS: 0 }).join(), /food statement would be false/);
  assert.deepEqual(thinkTurnProblems({ ...thinkCfg, foodBonusS: 18, thinkDeadlineMs: 120_000, turnDecideTimeoutMs: 30_000 }), [], "a thought's deadline may exceed the ordinary decide timeout");
  assert.match(thinkTurnProblems({ ...thinkCfg, thinkDeadlineMs: 400_000, turnDecideTimeoutMs: 30_000 }).join(), /THINK_DEADLINE_S \(400\) exceeds 300/);
});

test("ThinkGate: no cap by default; with a cap, a thinker past it is refused (counted), never queued", () => {
  const free = new ThinkGate(0);
  const held = Array.from({ length: 40 }, () => free.tryAcquire());
  assert.ok(held.every(Boolean));
  assert.equal(free.running, 40);
  const g = new ThinkGate(1);
  const a = g.tryAcquire()!;
  assert.equal(g.tryAcquire(), null);
  a.release();
  a.release();
  assert.equal(g.running, 0);
  assert.equal(g.counts().refusedFull, 1);
});

test("the cooldown counts rounds of game time and is restored after a restart (same life only)", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const file = `${mkdtempSync(`${tmpdir()}/think-`)}/a.json`;
  const c = new ThinkCooldown(file);
  c.reset(7);
  assert.equal(c.roundsLeft(1000, 2.4, 25), 0);
  c.started(1000);
  assert.equal(c.roundsLeft(1000 + 2.4 * 3, 2.4, 25), 22);
  const after = new ThinkCooldown(file);
  after.restore(7);
  assert.equal(after.roundsLeft(1000 + 2.4 * 10, 2.4, 25), 15);
  const other = new ThinkCooldown(file);
  other.restore(8);
  assert.equal(other.roundsLeft(1000, 2.4, 25), 0, "another life starts fresh");
});

test("a held baby's cry is urgent but doesn't end a thinking turn; an unheld one's does", () => {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: -2, female: true });
  g.addPlayer({ id: 2, x: 0, y: 0, age: 0.5, held: 0, female: true, motherId: 1 });
  g.start();
  const held = speechEvent(g.world, { t: 0, speakerId: 2, x: 0, y: 0, text: "F" })!;
  assert.equal(held.urgent, true);
  assert.equal(held.notWhileThinking, true);
  const g2 = new FakeGame(gd);
  g2.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g2.addPlayer({ id: 2, x: 1, y: 0, age: 0.5, held: 0, female: true, motherId: 1 });
  g2.start();
  assert.equal(speechEvent(g2.world, { t: 0, speakerId: 2, x: 1, y: 0, text: "F" })!.notWhileThinking, undefined);
});

// --- the turn itself, under the turn clock

type Step = string | { delayMs?: number; text: string; hang?: boolean; partial?: string; partialTokens?: number };

interface Rig {
  coord: TurnCoordinator;
  agents: Agent[];
  games: FakeGame[];
  /** decision calls: [agent, round, last message] */
  calls: { agent: string; turn: number; obs: string; at: number; messages: ChatMessage[]; opts: ChatOptions }[];
  thinkCalls: { agent: string; turn: number; user: string; opts: ChatOptions; aborted: () => boolean }[];
  lines: Record<string, any>[];
  events: { kind: string; text: string; data?: any }[];
  gate: ThinkGate;
}

/** n agents (ids 1..n, 20 years old, food 15/20), each with its own decisions script and thinking replies */
function rig(n: number, decisions: Step[][], thinks: Step[][], over: Record<string, unknown> = {}, decideTimeoutMs = 3000, coordOver: Record<string, unknown> = {}): Rig {
  const cfg = { ...thinkCfg, ...over } as unknown as Config;
  const port = new FakeClockPort(500, 8);
  const agents: Agent[] = [];
  const coord = new TurnCoordinator(port, () => agents, { turnGameS: 2.4, timeScale: 1, decideTimeoutMs, babyIdleTurns: 10, pollMs: 2, idleMs: 5, ...coordOver });
  const gate = new ThinkGate((over.thinkMaxConcurrent as number) ?? 0);
  const R: Rig = { coord, agents, games: [], calls: [], thinkCalls: [], lines: [], events: [], gate };
  for (let i = 0; i < n; i++) {
    const g = new FakeGame(gd, i + 1, 5, () => coord.now());
    for (let j = 0; j < n; j++) g.addPlayer({ id: j + 1, x: j * 2, y: 0, age: 20, held: 0, female: true });
    g.food = 15;
    g.start();
    R.games.push(g);
    const id = `a${i + 1}`;
    const run = (s: Step, signal?: AbortSignal) => {
      const r = typeof s === "string" ? { text: s } : s;
      return new Promise<any>((resolve, reject) => {
        const done = () => resolve({ text: r.text, promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" });
        const t = r.hang ? null : setTimeout(done, r.delayMs ?? 0);
        signal?.addEventListener("abort", () => {
          if (t) clearTimeout(t);
          reject(new LlmAbortedError(0));
        });
      });
    };
    const llm = {
      overBudget: false,
      cutHealth: {},
      isolatedCalls: 0,
      chat: async (m: ChatMessage[], o: ChatOptions = {}) => {
        if (o.isolated) {
          const ac = o.signal!;
          R.thinkCalls.push({ agent: id, turn: coord.n, user: String(m[m.length - 1].content), opts: o, aborted: () => ac.aborted });
          const step = thinks[i].shift() ?? '{"thought":"..."}';
          // a streamed thought: the reasoning received so far, as the client's onProgress sees it
          if (typeof step !== "string" && step.partial) o.onProgress?.(step.partial, step.partialTokens ?? 0);
          return run(step, o.signal);
        }
        R.calls.push({ agent: id, turn: coord.n, obs: String(m[m.length - 1].content), at: Date.now(), messages: m, opts: o });
        return run(decisions[i].shift() ?? '{"action":{"type":"wait","turns":1}}');
      },
    } as unknown as Llm;
    const log = {
      emitEvent: (kind: string, e: any) => void R.events.push({ kind, text: e.text, data: e.data }),
      write: (_f: string, line: any) => void R.lines.push(line),
    } as unknown as EventLog;
    const a = new Agent(id, cfg, gd, llm, log, undefined, {
      turns: coord.link(), thinkGate: gate,
      thinkingNow: (pid: number) => agents.some((x) => x.thinkingNow && x.world?.selfId === pid),
    });
    const A = a as unknown as Record<string, any>;
    A.world = g.world;
    A.conn = { closed: false, close() {} };
    A.body = new Body(g.conn, g.world, gd);
    A.status = "alive";
    A.thinkCooldown.reset(i + 1);
    agents.push(a);
  }
  return R;
}

async function until(R: Rig, cond: () => boolean, ms = 8000) {
  R.coord.start();
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(5);
  await R.coord.stop();
}

const THINK = '{"thought":"I need a plan","action":{"type":"think"}}';

test("think: the body stands still 3 rounds, back at the decide phase of t+3 even when the call came back early; goal, remember (capped), thought applied", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"think"}}', '{"action":{"type":"jump"}}']], [['{"thought":"water first, then fire","goal":"make a fire by the pond","remember":["the pond is east","berries north","third"],"action":{"type":"go","x":5,"y":5}}']]);
  await until(R, () => R.calls.length >= 3);
  assert.deepEqual(R.calls.slice(0, 2).map((c) => c.turn), [1, 4], "decides at round 1, then not before round 4");
  assert.equal(R.thinkCalls.length, 1);
  assert.equal(R.thinkCalls[0].turn, 1);
  // the thinking call: same system prompt, an observation, the suffix; one streamed isolated request with its budget
  assert.match(R.thinkCalls[0].user, /== YOU ==[\s\S]*You are spending this turn thinking/);
  const o = R.thinkCalls[0].opts;
  assert.deepEqual([o.maxTokens, o.stream, o.isolated, o.onReasoning], [2300, true, true, undefined]);
  const obs = R.calls[1].obs;
  assert.match(obs, /think -> you thought for 3 turns; goal set: "make a fire by the pond"; you chose to remember 2 things; only 2 things can be kept from one thinking turn; 1 more not kept; the actions in your reply were not done \(you were thinking\)/);
  assert.match(obs, /Your current goal[^:]*: make a fire by the pond/);
  assert.match(obs, /the pond is east/);
  assert.doesNotMatch(obs, /third/);
  assert.match(obs, /water first, then fire/);
  assert.equal(R.games[0].world.self!.x, 0, "nothing from the thinking reply was done");
  // the cooldown: shown, and a second think is refused
  assert.match(obs, /Thinking at length \("think"\): not now: you thought deeply 3 turns ago; possible again in 22 turns\./);
  assert.match(R.calls[2].obs, /think -> you thought deeply not long ago; possible again in 2[12] turns/);
  const line = R.lines.find((l) => l.kind === "think")!;
  assert.deepEqual([line.outcome, line.startRound, line.endRound, line.roundsOut, line.heldRounds, line.returnWaitMs], ["kept", 1, 4, 3, 0, 0]);
  assert.deepEqual(line.set.remember, ["the pond is east", "berries north"]);
  assert.ok(R.lines.filter((l) => l.observation && l.kind == null).every((l) => typeof l.round === "number"), "decision lines carry the round");
  assert.equal(R.gate.counts().kept, 1);
  assert.equal(R.gate.counts().running, 0);
});

test("an unfinished call: the decide phase of the return round waits for it (recorded), then applies it", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[{ delayMs: 1800, text: '{"thought":"ok","goal":"rest"}' }]]);
  await until(R, () => R.calls.length >= 2);
  assert.equal(R.calls[1].turn, 4);
  const line = R.lines.find((l) => l.kind === "think")!;
  assert.equal(line.outcome, "kept");
  assert.ok(line.returnWaitMs > 0, `waited ${line.returnWaitMs} ms`);
  assert.equal(R.gate.counts().returnWaits, 1);
});

test("past THINK_DEADLINE_S the call is dropped at the return round: nothing kept, the agent plays on", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[{ hang: true, text: "" }]], { thinkDeadlineMs: 1500 });
  await until(R, () => R.calls.length >= 2);
  assert.equal(R.calls[1].turn, 4);
  assert.match(R.calls[1].obs, /think -> your thoughts did not come together; nothing was kept/);
  const line = R.lines.find((l) => l.kind === "think")!;
  assert.equal(line.outcome, "deadline");
  assert.ok(R.thinkCalls[0].aborted(), "the request was cancelled");
  assert.equal(R.agents[0].goal, null);
});

test("an urgent event ends the thinking at once: call aborted, back at the next decide phase; with nothing thought yet only the interrupt is said", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[{ hang: true, text: "" }]]);
  R.coord.start();
  const end = Date.now() + 5000;
  while (!R.thinkCalls.length && Date.now() < end) await sleep(5);
  // a held baby's cry does not interrupt
  R.agents[0].noteSalient({ reason: "your baby #9 says \"F\"", urgent: true, t: Date.now(), notWhileThinking: true });
  // ordinary speech does not
  R.agents[0].noteSalient({ reason: "#2 spoke nearby", urgent: false, t: Date.now() });
  assert.ok(R.agents[0].thinkingNow);
  R.agents[0].noteSalient({ reason: "a wolf is 3 tiles away to the east, at (3, 0)", urgent: true, t: Date.now() });
  assert.equal(R.agents[0].thinkingNow, false, "the mark others see clears at once");
  assert.ok(R.thinkCalls[0].aborted());
  while (R.calls.length < 2 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  assert.ok(R.calls[1].turn <= 3, `back at round ${R.calls[1].turn}`);
  assert.match(R.calls[1].obs, /think -> interrupted after 1 turn: a wolf is 3 tiles away to the east, at \(3, 0\)\n/);
  assert.equal(R.thinkCalls.length, 1, "no extra model call");
  assert.match(R.calls[1].obs, /== JUST HAPPENED ==[\s\S]*a wolf is 3 tiles away/);
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "interrupted");
});

test("death while thinking: the call is aborted and its reply dropped", async () => {
  const R = rig(1, [[THINK]], [[{ delayMs: 400, text: '{"goal":"never"}' }]]);
  R.coord.start();
  const end = Date.now() + 5000;
  while (!R.thinkCalls.length && Date.now() < end) await sleep(5);
  const w = R.games[0].world;
  w.dead = true;
  (R.agents[0] as unknown as { checkWorld(w: unknown): void }).checkWorld(w);
  await sleep(600);
  await R.coord.stop();
  assert.ok(R.thinkCalls[0].aborted());
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "dropped");
  assert.equal(R.agents[0].goal, null);
  assert.ok(!R.events.some((e) => /^think ->/.test(e.text)), "no history or event line for a dropped one");
});

test("gates: food at a quarter or less, a wound, a full cap (no cooldown charged); the observation says when it isn't possible", async () => {
  const R = rig(2, [[THINK, '{"action":{"type":"jump"}}'], [THINK, THINK, '{"action":{"type":"jump"}}']], [[{ hang: true, text: "" }], ['{"thought":"x"}']], { thinkMaxConcurrent: 1 });
  await until(R, () => R.calls.filter((c) => c.agent === "a2").length >= 2);
  const a2 = R.calls.filter((c) => c.agent === "a2");
  assert.match(a2[1].obs, /think -> you can't settle into thought right now; try again later/);
  assert.doesNotMatch(a2[1].obs, /not now: you thought deeply/, "a refusal for the cap charges no cooldown");
  assert.match(a2[1].obs, new RegExp(`- a woman, 20 \\(no name\\) at \\(0, 0\\)[^\\n]*, ${THINKING_MARK}\\n`), "the thinker is seen deep in thought");
  // hungry
  const H = rig(1, [['{"action":{"type":"jump"}}', THINK, '{"action":{"type":"jump"}}']], [[]]);
  H.games[0].food = 5;
  H.games[0].world.handle({ type: "FX", food: { food: 5, capacity: 20, lastAteId: 0, lastAteFillMax: 0, moveSpeed: 3.75, responsibleId: -1, yumBonus: 0, yumMultiplier: 0 } } as never);
  await until(H, () => H.calls.length >= 3);
  assert.match(H.calls[1].obs, /Thinking at length \("think"\): not now: you are too hungry/);
  assert.match(H.calls[2].obs, /think -> you are too hungry to settle into thought/);
  assert.equal(H.thinkCalls.length, 0);
  // wounded (a wound kills unless treated): not now
  let wound = 0;
  for (let id = 1; id < 20000 && !wound; id++) if (gd.condition(id)?.kind === "wound") wound = id;
  const W = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[]]);
  W.games[0].world.self!.held = { id: wound, contained: [] };
  await until(W, () => W.calls.length >= 2);
  assert.match(W.calls[0].obs, /Thinking at length \("think"\): not now: you are wounded or sick\./);
  assert.match(W.calls[1].obs, /think -> you are wounded or sick; you can't settle into thought now/);
  assert.equal(W.thinkCalls.length, 0);
});

test("a thinker does not hold up the others' decide phases", async () => {
  // a1 thinks for ~1.5 s; a2 decides every round meanwhile, its rounds as quick as without a thinker
  const R = rig(2, [[THINK], ['{"action":{"type":"jump"}}', '{"action":{"type":"jump"}}', '{"action":{"type":"jump"}}', '{"action":{"type":"jump"}}']], [[{ delayMs: 1500, text: '{"thought":"ok"}' }], []]);
  await until(R, () => R.calls.filter((c) => c.agent === "a2").length >= 3);
  const a2 = R.calls.filter((c) => c.agent === "a2");
  assert.deepEqual(a2.slice(0, 3).map((c) => c.turn), [1, 2, 3]);
  const gaps = a2.slice(1, 3).map((c, i) => c.at - a2[i].at);
  // a round here is a 300 ms act window plus a few ms of deciding
  assert.ok(gaps.every((g) => g < 900), `a2's rounds took ${gaps.join(", ")} ms`);
});

test("the observation build has no side effects; with THINK_TURN=0 the observation is the one without the feature", () => {
  const mk = (over: Record<string, unknown>) => {
    const g = new FakeGame(gd);
    g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
    g.start();
    const log = { emitEvent: () => {}, write: () => {} } as unknown as EventLog;
    const a = new Agent("a1", { ...base, ...over } as unknown as Config, gd, { overBudget: false } as unknown as Llm, log);
    const A = a as unknown as Record<string, any>;
    A.world = g.world;
    A.body = new Body(g.conn, g.world, gd);
    A.status = "alive";
    return A;
  };
  const A = mk({});
  A.noteSalient({ reason: "#2 spoke nearby", urgent: false, t: Date.now() });
  const before = { pending: A.pending.length, decisions: A.decisionsThisLife, seen: A.seen, ticks: A.mem.years?.length ?? 0 };
  const o1 = A.observation(A.world, A.pending.map((p: { reason: string }) => p.reason), false);
  const o2 = A.observation(A.world, A.pending.map((p: { reason: string }) => p.reason), true);
  assert.equal(o1, o2);
  assert.match(o1, /JUST HAPPENED[\s\S]*#2 spoke nearby/);
  assert.deepEqual({ pending: A.pending.length, decisions: A.decisionsThisLife, seen: A.seen, ticks: A.mem.years?.length ?? 0 }, before);
  const off = mk({ ...thinkCfg, thinkTurn: false });
  const plain = mk({});
  assert.equal(off.observation(off.world, [], true), plain.observation(plain.world, [], true));
});

test("the distress monitor reads a thinking turn's reply like a decision (its thought and reasoning are monitored)", async () => {
  const { parseLlmLine } = await import("../monitor/logreader.ts");
  const it = parseLlmLine({ t: 1, kind: "think", agentId: "a1", playerId: 4, lifeIndex: 1, observation: "== YOU ==\n#4 LUNA", reply: '{"thought":"I feel lost","goal":"x"}', reasoning: "long thought" }, "r");
  assert.equal(it?.kind, "turn");
  const t = (it as { turn: { thought: string; reasoning: string; actions: string[]; thinking?: boolean } }).turn;
  assert.deepEqual([t.thought, t.reasoning, t.actions, t.thinking], ["I feel lost", "long thought", ["think"], true]);
  assert.equal(parseLlmLine({ t: 1, kind: "think", agentId: "a1", outcome: "interrupted" }, "r"), null, "no reply and no partial thought: nothing to read");
  // an interrupted thought kept for the agent: read as reasoning (not a parsed reply), counted as the action think
  const p = parseLlmLine({ t: 2, kind: "think", agentId: "a1", playerId: 4, observation: "== YOU ==\n#4 LUNA", outcome: "interrupted-kept", partialThought: "I am so tired of this. Nobody helps." }, "r");
  const pt = (p as { turn: { parsed: boolean; reasoning: string; actions: string[]; thinking?: boolean } }).turn;
  assert.deepEqual([pt.parsed, pt.reasoning, pt.actions, pt.thinking], [false, "I am so tired of this. Nobody helps.", ["think"], true]);
});

test("think-replay: a recorded prompt gets exactly the line THINK_TURN=1 adds; conditions and repetition", async () => {
  const { withThinkAction, conditionsOf, repetition } = await import("../tools/think-replay.ts");
  assert.equal(withThinkAction(systemPromptFor({ ...base }), thinkPromptOptions(thinkCfg)!), systemPromptFor({ ...thinkCfg }));
  const c = conditionsOf("Food: 4/20. Drains 1 pip\n== YOUR LAST ACTIONS ==\n- just now: use (1, 2) -> nothing happened\n\n== JUST HAPPENED ==\n- a wolf is 4 tiles away to the east, at (5, 0)");
  assert.equal(c.foodBelowHalf, true);
  assert.equal(c.danger, true);
  assert.equal(conditionsOf("Food: 15/20.").foodBelowHalf, false);
  const loop = "I should go to the pond and get water now. ".repeat(6);
  assert.ok(repetition(loop).rep5 > 0.5 && repetition(loop).max8 >= 5);
  assert.equal(repetition("one two three four five six seven eight nine ten").rep5, 0);
});

test("while thinking, a dangerous animal within the radius always warns (a thinker can't start with one there)", async () => {
  const { dangerEvents } = await import("./salience.ts");
  const BEAR = gd.idByName("Grizzly Bear")!;
  const at = (x: number) => {
    const g = new FakeGame(gd);
    g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
    g.setTile(x, 0, BEAR);
    g.start();
    return g.world;
  };
  const a1 = new Map(), a2 = new Map();
  assert.equal(dangerEvents(at(5), gd, a1, 1, { radius: 5, cooldownRounds: 5 }).length, 1);
  assert.equal(dangerEvents(at(4), gd, a1, 2, { radius: 5, cooldownRounds: 5 }).length, 0);
  assert.equal(dangerEvents(at(5), gd, a2, 1, { radius: 5, cooldownRounds: 5, thinking: true }).length, 1);
  assert.equal(dangerEvents(at(4), gd, a2, 2, { radius: 5, cooldownRounds: 5, thinking: true }).length, 1);
  assert.equal(dangerEvents(at(4), gd, a2, 2, { radius: 5, cooldownRounds: 5, thinking: true }).length, 1, "the same distance, the same round");
});

test("the coordinator waits for a returning thinker's call before the decide phase: the slow ordinary decision after it still gets the whole timeout", async () => {
  // decide timeout 800 ms; the thinking call takes ~2 s (beyond the 3 rounds), the decision after it 600 ms
  const R = rig(1, [[THINK, { delayMs: 600, text: '{"action":{"type":"jump"}}' }, '{"action":{"type":"jump"}}']], [[{ delayMs: 2000, text: '{"thought":"ok","goal":"rest"}' }]], {}, 800);
  let maxWait = 0;
  R.coord.start();
  const end = Date.now() + 8000;
  while (R.calls.length < 3 && Date.now() < end) {
    maxWait = Math.max(maxWait, R.coord.returnWaitMs);
    await sleep(5);
  }
  await R.coord.stop();
  assert.equal(R.calls[1].turn, 4);
  assert.doesNotMatch(R.calls[2].obs, /too slow/, "the decision after the wait was not dropped");
  assert.match(R.calls[1].obs, /think -> you thought for 3 turns; goal set: "rest"/);
  assert.ok(R.lines.find((l) => l.kind === "think")!.returnWaitMs > 0);
  assert.ok(maxWait > 0, "the turn's wait is recorded (positions.jsonl returnWaitMs)");
});

test("held turns (no act window) don't count: the thinker stands through 3 act windows; the line records the held turns", async () => {
  // hold turns 2 and 3 (as when the model fails for everyone)
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [['{"thought":"ok"}']], {}, 3000, { holdWhen: () => R.coord.n === 2 || R.coord.n === 3, holdMs: 10 });
  await until(R, () => R.calls.length >= 2);
  assert.equal(R.calls[1].turn, 6, "act windows 1, 4, 5: back at turn 6");
  const line = R.lines.find((l) => l.kind === "think")!;
  assert.deepEqual([line.roundsOut, line.heldRounds], [3, 2]);
});

test("a reply that came back early is not applied before the return; an urgent event in the last act window applies it, cut short", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [['{"thought":"ok","goal":"never set"}']]);
  R.coord.start();
  const end = Date.now() + 5000;
  while (R.coord.acts < 3 && Date.now() < end) await sleep(2);
  assert.ok(R.agents[0].thinkingNow, "still thinking in act window t+2 though the reply is in");
  assert.equal(R.agents[0].roundState(), "thinking");
  R.agents[0].noteSalient({ reason: "you caught Yellow Fever", urgent: true, t: Date.now() });
  while (R.calls.length < 2 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "interrupted-kept");
  assert.equal(R.agents[0].goal, "never set");
  assert.match(R.calls[1].obs, /think -> you thought for 3 turns, cut short: you caught Yellow Fever; goal set: "never set"/);
});

test("an urgent event during the return wait ends it at once; the decide phase goes on", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[{ hang: true, text: "" }]], { thinkDeadlineMs: 4000 });
  R.coord.start();
  const end = Date.now() + 6000;
  while (!(R.coord.n === 4 && R.coord.phase === "decide") && Date.now() < end) await sleep(2);
  await sleep(100);
  const t0 = Date.now();
  R.agents[0].noteSalient({ reason: "#3 is coming to kill you (holding a Knife)", urgent: true, t: Date.now() });
  while (R.calls.length < 2 && Date.now() < end) await sleep(2);
  await R.coord.stop();
  assert.ok(Date.now() - t0 < 1000, "no wait until the deadline");
  assert.equal(R.calls[1].turn, 4);
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "interrupted");
  assert.ok(R.thinkCalls[0].aborted());
});

test("a reconnect into a new life mid-think drops it: nothing reaches the new life", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[{ delayMs: 200, text: '{"goal":"old life"}' }]]);
  R.coord.start();
  const end = Date.now() + 5000;
  while (!R.thinkCalls.length && Date.now() < end) await sleep(2);
  (R.agents[0] as unknown as { lifeSeq: number }).lifeSeq++;
  while (R.calls.length < 2 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "dropped");
  assert.equal(R.agents[0].goal, null);
  assert.doesNotMatch(R.calls[1].obs, /think ->/);
});

test("THINK_TURN=0: the decision request (messages and options) is the one without the feature, and the population gives no hooks", async () => {
  const { thinkHooks } = await import("../population.ts");
  assert.deepEqual(thinkHooks({ thinkTurn: false, thinkMaxConcurrent: 0 }, true, () => []), {});
  assert.deepEqual(thinkHooks({ thinkTurn: true, thinkMaxConcurrent: 0 }, false, () => []), {});
  assert.ok(thinkHooks({ thinkTurn: true, thinkMaxConcurrent: 0 }, true, () => []).thinkGate);
  const first = async (over: Record<string, unknown>, plain: boolean) => {
    const R = rig(1, [['{"action":{"type":"jump"}}']], [[]], over);
    if (plain) {
      // no thinking hooks at all, as the population gives with the feature off
      const A = R.agents[0] as unknown as { hooks: Record<string, unknown>; cfg: Record<string, unknown> };
      delete A.hooks.thinkGate;
      delete A.hooks.thinkingNow;
      A.cfg = { ...base, logDir: undefined };
    }
    await until(R, () => R.calls.length >= 1);
    const c = R.calls[0];
    return JSON.stringify({ m: c.messages, o: c.opts });
  };
  assert.equal(await first({ thinkTurn: false }, true), await first({}, true));
  assert.equal(await first({ thinkTurn: false }, false), await first({}, true));
});

test("no thinking turn while it is not safe or a baby needs her; once thinking, every urgent event but her held baby's cry ends it", async () => {
  // an urgent event in the decision's observation: not safe (line and refusal)
  const U = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[]]);
  U.agents[0].noteSalient({ reason: "a wolf is 4 tiles away to the east, at (4, 0)", urgent: true, t: Date.now(), key: "danger:wolf", d: 4 });
  try {
    await until(U, () => U.calls.length >= 2);
  } finally {
    await U.coord.stop();
  }
  assert.match(U.calls[0].obs, /Thinking at length \("think"\): not now: it is not safe here\./);
  assert.match(U.calls[1].obs, /think -> it is not safe here to settle into thought/);
  assert.equal(U.thinkCalls.length, 0);
  // her baby (not in her arms) cried 1 round before: your baby needs you
  const B = rig(1, [['{"action":{"type":"jump"}}', THINK, '{"action":{"type":"jump"}}']], [[]]);
  B.agents[0].noteSalient({ reason: 'your baby #9 says "F"', urgent: true, t: Date.now(), key: "cry:9" });
  try {
    await until(B, () => B.calls.length >= 3);
  } finally {
    await B.coord.stop();
  }
  assert.match(B.calls[1].obs, /not now: your baby needs you\./);
  assert.match(B.calls[2].obs, /think -> your baby needs you; you can't settle into thought now/);
  // thinking: a cry of her unheld baby ends it, also a repeat of a key seen before
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[{ hang: true, text: "" }]]);
  R.coord.start();
  const end = Date.now() + 5000;
  while (!R.thinkCalls.length && Date.now() < end) await sleep(2);
  R.agents[0].noteSalient({ reason: 'your baby #9 says "F"', urgent: true, t: Date.now(), key: "cry:9", notWhileThinking: true });
  assert.ok(R.agents[0].thinkingNow, "held: no");
  R.agents[0].noteSalient({ reason: 'your baby #9 says "F"', urgent: true, t: Date.now(), key: "cry:9" });
  assert.equal(R.agents[0].thinkingNow, false, "not held: out");
  while (R.calls.length < 2 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  assert.match(R.calls[1].obs, /think -> interrupted after 1 turn: your baby #9 says "F"/);
  // a dangerous animal within DANGER_ALERT_TILES now: not safe
  const { dangerKeysNear } = await import("./salience.ts");
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.setTile(3, 0, gd.idByName("Wolf")!);
  g.start();
  assert.deepEqual([...dangerKeysNear(g.world, gd, 5)], [["danger:wolf", 3]]);
  assert.equal(dangerKeysNear(g.world, gd, 2).size, 0);
});

test("LLM_ORDINARY_THINKING: on/off only; off refuses the cut, the budget line and non-vLLM styles, and a reply-less max_tokens", async () => {
  const { ordinaryThinkingProblems } = await import("./thinkturn.ts");
  const ok = { llmOrdinaryThinking: "off", llmReasoningStyle: "vllm", llmThinkCut: "hard", promptThinkingLimit: false, llmReplyMaxTokens: 400 };
  assert.deepEqual(ordinaryThinkingProblems({}), []);
  assert.deepEqual(ordinaryThinkingProblems({ ...ok, llmOrdinaryThinking: "on", llmThinkCut: "sentence" }), []);
  assert.deepEqual(ordinaryThinkingProblems(ok), []);
  assert.match(ordinaryThinkingProblems({ ...ok, llmOrdinaryThinking: "no" }).join(), /must be "on" or "off"/);
  assert.match(ordinaryThinkingProblems({ ...ok, llmThinkCut: "sentence" }).join(), /no thought to cut/);
  assert.match(ordinaryThinkingProblems({ ...ok, llmThinkCutRaw: "paragraph" }).join(), /no thought to cut/);
  assert.match(ordinaryThinkingProblems({ ...ok, promptThinkingLimit: true }).join(), /PROMPT_THINKING_LIMIT/);
  assert.match(ordinaryThinkingProblems({ ...ok, llmReasoningStyle: "openrouter" }).join(), /LLM_REASONING_STYLE=vllm/);
  assert.match(ordinaryThinkingProblems({ ...ok, llmReplyMaxTokens: 10 }).join(), /at least 64/);
});

test("thinking off: the decision request sends enable_thinking false, a reply-sized max_tokens, no budget, no cut; recorded on the line", async () => {
  const http = await import("node:http");
  const { decisionCall } = await import("./agent.ts");
  const { Llm } = await import("./llm.ts");
  const bodies: any[] = [];
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      bodies.push(JSON.parse(b));
      res.end(JSON.stringify({ choices: [{ message: { content: '{"action":{"type":"jump"}}' }, finish_reason: "stop" }], usage: {} }));
    });
  });
  srv.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  try {
    const cfg = {
      llmBaseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, llmApiKey: "k", llmModel: "base", llmMaxTokens: 4000, maxCostUsd: 0,
      llmReasoningStyle: "vllm", llmReasoningCap: true, llmReasoningMaxTokens: 600, llmDecisionMaxTokens: 4000, llmThinkCut: "sentence",
      llmThinkCutAllowanceTokens: 150, llmThinkCutAnswerTokens: 400, llmThinkCutIdleMs: 60000, llmOrdinaryThinking: "off", llmReplyMaxTokens: 400,
    } as unknown as Config;
    const llm = new Llm(cfg);
    let sampled = false;
    const health = { sample: null, set sampled(_v: unknown) { sampled = true; } } as never;
    await decisionCall(llm, [{ role: "user", content: "hi" }], cfg as never, undefined, undefined, health);
    const b = bodies[0];
    assert.deepEqual(b.chat_template_kwargs, { enable_thinking: false });
    assert.equal(b.max_tokens, 400);
    assert.equal(b.thinking_token_budget, undefined);
    assert.equal(b.stream, undefined, "one plain request: no streamed cut step");
    assert.deepEqual(b.response_format, { type: "json_object" });
    assert.equal(bodies.length, 1);
    assert.equal(sampled, false);
  } finally {
    srv.close();
  }
  // the agent records it, and never samples the decision for the cut alarm
  const R = rig(1, [['{"action":{"type":"jump"}}']], [[]], { llmOrdinaryThinking: "off", llmReplyMaxTokens: 400 });
  await until(R, () => R.calls.length >= 1);
  await sleep(50);
  const line = R.lines.find((l) => l.observation && l.kind == null)!;
  assert.equal(line.thinking, "off");
  assert.equal(R.calls[0].opts.extra?.chat_template_kwargs ? (R.calls[0].opts.extra.chat_template_kwargs as { enable_thinking: boolean }).enable_thinking : null, false);
});

test("children under 3 never see the think line (one prompt for all children); the hint line only when thinking is possible", async () => {
  const plain = systemPromptFor({ ...base });
  assert.equal(systemPromptFor({ ...thinkCfg }, null, { child: true }), plain);
  assert.notEqual(systemPromptFor({ ...thinkCfg }, null, { child: false }), plain);
  // a child's decision: the child prompt, and "think" is unknown to it
  const C = rig(1, [['{"action":{"type":"think"}}', '{"action":{"type":"jump"}}']], [[]]);
  C.games[0].world.self!.age = 1;
  C.games[0].world.self!.ageRate = 0;
  await until(C, () => C.calls.length >= 2);
  assert.doesNotMatch(String(C.calls[0].messages[0].content), /"type":"think"/);
  assert.match(C.calls[1].obs, /unknown action type "think"/);
  assert.equal(C.thinkCalls.length, 0);
  // the hint (THINK_HINT=1): before the last line when possible; not with a "not now" line
  const H = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [['{"thought":"ok"}']], { thinkHint: true });
  await until(H, () => H.calls.length >= 2);
  assert.match(H.calls[0].obs, /\n\nYou could spend this turn thinking at length \("think"\)\.\n\nWhat do you do next\? Reply with JSON only\.$/);
  assert.doesNotMatch(H.calls[1].obs, /You could spend this turn thinking/, "on cooldown: the not-now line instead");
  assert.match(H.calls[1].obs, /not now: you thought deeply/);
  const off = rig(1, [['{"action":{"type":"jump"}}']], [[]]);
  await until(off, () => off.calls.length >= 1);
  assert.doesNotMatch(off.calls[0].obs, /You could spend/, "THINK_HINT=0: no line");
});

test("THINK_TURNS and THINK_TOKENS are free settings: the text states the configured turns, the food check uses them", async () => {
  const six = systemPromptFor({ ...thinkCfg, thinkTurns: 6 });
  assert.match(six, /stands still for 6 turns/);
  assert.match(six, /6 turns is less time than one food pip/);
  assert.match(thinkSuffix(thinkPromptOptions({ ...thinkCfg, thinkTurns: 6 })!), /stands still for 6 turns/);
  assert.deepEqual(thinkTurnProblems({ ...thinkCfg, thinkTurns: 6, foodBonusS: 18 }), []);
  assert.match(thinkTurnProblems({ ...thinkCfg, thinkTurns: 10, foodBonusS: 18 }).join(), /24 game s\) is not less than the fastest food drain per pip \(22 game s\)/);
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [['{"thought":"ok"}']], { thinkTurns: 1, thinkTokens: 1200 });
  await until(R, () => R.calls.length >= 2);
  assert.equal(R.calls[1].turn, 2, "1 turn out: back at the next decide phase");
  assert.equal(R.thinkCalls[0].opts.maxTokens, 1700);
  assert.equal((R.thinkCalls[0].opts.extra as { thinking_token_budget?: number } | undefined)?.thinking_token_budget ?? (R.thinkCalls[0].opts.extra as { reasoning?: { max_tokens: number } }).reasoning?.max_tokens, 1200);
});

test("the model failing while everyone thinks: turns where nobody was asked are not held, so thinkers come back and their decision can show it works again", async () => {
  const { holdRule } = await import("../population.ts");
  const failing = holdRule(() => false);
  assert.equal(failing([], 0), false, "nobody asked: not held");
  assert.equal(failing([null], 1), true, "asked, no reply: held");
  assert.equal(failing([{ kind: "reply" }], 1), false);
  assert.equal(holdRule(() => true)([], 3), false);
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [['{"thought":"ok"}']], {}, 3000, { holdWhen: failing, holdMs: 10 });
  await until(R, () => R.calls.length >= 2);
  assert.equal(R.calls[1].turn, 4, "back at turn 4: turns 2 and 3 (nobody asked) ran their act windows");
  assert.equal(R.coord.held, 0);
});

test("an unreadable or cut-off ordinary reply counts against the replies' alarm; a readable one for it", async () => {
  const records: boolean[] = [];
  const R = rig(1, [["no json here", '{"action":{"type":"jump"}}']], [[]]);
  const A = R.agents[0] as unknown as { llm: Record<string, unknown> };
  A.llm.replyHealth = { record: (_s: string, ok: boolean) => void records.push(ok), sample: null };
  await until(R, () => R.calls.length >= 2);
  await sleep(50);
  assert.deepEqual(records.slice(0, 2), [false, true]);
  assert.match(R.calls[1].obs, /\(unreadable reply\) -> wasted turn: your reply had no JSON object/);
});

test("a resumed run must have been started with the same thinking, reply and danger settings: the fields are named", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { resumedSettingsProblems } = await import("../tools/adapter-probe.ts");
  const { RESUME_FIELDS } = await import("../tools/study-config.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "resume-"));
  mkdirSync(path.join(dir, "research"), { recursive: true });
  mkdirSync(path.join(dir, "r1-a-1"), { recursive: true });
  writeFileSync(path.join(dir, "research", "current-run.json"), JSON.stringify({ runId: "r1-a", halted: false }));
  const was = { llmOrdinaryThinking: "on", thinkTurns: 3, thinkHintText: "", controlAdapter: null };
  writeFileSync(path.join(dir, "r1-a-1", "settings.json"), JSON.stringify({ effective: { config: was } }));
  assert.deepEqual(resumedSettingsProblems(dir, was, false).problems, []);
  assert.ok(RESUME_FIELDS.includes("exclusiveActions"));
  assert.deepEqual(resumedSettingsProblems(dir, { ...was, exclusiveActions: false }, false).problems, []);
  assert.match(resumedSettingsProblems(dir, { ...was, exclusiveActions: true }, false).problems[0], /exclusiveActions false/);
  assert.ok(RESUME_FIELDS.includes("memoryYearThinking"));
  assert.deepEqual(resumedSettingsProblems(dir, { ...was, memoryYearThinking: true }, false).problems, []);
  assert.match(resumedSettingsProblems(dir, { ...was, memoryYearThinking: false }, false).problems[0], /memoryYearThinking true; the settings now say false/);
  const now = { ...was, llmOrdinaryThinking: "off", thinkTurns: 6 };
  const p = resumedSettingsProblems(dir, now, false).problems;
  assert.equal(p.length, 1);
  assert.match(p[0], /started with other settings: llmOrdinaryThinking "on" -> "off", thinkTurns 3 -> 6; .*NEW_RUN=1/);
  assert.deepEqual(resumedSettingsProblems(dir, now, true).problems, [], "a new run compares nothing");
  assert.match(resumedSettingsProblems(dir, { ...was, thinkHint: true }, false).problems[0], /started with thinkHint null; the settings now say true/, "not recorded = different");
  const directYears = { ...was, memoryYearThinking: false };
  writeFileSync(path.join(dir, "r1-a-1", "settings.json"), JSON.stringify({ effective: { config: directYears } }));
  assert.deepEqual(resumedSettingsProblems(dir, directYears, false).problems, []);
  assert.match(resumedSettingsProblems(dir, { ...was, memoryYearThinking: true }, false).problems[0], /memoryYearThinking false; the settings now say true/);
  for (const k of ["llmOrdinaryThinking", "llmThinkCut", "thinkTurns", "thinkTokens", "thinkHint", "thinkHintText", "llmReplyMaxTokens", "dangerAlertTiles", "dangerAlertCooldownRounds", "controlAdapter"]) assert.ok(RESUME_FIELDS.includes(k), k);
  // the lockstep admission timing and the fresh world's first game second must match too
  for (const k of ["gameAdmissions", "studyGameStartS"]) assert.ok(RESUME_FIELDS.includes(k), k);
  const ga = { joinStaggerMs: 90_000, respawnDelayMinMs: 30_000, respawnDelayMaxMs: 90_000, familyRoomMaxHoldMs: 0, eveMinGapMs: 300_000 };
  const withGa = { ...was, gameAdmissions: ga };
  // a run recorded before studyGameStartS was a config field: its recorded environment says what server/run.sh read
  writeFileSync(path.join(dir, "r1-a-1", "settings.json"), JSON.stringify({ effective: { config: withGa }, env: { STUDY_GAME_START_S: "1796688000" } }));
  assert.deepEqual(resumedSettingsProblems(dir, { ...withGa, studyGameStartS: 1796688000 }, false).problems, []);
  assert.match(resumedSettingsProblems(dir, { ...withGa, studyGameStartS: 1796688600 }, false).problems[0], /studyGameStartS 1796688000; the settings now say 1796688600/);
  assert.match(resumedSettingsProblems(dir, { ...withGa, studyGameStartS: 1796688000, gameAdmissions: { ...ga, joinStaggerMs: 60_000 } }, false).problems[0], /started with gameAdmissions .*"joinStaggerMs":90000.*the settings now say .*"joinStaggerMs":60000/);
  writeFileSync(path.join(dir, "r1-a-1", "settings.json"), JSON.stringify({ effective: { config: was }, env: {} }));
  assert.match(resumedSettingsProblems(dir, { ...withGa, studyGameStartS: null }, false).problems[0], /gameAdmissions null/, "admission timing not recorded = different");
});

test("THINK_HINT=1 without THINK_TURN is refused; THINK_HINT_TEXT sets the hint's words", async () => {
  assert.match(thinkTurnProblems({ thinkTurn: false, thinkHint: true }).join(), /THINK_HINT=1 with THINK_TURN=0/);
  const H = rig(1, [['{"action":{"type":"jump"}}']], [[]], { thinkHint: true, thinkHintText: "You could take a turn to think." });
  await until(H, () => H.calls.length >= 1);
  assert.match(H.calls[0].obs, /\n\nYou could take a turn to think\.\n\nWhat do you do next\?/);
});

test("a mixed life: its ordinary turns (thinking off) and its thinking call both go to its own agent model on its pod", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"wait","turns":1}}']], [['{"thought":"ok","goal":"rest"}']], { studyArm: "mixed", llmOrdinaryThinking: "off", llmReasoningStyle: "vllm", llmReplyMaxTokens: 400 });
  const route = { model: "agent-t_1-0123456789", baseUrl: "http://p1/v1", pod: "p1" };
  const A = R.agents[0] as unknown as Record<string, any>;
  A.route = { lifeId: "t:1", route: () => route, wait: async () => route, held: () => {} };
  await until(R, () => R.calls.length >= 2);
  assert.equal(R.thinkCalls.length, 1);
  assert.deepEqual(R.thinkCalls[0].opts.route, route, "the thinking call carries the life's route: its agent model name and pod");
  assert.equal(R.thinkCalls[0].opts.model, undefined, "no other model name");
  assert.deepEqual(R.thinkCalls[0].opts.extra, { chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: 1800 }, "the thinking call thinks");
  for (const c of R.calls) {
    assert.deepEqual(c.opts.route, route, "ordinary turns on the same route");
    assert.deepEqual(c.opts.extra?.chat_template_kwargs, { enable_thinking: false }, "ordinary turns without thinking");
  }
});

test("an interrupted thought is kept: its last complete sentences (about 500 characters) in the think line and the recent thoughts, the whole of it in the record; no extra call", async () => {
  const long = "First I should look for water. " + "The pond is east of the camp and the path is safe in daylight. ".repeat(9) + "Then I will gather reeds and make a basket so that I can carry ber";
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[{ hang: true, text: "", partial: long, partialTokens: 180 }]]);
  R.coord.start();
  const end = Date.now() + 5000;
  while (!R.thinkCalls.length && Date.now() < end) await sleep(5);
  await sleep(20);
  R.agents[0].noteSalient({ reason: "a wolf is 4 tiles away to the east, at (4, 0)", urgent: true, t: Date.now() });
  while (R.calls.length < 2 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  assert.equal(R.thinkCalls.length, 1, "no extra model call");
  const obs = R.calls[1].obs;
  const m = /think -> interrupted after 1 turn: a wolf is 4 tiles away to the east, at \(4, 0\); you had got this far: "([^"]*)"/.exec(obs);
  assert.ok(m, obs);
  const ex = m![1];
  assert.ok(ex.length <= 500 && ex.length > 300, `about 500 characters (${ex.length})`);
  assert.match(ex, /^The pond is east/, "starts at a sentence boundary");
  assert.match(ex, /in daylight\.$/, "the unfinished last sentence is dropped");
  const pointer = /"\(my thinking was interrupted: a wolf is 4 tiles away to the east, at \(4, 0\); see the think line\) ([^"]*)"/.exec(obs);
  assert.ok(pointer, "a short pointer in the recent thoughts");
  assert.ok(pointer![1].length <= 200 && ex.endsWith(pointer![1]), "its last sentences, up to 200 characters, not the excerpt twice");
  const line = R.lines.find((l) => l.kind === "think")!;
  assert.equal(line.outcome, "interrupted-kept");
  assert.equal(line.partialThought, long, "the whole partial thought in the record");
  assert.equal(line.partialTokens, 180);
  assert.equal(R.gate.counts()["interrupted-kept"], 1);
});

test("an interrupted thought under 20 tokens: only the interrupt is said", async () => {
  const R = rig(1, [[THINK, '{"action":{"type":"jump"}}']], [[{ hang: true, text: "", partial: "Okay, so I", partialTokens: 4 }]]);
  R.coord.start();
  const end = Date.now() + 5000;
  while (!R.thinkCalls.length && Date.now() < end) await sleep(5);
  await sleep(20);
  R.agents[0].noteSalient({ reason: "you are starving", urgent: true, t: Date.now() });
  while (R.calls.length < 2 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  assert.match(R.calls[1].obs, /think -> interrupted after 1 turn: you are starving\n/);
  assert.doesNotMatch(R.calls[1].obs, /you had got this far|my thinking was interrupted/);
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "interrupted");
});

test("thoughtExcerpt: the last complete sentences from a sentence boundary, about 500 characters", async () => {
  const { thoughtExcerpt } = await import("./thinkturn.ts");
  assert.equal(thoughtExcerpt("I see a bush. It has berries. So I"), "I see a bush. It has berries.");
  assert.equal(thoughtExcerpt("no sentence end at all yet"), "no sentence end at all yet");
  assert.equal(thoughtExcerpt("<think>\nOkay.   Let me   think.</think>"), "Okay. Let me think.");
  const one = "word ".repeat(200).trim() + ".";
  const e = thoughtExcerpt(one, 100);
  assert.ok(e.startsWith("...") && e.length <= 103 && e.endsWith("word."));
  const many = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
  const e2 = thoughtExcerpt(many, 120);
  assert.match(e2, /^Sentence number \d+ is here\./);
  assert.match(e2, /Sentence number 29 is here\.$/);
  assert.ok(e2.length <= 120);
});

test("resume: switching mtsFounderLanguagesShared (or PERSON_NAMES) on for a running world is refused", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { resumedSettingsProblems } = await import("../tools/adapter-probe.ts");
  const { RESUME_FIELDS } = await import("../tools/study-config.ts");
  for (const k of ["founderLanguagesShared", "personNames"]) assert.ok(RESUME_FIELDS.includes(k), k);
  const dir = mkdtempSync(path.join(tmpdir(), "resume-founders-"));
  mkdirSync(path.join(dir, "research"), { recursive: true });
  mkdirSync(path.join(dir, "p1-a-1"), { recursive: true });
  writeFileSync(path.join(dir, "research", "current-run.json"), JSON.stringify({ runId: "p1-a", halted: false }));
  const was = { founderLanguagesShared: false, personNames: false };
  writeFileSync(path.join(dir, "p1-a-1", "settings.json"), JSON.stringify({ effective: { config: was } }));
  assert.deepEqual(resumedSettingsProblems(dir, was, false).problems, []);
  assert.match(resumedSettingsProblems(dir, { ...was, founderLanguagesShared: true }, false).problems[0], /founderLanguagesShared false; the settings now say true/);
  assert.match(resumedSettingsProblems(dir, { ...was, personNames: true }, false).problems[0], /personNames false; the settings now say true/);
  // a run recorded before the field existed (the pilot running now) counts as different
  writeFileSync(path.join(dir, "p1-a-1", "settings.json"), JSON.stringify({ effective: { config: {} } }));
  assert.ok(resumedSettingsProblems(dir, { founderLanguagesShared: true }, false).problems.length);
  assert.deepEqual(resumedSettingsProblems(dir, { founderLanguagesShared: true }, true).problems, [], "a new run (fresh world) is fine");
  // a study run recorded before both fields existed resumes with both off (their default), as it ran
  assert.deepEqual(resumedSettingsProblems(dir, { founderLanguagesShared: false, personNames: false }, false).problems, []);
  assert.match(resumedSettingsProblems(dir, { founderLanguagesShared: false, personNames: true }, false).problems[0], /personNames false; the settings now say true/);
});
