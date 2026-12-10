// The context guard (agent.ts think): a decision whose prompt the provider refuses as longer than the model's context is
// sent once more, at once, on a shorter observation, and recorded; it never becomes a held turn. And how a failed
// decision is classified for the turn clock: a refusal of the request is the life's own cause ("refused"), anything else
// transport ("failed"); the alert text names the real cause of a call that was never made.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { Body } from "../game/body.ts";
import { Agent } from "./agent.ts";
import type { Config } from "../config.ts";
import { contextLengthError, LlmHealth, LlmHttpError, type ChatMessage, type Llm, type LlmResult } from "./llm.ts";
import type { EventLog } from "../events.ts";

const gd = new GameData();
const TOO_LONG = "This model's maximum context length is 16384 tokens. However, you requested 17012 tokens (13012 in the messages, 4000 in the completion).";

function setup(answer: (messages: ChatMessage[], n: number) => Promise<LlmResult>, extra: Partial<Record<string, unknown>> = {}) {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.food = 15;
  g.start();
  const logged: Record<string, unknown>[] = [];
  const log = { emitEvent: () => {}, write: (_f: string, rec: Record<string, unknown>) => logged.push(rec), dir: null } as unknown as EventLog;
  const sent: string[] = [];
  const llm = {
    overBudget: false, overRunBudget: false, pausedReason: null, health: new LlmHealth(),
    chat: async (messages: ChatMessage[]) => {
      sent.push(String(messages[1].content));
      return answer(messages, sent.length);
    },
    ...extra,
  } as unknown as Llm;
  const cfg = {
    runId: "t", recipeHints: true, llmModel: "base", llmReasoningCap: true, llmReasoningStyle: "vllm", llmDecisionMaxTokens: 4000, llmReasoningMaxTokens: 2000,
    decisionIntervalMs: 50, babyDecisionIntervalMs: 50, babyIdleMaxMs: 400, decisionCycleMs: 300, memoryMode: "per-life", actionListMax: 3,
  };
  const a = new Agent("a1", cfg as unknown as Config, gd, llm, log);
  const A = a as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd);
  A.status = "alive";
  // a long history: the shorter observation shows only its last few lines
  A.history = Array.from({ length: 40 }, (_, i) => ({ action: `walk to (${i}, 0)`, result: `arrived at step ${i}`, n: i + 1 }));
  A.historyN = 40;
  return { a, A, sent, logged };
}

const ok = (): LlmResult => ({ text: '{"action":{"type":"wait"}}', promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "base", finishReason: "stop" });

test("contextLengthError: vLLM's 400 for an over-long prompt, not other 400s", () => {
  assert.equal(contextLengthError(new LlmHttpError(400, TOO_LONG)), true);
  // the prompt lands exactly at the limit: vLLM refuses with this text (seen in the first trace run on the real model)
  assert.equal(contextLengthError(new LlmHttpError(400, "max_tokens must be at least 1, got 0. (parameter=max_tokens, value=0)")), true);
  assert.equal(contextLengthError(new LlmHttpError(400, "max_tokens must be at least 1, got -37.")), true);
  assert.equal(contextLengthError(new LlmHttpError(400, "invalid JSON schema")), false);
  assert.equal(contextLengthError(new LlmHttpError(503, TOO_LONG)), false);
});

test("a prompt over the context is sent once more on a shorter observation, recorded, and the decision stands", async () => {
  const { A, sent, logged } = setup(async (_m, n) => {
    if (n === 1) throw new LlmHttpError(400, TOO_LONG);
    return ok();
  });
  const d = await A.think();
  assert.ok(d && d.kind === "reply", "a decision, not a held turn");
  assert.equal(sent.length, 2);
  assert.ok(sent[1].length < sent[0].length, "shorter");
  assert.match(sent[0], /arrived at step 15\b/);
  assert.doesNotMatch(sent[1], /arrived at step 15\b/, "the older history lines are left out");
  assert.match(sent[1], /arrived at step 39/, "the latest are kept");
  const line = logged.find((r) => r.reply);
  assert.match(String(line?.contextTrimmed), /maximum context length/);
});

test("still too long after the guard: a refusal of the life's own request ('refused', bounded per life), recorded", async () => {
  const { A, sent, logged } = setup(async () => {
    throw new LlmHttpError(400, TOO_LONG);
  });
  assert.equal(await A.decideTurn(), null);
  assert.equal(sent.length, 2);
  assert.equal(A.whyNone(), "refused");
  assert.ok(logged.some((r) => r.error && r.contextTrimmed));
});

test("transport failures are 'failed' (an outage for the turn clock); a 422 is the life's own", async () => {
  for (const [e, why] of [[new LlmHttpError(503, "busy"), "failed"], [new TypeError("fetch failed"), "failed"], [new LlmHttpError(429, "slow down"), "failed"], [new LlmHttpError(422, "invalid weights"), "refused"]] as const) {
    const { A } = setup(async () => {
      throw e;
    });
    assert.equal(await A.decideTurn(), null);
    assert.equal(A.whyNone(), why, String(e));
  }
});

test("no call made: the alert names the backoff after provider errors, or the spend cap, never the one for the other", async () => {
  const health = new LlmHealth();
  health.failure(new LlmHttpError(503, "busy"));
  const { A } = setup(async () => ok(), { overBudget: true, health });
  assert.equal(await A.decideTurn(), null);
  assert.match(A.lastProblem(), /backing off after provider errors .*503/);
  assert.equal(A.whyNone(), "failed");
  const { A: B } = setup(async () => ok(), { overBudget: true, overRunBudget: true });
  assert.equal(await B.decideTurn(), null);
  assert.match(B.lastProblem(), /spend cap/);
  const { A: C } = setup(async () => ok(), { overBudget: true, pausedReason: "daily spend cap reached" });
  assert.equal(await C.decideTurn(), null);
  assert.match(C.lastProblem(), /paused: daily spend cap reached/);
});
