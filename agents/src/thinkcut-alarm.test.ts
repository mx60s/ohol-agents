// The thinking cut's failure alarm in a run: second steps that keep failing pause the run like an LLM outage,
// write an alert to the monitor outbox and show in the run's stats; a probe that runs both steps resumes it.
// And the cut's settings stop the start when they don't fit together (or LLM_THINK_CUT is mistyped).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { config, type Config } from "./config.ts";
import { EventLog } from "./events.ts";
import { Population } from "./population.ts";
import type { GameData } from "./game/gameData.ts";

const REPLY = '{"thought":"eat","action":{"type":"wait"}}';
/**
 * A vLLM whose first steps stream (14 pieces, 15 ms apart, a sentence end every third) and whose second steps answer
 * `step2Status`. natural = the thought ends by itself after 2 pieces. Bodies are kept; POST /agents and DELETE
 * /agents/<id> act as a mixer (model "agent-<id>").
 */
async function fakeVllm() {
  let step2Status = 400, natural = false;
  const bodies: any[] = [];
  const mixer: string[] = [];
  const s = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      if (req.url?.startsWith("/agents")) {
        mixer.push(`${req.method} ${req.url}`);
        if (req.method === "POST") return res.end(JSON.stringify({ model: `agent-${JSON.parse(b).id}` }));
        return res.end(JSON.stringify({ deleted: true }));
      }
      const body = JSON.parse(b);
      bodies.push(body);
      if (!body.stream) {
        if (step2Status !== 200) return res.writeHead(step2Status).end(JSON.stringify({ error: { message: "continue_final_message rejected" } }));
        return res.end(JSON.stringify({ choices: [{ message: { content: REPLY }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const pieces = natural ? ["Okay, I eat. ", "Fine."] : Array.from({ length: 14 }, (_, i) => (i % 3 === 2 ? "So I will go there. " : "Okay, I am hungry and "));
      let toks = 0, i = 0;
      const next = () => {
        if (res.destroyed) return;
        if (i < pieces.length) {
          toks += 20;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: pieces[i++] } }], usage: { prompt_tokens: 10, completion_tokens: toks } })}\n\n`);
          return void setTimeout(next, 15);
        }
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: REPLY }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: toks + 10, completion_tokens_details: { reasoning_tokens: toks } } })}\n\ndata: [DONE]\n\n`);
      };
      next();
    });
  });
  s.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  return {
    base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, bodies, mixer,
    set: (x: number) => (step2Status = x), setNatural: (x: boolean) => (natural = x), close: () => (s.closeAllConnections(), s.close()),
  };
}

function cutRun(dir: string, base: string, over: Partial<Config> = {}) {
  const cfg: Config = {
    ...config, logDir: dir, runId: "c", llmBaseUrl: base, llmApiKey: "k", llmModel: "base", narratorIntervalMs: 0, llmOutagePauseMs: 60_000, continuous: true,
    llmReasoningStyle: "vllm", llmReasoningCap: true, llmReasoningMaxTokens: 100, llmThinkCut: "sentence", llmThinkCutAllowanceTokens: 150, llmThinkCutAnswerTokens: 400,
    llmThinkCutAlarmWindowMs: 60_000, llmThinkCutAlarmMinCalls: 4, llmThinkCutAlarmFailShare: 0.5, llmCallDeadlineMs: 10_000, llmAttemptTimeoutMs: 10_000, llmTimeoutRetries: 0,
    llmThinkCutProbeMax: 3, ...over,
  };
  const flags: [number, number][] = [];
  const log = new EventLog(dir, "c");
  const pop = new Population(cfg, {} as GameData, log, { onOutage: (from, to) => void flags.push([from, to]) });
  pop.started = true;
  return { cfg, pop, flags, llm: (pop as any).llm, outages: () => readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
}
const settle = async (pop: any, until: () => boolean) => {
  for (let i = 0; i < 200 && !until(); i++) {
    pop.checkOutage();
    await new Promise((r) => setTimeout(r, 20));
  }
};
const SAMPLE = [{ role: "system" as const, content: "the real system prompt" }, { role: "user" as const, content: "a real observation" }];

test("second steps failing: the run pauses as a cut pause (its own record, start and end), an alert is written, stats count them; a short failing stretch flags no life", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cutalarm-"));
  const p = await fakeVllm();
  try {
    const { cfg, pop, flags, llm, outages } = cutRun(dir, p.base);
    const { decisionCall } = await import("./agent/agent.ts");
    for (let i = 0; i < 4; i++) {
      await assert.rejects(decisionCall(llm, SAMPLE, cfg, undefined, undefined, llm.cutHealth));
      llm.health.success(); // as when the next first step works: the provider's health alone never pauses
    }
    assert.equal(llm.health.outageSince, null);
    pop.checkOutage();
    assert.equal(pop.outage?.kind, "cut");
    assert.equal(pop.outage?.flagged, false, "a failing stretch under LLM_OUTAGE_PAUSE_S flags no life");
    assert.deepEqual(flags, []);
    assert.match(pop.outage!.reason, /thinking cut failing: the thinking cut's steps failed 4 of 4 times/);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(readdirSync(path.join(dir, "research", "monitor-outbox")).some((f) => /the-thinking-cut-is-failing/.test(f)), "an alert in the monitor outbox");
    const stats = (pop.state() as any).stats;
    assert.equal(stats.thinkCut.step2Failures, 4);
    // the continuation works again: the first probe (15 s after the pause) resumes
    p.set(200);
    llm.health.success();
    pop.outage!.nextProbeAt = 0;
    await settle(pop, () => pop.outage == null);
    assert.equal(pop.outage, null);
    assert.deepEqual(flags, [], "resuming flags nothing either");
    const o = outages();
    assert.deepEqual(o.map((r) => r.event), ["paused", "probe", "resumed"]);
    assert.equal(o[0].kind, "cut");
    assert.equal(o[0].flagged, false);
    assert.ok(o[0].failingSince <= o[0].pausedAt);
    assert.equal(o[2].kind, "cut");
    assert.ok(o[2].resumedAt >= o[2].pausedAt);
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing stretch of at least LLM_OUTAGE_PAUSE_S before the pause: lives alive in it are flagged, over exactly that stretch", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cutalarm-"));
  const p = await fakeVllm();
  try {
    const { cfg, pop, flags, llm } = cutRun(dir, p.base, { llmOutagePauseMs: 150 });
    const { decisionCall } = await import("./agent/agent.ts");
    const t0 = Date.now();
    for (let i = 0; i < 4; i++) {
      await assert.rejects(decisionCall(llm, SAMPLE, cfg, undefined, undefined, llm.cutHealth));
      llm.health.success();
      await new Promise((r) => setTimeout(r, 60));
    }
    pop.checkOutage();
    assert.equal(pop.outage?.flagged, true);
    assert.equal(flags.length, 1);
    assert.ok(flags[0][0] >= t0 && flags[0][0] === pop.outage!.failingSince && flags[0][1] === pop.outage!.pausedAt);
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the recovery probe: the latest real prompt, the run's own limit, a registered adapter in the mixed arm; a thought that ends by itself with a valid answer counts; backoff, a cap, and POST /api/resume re-arms", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cutalarm-"));
  const p = await fakeVllm();
  try {
    const { cfg, pop, llm, outages } = cutRun(dir, p.base, { studyArm: "mixed" });
    (pop as any).router = { registeredRoute: () => ({ model: "agent-life-7", baseUrl: null, pod: null }), stop() {} };
    const { decisionCall } = await import("./agent/agent.ts");
    llm.cutHealth.sample = SAMPLE;
    for (let i = 0; i < 4; i++) {
      await assert.rejects(decisionCall(llm, SAMPLE, cfg, undefined, undefined, llm.cutHealth));
      llm.health.success();
    }
    pop.checkOutage();
    assert.equal(pop.outage?.kind, "cut");
    // probes fail (step 2 still 400): backoff 15 s, 30 s, then the cap (3) gives up
    const n0 = p.bodies.length;
    pop.outage!.nextProbeAt = 0;
    await settle(pop, () => (pop.outage?.probes ?? 0) >= 1);
    const probe = p.bodies.slice(n0);
    assert.deepEqual(probe[0].messages, SAMPLE, "the latest real decision prompt");
    assert.equal(probe[0].model, "agent-life-7", "a registered adapter, not the base model");
    assert.equal(probe[0].thinking_token_budget, 250, "the run's own limit (100) + allowance (150)");
    const gap1 = pop.outage!.nextProbeAt! - Date.now();
    assert.ok(gap1 > 25_000 && gap1 <= 30_000, `second probe ~30 s later (${gap1})`);
    for (let k = 2; k <= 3; k++) {
      llm.health.success();
      pop.outage!.nextProbeAt = 0;
      await settle(pop, () => (pop.outage?.probes ?? 0) >= k);
    }
    assert.equal(pop.outage?.gaveUp, true);
    pop.checkOutage();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pop.outage?.probes, 3, "no more probes after the cap");
    assert.ok(readdirSync(path.join(dir, "research", "monitor-outbox")).some((f) => /probes-gave-up/.test(f)), "an alert that it stays paused");
    // fixed, and the thought now ends by itself under the limit: POST /api/resume re-arms, the probe succeeds
    p.set(200);
    p.setNatural(true);
    llm.health.success();
    pop.setOwnerPause(false);
    await settle(pop, () => pop.outage == null);
    assert.equal(pop.outage, null);
    const ev = outages().map((r) => r.event);
    assert.deepEqual(ev, ["paused", "probe", "probe", "probe", "probe-gave-up", "probe-rearmed", "probe", "resumed"]);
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
    const run = (cut: string, extra: Record<string, string> = {}) =>
      new Promise<{ code: number; err: string }>((resolve) => {
        const c = spawn("bash", [path.join(study, "launch-checks.sh"), repo, path.join(dir, "build"), path.join(dir, "app")], {
          env: { ...process.env, THINK_CUT: cut, CUT_BASE: `${p.base}/v1`, CUT_PODS: JSON.stringify([{ name: "x", llm: `${p.base}/v1` }]), CUT_IDLE_S: "20", CUT_PROBE_DIR: agents, ...extra },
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
    // the mixed arm: a probe agent is registered on the pod's mixer, both steps run on its adapter, then it is released
    const n0 = p.bodies.length;
    const mixed = await run("sentence", { CUT_ARM: "mixed", CUT_MIXER_SET: "cleaned", CUT_PODS: JSON.stringify([{ name: "x", llm: `${p.base}/v1`, mixer: p.base }]) });
    assert.equal(mixed.code, 0, mixed.err);
    const adapterCalls = p.bodies.slice(n0).filter((b) => /^agent-cut-probe-/.test(b.model));
    assert.ok(adapterCalls.some((b) => b.stream) && adapterCalls.some((b) => b.continue_final_message), "both steps on the adapter model");
    assert.ok(p.mixer.some((x) => x.startsWith("POST /agents")) && p.mixer.some((x) => x.startsWith("DELETE /agents/cut-probe-")), "registered and released");
    const noMixer = await run("sentence", { CUT_ARM: "mixed" });
    assert.equal(noMixer.code, 1);
    assert.match(noMixer.err, /mixed arm: no mixer/);
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
