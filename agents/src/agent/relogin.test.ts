// What one agent keeps across a login into the same body (a dropped connection, same process) and what a new life
// starts afresh: a real Agent playing on the fake TCP game server (game/fakeServer.ts) under the turn clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { config, type Config } from "../config.ts";
import { GameData } from "../game/gameData.ts";
import { FakeOholServer } from "../game/fakeServer.ts";
import { TurnCoordinator } from "../turnclock.ts";
import { Agent } from "./agent.ts";
import { ThinkGate } from "./thinkturn.ts";
import type { ChatMessage, ChatOptions, Llm } from "./llm.ts";
import type { EventLog } from "../events.ts";

const gd = new GameData();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

async function world(age: number, over: Record<string, unknown>) {
  const srv = new FakeOholServer({ speed: 24, food: 20, foodS: 600, age, maxWaitMs: 0 });
  const port = await srv.start();
  const cfg = {
    ...config, runId: "rl", logDir: null, oholHost: "127.0.0.1", oholPort: port, llmModel: "fake", llmReasoningCap: false, recipeHints: true,
    craftMacro: false, turnClock: true, turnGameS: 2.4, timeScale: 1, memorySummary: false, memoryYears: false, thinkTurn: false, actionListMax: 1,
    ...over,
  } as unknown as Config;
  const agents: Agent[] = [];
  const coord = new TurnCoordinator(srv, () => agents, { turnGameS: 2.4, timeScale: 1, decideTimeoutMs: 3000, babyIdleTurns: 1, pollMs: 5, idleMs: 10 });
  const calls: string[] = [];
  const events: { kind: string; text: string; data?: any }[] = [];
  const llm = {
    overBudget: false, cutHealth: {}, isolatedCalls: 0,
    chat: async (m: ChatMessage[], o: ChatOptions = {}) => {
      if (o.json === false) return { text: "a year line", promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" };
      calls.push(String(m[m.length - 1].content));
      return { text: '{"action":{"type":"wait","turns":1}}', promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" };
    },
  } as unknown as Llm;
  const log = { emitEvent: (kind: string, e: any) => void events.push({ kind, text: e.text, data: e.data }), write: () => {}, dir: null } as unknown as EventLog;
  const a = new Agent("a1", cfg, gd, llm, log, undefined, { turns: coord.link(), thinkGate: new ThinkGate(0) });
  agents.push(a);
  coord.start();
  void a.run();
  return {
    srv, coord, a, A: a as unknown as Record<string, any>, calls, events,
    async close() {
      a.stop();
      await coord.stop(100);
      await srv.crash();
    },
  };
}

test("LIFE_STAGES over a dropped connection (same process): a step passed meanwhile is shown once at the next decision", async () => {
  const W = await world(2.9, { lifeStages: true });
  try {
    await until(() => W.calls.length >= 2, 10_000, "two decisions");
    const first = W.A.stageAge as number;
    assert.ok(first < 3, `decided before 3 (${first})`);
    // the connection drops, and the character turns 3 before the agent is back (as if the window in progress ran on)
    const p = W.srv.players.get(W.a.world!.selfId!)!;
    W.srv.drop("rl-a1@mts.local");
    p.age0 += 0.2;
    await until(() => W.events.some((e) => e.data?.reconnect), 10_000, "the reconnect");
    assert.ok(W.calls.every((c) => !/Today you turned 3/.test(c)), "not before the reconnect");
    await until(() => W.events.some((e) => e.data?.lifeStage), 15_000, "the age-3 line");
    const n = W.calls.length;
    await until(() => W.calls.length >= n + 2, 10_000, "two more decisions");
    const shown = W.calls.filter((c) => /Today you turned 3/.test(c));
    assert.equal(shown.length, 1, "shown once");
    assert.equal(W.events.filter((e) => e.data?.lifeStage).length, 1);
  } finally {
    await W.close();
  }
});

test("THINK_NUDGE_ON_REPEAT: the count is kept over a dropped connection and starts again in a new life", async () => {
  const W = await world(20, { thinkTurn: true, thinkNudgeOnRepeat: 50, thinkTurns: 1, thinkCooldownTurns: 25, thinkTokens: 1800, thinkAnswerTokens: 500, thinkMaxConcurrent: 0, thinkDeadlineMs: 5000, thinkModel: "route" });
  try {
    await until(() => (W.A.repeatRun?.n ?? 0) >= 3, 15_000, "three waits counted");
    const pid = W.a.world!.selfId!;
    W.srv.drop("rl-a1@mts.local");
    await until(() => W.events.some((e) => e.data?.reconnect), 10_000, "the reconnect");
    assert.equal(W.a.world!.selfId, pid);
    assert.ok((W.A.repeatRun?.n ?? 0) >= 3, "kept over the reconnect");
    W.srv.kill(pid);
    await until(() => W.a.world?.selfId != null && W.a.world.selfId !== pid && W.a.status === "alive", 20_000, "a new life");
    assert.ok((W.A.repeatRun?.n ?? 0) <= 1, `a new life starts the count again (${W.A.repeatRun?.n})`);
  } finally {
    await W.close();
  }
});

test("a game-server restart: from its save the same body again (memory kept); without it, the same player id is a new body and a new life", async () => {
  const W = await world(20, {});
  try {
    await until(() => W.calls.length >= 2, 10_000, "two decisions");
    const pid = W.a.world!.selfId!;
    W.A.goal = "build a fire";
    // restarted from its save: the body comes back, the life goes on with its memory
    const save = W.srv.save();
    await W.srv.crash();
    await W.srv.restart(save);
    await until(() => W.events.some((e) => e.data?.reconnect) && W.a.status === "alive", 15_000, "the reconnect");
    assert.equal(W.a.world!.selfId, pid);
    assert.equal(W.A.goal, "build a fire", "memory kept");
    assert.equal(W.events.filter((e) => e.kind === "birth").length, 1);
    // the character lives on for more than a game year
    const p = W.srv.players.get(pid)!;
    await until(() => W.srv.gameTime - p.bornGame > 90, 30_000, "a game year and a half");
    const calls = W.calls.length;
    await until(() => W.calls.length > calls, 10_000, "another decision");
    // restarted without its saves: ids start again, and the slot's login gets a new body with the old player id
    await W.srv.crash();
    await W.srv.bootFresh();
    await until(() => W.events.filter((e) => e.kind === "birth").length >= 2 || W.events.filter((e) => e.data?.reconnect).length >= 2, 15_000, "the next login");
    await until(() => W.a.status === "alive", 10_000, "playing");
    assert.equal(W.a.world!.selfId, pid, "the same player id again");
    assert.equal(W.events.filter((e) => e.data?.reconnect).length, 1, "not taken for a reconnect");
    assert.equal(W.events.filter((e) => e.kind === "birth").length, 2, "a new life");
    assert.equal(W.a.lifeIndex, 2);
    assert.equal(W.A.goal, null, "no memory carried into the new body");
    assert.ok((W.A.history as { result: string }[]).every((h) => !/interrupted/.test(h.result)), "no old history");
  } finally {
    await W.close();
  }
});
