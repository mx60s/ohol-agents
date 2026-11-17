// The agent's turn loop against the fake server and a scripted (fake) LLM:
// what reaches the model's next observation, action lists, stale targets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { Body } from "../game/body.ts";
import { Agent } from "./agent.ts";
import type { Config } from "../config.ts";
import type { Llm, LlmResult, ChatMessage } from "./llm.ts";
import type { EventLog } from "../events.ts";

const gd = new GameData();
const id = (n: string) => gd.idByName(n)!;

const baseCfg = {
  runId: "t", recipeHints: true, craftMacro: true, llmModel: "fake", llmReasoningCap: false, llmDecisionMaxTokens: 800, llmReasoningMaxTokens: 300,
  decisionIntervalMs: 50, babyDecisionIntervalMs: 50, babyIdleMaxMs: 400, decisionCycleMs: 300, memoryMode: "per-life", actionListMax: 3,
};

function reply(text: string): LlmResult {
  return { text, promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" };
}

/** an agent on a fake world; the LLM answers from `replies` (strings or functions of the observation) */
export function agentFor(g: FakeGame, replies: (string | ((obs: string) => string) | Error)[], cfg: Record<string, unknown> = {}) {
  const logged: Record<string, unknown>[] = [];
  const log = { emitEvent: () => {}, write: (_f: string, rec: Record<string, unknown>) => logged.push(rec) } as unknown as EventLog;
  const seen: string[] = [];
  const llm = {
    overBudget: false,
    chat: async (m: ChatMessage[]) => {
      const obs = String(m[m.length - 1].content);
      seen.push(obs);
      const r = replies.shift();
      if (r instanceof Error) throw r;
      return reply(typeof r === "function" ? r(obs) : r ?? '{"action":{"type":"wait"}}');
    },
  } as unknown as Llm;
  const a = new Agent("a1", { ...baseCfg, ...cfg } as unknown as Config, gd, llm, log);
  const A = a as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd);
  A.body.interrupt = () => A.urgentSinceActionStart();
  return { a, A, seen, logged };
}

function camp() {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.setTile(2, 0, id("Stone"));
  g.setTile(4, 0, id("Big Hard Rock"));
  g.food = 15;
  g.start();
  return g;
}

test("provider errors never reach the model: logged only, nothing in the next observation", async () => {
  const g = camp();
  const { A, seen, logged } = agentFor(g, [new Error('LLM HTTP 402: {"error":{"message":"Insufficient credits"}}'), '{"action":{"type":"wait"}}']);
  A.sleepInterruptible = async () => {};
  await A.turn();
  assert.equal(A.history.length, 0, "no history entry for an infrastructure failure");
  assert.ok(logged.some((r) => /402/.test(String(r.error))), "the error is logged");
  await A.turn();
  assert.doesNotMatch(seen[1], /402|credits|HTTP|didn't arrive/i);
});
