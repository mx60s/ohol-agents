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

const results = (A: Record<string, any>) => A.history.map((h: { action: string; result: string }) => `${h.action} -> ${h.result}`);

test("actions list: steps run back to back in order, each result reported", async () => {
  const g = camp();
  const { A } = agentFor(g, ['{"thought":"make a sharp stone","actions":[{"type":"use","x":2,"y":0},{"type":"use","x":4,"y":0},{"type":"drop"}]}']);
  const t0 = Date.now();
  await A.turn();
  const r = results(A);
  assert.equal(r.length, 3, r.join("\n"));
  assert.match(r[0], /^use \(2, 0\) \[step 1\/3\] -> use: .*holding nothing -> Stone/);
  assert.match(r[1], /^use \(4, 0\) \[step 2\/3\] -> use: .*holding Stone -> Sharp Stone/);
  assert.match(r[2], /^drop \[step 3\/3\] -> drop: /);
  assert.ok(Date.now() - t0 < 3000, "no waiting between steps");
});

test("actions list: a failed step stops the rest, and the skip says why", async () => {
  const g = camp();
  const { A } = agentFor(g, ['{"actions":[{"type":"use","x":9,"y":9},{"type":"use","x":4,"y":0},{"type":"drop"}]}']);
  await A.turn();
  const r = results(A);
  assert.equal(r.length, 2, r.join("\n"));
  assert.match(r[0], /nothing happened/);
  assert.match(r[1], /^\(not done: use \(4, 0\), drop\) -> skipped because step 1 didn't work/);
});

test("actions list: a salient event stops the rest", async () => {
  const g = camp();
  const { A } = agentFor(g, ['{"actions":[{"type":"use","x":2,"y":0},{"type":"use","x":4,"y":0}]}']);
  const exec = A.execute.bind(A);
  A.execute = async (a: unknown) => {
    const r = await exec(a);
    A.noteSalient({ reason: 'your baby #2 says "F" (hungry)', urgent: true, t: Date.now() });
    return r;
  };
  await A.turn();
  const r = results(A);
  assert.equal(r.length, 2, r.join("\n"));
  assert.match(r[1], /skipped because something happened: your baby #2 says "F"/);
});

test("actions list: capped at ACTION_LIST_MAX; invalid later steps are not run and the model is told", async () => {
  const g = camp();
  const { A } = agentFor(g, ['{"actions":[{"type":"use","x":2,"y":0},{"type":"drop"},{"type":"use","x":2,"y":0},{"type":"drop"}]}'], { actionListMax: 2 });
  await A.turn();
  let r = results(A);
  assert.equal(r.filter((l: string) => /\[step/.test(l)).length, 2);
  assert.match(r.at(-1), /only 2 steps run per turn; the last 2 were not done/);

  const g2 = camp();
  const { A: B } = agentFor(g2, ['{"actions":[{"type":"use","x":2,"y":0},{"type":"fly"}]}']);
  await B.turn();
  r = results(B);
  assert.match(r[0], /use \(2, 0\) -> use:/, "the valid first step ran (as a single action)");
  assert.match(r.at(-1), /step 2 and later not done: unknown action type "fly"/);
});
