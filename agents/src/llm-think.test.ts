// Thinking turns' calls (agent/thinkturn.ts) on the shared client: a caller abort cancels the request (the server sees
// the connection close, so vLLM frees the sequence) and is never a provider failure; an isolated call touches neither
// the shared provider health (backoff, outage clock, probe slot, recovery) nor the shared counters.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Llm, LlmAbortedError, LlmDeadlineError, LlmHealth } from "./agent/llm.ts";
import type { Config } from "./config.ts";

async function server(handler: (n: number, res: http.ServerResponse) => "hang" | void) {
  let n = 0;
  let closed = 0;
  const s = http.createServer((req, res) => {
    req.resume();
    res.on("close", () => {
      if (!res.writableEnded) closed++;
    });
    req.on("end", () => {
      n++;
      handler(n, res);
    });
  });
  s.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, hits: () => n, clientClosed: () => closed, close: () => (s.closeAllConnections(), s.close()) };
}
const ok = (res: http.ServerResponse): void => void res.end(JSON.stringify({ choices: [{ message: { content: '{"thought":"x"}' }, finish_reason: "stop" }], usage: {} }));
const cfg = (base: string) => ({ llmBaseUrl: base, llmApiKey: "k", llmModel: "m", llmMaxTokens: 10, maxCostUsd: 0, llmAttemptTimeoutMs: 10_000, llmTimeoutRetries: 0 }) as unknown as Config;
const msgs = [{ role: "user" as const, content: "hi" }];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("20 thinking calls aborted by the caller: requests cancelled, provider health ok, nothing counted, no hold or outage", async () => {
  const p = await server(() => "hang");
  try {
    const llm = new Llm(cfg(p.base));
    const calls = Array.from({ length: 20 }, () => {
      const ac = new AbortController();
      const call = llm.chat(msgs, { signal: ac.signal, isolated: true, deadline: Date.now() + 10_000 });
      return { ac, call };
    });
    await sleep(100);
    for (const c of calls) c.ac.abort();
    for (const c of calls) await assert.rejects(c.call, (e) => e instanceof LlmAbortedError);
    await sleep(50);
    assert.equal(p.clientClosed(), 20, "every request's connection was closed (the server stops generating)");
    const h = llm.health.status();
    assert.equal(h.ok, true);
    assert.equal(h.consecutiveFailures, 0);
    assert.equal(h.outageSince, null, "no outage clock: no outage pause");
    assert.equal(h.retryAt, null, "no backoff");
    assert.equal(llm.health.unavailable, false, "no hold: the next decision may go out");
    assert.deepEqual([llm.calls, llm.failures, llm.deadlineAborts, llm.attemptTimeouts, llm.isolatedCalls, llm.isolatedFailures], [0, 0, 0, 0, 0, 0]);
  } finally {
    p.close();
  }
});

test("an isolated call's failure, timeout or deadline never starts a backoff; its success never ends one", async () => {
  // one server per behaviour, so no request count can shift between the phases
  const failing = await server((_n, res) => void res.writeHead(500).end("{}"));
  const hanging = await server(() => "hang");
  const fine = await server((_n, res) => ok(res));
  try {
    const llm = new Llm(cfg(failing.base));
    await assert.rejects(llm.chat(msgs, { isolated: true }));
    await assert.rejects(llm.chat(msgs, { isolated: true, route: { model: "m", baseUrl: hanging.base }, deadline: Date.now() + 150 }), (e) => e instanceof LlmDeadlineError);
    assert.equal(llm.health.status().ok, true);
    assert.equal(llm.deadlineAborts, 0, "a thinking call's deadline drop is not a decision's deadline abort");
    assert.equal(llm.failures, 0);
    assert.equal(llm.isolatedFailures, 2);
    const r = await llm.chat(msgs, { isolated: true, route: { model: "m", baseUrl: fine.base } });
    assert.match(r.text, /thought/);
    assert.equal(llm.calls, 0, "not in the decisions' call count");
    assert.equal(llm.isolatedCalls, 1);
  } finally {
    failing.close();
    hanging.close();
    fine.close();
  }
  // a failing provider: the isolated call is refused while the others back off, and its success would not reset it
  const health = new LlmHealth();
  health.failure(new Error("x"));
  const since = health.status().outageSince;
  const llm = new Llm(cfg("http://127.0.0.1:9"), undefined, health);
  await assert.rejects(llm.chat(msgs, { isolated: true }), /backing off/);
  assert.equal(health.status().outageSince, since);
  assert.equal(health.status().consecutiveFailures, 1);
});

test("an ordinary call aborted by its caller releases the probe slot and is not a failure", async () => {
  const p = await server(() => "hang");
  try {
    const health = new LlmHealth();
    const llm = new Llm(cfg(p.base), undefined, health);
    const ac = new AbortController();
    const call = llm.chat(msgs, { signal: ac.signal });
    await sleep(50);
    ac.abort();
    await assert.rejects(call, (e) => e instanceof LlmAbortedError);
    assert.equal(llm.failures, 0);
    assert.equal(health.status().ok, true);
    // a per-call attempt timeout
    const t0 = Date.now();
    await assert.rejects(llm.chat(msgs, { attemptTimeoutMs: 120, deadline: Date.now() + 5000 }));
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    p.close();
  }
});
