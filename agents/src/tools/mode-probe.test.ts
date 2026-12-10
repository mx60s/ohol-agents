// The launch's mode probe (mode-probe.ts) against a fake vLLM pod: the three calls the agents make, through their own
// client code and the world's effective settings; a pod that thinks when told not to, or a summary that is JSON, fails.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ordinaryProblems, summaryProblems, thinkingProblems } from "./mode-probe.ts";
import { decisionQuestion } from "../agent/prompt.ts";
import { YEAR_LINE_REPLY_TOKENS } from "../agent/memory.ts";

const agents = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const study = path.resolve(agents, "..", "deploy", "study");
const res = (o: Partial<{ text: string; finishReason: string; completionTokens: number; reasoningTokens: number; reasoningText: string }>) =>
  ({ text: "", promptTokens: 0, completionTokens: 30, costUsd: 0, latencyMs: 1, model: "m", finishReason: "stop", reasoningTokens: 0, reasoningText: null, ...o }) as never;
const cfg = { llmOrdinaryThinking: "off", llmReplyMaxTokens: 400, craftMacro: false, actionListMax: 4, thinkTokens: 1400, thinkAnswerTokens: 500, thinkRememberMax: 2 };

test("mode probe checks: an ordinary reply without thinking, a thinking turn within budget, a plain-text summary", () => {
  assert.deepEqual(ordinaryProblems(res({ text: '{"action":{"type":"forage"}}' }), cfg), []);
  assert.match(ordinaryProblems(res({ text: '{"action":{"type":"forage"}}', reasoningText: "hmm", reasoningTokens: 40 }), cfg).join(), /thinking is off but reasoning came back/);
  assert.match(ordinaryProblems(res({ text: '{"action":{"type":"forage"}}', finishReason: "length" }), cfg).join(), /finish reason length/);
  assert.match(ordinaryProblems(res({ text: '{"action":{"type":"forage"}}', completionTokens: 250 }), cfg).join(), /more than half/);
  assert.match(ordinaryProblems(res({ text: "I will forage" }), cfg).join(), /not an action/);
  assert.deepEqual(thinkingProblems(res({ text: '{"thought":"ok","goal":"g"}', reasoningText: "long thought", reasoningTokens: 900 }), cfg), []);
  assert.match(thinkingProblems(res({ text: '{"thought":"ok"}', reasoningText: "", reasoningTokens: 0 }), cfg).join(), /did not think/);
  assert.match(thinkingProblems(res({ text: '{"thought":"ok"}', reasoningText: "x", reasoningTokens: 1500 }), cfg).join(), /more than THINK_TOKENS 1400 \+ 64/);
  assert.deepEqual(summaryProblems(res({ text: "Age 20-21: I made a fire." })), []);
  assert.match(summaryProblems(res({ text: '{"line":"x"}' })).join(), /begins with "\{"/);
  const year = res({ text: "You ate a berry.", reasoningTokens: 12 });
  assert.match(summaryProblems(year, true).join(), /reasoning with thinking off/);
  assert.deepEqual(summaryProblems(year, false), []);
});

test("exclusive mode probes accept a goal and memory after thinking but reject extra actions", () => {
  const c = { ...cfg, exclusiveActions: true, turnClock: true, thinkTurn: true };
  const mixed = res({ text: '{"say":"HI","action":{"type":"forage"}}' });
  const thoughtAndGoal = res({ text: '{"thought":"ok","goal":"find water"}', reasoningText: "water first" });
  assert.deepEqual(ordinaryProblems(mixed, cfg), []);
  assert.deepEqual(thinkingProblems(thoughtAndGoal, cfg), []);
  assert.deepEqual(ordinaryProblems(res({ text: '{"action":{"type":"goal","text":"find water"}}' }), c), []);
  assert.deepEqual(ordinaryProblems(res({ text: '{"action":{"type":"think"}}' }), c), []);
  assert.match(ordinaryProblems(mixed, c).join(), /not valid/);
  assert.match(ordinaryProblems(res({ text: '{"action":{"type":"forage"}} {}' }), c).join(), /not an action/);
  assert.deepEqual(thinkingProblems(thoughtAndGoal, c), []);
  assert.deepEqual(thinkingProblems(res({ text: '{"thought":"ok","goal":"find water","remember":"pond east"}', reasoningText: "ok" }), c), []);
  assert.match(thinkingProblems(res({ text: '{"goal":"find water","action":{"type":"wait"}}', reasoningText: "ok" }), c).join(), /not a thinking reply/);
  assert.deepEqual(thinkingProblems(res({ text: '{"thought":"water first"}', reasoningText: "ok" }), c), []);
});

test("mode-probe.ts end to end against a fake pod, with the world's env files", async () => {
  let thinkWhenOff = false;
  const bodies: any[] = [];
  const srv = http.createServer((req, r) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/models")) return r.end(JSON.stringify({ data: [{ id: "m", max_model_len: 16384 }] }));
      const body = JSON.parse(b);
      bodies.push(body);
      const off = body.chat_template_kwargs?.enable_thinking === false;
      if (body.stream) {
        r.writeHead(200, { "content-type": "text/event-stream" });
        const send = (o: unknown) => r.write(`data: ${JSON.stringify(o)}\n\n`);
        for (let i = 0; i < 5; i++) send({ choices: [{ delta: { reasoning_content: "Let me think it over. " } }] });
        send({ choices: [{ delta: { content: '{"thought":"water first","goal":"find water"}' }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 60, completion_tokens_details: { reasoning_tokens: 40 } } });
        r.end("data: [DONE]\n\n");
        return;
      }
      const summary = !body.response_format;
      const content = summary ? "Age 20-21: I made a fire by the pond." : '{"thought":"eat","action":{"type":"forage"}}';
      r.end(JSON.stringify({ choices: [{ message: { content, ...(off && thinkWhenOff ? { reasoning_content: "thinking anyway" } : {}) }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 25 } }));
    });
  });
  srv.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const dir = mkdtempSync(path.join(tmpdir(), "modeprobe-"));
  try {
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`;
    writeFileSync(path.join(dir, "key"), "k\n");
    const shared = readFileSync(path.join(study, "shared.env"), "utf8")
      .replace(/^LLM_THINK_CUT=.*$/m, "LLM_THINK_CUT=hard").replace(/^LLM_ORDINARY_THINKING=.*$/m, "LLM_ORDINARY_THINKING=off")
      .replace(/^CONTROL_ADAPTER=.*$/m, "CONTROL_ADAPTER=").replace(/^CONTROL_ADAPTER_SOURCE=.*$/m, "CONTROL_ADAPTER_SOURCE=")
      .replace(/^CONTROL_ADAPTER_EXPECT_B_SHA256=.*$/m, "CONTROL_ADAPTER_EXPECT_B_SHA256=").replace(/^CONTROL_ADAPTER_EXPECT_SCALE=.*$/m, "CONTROL_ADAPTER_EXPECT_SCALE=")
      .replace(/^CONTROL_ADAPTER_ALLOW_CANDIDATE=.*$/m, "CONTROL_ADAPTER_ALLOW_CANDIDATE=");
    writeFileSync(path.join(dir, "shared.env"), shared);
    const control = readFileSync(path.join(study, "control.env"), "utf8")
      .replace(/^LLM_PODS=.*$/m, `LLM_PODS=[{"name":"c1","llm":"${base}"}]`).replace(/^LLM_BASE_URL=.*$/m, `LLM_BASE_URL=${base}`)
      .replace(/^LLM_API_KEY_FILE=.*$/m, `LLM_API_KEY_FILE=${path.join(dir, "key")}`);
    writeFileSync(path.join(dir, "control.env"), control);
    const files = `${path.join(dir, "shared.env")}:${path.join(dir, "control.env")}`;
    const run = () => new Promise<{ status: number | null; out: string }>((resolve) => {
      const c = spawn(process.execPath, ["--import", "tsx", path.join(agents, "src/tools/mode-probe.ts"), "--env-files", files, "--deadline-s", "20"], { cwd: agents, env: { ...process.env, OHOL_NO_DOTENV: "1" } });
      let out = "";
      c.stdout.on("data", (d: Buffer) => (out += d));
      c.stderr.on("data", (d: Buffer) => (out += d));
      c.on("close", (status: number | null) => resolve({ status, out }));
    });
    const ok = await run();
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /MODE PROBE OK \(1 endpoint\)/);
    const ord = bodies.find((b) => b.chat_template_kwargs?.enable_thinking === false)!;
    assert.deepEqual([ord.max_tokens, ord.thinking_token_budget, ord.stream], [Number(/^LLM_REPLY_MAX_TOKENS=(\d+)$/m.exec(shared)![1]), undefined, undefined]);
    assert.match(ord.messages[1].content, /== YOU ==[\s\S]*What do you do next\? Reply with JSON only\.$/, "a real observation");
    const th = bodies.find((b) => b.stream)!;
    const tt = Number(/^THINK_TOKENS=(\d+)$/m.exec(shared)![1]), ta = Number(/^THINK_ANSWER_TOKENS=(\d+)$/m.exec(shared)![1]);
    assert.deepEqual([th.chat_template_kwargs, th.thinking_token_budget, th.max_tokens], [{ enable_thinking: true }, tt, tt + ta]);
    assert.match(th.messages[1].content, /You are spending this turn thinking/);
    const annual = bodies.find(b => !b.response_format && !b.stream)!;
    assert.deepEqual([annual.chat_template_kwargs, annual.max_tokens, annual.thinking_token_budget], [{ enable_thinking: false }, YEAR_LINE_REPLY_TOKENS, undefined]);
    thinkWhenOff = true;
    const bad = await run();
    assert.equal(bad.status, 1, bad.out);
    assert.match(bad.out, /FAIL .* ordinary decision: thinking is off but reasoning came back/);
    assert.match(bad.out, /FAIL .* life summary: annual memory returned reasoning with thinking off/);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("the host smoke test's fake vLLM pod (fake-llm.ts --vllm) passes the mode probe with the smoke world's files", async () => {
  const { startFakeLlm } = await import("./fake-llm.ts");
  let random = 0.6;
  const replies: unknown[] = [];
  const fake = startFakeLlm({ vllm: true, jsonErrorRate: 0, random: () => random, onCall: (_n, _b, reply) => replies.push(reply) });
  const port = await fake.ready;
  const dir = mkdtempSync(path.join(tmpdir(), "smokeprobe-"));
  try {
    writeFileSync(path.join(dir, "key"), "k\n");
    // fly-smoke.env's pod is 127.0.0.1:8791 on the machine; here a free port, and a key file outside /run/secrets
    const base = `http://127.0.0.1:${port}/v1`;
    writeFileSync(path.join(dir, "local.env"), `LLM_PODS=[{"name":"fake1","llm":"${base}"}]\nLLM_BASE_URL=${base}\nLLM_API_KEY_FILE=${path.join(dir, "key")}\nLOG_DIR=${path.join(dir, "logs")}\nTRACE_FORMAT=0\n`);
    const files = ["shared.env", "control.env", "pilot.env", "fly-pilot.env", "fly-smoke.env"].map((f) => path.join(study, f)).concat(path.join(dir, "local.env")).join(":");
    const out = await new Promise<{ status: number | null; out: string }>((resolve) => {
      const c = spawn(process.execPath, ["--import", "tsx", path.join(agents, "src/tools/mode-probe.ts"), "--env-files", files, "--deadline-s", "20"], { cwd: agents, env: { ...process.env, OHOL_NO_DOTENV: "1" } });
      let o = "";
      c.stdout.on("data", (d: Buffer) => (o += d));
      c.stderr.on("data", (d: Buffer) => (o += d));
      c.on("close", (status: number | null) => resolve({ status, out: o }));
    });
    assert.equal(out.status, 0, out.out);
    assert.match(out.out, /ordinary decision: .* 0 reasoning tokens[\s\S]*thinking turn: [\s\S]*life summary: [\s\S]*MODE PROBE OK \(1 endpoint\)/);
    const ord = fake.bodies[0], think = fake.bodies[1];
    assert.match(ord.messages[0].content, /Choose one action for this turn/);
    assert.ok(ord.messages[1].content.endsWith(decisionQuestion(true)));
    assert.match(ord.messages[1].content, /PEOPLE NEAR YOU/);
    assert.match(ord.messages[1].content, /Nearest food by hand: Wild Gooseberry Bush/);
    assert.deepEqual(think.messages.map((m: { role: string }) => m.role), ["system", "user"]);
    assert.match(think.messages[1].content, /"thought":"optional short conclusion","goal":/);
    assert.doesNotMatch(think.messages[1].content, /"remember":|already chose to think/);
    assert.match(think.messages[0].content, /This is a thinking turn/);
    assert.doesNotMatch(think.messages[0].content, /Choose one action for this turn|"type":/);
    assert.match(think.messages[1].content, /End this turn by writing what you want to work toward in "goal"/);
    assert.match(think.messages[1].content, /repeat it exactly/);
    assert.ok(!think.messages[1].content.includes(decisionQuestion(true)));
    assert.deepEqual(replies[0], { thought: "fake model: keep eating", action: { type: "wait", turns: 3 } });
    assert.deepEqual(replies[1], { thought: "fake model: keep eating", goal: "fake model: find food" });
    random = 0.1;
    await (await fetch(`${base}/chat/completions`, { method: "POST", body: JSON.stringify(ord) })).text();
    assert.deepEqual(replies.at(-1), { thought: "fake model: keep eating", action: { type: "say", text: "HELLO" } });
    assert.match(readFileSync(path.join(study, "fly-smoke.env"), "utf8"), /^LLM_BASE_URL=http:\/\/127\.0\.0\.1:8791\/v1$/m);
  } finally {
    fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mixed reply cannot unpause an exclusive world, but one valid choice can", async (t) => {
  const { Population } = await import("../population.ts");
  const { EventLog } = await import("../events.ts");
  const { GameData } = await import("../game/gameData.ts");
  const { config } = await import("../config.ts");
  const { startFakeLlm } = await import("./fake-llm.ts");
  const logDir = mkdtempSync(path.join(tmpdir(), "exclusive-recovery-"));
  const fake = startFakeLlm({ vllm: true, random: () => 0.3, onCall: (n, _body, reply) => {
    if (n === 1) reply.say = "HI";
  } });
  t.after(() => { fake.close(); rmSync(logDir, { recursive: true, force: true }); });
  const log = new EventLog(logDir, "exclusive-recovery");
  const pop = new Population({
    ...config, ...cfg, logDir, studyArm: null, exclusiveActions: true, actionList: false,
    llmBaseUrl: `http://127.0.0.1:${await fake.ready}/v1`, llmApiKey: "k", llmReasoningStyle: "vllm",
  }, new GameData(), log);
  pop.outage = { since: Date.now(), pausedAt: Date.now(), reason: "test", kind: "replies" };
  await pop["probeCut"]();
  assert.ok(fake.bodies[0].messages[1].content.endsWith(decisionQuestion(true)));
  pop.llm.replyHealth.sample = fake.bodies[0].messages;
  await pop["probeCut"]();
  const rows = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(rows.map((l) => JSON.parse(l).ok), [false, true]);
});

test("the pods' context: recorded per pod, and a pod serving another length than LLM_MAX_MODEL_LEN is refused", async () => {
  const { modelLenCheck } = await import("./mode-probe.ts");
  assert.deepEqual(modelLenCheck({ data: [{ id: "m", max_model_len: 16384 }] }, 16384), { len: 16384, problem: null });
  assert.match(String(modelLenCheck({ data: [{ id: "m", max_model_len: 32768 }] }, 16384).problem), /32768, not the pinned LLM_MAX_MODEL_LEN 16384/);
  assert.match(String(modelLenCheck({ data: [{ id: "m" }] }, 16384).problem), /not reported/);
  assert.equal(modelLenCheck({ data: [{ id: "m", max_model_len: 8192 }] }, 0).problem, null, "not pinned: recorded only");
});

test("TRACE_FORMAT=1 (the pilot's files as they are): the mode probe sends trace decisions, with and without history, and the thinking turn", async () => {
  const { startFakeLlm } = await import("./fake-llm.ts");
  const fake = startFakeLlm({ vllm: true, jsonErrorRate: 0, random: () => 0.6 });
  const port = await fake.ready;
  const dir = mkdtempSync(path.join(tmpdir(), "mode-probe-trace-"));
  try {
    writeFileSync(path.join(dir, "key"), "k\n");
    const base = `http://127.0.0.1:${port}/v1`;
    writeFileSync(path.join(dir, "local.env"), `LLM_PODS=[{"name":"fake1","llm":"${base}"}]\nLLM_BASE_URL=${base}\nLLM_API_KEY_FILE=${path.join(dir, "key")}\nLOG_DIR=${path.join(dir, "logs")}\n`);
    const files = ["shared.env", "control.env", "pilot.env", "fly-pilot.env", "fly-smoke.env"].map((f) => path.join(study, f)).concat(path.join(dir, "local.env")).join(":");
    const out = await new Promise<{ status: number | null; out: string }>((resolve) => {
      const c = spawn(process.execPath, ["--import", "tsx", path.join(agents, "src/tools/mode-probe.ts"), "--env-files", files, "--deadline-s", "20"], { cwd: agents, env: { ...process.env, OHOL_NO_DOTENV: "1" } });
      let o = "";
      c.stdout.on("data", (d: Buffer) => (o += d));
      c.stderr.on("data", (d: Buffer) => (o += d));
      c.on("close", (status: number | null) => resolve({ status, out: o }));
    });
    assert.equal(out.status, 0, out.out);
    assert.match(out.out, /trace decision \(opening\): .* 0 reasoning tokens[\s\S]*trace decision \(with history\): .* 0 reasoning tokens[\s\S]*thinking turn: [\s\S]*life summary: [\s\S]*MODE PROBE OK \(1 endpoint\)/);
    const [first, second, think] = fake.bodies;
    for (const b of [first, second]) {
      assert.deepEqual([b.tool_choice, b.parallel_tool_calls, b.response_format.type, b.chat_template_kwargs.enable_thinking, b.max_tokens], ["none", false, "structural_tag", false, 400]);
      assert.equal(b.tools.length, 14);
      assert.match(b.messages[0].content, /^You are a person in a world\./);
    }
    assert.deepEqual(first.messages.map((m: { role: string }) => m.role), ["system", "user"]);
    assert.match(first.messages[1].content, /\n\nHands: empty\. Food: 9 of 20\. Heat: [a-z ]+\.$/);
    assert.deepEqual(second.messages.map((m: { role: string }) => m.role), ["system", "user", "assistant", "user"]);
    assert.match(second.messages[2].content, /<tool_call>\n\{"name": "use", "arguments": \{"target": "Stone"\}\}\n<\/tool_call>$/);
    assert.match(second.messages[3].content, /^<tool_response>\n[\s\S]*\n<\/tool_response>$/);
    // the thinking turn: the same tools in the prompt, no call wanted, a JSON reply with a goal
    assert.deepEqual([think.tool_choice, think.response_format.type, think.chat_template_kwargs.enable_thinking], ["none", "json_object", true]);
    assert.match(think.messages.at(-1).content, /End this turn by writing what you want to work toward in "goal"/);
  } finally {
    fake.close();
  }
});
