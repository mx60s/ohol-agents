// The thinking nudge (THINK_NUDGE=1; thinknudge.ts): the schedule spread over a world's lives, waiting for a decision
// where thinking is available and skipping after half the period, the nudged share and its stability, the settings
// check, and in a played turn: the nudge line replacing the hint line, the records, and THINK_NUDGE=0 changing nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { FakeClockPort } from "../game/fakeClock.ts";
import { Body } from "../game/body.ts";
import { Agent } from "./agent.ts";
import { TurnCoordinator } from "../turnclock.ts";
import { ThinkGate } from "./thinkturn.ts";
import { NudgeSchedule, nudgeAssignment, thinkNudgeProblems, THINK_NUDGE_TEXT, NUDGED_REPLY_FORMAT } from "./thinknudge.ts";
import { decisionQuestion } from "./prompt.ts";
import type { ChatMessage, ChatOptions, Llm } from "./llm.ts";
import type { Config } from "../config.ts";
import type { EventLog } from "../events.ts";

const gd = new GameData();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("the nudge's words are the owner's sentence", () => {
  assert.equal(THINK_NUDGE_TEXT, 'It may be time to reflect on your goals and what you have learned. Call "think" this round.');
});

test("schedule: 36 lives' nudges are spread over the rounds, not bunched", () => {
  const every = 50;
  const perRound = new Array(every).fill(0);
  const offsets = new Set<number>();
  for (let pid = 1000; pid < 1036; pid++) {
    const a = nudgeAssignment({ thinkNudge: true, thinkNudgeEveryTurns: every, thinkNudgeShare: 1 }, "study-control", pid)!;
    assert.ok(a.offset >= 0 && a.offset < every);
    offsets.add(a.offset);
    const s = new NudgeSchedule(every, a.offset);
    // the round in 0..every-1 where this life is due
    const due = [...Array(every).keys()].filter((r) => s.dueAt(r) === r);
    assert.equal(due.length, 1);
    perRound[due[0]]++;
  }
  assert.ok(offsets.size >= 20, `distinct offsets ${offsets.size}`);
  assert.ok(Math.max(...perRound) <= 4, `at most 4 lives due in one round; got ${Math.max(...perRound)}`);
  // no more than a quarter of the lives fall in any 5 consecutive rounds
  for (let r = 0; r < every; r++) {
    const w = [0, 1, 2, 3, 4].reduce((n, k) => n + perRound[(r + k) % every], 0);
    assert.ok(w <= 9, `rounds ${r}..${r + 4}: ${w}`);
  }
});

test("schedule: shown at the due round when thinking is available; waits while it is not; skipped after half the period", () => {
  const s = new NudgeSchedule(50, 10); // due when (r + 10) % 50 == 0: rounds 40, 90, 140, ...
  // first check: dues before it are not counted
  assert.deepEqual(s.check(45, 20, true), { show: false, dueRound: null, skipped: [] }, "round 40 fell before the first check");
  assert.equal(s.check(89, 20, true).show, false);
  assert.deepEqual(s.check(90, 20, true), { show: true, dueRound: 90, skipped: [] });
  assert.equal(s.check(91, 20, true).show, false, "once per due round");
  // waiting: not available at 140..150, available at 151
  for (const r of [140, 145, 150]) assert.equal(s.check(r, 20, false).show, false);
  assert.deepEqual(s.check(151, 20, true), { show: true, dueRound: 140, skipped: [] }, "the first available decision after it");
  // waiting past half the period (25 rounds): skipped
  for (const r of [190, 200, 215]) assert.equal(s.check(r, 20, false).show, false);
  assert.deepEqual(s.check(216, 20, true), { show: false, dueRound: null, skipped: [190] });
  // no decision at all for a long while: each due nudge in between is skipped, the current one still shown
  assert.deepEqual(s.check(345, 20, true), { show: true, dueRound: 340, skipped: [240, 290] });
  // exactly half the period is still in time
  const t = new NudgeSchedule(50, 0);
  t.check(1, 20, true);
  assert.equal(t.check(75, 20, true).show, true, "due 50, shown at 75 (25 rounds later)");
});

test("schedule: nothing before the life is 3; the first nudge falls due at 3 or later", () => {
  const s = new NudgeSchedule(50, 0, 25); // due at 0, 50, 100, ...
  s.check(1, 0.04, true);
  assert.equal(s.check(50, 2.0, true).show, false, "age 2 at round 50");
  // round 100 at age 4: the nudge at 100 is due; the one at 50 (age 2) was not counted
  assert.deepEqual(s.check(100, 4.0, true), { show: true, dueRound: 100, skipped: [] });
  // due at 150 when the life was 2.96 (checked at 152 aged 3.04): not counted, not skipped
  const y = new NudgeSchedule(50, 0, 25);
  y.check(140, 2.5, true);
  assert.deepEqual(y.check(152, 3.04, true), { show: false, dueRound: null, skipped: [] });
});

test("group: fixed by run id and life id, at the asked share; offsets differ between lives", () => {
  const cfg = { thinkNudge: true, thinkNudgeEveryTurns: 50, thinkNudgeShare: 0.5 };
  let nudged = 0;
  const N = 4000;
  for (let pid = 1; pid <= N; pid++) {
    const a = nudgeAssignment(cfg, "pilot-1", pid)!;
    assert.deepEqual(nudgeAssignment(cfg, "pilot-1", pid), a, "the same every time");
    if (a.group === "nudged") nudged++;
  }
  assert.ok(Math.abs(nudged / N - 0.5) < 0.03, `share ${nudged / N}`);
  // share 1 and 0: everyone and no one
  assert.equal(nudgeAssignment({ ...cfg, thinkNudgeShare: 1 }, "pilot-1", 7)!.group, "nudged");
  assert.equal(nudgeAssignment({ ...cfg, thinkNudgeShare: 0 }, "pilot-1", 7)!.group, "control");
  // another run draws its own groups
  let same = 0;
  for (let pid = 1; pid <= 400; pid++) if (nudgeAssignment(cfg, "pilot-1", pid)!.group === nudgeAssignment(cfg, "pilot-2", pid)!.group) same++;
  assert.ok(same > 140 && same < 260, `agreement between runs ${same}/400`);
  // a share-0.3 group is a subset of the share-0.6 group (one draw per life)
  for (let pid = 1; pid <= 200; pid++) {
    if (nudgeAssignment({ ...cfg, thinkNudgeShare: 0.3 }, "r", pid)!.group === "nudged") assert.equal(nudgeAssignment({ ...cfg, thinkNudgeShare: 0.6 }, "r", pid)!.group, "nudged");
  }
  assert.equal(nudgeAssignment({ thinkNudge: false }, "r", 1), null);
});

test("settings: the nudge needs thinking turns, a period of 2 or more and a share between 0 and 1", () => {
  const ok = { thinkNudge: true, thinkTurn: true, thinkNudgeEveryTurns: 50, thinkNudgeShare: 1, thinkNudgeText: THINK_NUDGE_TEXT };
  assert.deepEqual(thinkNudgeProblems(ok), []);
  assert.deepEqual(thinkNudgeProblems({ thinkNudge: false, thinkNudgeShare: 7 }), []);
  assert.match(thinkNudgeProblems({ ...ok, thinkTurn: false }).join(), /THINK_TURN=0/);
  assert.match(thinkNudgeProblems({ ...ok, thinkNudgeEveryTurns: 1 }).join(), /EVERY_TURNS/);
  assert.match(thinkNudgeProblems({ ...ok, thinkNudgeShare: 1.5 }).join(), /between 0 and 1/);
  assert.match(thinkNudgeProblems({ ...ok, thinkNudgeShare: Number.NaN }).join(), /between 0 and 1/);
});

// --- in play, under the turn clock

const base = {
  runId: "t", recipeHints: true, craftMacro: false, llmModel: "fake", llmReasoningCap: false, llmDecisionMaxTokens: 800, llmReasoningMaxTokens: 300,
  decisionIntervalMs: 8000, babyDecisionIntervalMs: 8000, babyIdleMaxMs: 60000, decisionCycleMs: 8000, memoryMode: "per-life", actionListMax: 3,
  turnClock: true, turnGameS: 2.4, timeScale: 1, babyIdleTurns: 10,
  thinkTurn: true, thinkTurns: 1, thinkTokens: 1800, thinkAnswerTokens: 500, thinkCooldownTurns: 1, thinkMaxConcurrent: 0,
  thinkDeadlineMs: 5000, thinkModel: "route", thinkRememberMax: 2, llmThinkCutIdleMs: 60000, thinkHint: true,
  thinkHintText: "You could think.",
};

const JUMP = '{"action":{"type":"jump"}}';
const THINK = '{"thought":"time to plan","action":{"type":"think"}}';

/** One agent (age 20) choosing a fixed action unless it follows a thinking suggestion. */
function rig(over: Record<string, unknown>, follow: "nudge" | "hint" | false = false, ordinaryReply = JUMP) {
  const cfg = { ...base, ...over } as unknown as Config;
  const port = new FakeClockPort(500, 8);
  const agents: Agent[] = [];
  const coord = new TurnCoordinator(port, () => agents, { turnGameS: 2.4, timeScale: 1, decideTimeoutMs: 3000, babyIdleTurns: 10, pollMs: 2, idleMs: 5 });
  const gate = new ThinkGate(0);
  const calls: { obs: string; messages: ChatMessage[]; round: number }[] = [];
  const lines: Record<string, any>[] = [];
  const g = new FakeGame(gd, 1, 5, () => coord.now());
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.food = 15;
  g.start();
  const done = (text: string) => Promise.resolve({ text, promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" });
  const llm = {
    overBudget: false, cutHealth: {}, isolatedCalls: 0,
    chat: async (m: ChatMessage[], o: ChatOptions = {}) => {
      if (o.isolated) return done('{"thought":"ok","goal":"keep going"}');
      const obs = String(m[m.length - 1].content);
      calls.push({ obs, messages: m, round: coord.n });
      const thinks = follow === "nudge" ? obs.includes(THINK_NUDGE_TEXT) : follow === "hint" ? obs.includes("You could think.") : false;
      return done(thinks ? THINK : ordinaryReply);
    },
  } as unknown as Llm;
  const log = { emitEvent: () => {}, write: (_f: string, line: any) => void lines.push(line) } as unknown as EventLog;
  const a = new Agent("a1", cfg, gd, llm, log, undefined, { turns: coord.link(), thinkGate: gate, thinkingNow: () => false });
  const A = a as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd);
  A.status = "alive";
  A.thinkCooldown.reset(1);
  agents.push(a);
  return { coord, calls, lines, gate, game: g };
}

async function run(R: ReturnType<typeof rig>, cond: () => boolean, ms = 8000) {
  R.coord.start();
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(5);
  await R.coord.stop();
}

test("in play: the nudge line replaces the hint line (never both); decision lines say whether it was shown", async () => {
  const R = rig({ thinkNudge: true, thinkNudgeEveryTurns: 2, thinkNudgeShare: 1, thinkNudgeText: THINK_NUDGE_TEXT });
  await run(R, () => R.calls.length >= 8);
  const nudged = R.calls.filter((c) => c.obs.includes(THINK_NUDGE_TEXT));
  const hinted = R.calls.filter((c) => c.obs.includes("You could think."));
  assert.ok(nudged.length >= 2, `nudges shown ${nudged.length}`);
  assert.ok(hinted.length >= 2, `hints shown ${hinted.length}`);
  for (const c of nudged) {
    assert.ok(c.obs.endsWith(`\n\n${THINK_NUDGE_TEXT}\n\nWhat do you do next? Reply with JSON only.`), c.obs.slice(-200));
    assert.ok(!c.obs.includes("You could think."), "the hint is replaced, not added to");
  }
  const decisions = R.lines.filter((l) => l.observation && l.kind == null);
  assert.ok(decisions.every((l) => typeof l.nudge === "boolean"));
  assert.equal(decisions.filter((l) => l.nudge).length, nudged.length);
  assert.equal(R.gate.counts().nudgesShown, nudged.length);
  // every other round (period 2): never on two decisions in a row
  const rounds = decisions.filter((l) => l.nudge).map((l) => l.round);
  for (let i = 1; i < rounds.length; i++) assert.ok(rounds[i] - rounds[i - 1] >= 2, `rounds ${rounds}`);
});

test("in play: a think on a nudge's decision is recorded as following it, with the life's group", async () => {
  const R = rig({ thinkNudge: true, thinkNudgeEveryTurns: 4, thinkNudgeShare: 1, thinkNudgeText: THINK_NUDGE_TEXT }, "nudge");
  await run(R, () => R.lines.some((l) => l.kind === "think") && R.calls.length >= 6, 20_000);
  const think = R.lines.find((l) => l.kind === "think")!;
  assert.deepEqual([think.trigger, think.nudgeGroup], ["nudge", "nudged"]);
  // every thinking turn here followed a nudge (one may still be running when the clock stops: counted when it starts)
  const thinks = R.lines.filter((l) => l.kind === "think");
  assert.ok(thinks.every((l) => l.trigger === "nudge"));
  const c = R.gate.counts();
  assert.ok(c.nudgesFollowed >= thinks.length && c.nudgesFollowed <= thinks.length + 1, `followed ${c.nudgesFollowed}, records ${thinks.length}`);
  assert.ok(c.nudgesShown >= c.nudgesFollowed);
});

test("pilot reminders replace the ordinary ending and can be declined", async () => {
  const reminder = 'You could choose "think" to reflect on your goals and what you have learned.';
  const R = rig({
    exclusiveActions: true, thinkHint: false, thinkNudge: true, thinkNudgeEveryTurns: 4, thinkNudgeShare: 1,
    thinkNudgeText: reminder, thinkNudgeOnRepeat: 2, thinkNudgeRepeatWording: "b", thinkNudgeRepeatGap: 2,
  }, false, '{"action":{"type":"wait","turns":1}}');
  await run(R, () => R.calls.length >= 10);
  const contexts = new Set<string>();
  for (const c of R.calls) {
    const context = R.lines.find((l) => !l.kind && l.round === c.round)?.thinkContext;
    contexts.add(context);
    if (context === "open") {
      assert.ok(c.obs.endsWith(decisionQuestion(true)));
      continue;
    }
    const ending = c.obs.split("\n\n").at(-1)!;
    if (context === "scheduled") assert.ok(ending.includes(reminder));
    else if (context === "repeat") assert.ok(ending.includes('You could stop and think it over ("think")'));
    else assert.fail(`unexpected context ${context}`);
    assert.ok(ending.endsWith(NUDGED_REPLY_FORMAT));
    assert.ok(!c.obs.includes(decisionQuestion(true)));
    assert.doesNotMatch(ending, /call "think" this round/i);
  }
  assert.deepEqual([...contexts].sort(), ["open", "repeat", "scheduled"]);
  assert.equal(R.gate.counts().started, 0);
});

test("in play: a control life (share 0) never sees the nudge; its hint stays; a voluntary think says so", async () => {
  const R = rig({ thinkNudge: true, thinkNudgeEveryTurns: 2, thinkNudgeShare: 0, thinkNudgeText: THINK_NUDGE_TEXT }, "hint");
  await run(R, () => R.calls.length >= 6 && R.lines.some((l) => l.kind === "think"));
  assert.ok(R.calls.every((c) => !c.obs.includes(THINK_NUDGE_TEXT)));
  assert.ok(R.calls.some((c) => c.obs.includes("You could think.")));
  assert.equal(R.gate.counts().nudgesShown, 0);
  const think = R.lines.find((l) => l.kind === "think")!;
  assert.deepEqual([think.trigger, think.nudgeGroup], ["voluntary", "control"]);
  assert.ok(R.lines.filter((l) => l.observation && l.kind == null).every((l) => l.nudge === false));
});

test("THINK_NUDGE=0: prompts byte-identical to a world without the setting; records without nudge fields", async () => {
  const plain = rig({});
  await run(plain, () => plain.calls.length >= 6);
  const off = rig({ thinkNudge: false, thinkNudgeEveryTurns: 2, thinkNudgeShare: 1, thinkNudgeText: THINK_NUDGE_TEXT });
  await run(off, () => off.calls.length >= 6);
  const strip = (c: { messages: ChatMessage[] }) => c.messages.map((m) => String(m.content)).join("\n---\n");
  assert.deepEqual(off.calls.slice(0, 6).map(strip), plain.calls.slice(0, 6).map(strip));
  assert.ok(off.lines.every((l) => !("nudge" in l) && l.kind !== "nudge" && !("trigger" in l)));
});

test("in play: a nudge that falls due while thinking is not available (hungry) waits, then is skipped and recorded", async () => {
  const R = rig({ thinkNudge: true, thinkNudgeEveryTurns: 4, thinkNudgeShare: 1, thinkNudgeText: THINK_NUDGE_TEXT });
  R.game.food = 4; // a quarter of 20 or less: no thinking turn
  R.game.world.handle({ type: "FX", food: { food: 4, capacity: 20, lastAteId: 0, lastAteFillMax: 0, moveSpeed: 3.75, responsibleId: -1, yumBonus: 0, yumMultiplier: 0 } } as never);
  await run(R, () => R.lines.filter((l) => l.kind === "nudge").length >= 2);
  assert.ok(R.calls.every((c) => !c.obs.includes(THINK_NUDGE_TEXT)));
  const skipped = R.lines.filter((l) => l.kind === "nudge");
  assert.ok(skipped.every((l) => l.outcome === "skipped" && l.nudgeRound - l.dueRound > 2 && l.nudgeGroup === "nudged"));
  assert.equal(R.gate.counts().nudgesSkipped, skipped.length);
});
