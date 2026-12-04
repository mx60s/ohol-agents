// The sentence / paragraph thinking cut (thinkcut.ts): boundary detection on recorded thoughts, the two-step
// call against a fake vLLM (each failure path), and mode `hard` sending exactly the requests of 0ee3dbd.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBoundary, cutDecision, cutLimits } from "./thinkcut.ts";
import { Llm, LlmDeadlineError, LlmStreamError, llmLogFields } from "./llm.ts";
import { decisionCall } from "./agent.ts";
import { goldenRequests } from "./hard-golden.ts";
import type { Config } from "../config.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const S = (t: string, from = 0) => {
  const b = findBoundary(t, from, "sentence");
  return b == null ? null : t.slice(0, b);
};

test("sentence end: full stop, question mark, exclamation, with closing quotes; needs the next character to be sure", () => {
  assert.equal(S("I need food. Then I can rest."), "I need food.");
  assert.equal(S("How can I do both in one turn? Maybe not."), "How can I do both in one turn?");
  assert.equal(S('So, say "YOU ARE Lira." Then go.'), 'So, say "YOU ARE Lira."');
  assert.equal(S("(the bush is close.) Next"), "(the bush is close.)");
  assert.equal(S("Wait!\nOkay"), "Wait!");
  assert.equal(S("I need food."), null, "the next character decides");
  assert.equal(S("I need food. "), null);
  assert.equal(S("I need food.\n"), "I need food.", "a line break confirms it");
});

test("not a sentence end: decimals, coordinates, list markers, abbreviations, a lowercase word after, JSON drafts", () => {
  assert.equal(S("My food is 2.5 of 4 and the time is 0.3 years. Next"), "My food is 2.5 of 4 and the time is 0.3 years.");
  assert.equal(S("Go to (-168,45). Then"), "Go to (-168,45).");
  assert.equal(S("The sequence is:\n\n1. Drop Luna"), null, "list marker; the line ending in ':' is no end either");
  assert.equal(S("Some food, e.g. Gooseberries are near. Yes"), "Some food, e.g. Gooseberries are near.");
  assert.equal(S("It works vs. Wolves maybe. Ok"), "It works vs. Wolves maybe.");
  assert.equal(S("berries, carrots, etc. and then. So"), "berries, carrots, etc. and then.");
  assert.equal(S("YOU ARE... something. Then"), "YOU ARE... something.");
  assert.equal(S('{\n  "thought": "I need food.",\n  "action": {"type": "forage"}\n}\nDone. X'), '{\n  "thought": "I need food.",\n  "action": {"type": "forage"}\n}\nDone.');
  assert.equal(S('  "thought": "I need to gather food."\nSo. Then'), '  "thought": "I need to gather food."\nSo.', "a JSON line ending in a full stop is no end");
});

test("review cases: abbreviations and initials, numbered labels, ellipses, quoted speech and brackets, CJK, no punctuation", () => {
  assert.equal(S("I met John J. Smith at the fire. Then"), "I met John J. Smith at the fire.");
  assert.equal(S("We meet at 5 p.m. When it is dark. Ok"), "We meet at 5 p.m. When it is dark.");
  assert.equal(S("The U.S. Army is far. Ok"), "The U.S. Army is far.");
  assert.equal(S("Rule No. 5 is clear. Ok"), "Rule No. 5 is clear.");
  assert.equal(S("Step 1. Drop the baby. Step 2. Eat. Ok"), "Step 1. Drop the baby.");
  assert.equal(S('She said "Go now. Eat later." and left. Next'), 'She said "Go now. Eat later." and left.');
  assert.equal(S("I could (if she agrees. Maybe not) take it. Next"), "I could (if she agrees. Maybe not) take it.");
  assert.equal(S("Hmm... Maybe the bush. Or the rock… Then I go. Ok"), "Hmm... Maybe the bush.");
  assert.equal(S("我饿了。然后去采浆果"), "我饿了。");
  assert.equal(S("no punctuation at all here just words and more words "), null, "runs to the hard stop");
  assert.equal(S("Some things, etc., and more. Yes"), "Some things, etc., and more.");
  assert.equal(S("Some things etc. Then more"), "Some things etc.", "etc. before a capital ends the sentence");
});

test("list items end at their line break", () => {
  const t = "So she could do:\n\n1. Drop Luna\n2. Use (-168,45)\n3. Pick up Luna\n\nBut";
  assert.equal(S(t), "So she could do:\n\n1. Drop Luna");
  assert.equal(S(t, t.indexOf("2.")), "So she could do:\n\n1. Drop Luna\n2. Use (-168,45)");
  assert.equal(S("- forage first,\n"), null, "an item line ending in ',' goes on");
});

test("only ends after the soft point count; one that started before but ends after does", () => {
  const t = "First sentence. Second one goes on and on. Third.";
  assert.equal(S(t, 5), "First sentence.");
  assert.equal(S(t, 16), "First sentence. Second one goes on and on.");
  assert.equal(S(t, 15), "First sentence.", "the full stop ends exactly at the soft point: still counts as after it");
});

test("paragraph end: a blank line after text, not after a line ending in ':'", () => {
  const P = (t: string, from = 0) => {
    const b = findBoundary(t, from, "paragraph");
    return b == null ? null : t.slice(0, b);
  };
  assert.equal(P("One. Two.\n\nThree."), "One. Two.");
  assert.equal(P("The plan is:\n\n1. a\n2. b\n\nNext"), "The plan is:\n\n1. a\n2. b");
  assert.equal(P("One. Two.\n"), null);
});

test("recorded thoughts (shakedown run): every boundary is followed by text that starts a new sentence, line or item", () => {
  const rows = readFileSync(path.join(here, "fixtures/thoughts-sample.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { reasoning: string });
  let n = 0;
  for (const { reasoning: t } of rows) {
    let from = 0;
    for (;;) {
      const b = findBoundary(t, from, "sentence");
      if (b == null) break;
      n++;
      const after = t.slice(b).replace(/^[ \t]+/, "");
      assert.ok(after === "" || after[0] === "\n" || !/[a-z]/.test(after[0]), `boundary followed by ${JSON.stringify(t.slice(b - 30, b + 20))}`);
      assert.ok(!/\b(e\.g|i\.e|vs)\.$/.test(t.slice(0, b)), `abbreviation: ${JSON.stringify(t.slice(b - 30, b))}`);
      assert.ok(!/(^|\n)\s*\d+\.$/.test(t.slice(0, b)), `list marker: ${JSON.stringify(t.slice(b - 30, b))}`);
      from = b + 1;
    }
  }
  assert.ok(n > 500, `found ${n} boundaries`);
});

// --- the two-step call against a fake vLLM

type Handler = (n: number, body: any, res: http.ServerResponse) => "hang" | void;
async function server(h: Handler) {
  let n = 0;
  const bodies: any[] = [];
  let closedEarly = 0;
  const s = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      n++;
      const body = JSON.parse(b);
      bodies.push(body);
      res.on("close", () => {
        if (!res.writableEnded) closedEarly++;
      });
      h(n, body, res);
    });
  });
  s.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`, bodies, hits: () => n, closedEarly: () => closedEarly, close: () => (s.closeAllConnections(), s.close()) };
}

/** streams reasoning pieces (each `tokPer` tokens), then content (or not), like vLLM with continuous usage stats */
function stream(res: http.ServerResponse, reasoning: string[], content: string | null, o: { tokPer?: number; finish?: string; reasoningTokens?: number; delayMs?: number; hangAfter?: boolean; headSent?: boolean } = {}) {
  if (!o.headSent) res.writeHead(200, { "content-type": "text/event-stream" });
  const tokPer = o.tokPer ?? 10;
  let toks = 0;
  const ev: string[] = [];
  for (const r of reasoning) {
    toks += tokPer;
    ev.push(JSON.stringify({ choices: [{ delta: { reasoning: r }, finish_reason: null }], usage: { completion_tokens: toks } }));
  }
  if (content != null) {
    toks += 20;
    ev.push(JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }], usage: { completion_tokens: toks } }));
    ev.push(JSON.stringify({ choices: [{ delta: {}, finish_reason: o.finish ?? "stop" }], usage: { completion_tokens: toks, prompt_tokens: 100, completion_tokens_details: { reasoning_tokens: o.reasoningTokens ?? toks - 20 } } }));
  }
  let i = 0;
  const next = () => {
    if (res.destroyed) return;
    if (i < ev.length) {
      res.write(`data: ${ev[i++]}\n\n`);
      setTimeout(next, o.delayMs ?? 2);
    } else if (!o.hangAfter) res.end("data: [DONE]\n\n");
  };
  next();
}
const json = (res: http.ServerResponse, content: string, finish = "stop"): void => void
  res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 110, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 100 } } }));

const REPLY = '{"thought":"eat","action":{"type":"wait"}}';
const msgs = [{ role: "system" as const, content: "sys" }, { role: "user" as const, content: "obs" }];
const cfg = (base: string, over: Record<string, unknown> = {}) =>
  ({
    llmBaseUrl: base, llmApiKey: "k", llmModel: "base", llmMaxTokens: 4000, maxCostUsd: 0, llmReasoningStyle: "vllm", llmReasoningCap: true,
    llmReasoningMaxTokens: 40, llmDecisionMaxTokens: 4000, llmThinkCut: "sentence", llmThinkCutAllowanceTokens: 60, llmThinkCutAnswerTokens: 400,
    llmAttemptTimeoutMs: 10_000, llmTimeoutRetries: 0, ...over,
  }) as unknown as Config;
const withDeadline = (llm: Llm, ms = 5_000) => {
  const deadline = Date.now() + ms;
  return { chat: (m: any, o: any = {}) => llm.chat(m, { ...o, deadline }) };
};
// 10 tokens per piece: the soft limit (40) is reached in the 4th piece
const LONG = ["Okay, let me see. ", "I am hungry and ", "the bush is near ", "so I go there and ", "pick berries. Then ", "I eat them all ", "and rest. Maybe "];

test("a thought that ends by itself before the limit: one request, the answer from it, logged as natural", async () => {
  const p = await server((_n, _b, res) => stream(res, ["Short. ", "Done."], REPLY));
  try {
    const c = cfg(p.base);
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(p.hits(), 1);
    assert.equal(r.text, REPLY);
    assert.equal(r.thinkCut!.end, "natural");
    const b = p.bodies[0];
    assert.equal(b.stream, true);
    assert.deepEqual(b.stream_options, { include_usage: true, continuous_usage_stats: true });
    assert.equal(b.thinking_token_budget, 100, "the server's budget is the hard stop");
    assert.equal(b.max_tokens, 500, "hard stop + answer tokens");
    assert.deepEqual(b.response_format, { type: "json_object" });
    assert.deepEqual(llmLogFields(r).thinkCut, r.thinkCut);
  } finally {
    p.close();
  }
});

test("past the limit: the stream is closed at the next sentence end and a second request writes the answer after the closed thought", async () => {
  const p = await server((n, _b, res) => (n === 1 ? stream(res, LONG, REPLY, { delayMs: 5 }) : json(res, REPLY)));
  try {
    const c = cfg(p.base);
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(p.hits(), 2);
    assert.equal(r.text, REPLY);
    assert.equal(r.thinkCut!.end, "boundary");
    assert.equal(r.thinkCut!.thinkTokens, 50);
    assert.equal(r.reasoningText, "Okay, let me see. I am hungry and the bush is near so I go there and pick berries.");
    const b2 = p.bodies[1];
    assert.deepEqual(b2.messages.at(-1), { role: "assistant", content: "<think>\nOkay, let me see. I am hungry and the bush is near so I go there and pick berries.\n</think>\n\n" });
    assert.deepEqual(b2.messages.slice(0, 2), msgs);
    assert.equal(b2.continue_final_message, true);
    assert.equal(b2.add_generation_prompt, false);
    assert.deepEqual(b2.response_format, { type: "json_object" });
    assert.equal(b2.max_tokens, 400);
    assert.equal(b2.stream, undefined);
    assert.equal(b2.thinking_token_budget, undefined);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(p.closedEarly(), 1, "the first stream was closed (the server stops generating)");
    assert.ok(r.thinkCut!.step2Ms != null && r.thinkCut!.step2Ms >= 0);
  } finally {
    p.close();
  }
});

test("no sentence end before the hard stop: the server ends the thought and the answer comes in the same request (logged as hard)", async () => {
  const pieces = Array.from({ length: 10 }, () => "and on and on ");
  const p = await server((_n, _b, res) => stream(res, pieces, REPLY, { reasoningTokens: 100 }));
  try {
    const c = cfg(p.base);
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(p.hits(), 1);
    assert.equal(r.thinkCut!.end, "hard");
    assert.equal(r.text, REPLY);
  } finally {
    p.close();
  }
});

test("a reply that runs out of tokens is returned as it is: no retry with a larger total", async () => {
  const p = await server((_n, _b, res) => stream(res, ["Short. ", "Done."], '{"thought":"aaaa', { finish: "length" }));
  try {
    const c = cfg(p.base);
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(p.hits(), 1);
    assert.equal(r.finishReason, "length");
  } finally {
    p.close();
  }
});

test("step 2 fails (5xx every time): the call throws, so the turn is a missed one; never a reply from step 1's partial output", async () => {
  const p = await server((n, _b, res) => (n === 1 ? stream(res, LONG, REPLY) : void res.writeHead(500).end("{}")));
  try {
    const c = cfg(p.base);
    await assert.rejects(decisionCall(withDeadline(new Llm(c)), msgs, c), (e: any) => e.status === 500);
    assert.equal(p.hits(), 4, "step 1 once, step 2 with the usual error retries");
  } finally {
    p.close();
  }
});

test("step 2 never answers: aborted at the decision's deadline (shared by both steps)", async () => {
  const p = await server((n, _b, res) => (n === 1 ? stream(res, LONG, REPLY) : "hang"));
  try {
    const c = cfg(p.base);
    const t0 = Date.now();
    await assert.rejects(decisionCall(withDeadline(new Llm(c), 600), msgs, c), (e) => e instanceof LlmDeadlineError);
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    p.close();
  }
});

test("step 1 stalls mid-thought: aborted at the deadline, no second request", async () => {
  const p = await server((_n, _b, res) => stream(res, ["Okay, "], null, { hangAfter: true }));
  try {
    const c = cfg(p.base);
    await assert.rejects(decisionCall(withDeadline(new Llm(c), 400), msgs, c), (e) => e instanceof LlmDeadlineError);
    assert.equal(p.hits(), 1);
  } finally {
    p.close();
  }
});

test("a 400 is a failure in either step: the budget and the JSON constraint are never dropped for a retry", async () => {
  const p = await server((_n, _b, res) => void res.writeHead(400).end('{"error":{"message":"bad"}}'));
  try {
    const c = cfg(p.base);
    await assert.rejects(decisionCall(withDeadline(new Llm(c)), msgs, c), (e: any) => e.status === 400);
    assert.equal(p.hits(), 1);
  } finally {
    p.close();
  }
  const q = await server((n, _b, res) => (n === 1 ? stream(res, LONG, REPLY) : void res.writeHead(400).end('{"error":{"message":"bad"}}')));
  try {
    const c = cfg(q.base);
    await assert.rejects(decisionCall(withDeadline(new Llm(c)), msgs, c), (e: any) => e.status === 400);
    assert.equal(q.hits(), 2);
  } finally {
    q.close();
  }
});

test("content in the same chunk as a sentence end after the limit: the thought ended by itself, no cut", async () => {
  const p = await server((_n, _b, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "a b c d e f g h. " } }], usage: { completion_tokens: 30 } })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "Fine. Go.", content: REPLY } }], usage: { completion_tokens: 60 } })}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 60, completion_tokens_details: { reasoning_tokens: 45 } } })}\n\ndata: [DONE]\n\n`);
  });
  try {
    const c = cfg(p.base);
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(p.hits(), 1);
    assert.equal(r.thinkCut!.end, "natural");
  } finally {
    p.close();
  }
});

test("paragraph mode cuts at a blank line", async () => {
  const pieces = ["One idea here. ", "More of it. ", "And more. ", "Still the same. ", "Last one.\n\n", "New paragraph. ", "x. "];
  const p = await server((n, _b, res) => (n === 1 ? stream(res, pieces, REPLY) : json(res, REPLY)));
  try {
    const c = cfg(p.base, { llmThinkCut: "paragraph" });
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(r.thinkCut!.end, "boundary");
    assert.equal(r.reasoningText, "One idea here. More of it. And more. Still the same. Last one.");
  } finally {
    p.close();
  }
});

test("limits: hard stop defaults to soft + 200, the total is hard stop + answer tokens", () => {
  assert.deepEqual(cutLimits({ llmReasoningMaxTokens: 400 }), { soft: 400, allowance: 150, stop: 550, answer: 400, total: 950 });
  assert.deepEqual(cutLimits({ llmReasoningMaxTokens: 600, llmThinkCutAllowanceTokens: 100, llmThinkCutAnswerTokens: 300 }), { soft: 600, allowance: 100, stop: 700, answer: 300, total: 1000 });
});

test("cutDecision is only used for the vLLM style with a cap; otherwise the decision is as before", async () => {
  const p = await server((_n, _b, res) => json(res, REPLY));
  try {
    const c = cfg(p.base, { llmReasoningStyle: "openrouter" });
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(r.thinkCut, undefined);
    assert.equal(p.bodies[0].stream, undefined);
  } finally {
    p.close();
  }
  void cutDecision;
});

test("mode hard: the decision requests are byte-identical to the study build 0ee3dbd (golden recorded from that commit)", async () => {
  const golden = JSON.parse(readFileSync(path.join(here, "fixtures/hard-requests-0ee3dbd.json"), "utf8"));
  const now = await goldenRequests(path.dirname(here), "decisionCall");
  assert.equal(now.length, 3);
  assert.deepEqual(now, golden);
});

test("in an agent: a failed second step is a missed turn (nothing acted, nothing in history, logged); a cut decision is logged with how its thought ended", async () => {
  const { GameData } = await import("../game/gameData.ts");
  const { FakeGame } = await import("../game/fakeGame.ts");
  const { Body } = await import("../game/body.ts");
  const { Agent } = await import("./agent.ts");
  const p = await server((n, _b, res) => (n === 1 ? stream(res, LONG, REPLY) : n <= 4 ? void res.writeHead(500).end("{}") : n === 5 ? stream(res, LONG, REPLY) : json(res, '{"thought":"ok","action":{"type":"wait"}}')));
  const gd = new GameData();
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.start();
  const logged: Record<string, unknown>[] = [];
  const log = { emitEvent: () => {}, write: (_f: string, r: Record<string, unknown>) => logged.push(r), dir: null } as any;
  const c = cfg(p.base, {
    runId: "t", recipeHints: false, craftMacro: false, decisionIntervalMs: 0, babyDecisionIntervalMs: 0, babyIdleMaxMs: 0,
    decisionCycleMs: 0, memoryMode: "per-life", actionListMax: 3, llmCallDeadlineMs: 10_000,
  });
  try {
    const a = new Agent("a1", c, gd, new Llm(c), log);
    const A = a as unknown as Record<string, any>;
    A.world = g.world;
    A.conn = { closed: false, close() {} };
    A.body = new Body(g.conn, g.world, gd);
    A.body.interrupt = () => A.urgentSinceActionStart();
    A.sleepInterruptible = async () => {};
    assert.equal(await A.think(), null);
    assert.equal(A.history.length, 0);
    assert.equal(A.lastThought, null);
    assert.ok(logged.some((r) => r.error), "the failure is logged");
    await new Promise((r) => setTimeout(r, 2100)); // the provider backoff after a failure
    await A.turn();
    assert.equal(p.hits(), 6, "one new decision of two steps; nothing re-sent");
    assert.equal(A.lastThought, "ok");
    const ok = logged.find((r) => r.thinkCut) as any;
    assert.equal(ok.thinkCut.end, "boundary");
    assert.equal(ok.reasoning, "Okay, let me see. I am hungry and the bush is near so I go there and pick berries.");
  } finally {
    p.close();
  }
});

test("a stream that stalls after it started (a proxy that stops passing data): aborted after LLM_THINK_CUT_IDLE_S, long before the deadline; not re-sent", async () => {
  const p = await server((_n, _b, res) => stream(res, ["Okay, ", "let me "], null, { hangAfter: true }));
  try {
    const c = cfg(p.base, { llmThinkCutIdleMs: 300 });
    const t0 = Date.now();
    await assert.rejects(decisionCall(withDeadline(new Llm(c), 10_000), msgs, c), (e) => e instanceof LlmStreamError && e.kind === "stalled");
    const took = Date.now() - t0;
    assert.ok(took >= 280 && took < 2000, `aborted after ${took} ms`);
    assert.equal(p.hits(), 1);
  } finally {
    p.close();
  }
});

test("the wait for the first chunk is not an idle gap (prompt reading under load): only the deadline bounds it", async () => {
  const p = await server((_n, _b, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders(); // vLLM answers with headers at once, the first data after the prompt is read
    setTimeout(() => stream(res, ["Short. ", "Done."], REPLY, { headSent: true }), 600);
  });
  try {
    const c = cfg(p.base, { llmThinkCutIdleMs: 300 });
    const r = await decisionCall(withDeadline(new Llm(c), 10_000), msgs, c);
    assert.equal(r.text, REPLY);
  } finally {
    p.close();
  }
});

test("a stream that ends without a finish reason (a proxy that closes early) is an error, not a reply; not re-sent", async () => {
  const p = await server((_n, _b, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "Okay. " } }], usage: { completion_tokens: 5 } })}\n\n`);
  });
  try {
    const c = cfg(p.base);
    await assert.rejects(decisionCall(withDeadline(new Llm(c)), msgs, c), (e) => e instanceof LlmStreamError && e.kind === "ended");
    assert.equal(p.hits(), 1);
  } finally {
    p.close();
  }
});

test("tools/cut-probe.ts: passes against an endpoint that streams; fails against one that buffers the stream", async () => {
  const { spawn } = await import("node:child_process");
  const pieces = Array.from({ length: 14 }, (_, i) => (i % 3 === 2 ? "So that is it. " : "Thinking on "));
  const probe = async (buffered: boolean) => {
    const p = await server((_n, b, res) => {
      if (!b.stream) return json(res, REPLY);
      if (!buffered) return stream(res, pieces, REPLY, { delayMs: 15 });
      // a proxy that holds everything back and sends it at once at the end
      res.writeHead(200, { "content-type": "text/event-stream" });
      let toks = 0;
      const ev = pieces.map((r) => `data: ${JSON.stringify({ choices: [{ delta: { reasoning: r } }], usage: { completion_tokens: (toks += 10) } })}\n\n`);
      setTimeout(() => res.end(ev.join("") + `data: ${JSON.stringify({ choices: [{ delta: { content: REPLY }, finish_reason: "stop" }], usage: { completion_tokens: toks + 20 } })}\n\ndata: [DONE]\n\n`), 400);
    });
    try {
      const child = spawn(process.execPath, ["--import", "tsx", path.join(here, "../tools/cut-probe.ts"), "--base", p.base, "--n", "2", "--soft", "40", "--stop", "300"], { env: { ...process.env, OHOL_NO_DOTENV: "1" } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      const code = await new Promise<number>((r) => child.on("close", (c) => r(c ?? -1)));
      return { code, out };
    } finally {
      p.close();
    }
  };
  const ok = await probe(false);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /decision 1 \(base, limit 40\): boundary at \d+ thinking tokens, step 1 \d+ ms, step 2 \d+ ms/);
  assert.match(ok.out, /PROBE OK/);
  const bad = await probe(true);
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /buffers the stream/);
});

test("LLM_CAPTURE_REASONING=0: the second step still gets the whole thought; only the log goes without it", async () => {
  const p = await server((n, _b, res) => (n === 1 ? stream(res, LONG, REPLY) : json(res, REPLY)));
  try {
    const c = cfg(p.base, { llmCaptureReasoning: false });
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(r.thinkCut!.end, "boundary");
    assert.equal(p.bodies[1].messages.at(-1).content, "<think>\nOkay, let me see. I am hungry and the bush is near so I go there and pick berries.\n</think>\n\n");
    assert.equal(r.reasoningText, null);
    assert.equal(llmLogFields(r).reasoning, undefined, "nothing of the thought is logged");
  } finally {
    p.close();
  }
});

test("a retry after a network error mid-stream starts the cut afresh: the soft point is the new stream's, not the broken one's offset", async () => {
  const first = Array.from({ length: 6 }, () => "and on and on and on and on xx ");
  const second = ["Hi there ", "ok so ", "we go ", "now x ", "Done here. ", "Then more. ", "End. "];
  const p = await server((n, _b, res) => {
    if (n === 1) {
      stream(res, first, null, { hangAfter: true });
      setTimeout(() => res.destroy(), 60); // the connection drops past the soft point
      return;
    }
    if (n === 2) return stream(res, second, REPLY);
    json(res, REPLY);
  });
  try {
    const c = cfg(p.base);
    const r = await decisionCall(withDeadline(new Llm(c), 10_000), msgs, c);
    assert.equal(p.hits(), 3, "step 1 twice (one retry), then step 2");
    assert.equal(r.thinkCut!.end, "boundary");
    assert.equal(r.reasoningText, "Hi there ok so we go now x Done here.");
  } finally {
    p.close();
  }
});

test("logging: a boundary cut records the thought's own tokens (from step 2's prompt), the tokens seen at the cut, and both steps' prompt tokens apart", async () => {
  const p = await server((n, _b, res) => {
    if (n === 1) return stream(res, LONG, REPLY);
    res.end(JSON.stringify({ choices: [{ message: { content: REPLY }, finish_reason: "stop" }], usage: { prompt_tokens: 100 + 5 + 37, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 100 } } }));
  });
  const stream0 = stream;
  try {
    const c = cfg(p.base);
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    const tc = r.thinkCut!;
    assert.equal(tc.tokensAtCut, 50);
    assert.equal(tc.step1PromptTokens, 0, "the fake stream reports no prompt tokens until the end");
    assert.equal(tc.step2PromptTokens, 142);
    assert.equal(tc.step2CachedTokens, 100);
    assert.equal(tc.thinkTokens, 50, "without step 1's prompt count the count seen at the cut is used");
  } finally {
    p.close();
  }
  void stream0;
  const q = await server((n, _b, res) => {
    if (n === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let toks = 0;
      for (const piece of LONG) res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: piece } }], usage: { prompt_tokens: 100, completion_tokens: (toks += 10) } })}\n\n`);
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: REPLY }, finish_reason: "stop" }], usage: { prompt_tokens: 100 + 5 + 37, completion_tokens: 15 } }));
  });
  try {
    const c = cfg(q.base);
    const r = await decisionCall(withDeadline(new Llm(c)), msgs, c);
    assert.equal(r.thinkCut!.thinkTokens, 38, "step 2's prompt minus step 1's minus the 4 wrapper tokens");
    assert.equal(r.promptTokens, 100, "the decision's prompt tokens are step 1's");
    assert.equal(r.reasoningTokens, 38);
  } finally {
    q.close();
  }
});

test("stream breaks are counted apart from attempt timeouts", async () => {
  const p = await server((_n, _b, res) => stream(res, ["Okay, ", "let me "], null, { hangAfter: true }));
  try {
    const c = cfg(p.base, { llmThinkCutIdleMs: 200 });
    const llm = new Llm(c);
    await assert.rejects(decisionCall(withDeadline(llm, 10_000), msgs, c, undefined, undefined, llm.cutHealth));
    assert.equal(llm.streamStalls, 1);
    assert.equal(llm.attemptTimeouts, 0);
    assert.equal(llm.cutHealth.status().streamFailures, 1);
  } finally {
    p.close();
  }
});

test("CutHealth: the failure share over the window sets `failing`; below the minimum count or share it doesn't; recover() clears it", async () => {
  const { CutHealth } = await import("./thinkcut.ts");
  let now = 0;
  const h = new CutHealth({ windowMs: 60_000, minCalls: 10, maxFailShare: 0.3 }, () => now);
  for (let i = 0; i < 9; i++) h.record("2", false, new Error("HTTP 400"));
  assert.equal(h.failing, null, "9 calls: under the minimum");
  h.record("2", true);
  assert.match(h.failing!.reason, /failed 9 of 10 times in the last 60 s \(last: HTTP 400\)/);
  h.recover();
  assert.equal(h.failing, null);
  for (let i = 0; i < 20; i++) h.record("2", i % 5 !== 0, new Error("x")); // 20% failures
  assert.equal(h.failing, null);
  now = 120_000; // old outcomes leave the window
  for (let i = 0; i < 10; i++) h.record("2", i < 6);
  assert.ok(h.failing, "4 of 10 in the window");
  assert.deepEqual([h.status().step2Calls, h.status().step2Failures], [40, 17]);
});

test("thinkWrapTokens: 4 after punctuation (the last token takes the line break), 5 after a letter or digit (a list item)", async () => {
  const { thinkWrapTokens } = await import("./thinkcut.ts");
  assert.equal(thinkWrapTokens("I need food first."), 4);
  assert.equal(thinkWrapTokens("Then I wait?"), 4);
  assert.equal(thinkWrapTokens("Use (-168,45)"), 4);
  assert.equal(thinkWrapTokens('say "MA"'), 4);
  assert.equal(thinkWrapTokens("1. Drop Luna"), 5);
  assert.equal(thinkWrapTokens("go to 3"), 5);
});

test("CutHealth counts what the cut itself did: one-request decisions as successes, unreadable second replies as failures; a passed deadline or a call never made (backoff, budget) is not counted", async () => {
  const { CutHealth } = await import("./thinkcut.ts");
  const { LlmUnavailableError } = await import("./llm.ts");
  const thought = "Okay, let me see. I am hungry and the bush is near. So I go there and pick berries.";
  // a stub client: step 1 streams a thought past the limit (the cut closes it at a sentence end), step 2 does `step2`
  const stub = (step2: () => Promise<Record<string, unknown>>, oneStep = false): Pick<Llm, "chat"> => ({
    chat: async (_m: unknown, o: any): Promise<any> => {
      if (o.stream) {
        o.onAttempt?.();
        if (oneStep) return { text: REPLY, promptTokens: 10, completionTokens: 30, costUsd: 0, latencyMs: 1, model: "m", finishReason: "stop", reasoningTokens: 20 };
        o.onReasoning(thought.slice(0, 40), 120);
        const stopped = o.onReasoning(thought, 130);
        assert.equal(stopped, true);
        return { text: "", promptTokens: 10, completionTokens: 130, costUsd: 0, latencyMs: 1, model: "m", finishReason: null, stoppedByClient: true, cutReasoning: thought };
      }
      return { promptTokens: 0, completionTokens: 5, costUsd: 0, latencyMs: 1, model: "m", finishReason: "stop", ...(await step2()) };
    },
  });
  const c = { llmThinkCut: "sentence" as const, llmReasoningMaxTokens: 100 };
  const h = new CutHealth({ windowMs: 60_000, minCalls: 3, maxFailShare: 0.5 });
  await cutDecision(stub(async () => ({ text: REPLY }), true), msgs, c, h);
  await cutDecision(stub(async () => ({ text: REPLY }), true), msgs, c, h);
  assert.deepEqual([h.status().singleCalls, h.status().recentCalls, h.status().recentFailures], [2, 2, 0], "thoughts that ended in one request count as successes");
  await assert.rejects(cutDecision(stub(async () => { throw new LlmDeadlineError(120_000, 1); }), msgs, c, h), LlmDeadlineError);
  await assert.rejects(cutDecision(stub(async () => { throw new LlmUnavailableError("LLM backing off after errors: x"); }), msgs, c, h), LlmUnavailableError);
  assert.deepEqual([h.status().step2Calls, h.status().step2Failures, h.status().recentCalls], [0, 0, 2], "a deadline or a call never made is not the cut failing");
  const r = await cutDecision(stub(async () => ({ text: "I will eat the berries." })), msgs, c, h);
  assert.equal(r.text, "I will eat the berries.", "the reply still goes back (a wasted turn for the caller)");
  assert.deepEqual([h.status().step2Calls, h.status().step2Failures], [1, 1], "an unreadable second reply is a failure");
  assert.match(h.lastError!, /second step's reply unreadable/);
  await assert.rejects(cutDecision(stub(async () => { throw new Error("HTTP 400: continue_final_message rejected"); }), msgs, c, h));
  assert.deepEqual([h.status().step2Calls, h.status().step2Failures, h.status().recentCalls], [2, 2, 4]);
  assert.ok(h.failing, "real cut failures still trip the alarm: 2 of 4 reaches the share");
  await cutDecision(stub(async () => ({ text: REPLY })), msgs, c, h);
  assert.deepEqual([h.status().step2Calls, h.status().step2Failures, h.status().recentFailures], [3, 2, 2], "a working second step is a success");
});
