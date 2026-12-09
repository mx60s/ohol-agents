// The loop-breaking switches, each off by default: LIFE_STAGES (+ LIFE_STAGES_CLEAR_NOTES), WAIT_WAKE=urgent,
// OBS_YOU_COULD=0, OBS_TRIMS=1, SUMMARY_AT_ACT=1, OBS_LAYOUT=v2, OBS_ACTIONS; and off = unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { FakeClockPort } from "../game/fakeClock.ts";
import { Body } from "../game/body.ts";
import { Agent } from "./agent.ts";
import { TurnCoordinator } from "../turnclock.ts";
import { ThinkGate } from "./thinkturn.ts";
import { STAGE_STEPS, stageLine, stepsCrossed } from "./lifestages.ts";
import { trimLine, trimObservation } from "./trims.ts";
import { layoutV2, loopSwitchProblems } from "./layout.ts";
import { buildObservation } from "./observe.ts";
import { speechEvent } from "./salience.ts";
import { systemPromptFor } from "./prompt.ts";
import type { ChatMessage, ChatOptions, Llm } from "./llm.ts";
import type { Config } from "../config.ts";
import type { EventLog } from "../events.ts";

const gd = new GameData();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const base = {
  runId: "t", recipeHints: true, craftMacro: false, llmModel: "fake", llmReasoningCap: false, llmDecisionMaxTokens: 800, llmReasoningMaxTokens: 300,
  decisionIntervalMs: 8000, babyDecisionIntervalMs: 8000, babyIdleMaxMs: 60000, decisionCycleMs: 8000, memoryMode: "per-life", actionListMax: 3,
  turnClock: true, turnGameS: 2.4, timeScale: 1, babyIdleTurns: 10, thinkTurn: false,
};

/**
 * one agent; `onCall(i)` runs before the i-th decision's reply (to age it, add speech, ...). `proc`: another process of
 * the agents service (a restart): the server's game time to start from, and how far this process's wall clock (the
 * origin of its game-paced clock) is from the first one's
 */
function rig(over: Record<string, unknown>, replies: string[], age = 20, female = true, onCall: (i: number, g: FakeGame) => void = () => {}, proc: { gameTime?: number; wallOffsetMs?: number; babyIdleTurns?: number } = {}) {
  const cfg = { ...base, ...over } as unknown as Config;
  const port = new FakeClockPort(proc.gameTime ?? 500, 8);
  const agents: Agent[] = [];
  const off = proc.wallOffsetMs ?? 0;
  const coord = new TurnCoordinator(port, () => agents, { turnGameS: 2.4, timeScale: 1, decideTimeoutMs: 3000, babyIdleTurns: proc.babyIdleTurns ?? 10, pollMs: 2, idleMs: 5, ...(off ? { wall: () => Date.now() + off } : {}) });
  const calls: { obs: string; system: string; round: number }[] = [];
  const lines: Record<string, any>[] = [];
  const events: { kind: string; text: string; data?: any }[] = [];
  const g = new FakeGame(gd, 1, 5, () => coord.now());
  g.addPlayer({ id: 1, x: 0, y: 0, age, held: 0, female });
  g.addPlayer({ id: 2, x: 2, y: 0, age: 30, held: 0, female: true });
  g.food = 15;
  g.start();
  let i = 0;
  const llm = {
    overBudget: false, cutHealth: {}, isolatedCalls: 0,
    chat: async (m: ChatMessage[], o: ChatOptions = {}) => {
      if (o.json === false) return { text: "a year line", promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" };
      onCall(i, g);
      calls.push({ obs: String(m[m.length - 1].content), system: String(m[0].content), round: coord.n });
      const text = replies[Math.min(i, replies.length - 1)];
      i++;
      return { text, promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" };
    },
  } as unknown as Llm;
  const log = { emitEvent: (kind: string, e: any) => void events.push({ kind, text: e.text, data: e.data }), write: (_f: string, line: any) => void lines.push(line) } as unknown as EventLog;
  const a = new Agent("a1", cfg, gd, llm, log, undefined, { turns: coord.link(), thinkGate: new ThinkGate(0) });
  const A = a as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd);
  A.status = "alive";
  agents.push(a);
  return { coord, calls, lines, events, game: g, agent: a, A, port };
}

async function run(R: ReturnType<typeof rig>, cond: () => boolean, ms = 10_000) {
  R.coord.start();
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(5);
  await R.coord.stop();
}

const setAge = (g: FakeGame, age: number) => {
  const me = g.world.self!;
  me.age = age;
  me.ageRate = 0;
};

// --- life stages

test("life stages: the facts behind the lines (carry < 5 by 10+, fed by women 14-40, hands from 3) and one line per step and sex", () => {
  assert.deepEqual(STAGE_STEPS.map((s) => s.age), [3, 5, 10, 14, 40, 45]);
  assert.deepEqual(stepsCrossed(2.9, 5.1).map((s) => s.age), [3, 5]);
  assert.deepEqual(stepsCrossed(3, 4.9), []);
  const at = (a: number) => STAGE_STEPS.find((s) => s.age === a)!;
  assert.equal(stageLine(at(3), false), "Today you turned 3: you are no longer a little baby. You can now pick things up, use them and eat by yourself. Until you are 5 someone aged 10 or more can still carry you; a woman aged 14 to 40 who carries you feeds you.");
  assert.equal(stageLine(at(3), true), stageLine(at(3), false));
  assert.deepEqual(STAGE_STEPS.filter((s) => s.kind === "child").map((s) => s.age), [3], "only 3 clears");
  assert.match(stageLine(at(5), true)!, /^Today, you are no longer a baby\. Nobody can pick you up, carry you or feed you any more/);
  assert.match(stageLine(at(14), true)!, /^Today, you grew from a child into an adult\. From now on you can have children/);
  assert.equal(stageLine(at(14), false), "Today, you grew from a child into an adult.", "a man is never told he will have children");
  assert.equal(stageLine(at(40), false), null);
  assert.equal(stageLine(at(40), true), "Today you turned 40. You can no longer have babies or nurse them; a younger woman must hold a hungry baby.");
});

test("LIFE_STAGES=1: at 3 the line comes under JUST HAPPENED once, the goal is cleared, earlier thoughts hidden; notes cleared unless CLEAR_NOTES=0", async () => {
  const R = rig({ lifeStages: true, lifeStagesClearNotes: false }, ['{"thought":"I want my mother","goal":"be picked up by mother","remember":"mother is near","action":{"type":"jump"}}', '{"action":{"type":"jump"}}'], 2.9, true, (i, g) => {
    if (i === 0) setAge(g, 3.1);
  });
  setAge(R.game, 2.9);
  await run(R, () => R.calls.length >= 4);
  const after = R.calls[1].obs;
  assert.match(after, /== JUST HAPPENED ==\n- Today you turned 3: you are no longer a little baby/);
  assert.doesNotMatch(after, /Your current goal/);
  assert.doesNotMatch(after, /I want my mother/, "thoughts from before the step are not shown");
  assert.match(after, /== THINGS YOU CHOSE TO REMEMBER ==\n1\. \([^)]*\) mother is near/, "notes kept with LIFE_STAGES_CLEAR_NOTES=0");
  assert.doesNotMatch(R.calls[2].obs, /Today you turned 3/, "shown once");
  const ev = R.events.find((e) => e.data?.lifeStage);
  assert.deepEqual([ev!.data.lifeStage.age, ev!.data.lifeStage.goal, ev!.data.lifeStage.thoughts], [3, true, 1]);
  // at 3 with LIFE_STAGES_CLEAR_NOTES on (the default): the notes from before go too
  const R3 = rig({ lifeStages: true }, ['{"thought":"x","goal":"be fed","remember":"mother is near","action":{"type":"jump"}}', '{"action":{"type":"jump"}}'], 2.9, false, (i, g) => {
    if (i === 0) setAge(g, 3.05);
  });
  setAge(R3.game, 2.9);
  await run(R3, () => R3.calls.length >= 3);
  assert.match(R3.calls[1].obs, /Today you turned 3/);
  assert.doesNotMatch(R3.calls[1].obs, /== THINGS YOU CHOSE TO REMEMBER ==/, "notes from before cleared");
  assert.doesNotMatch(R3.calls[1].obs, /Your current goal/);
});

test("LIFE_STAGES=1: at 5 the line comes once and nothing is cleared (goal, thoughts and notes stay)", async () => {
  const R2 = rig({ lifeStages: true }, ['{"thought":"I can walk now","goal":"find berries","remember":"mother is near","action":{"type":"jump"}}', '{"action":{"type":"jump"}}'], 4.9, false, (i, g) => {
    if (i === 0) setAge(g, 5.05);
  });
  setAge(R2.game, 4.9);
  await run(R2, () => R2.calls.length >= 3);
  assert.match(R2.calls[1].obs, /== JUST HAPPENED ==\n- Today, you are no longer a baby/);
  assert.match(R2.calls[1].obs, /== THINGS YOU CHOSE TO REMEMBER ==\n1\. \([^)]*\) mother is near/, "notes kept at 5");
  assert.match(R2.calls[1].obs, /Your current goal[^\n]*: find berries/, "goal kept at 5");
  assert.match(R2.calls[1].obs, /I can walk now/, "thoughts kept at 5");
  assert.doesNotMatch(R2.calls[2].obs, /no longer a baby/, "shown once");
  const ev = R2.events.find((e) => e.data?.lifeStage);
  assert.deepEqual([ev!.data.lifeStage.age, ev!.data.lifeStage.kind, ev!.data.lifeStage.goal, ev!.data.lifeStage.notes, ev!.data.lifeStage.thoughts], [5, "other", false, 0, 0]);
});

test("LIFE_STAGES off, and a life first seen past a step: no line", async () => {
  const off = rig({}, ['{"goal":"g","action":{"type":"jump"}}'], 2.9, true, (i, g) => { if (i === 0) setAge(g, 3.1); });
  setAge(off.game, 2.9);
  await run(off, () => off.calls.length >= 3);
  assert.ok(off.calls.every((c) => !/Today you turned/.test(c.obs)));
  assert.match(off.calls[1].obs, /Your current goal/);
  const late = rig({ lifeStages: true }, ['{"action":{"type":"jump"}}'], 20);
  setAge(late.game, 20);
  await run(late, () => late.calls.length >= 2);
  assert.ok(late.calls.every((c) => !/Today/.test(c.obs)));
});

// --- WAIT_WAKE

test("WAIT_WAKE=urgent: nearby speech doesn't end a wait; speech meant for the agent does; all = as before", async () => {
  let agent: Agent | null = null;
  const later = (addressed: boolean) => (i: number) => {
    if (i === 0) setTimeout(() => agent!.noteSalient({ reason: addressed ? "#2 ANNA said your name" : "#2 ANNA spoke nearby", urgent: false, t: Date.now(), ...(addressed ? { addressed: true } : {}) }), 40);
  };
  const replies = ['{"action":{"type":"wait","turns":4}}', '{"action":{"type":"jump"}}'];
  const U = rig({ waitWake: "urgent" }, replies, 20, true, later(false));
  agent = U.agent;
  await run(U, () => U.calls.length >= 2);
  assert.ok(U.calls[1].round - U.calls[0].round >= 4, `waited the full 4 turns: rounds ${U.calls[0].round} -> ${U.calls[1].round}`);
  assert.match(U.calls[1].obs, /ANNA spoke nearby/, "shown once the wait ends");
  const N = rig({ waitWake: "urgent" }, replies, 20, true, later(true));
  agent = N.agent;
  await run(N, () => N.calls.length >= 2);
  assert.ok(N.calls[1].round - N.calls[0].round < 4, "named: woken early");
  assert.match(N.calls[1].obs, /(woken|didn't wait): #2 ANNA said your name/);
  const A = rig({}, replies, 20, true, later(false));
  agent = A.agent;
  await run(A, () => A.calls.length >= 2);
  assert.ok(A.calls[1].round - A.calls[0].round < 4);
  assert.match(A.calls[1].obs, /(woken|didn't wait): #2 ANNA spoke nearby/, "all: as before");
});

test("WAIT_WAKE=urgent: the count of what happened during a wait is true past the 12 kept for JUST HAPPENED", async () => {
  let agent: Agent | null = null;
  const replies = ['{"action":{"type":"wait","turns":3}}', '{"action":{"type":"jump"}}'];
  const many = (k: number) => (i: number) => {
    if (i === 0) setTimeout(() => { for (let j = 0; j < k; j++) agent!.noteSalient({ reason: `#2 ANNA spoke nearby (${j + 1})`, urgent: false, t: Date.now() }); }, 40);
  };
  const U = rig({ waitWake: "urgent" }, replies, 20, true, many(15));
  agent = U.agent;
  await run(U, () => U.calls.length >= 2);
  assert.match(U.calls[1].obs, /waited 3 turns \(15 other things happened meanwhile: the latest 12 are under JUST HAPPENED\)/);
  assert.equal((U.calls[1].obs.match(/- #2 ANNA spoke nearby \(\d+\)/g) ?? []).length, 12);
  const F = rig({ waitWake: "urgent" }, replies, 20, true, many(3));
  agent = F.agent;
  await run(F, () => F.calls.length >= 2);
  assert.match(F.calls[1].obs, /waited 3 turns \(3 other things happened meanwhile: see JUST HAPPENED\)/);
});

test("speech events say who it is meant for: named, mother, own child, carrier; a baby hears only those (all addressed)", () => {
  const g = new FakeGame(gd, 1, 5, () => 0);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 30, held: 0, female: true });
  g.addPlayer({ id: 3, x: 2, y: 0, age: 4, held: 0, female: true, motherId: 1 });
  g.start();
  const w = g.world;
  assert.equal(speechEvent(w, { t: 0, speakerId: 2, x: 1, y: 0, text: "HELLO" } as never)!.addressed, undefined);
  assert.equal(speechEvent(w, { t: 0, speakerId: 3, x: 2, y: 0, text: "HELLO MUM" } as never)!.addressed, true, "own child");
});

// --- observation switches

test("OBS_YOU_COULD=0 drops the section; OBS_ACTIONS shows fewer actions; trims keep every fact", () => {
  const g = new FakeGame(gd, 1, 5, () => 0);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.setTile(1, 0, gd.idByName("Wild Gooseberry Bush")!);
  g.start();
  const history = Array.from({ length: 30 }, (_, i) => ({ t: -100_000 + i * 1000, action: `go (${i}, 0)`, result: "arrived", n: i + 1 }));
  const o = (x: Record<string, unknown>) => buildObservation(g.world, gd, { recipeHints: true, history, pastLifeNotes: [], goal: null, now: 0, ...x });
  assert.match(o({}), /== YOU COULD/);
  assert.doesNotMatch(o({ youCould: false }), /== YOU COULD/);
  assert.equal((o({ actionsShown: 15 }).match(/: go \(/g) ?? []).length, 15);
  assert.equal((o({}).match(/: go \(/g) ?? []).length, 30);
  assert.equal(trimLine('- 2 turns ago: say "hello there" -> said "HELLO THERE"'), '- 2 turns ago: say "hello there" -> said');
  assert.equal(trimLine('- 2 turns ago: say "a very long line" -> said "A VERY LO" (cut off: at your age you can only say 9 letters)'), '- 2 turns ago: say "a very long line" -> said "A VERY LO" (cut off: at your age you can only say 9 letters)', "a cut-off line keeps its result");
  assert.equal(trimLine('- 1 turn ago: remember "x" -> kept; you forgot the oldest: "an old note"'), '- 1 turn ago: remember "x" -> kept; your oldest note was dropped');
  const t = trimObservation("== YOUR LAST ACTIONS ==\n(You see your last 30 actions and last 10 thoughts.)\n- 1 turn ago: go (1, 0) -> arrived\n\n== HEARD ==\n- 1 turn ago, a woman, 20 (you don't know their name yet): \"HI\"\n\n== JUST HAPPENED ==\n- #2 ANNA spoke nearby\n- #3 BEA spoke nearby\n- you are hungry");
  assert.doesNotMatch(t, /You see your last/);
  assert.match(t, /a woman, 20 \(name unknown\)/);
  assert.match(t, /== JUST HAPPENED ==\n- you are hungry\n- 2 people spoke nearby \(see HEARD\)$/);
  const plain = systemPromptFor({ ...base });
  const tr = systemPromptFor({ ...base, obsTrims: true });
  assert.equal(tr, `${plain}\n\nUnder YOUR LAST ACTIONS you see your last 30 actions and last 10 thoughts; older ones fade unless you chose to remember them.`.replace("(the game's hint search)\n\nUnder", "(the game's hint search)\n\nUnder"));
});

test("OBS_LAYOUT=v2: the same lines, stable ones first; turn stamps beyond 3 turns; one NOW heading; the window drops in tens", () => {
  const g = new FakeGame(gd, 1, 5, () => 0);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.setTile(1, 0, gd.idByName("Wild Gooseberry Bush")!);
  g.start();
  setAge(g, 20);
  const cyc = 2400; // ms per turn in this test's world clock
  const clock = { cycleMs: cyc, timeScale: 1 };
  const now = 1_000_000;
  const lifeTurn0 = now - 20 * 25 * cyc; // turn 500 now
  const history = Array.from({ length: 34 }, (_, i) => ({ t: now - (34 - i) * cyc, action: `go (${i}, 0)`, result: "arrived", n: i + 1 }));
  const kept = [{ t: now - 100 * cyc, text: "the pond is east" }];
  const common = { recipeHints: true, history, pastLifeNotes: [], goal: "find berries", goalSetAt: now - 8 * cyc, kept, clock, now };
  const cur = buildObservation(g.world, gd, common);
  const v2 = buildObservation(g.world, gd, { ...common, layout: "v2", lifeTurn0 });
  // every line of the current layout appears in v2 (restamped where older than 3 turns), nothing else but the NOW heading
  assert.match(v2, /== NOW: turn 500 ==/);
  assert.match(v2, /Your current goal \(set at turn 492\): find berries/);
  assert.match(v2, /1\. \(turn 400\) the pond is east/);
  assert.match(v2, /- turn 466: go \(0, 0\) -> arrived/, "34 turns ago");
  assert.match(v2, /- 3 turns ago: go \(31, 0\)/, "the last 3 turns keep relative stamps");
  // the window: 34 entries, shown from entry 0 at a multiple of 10 at or before 34 - 30 + 1 -> entries 1..34 (n >= 0)
  assert.equal((v2.match(/: go \(/g) ?? []).length, 34, "30 or more: the window drops ten at a time");
  assert.equal((cur.match(/: go \(/g) ?? []).length, 30);
  // order: the stable part before NOW
  const iNow = v2.indexOf("== NOW");
  for (const s of ["== YOU ==", "== THINGS YOU CHOSE TO REMEMBER ==", "- turn 466"]) assert.ok(v2.indexOf(s) < iNow, s);
  for (const s of ["Your current goal", "- 3 turns ago: go", "== THINGS (", "== YOU COULD"]) assert.ok(v2.indexOf(s) > iNow, s);
  // layoutV2 is loss-free on its own input
  const relaid = layoutV2(cur, 500);
  const lines = (x: string) => x.split("\n").filter((l) => l.trim() && !l.startsWith("== ")).sort();
  assert.deepEqual(lines(relaid), lines(cur));
});

test("settings: unknown values refused; the defaults are the current behaviour", () => {
  assert.deepEqual(loopSwitchProblems({ waitWake: "all", obsLayout: "current", obsActions: 30, rememberWording: "today" }), []);
  assert.match(loopSwitchProblems({ waitWake: "some" }).join(), /WAIT_WAKE/);
  assert.match(loopSwitchProblems({ obsLayout: "stable" }).join(), /OBS_LAYOUT/);
  assert.match(loopSwitchProblems({ obsActions: 5 }).join(), /OBS_ACTIONS/);
});

test("SUMMARY_AT_ACT=1: the year-line call starts in the act window, not in the decide phase", async () => {
  const phases: string[] = [];
  const R = rig({ summaryAtAct: true, memoryYears: true, memorySummary: false, memorySummaryTurns: 1 }, ['{"action":{"type":"jump"}}']);
  const A = R.A;
  const orig = A.mem.tick.bind(A.mem);
  A.mem.tick = (now: number, age: number) => {
    phases.push(R.coord.phase ?? "?");
    return orig(now, age);
  };
  await run(R, () => phases.length >= 2);
  assert.ok(phases.length >= 2);
  assert.ok(phases.every((p) => p !== "decide"), `ticks ran in ${phases.join(",")}`);
});

test("GOAL_KEEP_STAMP=1: a reworded goal keeps its age; a new goal starts again; off = every change resets it", async () => {
  const replies = [
    '{"goal":"I need to harvest a Milkweed Stalk to make Thread for the basket","action":{"type":"jump"}}',
    '{"goal":"I need to use the Milkweed Stalk to make Thread for the basket","action":{"type":"jump"}}',
    '{"goal":"I need to use the Milkweed Stalk to make Thread for the basket","action":{"type":"jump"}}',
    '{"goal":"find water","action":{"type":"jump"}}',
    '{"action":{"type":"jump"}}',
  ];
  const on = rig({ goalKeepStamp: true }, replies);
  await run(on, () => on.calls.length >= 5);
  const age = (o: string) => {
    const m = /Your current goal \((just set|set (\d+) turns? ago)\)/.exec(o)!;
    return m[1] === "just set" ? 0 : Number(m[2]);
  };
  assert.match(on.calls[2].obs, /use the Milkweed Stalk/, "the new words are shown");
  assert.ok(age(on.calls[2].obs) >= 2, `reworded: the age goes on (${age(on.calls[2].obs)})`);
  assert.ok(age(on.calls[4].obs) <= 1, "a different goal starts again");
  const off = rig({}, replies);
  await run(off, () => off.calls.length >= 3);
  assert.ok(age(off.calls[2].obs) <= 1, "off: the reworded goal starts again");
});

test("RESULT_HINTS=1: around a carried baby the results say what the game allows; off = today's texts", async () => {
  const { foodLine } = await import("./observe.ts");
  // the pilot's scene: #14 (woman, 18) carries her baby #40; #5 (woman, 41) stands by
  const mk = (selfId: number) => {
    const g = new FakeGame(gd, selfId, 5, () => 0);
    g.addPlayer({ id: 14, x: 0, y: 0, age: 18, held: -40, female: true });
    g.addPlayer({ id: 40, x: 0, y: 0, age: 1, held: 0, female: true, motherId: 14 });
    g.addPlayer({ id: 5, x: 1, y: 0, age: 41, held: 0, female: true });
    g.food = 2;
    g.start();
    for (const p of g.world.players.values()) p.ageRate = 0;
    return g;
  };
  const clock = { cycleMs: 2400, timeScale: 1 };
  // (4) the baby's own food line is unchanged (the owner: babies are not told anything new)
  const baby = mk(40);
  assert.match(foodLine(baby.world, clock), /STARVING - say F so a woman picks you up\. You are being nursed by #14/);
  // (5) the cry, as the mother and as a bystander hear it
  const cry = { t: 0, speakerId: 40, x: 0, y: 0, text: "F" } as never;
  const mother = mk(14);
  assert.match(speechEvent(mother.world, cry)!.reason, /^your baby #40 says "F" \(hungry; holding it nurses it\)$/);
  const m = speechEvent(mother.world, cry, 0, undefined, true)!;
  assert.equal(m.reason, 'your baby #40 says "F" in your arms (you are nursing it: holding it is all it needs)');
  assert.equal(m.urgent, false);
  const gran = mk(5);
  assert.equal(speechEvent(gran.world, cry, 0, undefined, true)!.reason, 'baby #40 says "F" (in #14\'s arms, being nursed)');
  // (2) feed on the baby you carry; (3) "handing over" by picking up an adult; (1) a carried baby can't be taken
  const bm = new Body(mother.conn, mother.world, gd);
  bm.resultHints = true;
  assert.match(await bm.useOnPerson(40), /^feed #40: nothing happened\. You are carrying #40, and holding a baby is what nurses it/);
  assert.match(await bm.pickUpBaby(5), /^tried to pick up #5: #5 is 41, and only someone under 5 can be carried\. A baby can't be handed over: you put .* down, and the other person picks the baby up$/);
  const bg = new Body(gran.conn, gran.world, gd);
  bg.resultHints = true;
  assert.match((bg as unknown as { babyPickupWhy(id: number): string }).babyPickupWhy(40), /in #14's arms: a carried baby can't be taken; #14 would have to put the baby down first/);
  const off = new Body(mother.conn, mother.world, gd);
  assert.match(await off.useOnPerson(40), /put the baby down first\)$/, "off: today's text");
});

test("PROMPT_FACTS=1: the passing sentence after the arms-full line; off = unchanged", async () => {
  const { PROMPT_FACT_LINES } = await import("./prompt.ts");
  const plain = systemPromptFor({ ...base });
  const on = systemPromptFor({ ...base, promptFacts: true });
  assert.ok(plain.includes(PROMPT_FACT_LINES.anchor));
  assert.ok(on.includes(`${PROMPT_FACT_LINES.anchor} ${PROMPT_FACT_LINES.passing}`));
  assert.ok(on.includes("walk somewhere, including places you cannot see yet"));
  const exileWas = '"I EXILE YOU" marks the nearest person as an outsider to you and your followers. "I REDEEM YOU" lifts exiles you or your followers imposed on that person.';
  assert.equal(on.replace(` ${PROMPT_FACT_LINES.passing}`, "").replace(` ${PROMPT_FACT_LINES.world}`, "").replace(", including places you cannot see yet", "").replace(" Only people who follow you get orders.", "").replace(PROMPT_FACT_LINES.exile, exileWas), plain);
  // the one-action prompt has the fixed-things sentence: the world line follows it
  const ex = systemPromptFor({ ...base, exclusiveActions: true, promptFacts: true });
  assert.ok(ex.includes(`${PROMPT_FACT_LINES.worldAnchor} ${PROMPT_FACT_LINES.world}`));
});

test("BABY_CRY_WHEN_NURSED=0: a nursed baby's bare F is not uttered (history says so, counted); held by a man it is; default unchanged", async () => {
  const carry = (g: FakeGame, carrierFemale: boolean) => {
    const c = g.world.players.get(2)!;
    c.female = carrierFemale;
    c.held = { ...c.held, id: -1 };
  };
  const replies = ['{"say":"F","action":{"type":"jump"}}', '{"action":{"type":"jump"}}'];
  const R = rig({ babyCryWhenNursed: false }, replies, 1, true);
  setAge(R.game, 1);
  carry(R.game, true);
  let held = 0;
  (R.A.hooks as Record<string, unknown>).cryHeld = () => void held++;
  await run(R, () => R.calls.length >= 2);
  assert.match(R.calls[1].obs, /say "F" -> not said: you were being nursed/);
  assert.equal(held, 1);
  assert.ok(R.events.some((e) => e.data?.cryHeld));
  const M = rig({ babyCryWhenNursed: false }, replies, 1, true);
  setAge(M.game, 1);
  carry(M.game, false);
  await run(M, () => M.calls.length >= 2);
  assert.match(M.calls[1].obs, /say "F" -> said "F"/, "a man can't nurse: the cry is informative");
  const D = rig({}, replies, 1, true);
  setAge(D.game, 1);
  carry(D.game, true);
  await run(D, () => D.calls.length >= 2);
  assert.match(D.calls[1].obs, /say "F" -> said "F"/, "default: as before");
});

test("THINK_NUDGE_ON_REPEAT=3: after three identical turns that changed nothing the hint says so; taken, the think says what was repeated", async () => {
  const think = { thinkTurn: true, thinkTurns: 1, thinkTokens: 1800, thinkAnswerTokens: 500, thinkCooldownTurns: 25, thinkMaxConcurrent: 0, thinkDeadlineMs: 5000, thinkModel: "route", thinkRememberMax: 2, llmThinkCutIdleMs: 60000 };
  const use = '{"action":{"type":"use","x":3,"y":3}}';
  const thinkReply = '{"action":{"type":"think"}}';
  const R = rig({ ...think, thinkNudgeOnRepeat: 3 }, [use, use, use, thinkReply, '{"action":{"type":"jump"}}']);
  const thinkCalls: string[] = [];
  const llm = R.A.llm as { chat: (m: ChatMessage[], o?: ChatOptions) => Promise<unknown> };
  const orig = llm.chat;
  llm.chat = async (m, o = {}) => {
    if (o.isolated) {
      thinkCalls.push(String(m[m.length - 1].content));
      return { text: '{"thought":"try something else","goal":"find another way"}', promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" };
    }
    return orig(m, o);
  };
  await run(R, () => R.lines.some((l) => l.kind === "think") && R.calls.length >= 5);
  const shown = R.calls.findIndex((c) => /You have tried the same thing 3 times in a row and nothing has changed\. It may help to stop and think: call "think" this round\./.test(c.obs));
  assert.equal(shown, 3, "after the third failed use");
  const t = R.lines.find((l) => l.kind === "think")!;
  assert.equal(t.trigger, "repeat");
  assert.match(thinkCalls[0], /You have done the same thing \(use \(3, 3\)\) 3 times in a row, and nothing has changed\./);
  assert.ok(R.lines.filter((l) => l.observation && l.kind == null).some((l) => l.repeatNudge === true));
  assert.ok(R.calls.every((c) => !/turns in a row/.test(c.obs)));
});

const THINK_CFG = { thinkTurn: true, thinkTurns: 1, thinkTokens: 1800, thinkAnswerTokens: 500, thinkCooldownTurns: 25, thinkMaxConcurrent: 0, thinkDeadlineMs: 5000, thinkModel: "route", thinkRememberMax: 2, llmThinkCutIdleMs: 60000 };
/** the rig's thinking calls answer at once; returns the thinking prompts */
function answerThinks(R: ReturnType<typeof rig>): string[] {
  const thinkCalls: string[] = [];
  const llm = R.A.llm as { chat: (m: ChatMessage[], o?: ChatOptions) => Promise<unknown> };
  const orig = llm.chat;
  llm.chat = async (m, o = {}) => {
    if (o.isolated) {
      thinkCalls.push(String(m[m.length - 1].content));
      return { text: '{"thought":"try something else"}', promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" };
    }
    return orig(m, o);
  };
  return thinkCalls;
}
const NUDGE_RE = /You have tried the same thing \d+ times in a row/;

test("THINK_NUDGE_ON_REPEAT inside the thinking cooldown: the nudge's observation has no cooldown line, and the think it suggests is accepted", async () => {
  const use = '{"action":{"type":"use","x":3,"y":3}}';
  const thinkReply = '{"action":{"type":"think"}}';
  const R = rig({ ...THINK_CFG, thinkNudgeOnRepeat: 3 }, [thinkReply, use, use, use, thinkReply, '{"action":{"type":"jump"}}']);
  const thinkCalls = answerThinks(R);
  await run(R, () => R.lines.filter((l) => l.kind === "think").length >= 2 && R.calls.length >= 6);
  const thinks = R.lines.filter((l) => l.kind === "think");
  assert.equal(thinks[0].trigger, "voluntary");
  assert.match(R.calls[2].obs, /Thinking at length \("think"\): not now: you thought deeply/, "inside the cooldown");
  assert.match(R.calls[4].obs, NUDGE_RE, "the nudge after the third failed use");
  assert.doesNotMatch(R.calls[4].obs, /Thinking at length/, "no cooldown line beside the nudge");
  assert.equal(thinks[1].trigger, "repeat", "the think was accepted inside the cooldown");
  assert.equal(thinkCalls.length, 2);
  assert.ok(R.events.every((e) => !/you thought deeply not long ago/.test(e.text)), "never refused");
});

test("THINK_NUDGE_ON_REPEAT: a decision that shows the scheduled nudge instead is no repeat nudge (logged so; its think keeps the cooldown)", async () => {
  const use = '{"action":{"type":"use","x":3,"y":3}}';
  const thinkReply = '{"action":{"type":"think"}}';
  // a voluntary think (the cooldown starts), three failed uses, the repeat nudge on the 5th decision (not taken), then the
  // scheduled nudge on the 6th, which takes the hint line's place so the repeat nudge's line is never built
  const R = rig({ ...THINK_CFG, thinkNudgeOnRepeat: 3 }, [thinkReply, use, use, use, use, thinkReply, '{"action":{"type":"jump"}}']);
  const thinkCalls = answerThinks(R);
  R.A.nudgeLine = function (this: Record<string, any>) {
    this.nudgeShown = R.calls.length === 5;
    return this.nudgeShown ? "It may be time to reflect on your goals and what you have learned. Call \"think\" this round." : null;
  };
  await run(R, () => R.calls.length >= 7);
  assert.match(R.calls[4].obs, NUDGE_RE, "the repeat nudge on the 5th decision");
  assert.doesNotMatch(R.calls[5].obs, NUDGE_RE);
  const decisions = R.lines.filter((l) => l.observation && l.kind == null);
  assert.deepEqual(decisions.slice(3, 6).map((l) => l.repeatNudge), [false, true, false], "only the decision that showed it");
  // the think on the scheduled nudge's decision is inside the cooldown: refused, no repeat sentence, no second call
  assert.equal(R.lines.filter((l) => l.kind === "think").length, 1);
  assert.equal(thinkCalls.length, 1);
  assert.ok(R.A.repeatShown == null);
});

test("THINK_NUDGE_ON_REPEAT: a think starts the count again", async () => {
  const use = '{"action":{"type":"use","x":3,"y":3}}';
  const R = rig({ ...THINK_CFG, thinkNudgeOnRepeat: 3 }, [use, use, '{"action":{"type":"think"}}', use, use, use, '{"action":{"type":"jump"}}']);
  answerThinks(R);
  await run(R, () => R.calls.length >= 7);
  assert.equal(R.calls.findIndex((c) => NUDGE_RE.test(c.obs)), 6, "three uses after the think, not two before it plus one after");
  assert.match(R.calls[6].obs, /3 times in a row/);
});

test("THINK_NUDGE_ON_REPEAT: nothing counted under 3; waits from 3 on count, once per decision", async () => {
  const wait = '{"action":{"type":"wait","turns":2}}';
  const R = rig({ ...THINK_CFG, thinkNudgeOnRepeat: 3 }, [wait], 2.5, true, (i, g) => {
    if (i === 4) setAge(g, 3.1);
  }, { babyIdleTurns: 1 });
  setAge(R.game, 2.5);
  answerThinks(R);
  await run(R, () => R.calls.length >= 8, 20_000);
  assert.equal(R.calls.findIndex((c) => NUDGE_RE.test(c.obs)), 7, "three waits at 3 or more (decisions 4-6), none from before");
  assert.match(R.calls[7].obs, /You have tried the same thing 3 times in a row/);
});

test("LIFE_STAGES: a body rolled back to just under a step it had passed (a game-server restore) gets the step once", async () => {
  const R = rig({ lifeStages: true }, ['{"goal":"be picked up","action":{"type":"jump"}}', '{"action":{"type":"jump"}}', '{"goal":"walk","action":{"type":"jump"}}', '{"action":{"type":"jump"}}'], 2.9, true, (i, g) => {
    if (i === 0) setAge(g, 3.02);
    // restored from a save taken just before 3, then 3 again
    if (i === 1) setAge(g, 2.98);
    if (i === 2) setAge(g, 3.05);
  });
  setAge(R.game, 2.9);
  await run(R, () => R.calls.length >= 5);
  assert.equal(R.calls.filter((c) => /Today you turned 3/.test(c.obs)).length, 1, "shown once");
  assert.equal(R.events.filter((e) => e.data?.lifeStage).length, 1, "applied once");
  assert.match(R.calls[4].obs, /Your current goal \(set [^)]*\): walk/, "the goal set after the rollback is not cleared again");
});

// --- restarts: what a resumed life keeps

test("LIFE_STAGES across an agents-service restart: decided at 2.8, restarted, the next decision at 3.1 gets the line and the clearing once", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stages-restart-"));
  try {
    const over = { lifeStages: true, logDir: dir };
    const R1 = rig(over, ['{"thought":"I want my mother","goal":"be picked up","remember":"mother is near","action":{"type":"jump"}}', '{"action":{"type":"jump"}}'], 2.8);
    setAge(R1.game, 2.8);
    R1.A.kept.reset(1);
    await run(R1, () => R1.calls.length >= 2);
    R1.A.saveState();
    assert.match(R1.calls[1].obs, /Your current goal/);
    // a new process, the server's game time where it was
    const R2 = rig(over, ['{"action":{"type":"jump"}}'], 3.1, true, () => {}, { gameTime: R1.port.gameTime, wallOffsetMs: 3_600_000 });
    setAge(R2.game, 3.1);
    R2.A.restoreKept(R2.game.world, 1);
    R2.A.restoreState(R2.game.world, 1);
    assert.equal(R2.A.goal, "be picked up", "restored before the step is applied");
    assert.deepEqual(R2.A.kept.texts, ["mother is near"]);
    await run(R2, () => R2.calls.length >= 3);
    assert.match(R2.calls[0].obs, /== JUST HAPPENED ==\n- Today you turned 3/);
    assert.doesNotMatch(R2.calls[0].obs, /Your current goal/);
    assert.doesNotMatch(R2.calls[0].obs, /I want my mother/);
    assert.doesNotMatch(R2.calls[0].obs, /THINGS YOU CHOSE TO REMEMBER/);
    assert.ok(R2.calls.slice(1).every((c) => !/Today you turned 3/.test(c.obs)), "once");
    assert.equal(R2.events.filter((e) => e.data?.lifeStage).length, 1);
    // off: a restored life with LIFE_STAGES=0 shows nothing and clears nothing
    const R3 = rig({ logDir: dir }, ['{"action":{"type":"jump"}}'], 3.1, true, () => {}, { gameTime: R1.port.gameTime, wallOffsetMs: 3_600_000 });
    setAge(R3.game, 3.1);
    R3.A.restoreState(R3.game.world, 1);
    await run(R3, () => R3.calls.length >= 1);
    assert.doesNotMatch(R3.calls[0].obs, /Today you turned/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kept notes across an agents-service restart: a note's age reads the same as before (its times shifted like the history's)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "kept-restart-"));
  try {
    const over = { logDir: dir };
    const R1 = rig(over, ['{"remember":"berries at (4, 4)","action":{"type":"jump"}}', '{"action":{"type":"jump"}}']);
    R1.A.kept.reset(1);
    await run(R1, () => R1.calls.length >= 5);
    R1.A.saveState();
    const stamp = (obs: string) => obs.match(/== THINGS YOU CHOSE TO REMEMBER ==\n1\. \(([^)]*)\) berries/)?.[1];
    const turnsOf = (s: string | undefined) => (s === "just now" ? 0 : Number(s?.match(/^(\d+) turns? ago$/)?.[1]));
    const before = turnsOf(stamp(R1.calls[4].obs));
    assert.ok(before >= 1, `stamp before: ${stamp(R1.calls[4].obs)}`);
    // a new process an hour of wall time later (its game-paced clock has another origin), the server where it was
    const R2 = rig(over, ['{"action":{"type":"jump"}}'], 20, true, () => {}, { gameTime: R1.port.gameTime, wallOffsetMs: 3_600_000 });
    R2.A.restoreKept(R2.game.world, 1);
    R2.A.restoreState(R2.game.world, 1);
    await run(R2, () => R2.calls.length >= 1);
    const after = turnsOf(stamp(R2.calls[0].obs));
    assert.ok(Math.abs(after - before) <= 1, `the note's age after the restart: ${stamp(R2.calls[0].obs)} (before: ${stamp(R1.calls[4].obs)})`);
    // the file records its frame; without one (an older file) the times are left as they were
    const file = JSON.parse(readFileSync(path.join(dir, "research", "kept-memory", "t", "a1.json"), "utf8"));
    assert.equal(typeof file.frame?.gameTime, "number");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- ACTION_LIST=0: one action per turn

test("ACTION_LIST=0: the reply format offers one action and nothing in the instructions speaks of lists or steps; off = byte-identical", async () => {
  const { THINK_TEXT } = await import("./prompt.ts");
  const think = { thinkTurn: true, thinkTurns: 6, thinkCooldownTurns: 25, thinkRememberMax: 2 };
  for (const extra of [{}, think, { promptBaseline: "playbook" }, { obsTrims: true, promptFacts: true, goalWording: "owner", rememberWording: "examples" }] as Record<string, unknown>[]) {
    for (const who of [{}, { child: true }]) {
      const today = systemPromptFor({ ...base, actionListMax: 4, ...extra }, null, who);
      // off: unset and ACTION_LIST=1 give today's prompt, byte for byte
      assert.equal(systemPromptFor({ ...base, actionListMax: 4, actionList: true, ...extra }, null, who), today);
      const one = systemPromptFor({ ...base, actionListMax: 4, actionList: false, ...extra }, null, who);
      assert.match(today, /Instead of "action" you may give "actions": a list of up to 4 actions/);
      // ("step by step" is the hint search's: how a thing is made)
      assert.doesNotMatch(one.replace("step by step", ""), /"actions"|\blists?\b|back to back|\bsteps?\b|quick clicks/, JSON.stringify({ extra, who }));
      assert.match(one, /"action":\{"type":"\.\.\.",\.\.\.\}\}\n/);
      // the same prompt ACTION_LIST_MAX=1 gives
      assert.equal(one, systemPromptFor({ ...base, actionListMax: 1, ...extra }, null, who));
    }
  }
  // a thinking turn's reply that also had an action
  assert.equal(THINK_TEXT.notDone(["actions"]), "the actions in your reply were not done (you were thinking)");
  assert.equal(THINK_TEXT.notDone(["actions"], true), "the action in your reply was not done (you were thinking)");
  assert.equal(THINK_TEXT.notDone(["say", "actions"], true), "the words to say and the action in your reply were not done (you were thinking)");
  assert.equal(THINK_TEXT.notDone(["say"]), "the words to say in your reply was not done (you were thinking)");
  assert.deepEqual(loopSwitchProblems({ actionListRaw: "0" }), []);
  assert.match(loopSwitchProblems({ actionListRaw: "off" }).join(), /ACTION_LIST must be 0 or 1/);
});

test("ACTION_LIST=0: a reply with several actions runs the first only and the result line says so; off = the list runs", async () => {
  const { checkActions, ONE_ACTION_TEXT } = await import("./reply.ts");
  const two = { actions: [{ type: "jump" }, { type: "go", x: 1, y: 1 }, { type: "eat" }] };
  const on = checkActions(two, false, 1, false, true);
  assert.ok(!("error" in on));
  assert.deepEqual([on.steps.map((s) => s.type), on.notes], [["jump"], ["you do one action each turn, so only the first of the 3 actions in your reply counted; the other 2 were not done"]]);
  // the list wrapped as one action, and a first action that isn't valid
  const wrapped = checkActions({ action: { type: "actions", steps: [{ type: "eat" }, { type: "jump" }] } }, false, 1, false, true);
  assert.ok(!("error" in wrapped) && wrapped.steps[0].type === "eat" && /the other 1 was not done/.test(wrapped.notes[0]));
  const bad = checkActions({ actions: [{ type: "fly" }, { type: "jump" }] }, false, 1, false, true);
  assert.ok("error" in bad);
  assert.match(bad.error, /^unknown action type "fly"; .*You did nothing\. You do one action each turn, so only the first of the 2 actions in your reply counted; the other 1 was not done$/);
  assert.doesNotMatch(bad.error, /step/);
  assert.deepEqual(checkActions({ action: { type: "jump" } }, false, 1, false, true), { steps: [{ type: "jump" }], notes: [] });
  // off: as before
  const off = checkActions(two, false, 3);
  assert.ok(!("error" in off) && off.steps.length === 3 && off.notes.length === 0);
  // in play: the first action ran, one line says the others did not
  const reply = '{"actions":[{"type":"jump"},{"type":"jump"}]}';
  const R = rig({ actionList: false }, [reply, '{"action":{"type":"wait","turns":1}}']);
  await run(R, () => R.calls.length >= 2);
  const obs = R.calls[1].obs;
  assert.match(obs, new RegExp(`${ONE_ACTION_TEXT.label.replace(/[()]/g, "\\$&")} -> you do one action each turn, so only the first of the 2 actions in your reply counted; the other 1 was not done`));
  assert.doesNotMatch(obs, /\[step|actions list|steps 1-/);
  assert.equal(R.events.filter((e) => e.kind === "action" && /^jump/.test(e.text)).length, 1, "one jump ran");
  assert.doesNotMatch(R.calls[0].system, /"actions"/);
  const O = rig({}, [reply, '{"action":{"type":"jump"}}']);
  await run(O, () => O.calls.length >= 2);
  assert.match(O.calls[1].obs, /jump \[step 1\/2\]/, "off: the list runs as before");
});

test("ACTION_LIST=0 in the replay: a recorded system prompt with the list paragraph becomes the switch's prompt", async () => {
  const { withOneAction } = await import("../tools/replay/variants.ts");
  const think = { thinkTurn: true, thinkTurns: 6, thinkCooldownTurns: 25, thinkRememberMax: 2 };
  for (const who of [{}, { child: true }]) {
    const recorded = systemPromptFor({ ...base, ...think, actionListMax: 4 }, null, who);
    assert.equal(withOneAction(recorded), systemPromptFor({ ...base, ...think, actionListMax: 4, actionList: false }, null, who));
  }
});

test("TIME_SCALE below 1 under the turn clock: the prompt and every time the agent is told are in turns and unchanged", async () => {
  const { turnClock, turnsText, turnsTextWall } = await import("./turns.ts");
  const think = { thinkTurn: true, thinkTurns: 6, thinkCooldownTurns: 25, thinkRememberMax: 2 };
  const fast = { ...base, ...think, timeScale: 0.33 }, real = { ...base, ...think, timeScale: 1 };
  assert.equal(systemPromptFor(fast), systemPromptFor(real));
  const c = turnClock({ turnClock: true, turnGameS: 2.4, timeScale: 0.33 });
  // a year is 60 game seconds: 25 turns; what the server reports in wall seconds (scaled by k) gives the same count
  assert.equal(turnsText(60, c), "about 25 turns");
  assert.equal(turnsTextWall(60 * 0.33, c), "about 25 turns");
  assert.equal(c.cycleMs, 2.4 * 0.33 * 1000);
});

test("ACTION_LIST=0: a dropped connection mid-action says \"this action\", never steps; off = as before", () => {
  const said = (over: Record<string, unknown>, inFlight: boolean) => {
    const R = rig(over, ['{"action":{"type":"jump"}}']);
    R.A.stepsLeft = ["go to (1, 1)"];
    R.A.stepOpen = inFlight;
    R.A.listCut();
    const h = R.A.history.at(-1);
    return `${h.action} -> ${h.result}`;
  };
  assert.equal(said({ actionList: false }, true), "go to (1, 1) -> cut short: you lost touch with the world during this action; look again at what you hold and where you are");
  assert.equal(said({ actionList: false }, false), "(not done: go to (1, 1)) -> skipped: you lost touch with the world before this action ran");
  assert.equal(said({}, true), "go to (1, 1) -> cut short: you lost touch with the world during this step; look again at what you hold and where you are");
  assert.equal(said({}, false), "(not done: go to (1, 1)) -> skipped: you lost touch with the world before these steps ran");
});

test("THINK_NUDGE_ON_REPEAT=3: a walk back and forth (a 2-step cycle) gets the same nudge, counted as a cycle; a think resets it", async () => {
  const a = '{"action":{"type":"go","x":1,"y":1}}';
  const b = '{"action":{"type":"go","x":0,"y":0}}';
  const R = rig({ ...THINK_CFG, thinkNudgeOnRepeat: 3, thinkNudgeRepeatWording: "b" }, [a, b, a, b, '{"action":{"type":"think"}}', a, b, a, '{"action":{"type":"jump"}}']);
  const thinkCalls = answerThinks(R);
  const gate = new ThinkGate(0);
  (R.A.hooks as Record<string, unknown>).thinkGate = gate;
  await run(R, () => R.lines.some((l) => l.kind === "think") && R.calls.length >= 9);
  const re = /You have gone round the same steps \(go \(1, 1\), then go \(0, 0\)\) 2 times and nothing has changed\. You could stop and think it over \("think"\)\./;
  const shown = R.calls.map((c) => re.test(c.obs));
  assert.equal(shown.indexOf(true), 4, "after four steps (N+1): two rounds of the cycle");
  assert.equal(R.lines.find((l) => l.kind === "think")!.trigger, "repeat");
  assert.match(thinkCalls[0], /You have gone round the same steps \(go \(1, 1\), then go \(0, 0\)\) 2 times, and nothing has changed\./);
  const c = gate.counts();
  assert.deepEqual([c.repeatShown, c.repeatFollowed, c.cycleShown, c.cycleFollowed], [1, 1, 1, 1]);
  assert.equal(shown.lastIndexOf(true), 4, "not again right after the think (the count starts again, and the gap holds)");
});

test("special phrases: the run's logs name who an exile, follow or naming applied to (or nobody); the speaker is told (RESULT_HINTS)", async () => {
  const say = (text: string) => JSON.stringify({ action: { type: "say", text } });
  const R = rig({ exclusiveActions: true, actionList: false, resultHints: true }, [say("I EXILE YOU"), say("I REDEEM YOU"), say("I EXILE YOU"), '{"action":{"type":"jump"}}']);
  const g = R.game as unknown as { onCommand: (c: string) => void; world: { handle: (m: unknown) => void } };
  const orig = g.onCommand.bind(g);
  let exiles = 0;
  g.onCommand = (cmd: string) => {
    orig(cmd);
    // the server's answer to everyone: the first exile and the redemption apply to player 2; the second exile reaches no one
    if (cmd === "SAY 0 0 I EXILE YOU" && exiles++ === 0) setTimeout(() => g.world.handle({ type: "EX", exiles: [{ id: 2, by: -1 }, { id: 2, by: 1 }] }), 5);
    if (cmd === "SAY 0 0 I REDEEM YOU") setTimeout(() => g.world.handle({ type: "EX", exiles: [{ id: 2, by: -1 }] }), 5);
  };
  (R.A.hooks as Record<string, unknown>).agentOf = (pid: number) => (pid === 2 ? "a02" : null);
  await run(R, () => R.calls.length >= 4, 20_000);
  const phrases = R.events.filter((e) => e.kind === "phrase").map((e) => e.data.phrase);
  assert.deepEqual(phrases.map((p) => [p.kind, p.targets.map((t: { playerId: number; agentId: string }) => [t.playerId, t.agentId]), p.none]), [
    ["exile", [[2, "a02"]], false],
    ["redeem", [[2, "a02"]], false],
    ["exile", [], true],
  ]);
  assert.match(R.calls[1].obs, /say "I EXILE YOU" -> said "I EXILE YOU"; this exiled /);
  assert.match(R.calls[2].obs, /say "I REDEEM YOU" -> said "I REDEEM YOU"; this redeemed /);
  assert.match(R.calls[3].obs, /say "I EXILE YOU" -> said "I EXILE YOU"; nobody was exiled \(no one it applies to was in reach\)/);
});

test("special phrases without RESULT_HINTS (the study arms): no wait after exile, redeem, order or naming; the record is still written", async () => {
  const say = (text: string) => JSON.stringify({ action: { type: "say", text } });
  const R = rig({ exclusiveActions: true, actionList: false }, [say("I EXILE YOU"), say("ORDER, GATHER BERRIES"), say("YOU ARE MIRA"), '{"action":{"type":"jump"}}']);
  const g = R.game as unknown as { onCommand: (c: string) => void; world: { handle: (m: unknown) => void } };
  const orig = g.onCommand.bind(g);
  g.onCommand = (cmd: string) => {
    orig(cmd);
    if (cmd === "SAY 0 0 I EXILE YOU") setTimeout(() => g.world.handle({ type: "EX", exiles: [{ id: 2, by: -1 }, { id: 2, by: 1 }] }), 5);
  };
  let waits = 0;
  const body = R.A.body as { waitForReply: (...a: unknown[]) => Promise<boolean> };
  const w0 = body.waitForReply.bind(body);
  body.waitForReply = async (...a: unknown[]) => {
    waits++;
    return w0(...a);
  };
  await run(R, () => R.calls.length >= 4, 20_000);
  assert.equal(waits, 0, "no wait after these phrases");
  assert.match(R.calls[1].obs, /say "I EXILE YOU" -> said "I EXILE YOU"\n/, "the result line as before");
  const phrases = R.events.filter((e) => e.kind === "phrase").map((e) => e.data.phrase);
  assert.deepEqual(phrases.map((p) => [p.kind, p.targets.map((t: { playerId: number }) => t.playerId)]), [["exile", [2]], ["order", []], ["naming", []]]);
});
