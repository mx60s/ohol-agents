// The agent side of the study arm: a life's calls carry its route; while the adapter isn't ready the turn
// is held: no model call, nothing consumed, nothing shown to the agent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { Body } from "../game/body.ts";
import { Agent } from "./agent.ts";
import type { Config } from "../config.ts";
import type { ChatMessage, ChatOptions, Llm, LlmResult } from "./llm.ts";
import type { EventLog } from "../events.ts";
import type { LifeRoute, LifeRouteHandle } from "./router.ts";

const gd = new GameData();

function setup(cfg: Record<string, unknown> = {}) {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.food = 15;
  g.start();
  const logged: Record<string, unknown>[] = [];
  const log = { emitEvent: () => {}, write: (_f: string, rec: Record<string, unknown>) => logged.push(rec), dir: null } as unknown as EventLog;
  const calls: { messages: ChatMessage[]; opts: ChatOptions | undefined }[] = [];
  const llm = {
    overBudget: false,
    chat: async (messages: ChatMessage[], opts?: ChatOptions): Promise<LlmResult> => {
      calls.push({ messages, opts });
      return { text: '{"action":{"type":"wait"}}', promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: opts?.route?.model ?? "base", finishReason: "stop" };
    },
  } as unknown as Llm;
  const base = {
    runId: "t", recipeHints: true, llmModel: "base", llmReasoningCap: true, llmReasoningStyle: "vllm", llmDecisionMaxTokens: 4000, llmReasoningMaxTokens: 2000,
    decisionIntervalMs: 50, babyDecisionIntervalMs: 50, babyIdleMaxMs: 400, decisionCycleMs: 300, memoryMode: "per-life", actionListMax: 3, adapterWaitMs: 30,
  };
  const a = new Agent("a1", { ...base, ...cfg } as unknown as Config, gd, llm, log);
  const A = a as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd);
  A.body.interrupt = () => A.urgentSinceActionStart();
  A.sleepInterruptible = async () => {};
  return { a, A, calls, logged };
}

function routeHandle(route: LifeRoute | null) {
  const h = { held: 0, route: route as LifeRoute | null };
  const handle: LifeRouteHandle = {
    lifeId: "t:1",
    route: () => h.route,
    wait: async () => h.route,
    held: () => void h.held++,
  };
  return { h, handle };
}

test("adapter not ready: the turn is held (no call, alerts kept, nothing in the history), and logged", async () => {
  const { A, calls, logged } = setup();
  const { h, handle } = routeHandle(null);
  A.route = handle;
  A.pending.push({ reason: "someone waved", urgent: false, t: Date.now() });
  await A.turn();
  assert.equal(calls.length, 0);
  assert.equal(h.held, 1);
  assert.equal(A.pending.length, 1, "the alert waits for the first real turn");
  assert.equal(A.history.length, 0);
  assert.ok(logged.some((r) => r.held === "adapter not ready"));
  // ready: the next turn calls the model with the route, under the same reasoning cap
  h.route = { model: "agent-t_1-abc", baseUrl: null, pod: null };
  await A.turn();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].opts?.route, h.route);
  assert.deepEqual(calls[0].opts?.extra, { chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: 2000 });
  assert.equal(calls[0].opts?.maxTokens, 4000);
  assert.match(String(calls[0].messages[1].content), /someone waved/);
});

test("no routing (no arm): calls carry no route, exactly as before", async () => {
  const { A, calls } = setup();
  await A.turn();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts?.route, undefined);
  assert.deepEqual(Object.keys(calls[0].opts!).sort(), ["extra", "maxTokens"]);
});

test("the year-line call uses the life's route too, and is refused while the adapter isn't ready", async () => {
  const { A, calls } = setup({ memoryYears: true });
  const { h, handle } = routeHandle(null);
  A.route = handle;
  const call = (A.mem as any).o.call as (m: ChatMessage[]) => Promise<LlmResult>;
  await assert.rejects(call([{ role: "user", content: "x" }]), /adapter not ready/);
  assert.equal(calls.length, 0);
  h.route = { model: "agent-t_1-abc", baseUrl: "http://p1/v1", pod: "p1" };
  await call([{ role: "user", content: "x" }]);
  assert.deepEqual(calls[0].opts?.route, h.route);
});

test("llm.jsonl lines without a result (an error, a held turn) still say which model and, in the control arm, which fixed adapter", async () => {
  const fixed = { name: "concise", source: "concise/entry_a", bSha256: "ab".repeat(32), scale: 2.2 };
  const { A, logged } = setup({ studyArm: "control", controlAdapter: fixed });
  A.llm.chat = async () => {
    throw new Error("HTTP 500");
  };
  const { handle } = routeHandle({ model: "concise", baseUrl: null, pod: null, adapter: fixed });
  A.route = handle;
  await A.turn();
  const err = logged.find((r) => r.error);
  assert.ok(err, "an error line");
  assert.equal(err!.requestedModel, "concise");
  assert.deepEqual(err!.controlAdapter, fixed);
  // a held turn (mixed arm: no route yet) names no adapter but still says which model was not asked
  const m = setup({ studyArm: "mixed" });
  m.A.route = routeHandle(null).handle;
  await m.A.turn();
  const held = m.logged.find((r) => r.held);
  assert.equal(held!.requestedModel, null);
  assert.equal(held!.controlAdapter, undefined);
  // the control arm's held line (never expected: its route is ready at once) would carry the adapter
  const c = setup({ studyArm: "control", controlAdapter: fixed });
  c.A.route = routeHandle(null).handle;
  await c.A.turn();
  assert.deepEqual(c.logged.find((r) => r.held)!.controlAdapter, fixed);
});
