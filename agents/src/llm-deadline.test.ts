// Hard deadlines on model calls: a provider (or proxy) that accepts the request and never answers must not hang
// a turn. The call is aborted at its deadline (an abort signal, not a socket timeout), the turn goes on as for
// any missed reply, it is logged and counted, and nothing acts twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Llm, LlmDeadlineError, llmLogFields } from "./agent/llm.ts";
import { llmCallLimitsFrom, type Config } from "./config.ts";
import { MixerClient } from "./agent/router.ts";
import { GameData } from "./game/gameData.ts";
import { FakeGame } from "./game/fakeGame.ts";
import { Body } from "./game/body.ts";
import { Agent } from "./agent/agent.ts";
import type { EventLog } from "./events.ts";

/** answers request n with handler(n): "hang" = accept and never answer */
async function server(handler: (n: number, res: http.ServerResponse) => "hang" | void) {
  let n = 0;
  const s = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      n++;
      handler(n, res);
    });
  });
  s.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, hits: () => n, close: () => (s.closeAllConnections(), s.close()) };
}
const ok = (res: http.ServerResponse, text = '{"action":{"type":"wait"}}'): void => {
  res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "stop" }], usage: {} }));
};
const cfg = (base: string, over: Record<string, unknown> = {}) => ({ llmBaseUrl: base, llmApiKey: "k", llmModel: "m", llmMaxTokens: 10, maxCostUsd: 0, ...over }) as unknown as Config;
const msgs = [{ role: "user" as const, content: "hi" }];

test("a provider that accepts and never answers: the call is aborted at its deadline, retries included, and counted", async () => {
  const p = await server(() => "hang");
  try {
    const llm = new Llm(cfg(p.base, { llmAttemptTimeoutMs: 10_000, llmTimeoutRetries: 2 }));
    const t0 = Date.now();
    await assert.rejects(llm.chat(msgs, { deadline: Date.now() + 300 }), (e) => e instanceof LlmDeadlineError);
    const took = Date.now() - t0;
    assert.ok(took >= 280 && took < 1500, `aborted after ${took} ms`);
    assert.equal(p.hits(), 1, "not re-sent past the deadline");
    assert.equal(llm.deadlineAborts, 1);
  } finally {
    p.close();
  }
});

test("retries are told apart in the log: after a timed-out attempt vs after an error; LLM_TIMEOUT_RETRIES=0 never re-sends a timed-out request", async () => {
  const p = await server((n, res) => (n === 1 ? "hang" : n === 2 ? void res.writeHead(500).end("{}") : ok(res)));
  try {
    const llm = new Llm(cfg(p.base, { llmAttemptTimeoutMs: 150, llmTimeoutRetries: 1 }));
    const r = await llm.chat(msgs, { deadline: Date.now() + 10_000 });
    assert.deepEqual(r.retries!.map((x) => [x.outcome, x.status]), [["timeout", 0], ["error", 500]]);
    assert.deepEqual(llmLogFields(r).retries, r.retries);
    assert.equal(p.hits(), 3);
    assert.equal(llm.attemptTimeouts, 1);
  } finally {
    p.close();
  }
  const q = await server(() => "hang");
  try {
    const llm = new Llm(cfg(q.base, { llmAttemptTimeoutMs: 150, llmTimeoutRetries: 0 }));
    await assert.rejects(llm.chat(msgs, { deadline: Date.now() + 5_000 }));
    assert.equal(q.hits(), 1, "the GPU's work isn't thrown away and re-sent");
  } finally {
    q.close();
  }
});

test("an agent whose reply never comes: the turn is a missed one (nothing in its history, nothing acted), logged with deadline: true; the next turn works", async () => {
  const p = await server((n, res) => (n === 1 ? "hang" : ok(res, '{"thought":"ok","action":{"type":"wait"}}')));
  const gd = new GameData();
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.start();
  const logged: Record<string, unknown>[] = [];
  const log = { emitEvent: () => {}, write: (_f: string, r: Record<string, unknown>) => logged.push(r), dir: null } as unknown as EventLog;
  const c = cfg(p.base, {
    runId: "t", recipeHints: false, craftMacro: false, llmReasoningCap: false, decisionIntervalMs: 0, babyDecisionIntervalMs: 0, babyIdleMaxMs: 0,
    decisionCycleMs: 0, memoryMode: "per-life", actionListMax: 3, llmCallDeadlineMs: 300, llmAttemptTimeoutMs: 300, llmTimeoutRetries: 0,
  });
  try {
    const a = new Agent("a1", c, gd, new Llm(c), log);
    const A = a as unknown as Record<string, any>;
    A.world = g.world;
    A.conn = { closed: false, close() {} };
    A.body = new Body(g.conn, g.world, gd);
    A.body.interrupt = () => A.urgentSinceActionStart();
    A.sleepInterruptible = async () => {};
    const t0 = Date.now();
    assert.equal(await A.think(), null);
    assert.ok(Date.now() - t0 < 2000);
    assert.ok(logged.some((r) => r.deadline === true && /deadline/.test(String(r.error))));
    assert.equal(A.history.length, 0);
    // the failed call starts the usual provider backoff (2 s for a timeout); then the next turn calls again
    await new Promise((r) => setTimeout(r, 2100));
    await A.turn();
    assert.equal(p.hits(), 2, "one new call, no double send");
    assert.equal(A.lastThought, "ok");
  } finally {
    p.close();
  }
});

test("the mixer registration call has its own abort: a mixer that never answers times out (transient) instead of hanging", async () => {
  const p = await server(() => "hang");
  try {
    const m = new MixerClient(p.base, "", 200);
    const t0 = Date.now();
    await assert.rejects(m.register("x:1", { O_high: 0.2 }, "cleaned"), (e: any) => e.status === 0 && e.transient === true && /timed out/.test(e.message));
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    p.close();
  }
});

test("call limits fit together: deadline <= decide timeout with the turn clock, attempt x (1 + timeout retries) <= deadline", () => {
  const study = llmCallLimitsFrom({ TURN_CLOCK: "1", TURN_DECIDE_TIMEOUT_S: "120", LLM_CALL_DEADLINE_S: "120", LLM_ATTEMPT_TIMEOUT_S: "120", LLM_TIMEOUT_RETRIES: "0" });
  assert.deepEqual(study, { llmCallDeadlineMs: 120_000, llmAttemptTimeoutMs: 120_000, llmTimeoutRetries: 0, llmCallLimitProblems: [] });
  const fly = llmCallLimitsFrom({ TURN_CLOCK: "1", TURN_DECIDE_TIMEOUT_S: "40" });
  assert.deepEqual([fly.llmCallDeadlineMs, fly.llmAttemptTimeoutMs, fly.llmTimeoutRetries, fly.llmCallLimitProblems], [40_000, 40_000, 0, []], "defaults: deadline = the decide phase, and they fit");
  assert.deepEqual(llmCallLimitsFrom({}).llmCallLimitProblems, [], "defaults without the turn clock fit (120 s, 45 s attempts, 1 re-send)");
  assert.match(llmCallLimitsFrom({ TURN_CLOCK: "1", TURN_DECIDE_TIMEOUT_S: "60", LLM_CALL_DEADLINE_S: "90" }).llmCallLimitProblems[0], /exceeds TURN_DECIDE_TIMEOUT_S/);
  assert.match(llmCallLimitsFrom({ TURN_CLOCK: "1", TURN_DECIDE_TIMEOUT_S: "120", LLM_ATTEMPT_TIMEOUT_S: "45", LLM_TIMEOUT_RETRIES: "2" }).llmCallLimitProblems[0], /x \(1 \+ LLM_TIMEOUT_RETRIES 2\) exceeds/);
});
