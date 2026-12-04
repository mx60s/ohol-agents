// The thinking cut's failure alarm in a run: second steps that keep failing pause the run like an LLM outage,
// write an alert to the monitor outbox and show in the run's stats; a probe that runs both steps resumes it.
// And the cut's settings stop the start when they don't fit together (or LLM_THINK_CUT is mistyped).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { config, type Config } from "./config.ts";
import { EventLog } from "./events.ts";
import { Population } from "./population.ts";
import type { GameData } from "./game/gameData.ts";

const REPLY = '{"thought":"eat","action":{"type":"wait"}}';
/** a vLLM whose first steps work and whose second steps answer `step2Status` */
async function fakeVllm() {
  let step2Status = 400;
  const s = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const body = JSON.parse(b);
      if (!body.stream) {
        if (step2Status !== 200) return res.writeHead(step2Status).end(JSON.stringify({ error: { message: "continue_final_message rejected" } }));
        return res.end(JSON.stringify({ choices: [{ message: { content: REPLY }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      // streamed as generated: 14 pieces, 15 ms apart (a sentence end every third piece)
      const pieces = Array.from({ length: 14 }, (_, i) => (i % 3 === 2 ? "So I will go there. " : "Okay, I am hungry and "));
      let toks = 0, i = 0;
      const next = () => {
        if (res.destroyed) return;
        if (i < pieces.length) {
          toks += 20;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: pieces[i++] } }], usage: { prompt_tokens: 10, completion_tokens: toks } })}\n\n`);
          return void setTimeout(next, 15);
        }
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: REPLY }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: toks } })}\n\ndata: [DONE]\n\n`);
      };
      next();
    });
  });
  s.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, set: (x: number) => (step2Status = x), close: () => (s.closeAllConnections(), s.close()) };
}

test("second steps failing past the alarm share: the run pauses like an outage, an alert is written, stats count them; a two-step probe resumes it", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cutalarm-"));
  const p = await fakeVllm();
  try {
    const cfg: Config = {
      ...config, logDir: dir, runId: "c", llmBaseUrl: p.base, llmApiKey: "k", llmModel: "base", narratorIntervalMs: 0, llmOutagePauseMs: 60_000, continuous: true,
      llmReasoningStyle: "vllm", llmReasoningCap: true, llmReasoningMaxTokens: 100, llmThinkCut: "sentence", llmThinkCutAllowanceTokens: 150, llmThinkCutAnswerTokens: 400,
      llmThinkCutAlarmWindowMs: 60_000, llmThinkCutAlarmMinCalls: 4, llmThinkCutAlarmFailShare: 0.5, llmCallDeadlineMs: 10_000, llmAttemptTimeoutMs: 10_000, llmTimeoutRetries: 0,
    };
    const log = new EventLog(dir, "c");
    const pop = new Population(cfg, {} as GameData, log, {});
    pop.started = true;
    const { decisionCall } = await import("./agent/agent.ts");
    const llm = (pop as any).llm;
    const msgs = [{ role: "user" as const, content: "obs" }];
    for (let i = 0; i < 4; i++) {
      await assert.rejects(decisionCall(llm, msgs, cfg, undefined, undefined, llm.cutHealth));
      llm.health.success(); // as when the next first step works: the provider's health alone never pauses
    }
    assert.equal(llm.health.outageSince, null);
    pop.checkOutage();
    assert.equal(pop.outage?.kind, "cut");
    assert.match(pop.outage!.reason, /thinking cut failing: the thinking cut's steps failed 4 of 4 times/);
    const outbox = path.join(dir, "research", "monitor-outbox");
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(readdirSync(outbox).some((f) => /the-thinking-cut-is-failing/.test(f)), "an alert in the monitor outbox");
    const stats = (pop.state() as any).stats;
    assert.equal(stats.thinkCut.step2Failures, 4);
    assert.ok(stats.thinkCut.failing);
    // still failing: the probe doesn't resume
    pop.checkOutage();
    await new Promise((r) => setTimeout(r, 300));
    pop.checkOutage();
    assert.equal(pop.outage?.kind, "cut");
    // the continuation works again: the next probe (15 s later) runs both steps and the run resumes
    p.set(200);
    llm.health.success(); // the failed probe's provider backoff has passed (probes come 15 s apart)
    (pop as any).lastCutProbeAt = 0;
    pop.checkOutage();
    for (let i = 0; i < 50 && llm.cutHealth.failing; i++) await new Promise((r) => setTimeout(r, 20));
    pop.checkOutage();
    assert.equal(pop.outage, null);
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const agents = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function startWith(vars: Record<string, string>) {
  return spawnSync(process.execPath, ["--import", "tsx", "-e", "await import('./src/config.ts'); console.log('started')"], {
    cwd: agents, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", OHOL_NO_DOTENV: "1", LLM_REASONING_STYLE: "vllm", LLM_DECISION_MAX_TOKENS: "4000", LLM_REASONING_MAX_TOKENS: "400", ...vars },
  });
}

test("startup: a mistyped LLM_THINK_CUT, or cut settings that don't fit together, stop the start; a good set starts", () => {
  assert.match(startWith({ LLM_THINK_CUT: "sentense" }).stderr, /LLM_THINK_CUT=sentense is not one of hard, sentence, paragraph/);
  assert.match(startWith({ LLM_THINK_CUT: "sentence", LLM_CAPTURE_REASONING: "0" }).stderr, /needs LLM_CAPTURE_REASONING=1/);
  assert.match(startWith({ LLM_THINK_CUT: "sentence", LLM_THINK_CUT_ALLOWANCE_TOKENS: "20" }).stderr, /ALLOWANCE_TOKENS must be 50-1000/);
  assert.match(startWith({ LLM_THINK_CUT: "sentence", LLM_THINK_CUT_ANSWER_TOKENS: "80" }).stderr, /ANSWER_TOKENS must be 150-1000/);
  assert.match(startWith({ LLM_THINK_CUT: "sentence", LLM_DECISION_MAX_TOKENS: "700" }).stderr, /limit \+ allowance \+ answer \(950\) exceeds LLM_DECISION_MAX_TOKENS \(700\)/);
  assert.match(startWith({ LLM_THINK_CUT: "sentence", LLM_REASONING_STYLE: "openrouter" }).stderr, /needs LLM_REASONING_STYLE=vllm/);
  assert.equal(startWith({ LLM_THINK_CUT: "sentence" }).stdout.trim(), "started");
  assert.equal(startWith({}).stdout.trim(), "started");
  assert.equal(startWith({ LLM_THINK_CUT: "hard", LLM_CAPTURE_REASONING: "0" }).stdout.trim(), "started", "mode hard checks nothing");
});

test("launch-checks.sh with LLM_THINK_CUT=sentence: refuses when the cut's second step fails against the pod; passes when both steps work", async () => {
  const { spawn } = await import("node:child_process");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const dir = mkdtempSync(path.join(tmpdir(), "launchcut-"));
  const p = await fakeVllm();
  const study = path.resolve(agents, "..", "deploy", "study");
  try {
    const repo = path.join(dir, "repo");
    mkdirSync(path.join(repo, "server", "patches"), { recursive: true });
    writeFileSync(path.join(repo, "server", "patches", "a.patch"), "A\n");
    const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo });
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "x");
    const srv = path.join(dir, "build", "OneLife", "server");
    mkdirSync(srv, { recursive: true });
    writeFileSync(path.join(srv, "OneLifeServer"), "#!/bin/sh\n", { mode: 0o755 });
    const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
    writeFileSync(path.join(srv, "mtsPatches.txt"), `${sha("A\n")}  a.patch\ndigest x\nbinary ${sha("#!/bin/sh\n")}\n`);
    const run = (cut: string) =>
      new Promise<{ code: number; err: string }>((resolve) => {
        const c = spawn("bash", [path.join(study, "launch-checks.sh"), repo, path.join(dir, "build"), path.join(dir, "app")], {
          env: { ...process.env, THINK_CUT: cut, CUT_BASE: `${p.base}/v1`, CUT_PODS: JSON.stringify([{ name: "x", llm: `${p.base}/v1` }]), CUT_IDLE_S: "20", CUT_PROBE_DIR: agents },
        });
        let err = "";
        c.stderr.on("data", (d) => (err += d));
        c.on("close", (code) => resolve({ code: code ?? -1, err }));
      });
    const bad = await run("sentence");
    assert.equal(bad.code, 1, bad.err);
    assert.match(bad.err, /two steps don't work against the configured pods/);
    p.set(200);
    const good = await run("sentence");
    assert.equal(good.code, 0, good.err);
    assert.match(good.err, /PROBE OK \(1 endpoint\)/);
    const hard = await run("hard");
    assert.equal(hard.code, 0, "mode hard: no probe");
    assert.doesNotMatch(hard.err, /cut-probe/);
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
