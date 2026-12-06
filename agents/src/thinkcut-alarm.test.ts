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
import { startFakeMixer } from "./tools/fake-mixer.ts";
import { FAKE_PIN, PIN_ENV, SPEC_TEXT } from "./agent/mixed-fixture.ts";
import type { GameData } from "./game/gameData.ts";

const REPLY = '{"thought":"eat","action":{"type":"wait"}}';
/**
 * A vLLM whose first steps stream (14 pieces, 15 ms apart, a sentence end every third) and whose second steps answer
 * `step2Status`. natural = the thought ends by itself after 2 pieces. Bodies are kept; POST /agents and DELETE
 * /agents/<id> act as a mixer (model "agent-<id>").
 */
async function fakeVllm() {
  let step2Status = 400, natural = false;
  // the control arm's adapter probe: what /v1/models lists, and whether the adapter's name changes the completion
  let served: { id: string; root?: string; parent?: string }[] = [{ id: "base", root: "/root/qwen3-32b-fp8" }];
  let adapterChanges = true, freeTextJson = false;
  const bodies: any[] = [];
  const mixer: string[] = [];
  const s = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      if (req.url?.endsWith("/models")) return res.end(JSON.stringify({ object: "list", data: served }));
      if (req.url?.endsWith("/completions") && !req.url.endsWith("/chat/completions")) {
        const m = JSON.parse(b).model;
        const on = m !== "base" && adapterChanges;
        // each adapter model its own text and log-probs (the mixed probe compares two genomes)
        const k = [...String(m)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 997, 7);
        return res.end(JSON.stringify({ choices: [{ text: on ? `Berries. Go. ${k}` : "Okay, the user", logprobs: { token_logprobs: on ? [-0.5 - k / 2000, -0.2] : [-0.1, -0.3] } }] }));
      }
      if (req.url?.startsWith("/agents")) {
        mixer.push(`${req.method} ${req.url}`);
        if (req.method === "POST") return res.end(JSON.stringify({ model: `agent-${JSON.parse(b).id}` }));
        return res.end(JSON.stringify({ deleted: true }));
      }
      const body = JSON.parse(b);
      bodies.push(body);
      if (!body.stream && !body.response_format) {
        // a free-text call (the adapter probe's json-false check)
        return res.end(JSON.stringify({ choices: [{ message: { content: freeTextJson ? '{"say": "I ate."}' : "I ate berries." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      }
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
    set: (x: number) => (step2Status = x), setNatural: (x: boolean) => (natural = x),
    serve: (m: typeof served) => (served = m), setAdapterChanges: (x: boolean) => (adapterChanges = x), setFreeTextJson: (x: boolean) => (freeTextJson = x), close: () => (s.closeAllConnections(), s.close()),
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

test("control arm with CONTROL_ADAPTER: the cut's probe uses the adapter even with no life open; resuming waits until the pods serve the pinned build again", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctladapter-"));
  const p = await fakeVllm();
  const sha = "ab".repeat(32);
  try {
    const fixed = { name: "concise", source: "concise/entry_a", bSha256: sha, scale: 2.2 };
    const { cfg, pop, llm, outages } = cutRun(dir, p.base, { studyArm: "control", controlAdapter: fixed, pods: { pods: [{ name: "default", llm: p.base, mixer: null }], explicit: false } });
    const { decisionCall } = await import("./agent/agent.ts");
    llm.cutHealth.sample = SAMPLE;
    for (let i = 0; i < 4; i++) {
      await assert.rejects(decisionCall(llm, SAMPLE, cfg, undefined, undefined, llm.cutHealth));
      llm.health.success();
    }
    pop.checkOutage();
    assert.equal(pop.outage?.kind, "cut");
    // the pod comes back fixed, but restarted with another build of the adapter
    p.set(200);
    p.serve([{ id: "base", root: "/root/qwen3-32b-fp8" }, { id: "concise", root: `/root/agents/served/entry_a_x3_${sha}`, parent: "base" }]);
    const n0 = p.bodies.length;
    pop.outage!.nextProbeAt = 0;
    await settle(pop, () => !!pop.outage?.servedRefused);
    assert.equal(p.bodies[n0].model, "concise", "the probe decision runs on the adapter, not on base, with no life open");
    assert.match(pop.outage!.servedRefused!, /built at scale 3, not the pinned CONTROL_ADAPTER_EXPECT_SCALE 2.2/);
    for (let i = 0; i < 10; i++) pop.checkOutage();
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(pop.outage, "stays paused");
    assert.ok(readdirSync(path.join(dir, "research", "monitor-outbox")).some((f) => /served-control-adapter-differs/.test(f)), "an alert says why");
    // the right build again; POST /api/resume checks again and the run resumes
    p.serve([{ id: "base", root: "/root/qwen3-32b-fp8" }, { id: "concise", root: `/root/agents/served/entry_a_x2.2_${sha}`, parent: "base" }]);
    pop.setOwnerPause(false);
    await settle(pop, () => pop.outage == null);
    assert.equal(pop.outage, null);
    assert.deepEqual(outages().map((r) => r.event), ["paused", "probe", "served-refused", "served-recheck", "probe-rearmed", "served-ok", "resumed"]);
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a provider outage in the control arm: the recovery probe calls the adapter, and the run resumes only once the pinned build is served", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctloutage-"));
  const p = await fakeVllm();
  const sha = "ab".repeat(32);
  try {
    const fixed = { name: "concise", source: "concise/entry_a", bSha256: sha, scale: 2.2 };
    const { pop, llm, outages } = cutRun(dir, p.base, { studyArm: "control", controlAdapter: fixed, llmThinkCut: "hard", pods: { pods: [{ name: "default", llm: p.base, mixer: null }], explicit: false } });
    pop.outage = { since: Date.now() - 1000, pausedAt: Date.now(), reason: "test outage" };
    llm.health.failure(new Error("provider down"));
    (llm.health as any).retryAt = 0; // the backoff has passed: the next check probes
    const n0 = p.bodies.length;
    for (let i = 0; i < 50 && p.bodies.length === n0; i++) {
      pop.checkOutage();
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(p.bodies[n0]?.model, "concise", "the outage probe asks the adapter");
    assert.ok(llm.health.status().ok);
    await settle(pop, () => !!pop.outage?.servedRefused);
    assert.match(pop.outage!.servedRefused!, /does not list concise/);
    p.serve([{ id: "base", root: "/root/qwen3-32b-fp8" }, { id: "concise", root: `/root/agents/served/entry_a_x2.2_${sha}`, parent: "base" }]);
    pop.setOwnerPause(false);
    await settle(pop, () => pop.outage == null);
    assert.equal(pop.outage, null);
    assert.deepEqual(outages().map((r) => r.event), ["probe", "served-refused", "served-recheck", "served-ok", "resumed"]);
    assert.deepEqual([outages()[0].kind, outages()[0].ok], ["provider", true], "the provider probe is recorded");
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

test("launch-checks.sh: with LLM_THINK_CUT=sentence refuses when the cut's second step fails against the pod, passes when both steps work; in the control arm refuses unless the pods serve CONTROL_ADAPTER as configured", async () => {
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
    writeFileSync(path.join(repo, "server", "sources.env"), "ONELIFE_COMMIT=1111111111111111111111111111111111111111\nMINORGEMS_COMMIT=2222222222222222222222222222222222222222\nDATA_COMMIT=3333333333333333333333333333333333333333\n");
    const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo });
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "x");
    const srv = path.join(dir, "build", "OneLife", "server");
    mkdirSync(srv, { recursive: true });
    writeFileSync(path.join(srv, "OneLifeServer"), "#!/bin/sh\n", { mode: 0o755 });
    const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
    writeFileSync(path.join(srv, "mtsPatches.txt"), `${sha("A\n")}  a.patch\nsource minorGems 2222222222222222222222222222222222222222\nsource OneLife 1111111111111111111111111111111111111111\nsource OneLifeData7 3333333333333333333333333333333333333333\ndigest x\nbinary ${sha("#!/bin/sh\n")}\n`);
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
    // the mixed arm: without a pinned identity it is refused; with one, the mixed probe checks the pod's mixer (identity
    // and behaviour through the real path), then the cut probe registers a probe agent, runs both steps on its adapter,
    // and releases it
    const fm = await startFakeMixer({ scalingText: SPEC_TEXT, pin: FAKE_PIN });
    try {
      const mixedPods = JSON.stringify([{ name: "x", llm: `${p.base}/v1`, mixer: fm.url }]);
      const unpinned = await run("sentence", { CUT_ARM: "mixed", CUT_MIXER_SET: "raw", CUT_PODS: mixedPods });
      assert.equal(unpinned.code, 1, unpinned.err);
      assert.match(unpinned.err, /STUDY_ARM=mixed without a pinned adapter identity/);
      const n0 = p.bodies.length;
      const mixed = await run("sentence", { CUT_ARM: "mixed", CUT_MIXER_SET: "raw", CUT_PODS: mixedPods, ...PIN_ENV });
      assert.equal(mixed.code, 0, mixed.err);
      assert.match(mixed.err, /\[mixed-probe\] x: found base adapters \{\}/, "what the pod reports is printed");
      assert.match(mixed.err, /\[mixed-probe\] MIXED PROBE OK/);
      const adapterCalls = p.bodies.slice(n0).filter((b) => /^agent-cut-probe-/.test(b.model));
      assert.ok(adapterCalls.some((b) => b.stream) && adapterCalls.some((b) => b.continue_final_message), "both steps on the adapter model");
      assert.ok(fm.calls.some((c) => c.method === "POST" && /^cut-probe-/.test(c.body?.id)) && fm.calls.some((c) => c.method === "DELETE" && /cut-probe-/.test(c.path)), "registered and released");
      fm.setHealth({ identity: { worker: { ok: false, state: "VLLM_LORA_ENABLE_DUAL_STREAM is on in the worker", dual_stream: true, verified: {} } } });
      const dual = await run("hard", { CUT_ARM: "mixed", CUT_MIXER_SET: "raw", CUT_PODS: mixedPods, ...PIN_ENV });
      assert.equal(dual.code, 1, dual.err);
      assert.match(dual.err, /DUAL_STREAM is on/);
      assert.match(dual.err, /refusing to start the mixed arm/);
      fm.setHealth({});
    } finally {
      await fm.close();
    }
    const noMixer = await run("sentence", { CUT_ARM: "mixed", ...PIN_ENV });
    assert.equal(noMixer.code, 1);
    assert.match(noMixer.err, /no pod in LLM_PODS has a mixer/);
    // the control arm's fixed adapter: refused unless the pods serve exactly the pinned build, a local manifest agrees
    // (status final, or candidate when allowed), it changes the output and its year lines are text
    const bSha = "ab".repeat(32);
    const manifest = path.join(dir, "manifest.json");
    const writeManifest = (e: Record<string, unknown>) => writeFileSync(manifest, JSON.stringify({ adapters: { "concise/entry_a": { B_sha256: bSha, calibration_multiplier: 2.2, status: "candidate", ...e } } }));
    writeManifest({});
    const ctl = { CUT_ARM: "control", ADAPTER_NAME: "concise", ADAPTER_SOURCE: "concise/entry_a", ADAPTER_EXPECT_B_SHA256: bSha, ADAPTER_EXPECT_SCALE: "2.2", ADAPTER_MANIFEST: path.join(dir, "none.json") };
    const notServed = await run("hard", ctl);
    assert.equal(notServed.code, 1, notServed.err);
    assert.match(notServed.err, /does not list concise/);
    assert.match(notServed.err, /refusing to start the control/);
    assert.match(notServed.err, /no manifest at .*none.json: the pins alone decide/, "said, not skipped silently");
    const baseModel = { id: "base", root: "/root/qwen3-32b-fp8" };
    p.serve([baseModel, { id: "concise", root: `/root/agents/served/entry_b_x2.2_${bSha}`, parent: "base" }]);
    assert.match((await run("hard", ctl)).err, /not from a directory bake_adapter.py wrote for CONTROL_ADAPTER_SOURCE concise\/entry_a/, "another manifest entry");
    p.serve([baseModel, { id: "concise", root: `/root/agents/served/entry_a_x1.5_${bSha}`, parent: "base" }]);
    assert.match((await run("hard", ctl)).err, /built at scale 1.5, not the pinned CONTROL_ADAPTER_EXPECT_SCALE 2.2/, "the pins decide without a manifest");
    p.serve([baseModel, { id: "concise", root: `/root/agents/served/entry_a_x2.2_${bSha}`, parent: "base" }]);
    const candidate = await run("hard", { ...ctl, ADAPTER_MANIFEST: manifest });
    assert.equal(candidate.code, 1, candidate.err);
    assert.match(candidate.err, /status "candidate" in the manifest: only "final" is served/);
    writeManifest({ calibration_multiplier: 3 });
    assert.match((await run("hard", { ...ctl, ADAPTER_MANIFEST: manifest, ADAPTER_ALLOW_CANDIDATE: "1" })).err, /calibration_multiplier 3, not the pinned CONTROL_ADAPTER_EXPECT_SCALE 2.2/);
    writeManifest({});
    p.setAdapterChanges(false);
    const alias = await run("hard", ctl);
    assert.equal(alias.code, 1, alias.err);
    assert.match(alias.err, /behaves like the base model/);
    p.setAdapterChanges(true);
    p.setFreeTextJson(true);
    const jsonText = await run("hard", ctl);
    assert.equal(jsonText.code, 1, jsonText.err);
    assert.match(jsonText.err, /a year-line reply begins with "\{".*\(5 of 5\)/);
    p.setFreeTextJson(false);
    const okHard = await run("hard", { ...ctl, ADAPTER_MANIFEST: manifest, ADAPTER_ALLOW_CANDIDATE: "1" });
    assert.equal(okHard.code, 0, okHard.err);
    assert.match(okHard.err, /status "candidate"/, "the status is printed");
    assert.match(okHard.err, /ADAPTER PROBE OK: concise \(concise\/entry_a, B abababababab\.\.\., scale 2.2\)/);
    const yearLines = p.bodies.filter((b) => b.messages?.[0]?.content?.startsWith("You write one line of a player's life record"));
    assert.ok(yearLines.length >= 5 && yearLines.every((b) => b.model === "concise" && b.temperature === 0.8 && !b.response_format), "5 year-line calls on the adapter at 0.8, no JSON constraint");
    // resuming a run that was started with another adapter is refused
    const logDir = path.join(dir, "logs");
    mkdirSync(path.join(logDir, "research"), { recursive: true });
    mkdirSync(path.join(logDir, "study-control-r1-a-1"), { recursive: true });
    writeFileSync(path.join(logDir, "research", "current-run.json"), JSON.stringify({ runId: "study-control-r1-a", halted: false }));
    writeFileSync(path.join(logDir, "study-control-r1-a-1", "settings.json"), JSON.stringify({ effective: { config: { controlAdapter: { name: "concise", source: "concise/entry_a", bSha256: "cd".repeat(32), scale: 2.2 } } } }));
    const resumed = await run("hard", { ...ctl, ADAPTER_LOG_DIR: logDir });
    assert.equal(resumed.code, 1, resumed.err);
    assert.match(resumed.err, /run study-control-r1-a .* was started with control adapter/);
    assert.equal((await run("hard", { ...ctl, ADAPTER_LOG_DIR: logDir, ADAPTER_NEW_RUN: "1" })).code, 0, "a new run compares nothing");
    // with the sentence cut, the cut probe's decisions run on the adapter's name
    const n1 = p.bodies.length;
    const okCut = await run("sentence", ctl);
    assert.equal(okCut.code, 0, okCut.err);
    const chats = p.bodies.slice(n1).filter((b) => b.messages);
    assert.ok(chats.length && chats.every((b) => b.model === "concise"), "every probe decision on the control adapter");
    // no adapter configured: the control runs plain base; the pods aren't probed for an adapter and the output says so
    const plain = await run("hard", { CUT_ARM: "control" });
    assert.equal(plain.code, 0, plain.err);
    assert.match(plain.err, /\[adapter-probe\] ADAPTER PROBE skipped: no CONTROL_ADAPTER configured/);
    // ... but a run started with an adapter is not resumed without it
    const lost = await run("hard", { CUT_ARM: "control", ADAPTER_LOG_DIR: logDir });
    assert.equal(lost.code, 1, lost.err);
    assert.match(lost.err, /CONTROL_ADAPTER is unset, but the run being resumed was started with one/);
    writeFileSync(path.join(logDir, "study-control-r1-a-1", "settings.json"), JSON.stringify({ effective: { config: { controlAdapter: null } } }));
    assert.equal((await run("hard", { CUT_ARM: "control", ADAPTER_LOG_DIR: logDir })).code, 0, "a run started without one resumes");
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ordinary replies unreadable or cut off (LLM_REPLY_ALARM_*): the run pauses with kind replies, an alert, and resumes when a probe decision reads", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "replyalarm-"));
  const p = await fakeVllm();
  try {
    const { pop, flags, llm, outages } = cutRun(dir, p.base, {
      llmThinkCut: "hard", llmOrdinaryThinking: "off", llmReplyMaxTokens: 400, llmReplyAlarmWindowMs: 60_000, llmReplyAlarmMinCalls: 4, llmReplyAlarmFailShare: 0.5,
    } as Partial<Config>);
    for (let i = 0; i < 4; i++) llm.replyHealth.record("single", i === 0, "your reply had no JSON object");
    llm.replyHealth.sample = SAMPLE;
    pop.checkOutage();
    assert.equal(pop.outage?.kind, "replies");
    assert.match(pop.outage!.reason, /ordinary replies failing: ordinary replies were unreadable or cut off 3 of 4 times/);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(readdirSync(path.join(dir, "research", "monitor-outbox")).some((f) => /ordinary-replies-are-failing/.test(f)), "an alert in the monitor outbox");
    assert.equal((pop.state() as any).stats.replies.recentFailures, 3);
    // a probe decision (thinking off: one plain request) reads as an action: resumed
    p.set(200);
    pop.outage!.nextProbeAt = 0;
    await settle(pop, () => pop.outage == null);
    assert.equal(pop.outage, null);
    assert.deepEqual(flags, []);
    const o = outages();
    assert.deepEqual(o.map((r) => [r.event, r.kind]), [["paused", "replies"], ["probe", "replies"], ["resumed", "replies"]]);
    const probe = p.bodies.at(-1);
    assert.deepEqual(probe.chat_template_kwargs, { enable_thinking: false });
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
