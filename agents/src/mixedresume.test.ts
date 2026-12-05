// The mixed arm with a pinned identity: a paused run (provider outage, or the owner's pause) resumes only once every
// pod's mixer reports the pinned identity again, and only after open lives' registrations were checked (reverify);
// otherwise it stays paused with an alert, and POST /api/resume checks again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config, type Config } from "./config.ts";
import { EventLog } from "./events.ts";
import { Population, pauseFlagPath } from "./population.ts";
import type { GameData } from "./game/gameData.ts";
import { startFakeMixer } from "./tools/fake-mixer.ts";
import { FAKE_PIN, PIN, SPEC_TEXT } from "./agent/mixed-fixture.ts";

async function mixedRun(dir: string) {
  const mixer = await startFakeMixer({ scalingText: SPEC_TEXT, pin: FAKE_PIN });
  const cfg: Config = {
    ...config, logDir: dir, runId: "m", llmBaseUrl: "http://127.0.0.1:9/v1", llmApiKey: "k", llmModel: "base", narratorIntervalMs: 0, llmOutagePauseMs: 60_000, continuous: true,
    llmThinkCut: "hard", studyArm: "mixed", mixedIdentity: PIN, mixerSet: "raw", pods: { pods: [{ name: "p1", llm: "http://127.0.0.1:9/v1", mixer: mixer.url }], explicit: true },
  };
  const log = new EventLog(dir, "m");
  const pop = new Population(cfg, {} as GameData, log, {});
  pop.started = true;
  const reverified: number[] = [];
  (pop as any).router = { reverify: async () => (reverified.push(Date.now()), { checked: 2, reregistered: ["m:1"], problems: [] }), registeredRoute: () => null, stop() {} };
  const lines = (f: string) => (existsSync(path.join(log.dir, f)) ? readFileSync(path.join(log.dir, f), "utf8") : "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const interventions = () => (existsSync(path.join(dir, "research", "interventions.jsonl")) ? readFileSync(path.join(dir, "research", "interventions.jsonl"), "utf8") : "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { mixer, pop, llm: (pop as any).llm, reverified, outages: () => lines("outages.jsonl"), interventions };
}

const until = async (pop: any, cond: () => boolean, tick: () => void) => {
  for (let i = 0; i < 200 && !cond(); i++) {
    tick();
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("mixed arm, provider outage: resuming waits until the pod reports the pinned identity, then registrations are re-checked", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedresume-"));
  const r = await mixedRun(dir);
  try {
    r.pop.outage = { since: Date.now() - 1000, pausedAt: Date.now(), reason: "test outage" };
    r.llm.health.success();
    // the pod came back with a concision adapter configured
    r.mixer.setHealth({ base_adapters: { concise: 1 }, identity: { base_adapters: { concise: 1 } } });
    await until(r.pop, () => !!r.pop.outage?.servedRefused, () => r.pop.checkOutage());
    assert.match(r.pop.outage!.servedRefused!, /p1: base adapters must be none/);
    for (let i = 0; i < 5; i++) r.pop.checkOutage();
    assert.ok(r.pop.outage, "stays paused");
    assert.equal(r.reverified.length, 0);
    assert.ok(readdirSync(path.join(dir, "research", "monitor-outbox")).some((f) => /served-mixed-adapters-differ/.test(f)), "an alert says why");
    const refused = r.outages().find((x) => x.event === "served-refused")!;
    assert.deepEqual(refused.mixedIdentity, JSON.parse(JSON.stringify(PIN)));
    // fixed on the pod; POST /api/resume checks again
    r.mixer.setHealth({});
    r.pop.setOwnerPause(false);
    await until(r.pop, () => r.pop.outage == null, () => r.pop.checkOutage());
    assert.equal(r.pop.outage, null);
    assert.equal(r.reverified.length, 1, "open lives' registrations checked before resuming");
    assert.deepEqual(r.outages().map((x) => x.event), ["served-refused", "served-recheck", "served-ok", "resumed"]);
  } finally {
    await r.mixer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mixed arm, the owner pause: lifting it resumes only once the pod reports the pinned identity; refused, it stays paused until POST /api/resume", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedowner-"));
  const r = await mixedRun(dir);
  try {
    const flag = pauseFlagPath(dir);
    mkdirSync(path.dirname(flag), { recursive: true });
    writeFileSync(flag, "fixing a pod\n");
    r.pop.checkOwnerPause();
    assert.ok(r.pop.ownerPause);
    // the pod was restarted with another scaling spec during the pause
    r.mixer.setHealth({ scaling: { version: "provisional-0", sha256: "0".repeat(64), text: "{}" } });
    rmSync(flag);
    await until(r.pop, () => !!r.pop.ownerPause?.servedRefused, () => r.pop.checkOwnerPause());
    assert.ok(r.pop.ownerPause, "still paused although the flag is gone");
    assert.match(r.pop.ownerPause!.servedRefused!, /scaling spec version "provisional-0"/);
    assert.ok(r.interventions().some((x) => x.kind === "resume-refused" && /provisional-0/.test(x.detail)));
    r.mixer.setHealth({});
    for (let i = 0; i < 5; i++) r.pop.checkOwnerPause();
    await new Promise((x) => setTimeout(x, 30));
    assert.ok(r.pop.ownerPause, "not re-checked on its own: POST /api/resume does that");
    r.pop.setOwnerPause(false);
    await until(r.pop, () => r.pop.ownerPause == null, () => r.pop.checkOwnerPause());
    assert.equal(r.pop.ownerPause, null);
    assert.equal(r.reverified.length, 1);
    assert.deepEqual(r.interventions().map((x) => x.kind).filter((k) => k !== "alert"), ["pause", "resume-refused", "resume-recheck", "resume-served-ok", "resume"]);
    assert.ok(r.interventions().some((x) => x.kind === "alert" && x.flag === "run" && x.via === "file"), "the refusal went out through the owner's alert path");
  } finally {
    await r.mixer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the control arm without CONTROL_ADAPTER and a mixed arm without a pin resume an owner pause at once (nothing to check)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedowner0-"));
  const log = new EventLog(dir, "x");
  const pop = new Population({ ...config, logDir: dir, runId: "x", narratorIntervalMs: 0, studyArm: "mixed", mixedIdentity: null }, {} as GameData, log, {});
  pop.started = true;
  try {
    pop.setOwnerPause(true, "x");
    assert.ok(pop.ownerPause);
    pop.setOwnerPause(false);
    assert.equal(pop.ownerPause, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function mixedRunWith(dir: string, over: Partial<Config>) {
  const r = await mixedRun(dir);
  Object.assign((r.pop as any).cfg, over);
  return r;
}

test("resume with pods only not ready: re-checked on a timer and resumed on its own; past MIXED_RESUME_WAIT_S refused with an alert", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedsoft-"));
  const r = await mixedRunWith(dir, { mixedRecheckMs: 20, mixedResumeWaitMs: 60_000 });
  try {
    r.pop.outage = { since: Date.now() - 1000, pausedAt: Date.now(), reason: "test outage" };
    r.llm.health.success();
    r.mixer.setHealth({ canary: { ok: false, state: "pending" }, ok: false });
    await until(r.pop, () => r.outages().some((x) => x.event === "served-wait"), () => r.pop.checkOutage());
    assert.ok(r.pop.outage && !r.pop.outage.servedRefused, "not refused: only not ready");
    r.mixer.setHealth({});
    await until(r.pop, () => r.pop.outage == null, () => r.pop.checkOutage());
    assert.equal(r.pop.outage, null, "resumed without a manual POST /api/resume");
    // not ready for longer than the wait: refused, alerted
    Object.assign((r.pop as any).cfg, { mixedResumeWaitMs: 30 });
    r.pop.outage = { since: Date.now() - 1000, pausedAt: Date.now(), reason: "test outage 2" };
    r.mixer.setHealth({ vllm: "down" });
    await until(r.pop, () => !!r.pop.outage?.servedRefused, () => r.pop.checkOutage());
    assert.match(r.pop.outage!.servedRefused!, /vLLM is down.*still not ready after/);
    await new Promise((x) => setTimeout(x, 30));
    assert.ok(r.interventions().some((x) => x.kind === "alert" && /served mixed adapters differ/.test(x.detail)));
  } finally {
    await r.mixer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the serving watch: pods not ok past the grace pause the world (kind serving, lives flagged, alert), a mismatch at once; resumed when the pods are back", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedwatch-"));
  const flags: [number, number][] = [];
  const r = await mixedRunWith(dir, { mixedHealthPollMs: 5_000, mixedHealthGraceMs: 40, mixedRecheckMs: 20, mixedResumeWaitMs: 60_000 });
  (r.pop as any).extras.onOutage = (a: number, b: number) => void flags.push([a, b]);
  try {
    r.pop.checkServing();
    await new Promise((x) => setTimeout(x, 30));
    assert.equal(r.pop.outage, null, "all ok: nothing happens");
    // vLLM restarted and the dense plugin did not attach: the worker status is gone, the canary fails
    r.mixer.setHealth({ canary: { ok: false, state: "adapter has no effect (weights not reaching the model?)" }, ok: false, identity: { worker: { ok: false, state: "no worker status: the worker plugin has not attached the dense path" } } });
    (r.pop as any).servingWatch.nextAt = 0;
    r.pop.checkServing();
    await new Promise((x) => setTimeout(x, 20));
    assert.equal(r.pop.outage, null, "within the grace");
    await until(r.pop, () => r.pop.outage?.kind === "serving", () => r.pop.checkServing());
    assert.match(r.pop.outage!.reason, /canary is not passing/);
    assert.equal(flags.length, 1, "lives alive while the pods were not ok are flagged");
    await new Promise((x) => setTimeout(x, 30));
    assert.ok(r.interventions().some((x) => x.kind === "alert" && /pods don't serve the pinned adapters/.test(x.detail)));
    r.mixer.setHealth({});
    await until(r.pop, () => r.pop.outage == null, () => r.pop.checkOutage());
    assert.equal(r.pop.outage, null, "resumed by itself once the pods are ok");
    assert.ok(r.outages().some((x) => x.event === "resumed" && x.kind === "serving"));
    // a mismatch (base adapter configured): paused at the first poll, and stays paused until fixed and POST /api/resume
    r.mixer.setHealth({ base_adapters: { concise: 1 }, identity: { base_adapters: { concise: 1 } } });
    (r.pop as any).servingWatch.nextAt = 0;
    await until(r.pop, () => r.pop.outage?.kind === "serving", () => r.pop.checkServing());
    await until(r.pop, () => !!r.pop.outage?.servedRefused, () => r.pop.checkOutage());
    assert.match(r.pop.outage!.servedRefused!, /base adapters must be none/);
    r.mixer.setHealth({});
    for (let i = 0; i < 5; i++) r.pop.checkOutage();
    assert.ok(r.pop.outage, "a mismatch waits for the owner");
    r.pop.setOwnerPause(false);
    await until(r.pop, () => r.pop.outage == null, () => r.pop.checkOutage());
    assert.equal(r.pop.outage, null);
  } finally {
    await r.mixer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pod-level mismatch found at a registration pauses the world once (nobody flagged), not one permanent failure per life", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedpod-"));
  const r = await mixedRun(dir);
  try {
    r.pop.pauseServing("p1: the mixer applies other weights", Date.now(), false);
    r.pop.pauseServing("p1: again", Date.now(), false);
    assert.equal(r.outages().filter((x) => x.event === "paused" && x.kind === "serving").length, 1);
    assert.equal(r.outages()[0].flagged, false);
  } finally {
    await r.mixer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serving.json records each mixed pod's switches, serve iteration and isolation audit", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedserving-"));
  const mixer = await startFakeMixer({ scalingText: SPEC_TEXT, pin: FAKE_PIN });
  try {
    const { writeServing } = await import("./agent/replaylog.ts");
    const cfg = { ...config, llmReasoningStyle: "openrouter", llmBaseUrl: "https://openrouter.ai/api/v1", studyArm: "mixed", mixedIdentity: PIN, pods: { pods: [{ name: "p1", llm: "http://x/v1", mixer: mixer.url }], explicit: true } } as Config;
    await writeServing(dir, cfg, {});
    const rec = JSON.parse(readFileSync(path.join(dir, "serving.json"), "utf8"));
    assert.deepEqual(rec.mixedIdentity, JSON.parse(JSON.stringify(PIN)));
    assert.equal(rec.mixedPods[0].name, "p1");
    assert.deepEqual(rec.mixedPods[0].flags, { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false });
    assert.equal(rec.mixedPods[0].serveIter, "1");
    assert.equal(rec.mixedPods[0].audit.ok, true);
  } finally {
    await mixer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the serving watch doesn't flap: /health unreachable alone never pauses; vLLM down pauses after 3 failed checks without flagging lives; the grace doubles after a pause; invalid requests pause at once", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixedflap-"));
  const flags: [number, number][] = [];
  const r = await mixedRunWith(dir, { mixedHealthPollMs: 5_000, mixedHealthGraceMs: 0, mixedHealthGraceMaxMs: 60_000, mixedRecheckMs: 5, mixedResumeWaitMs: 60_000, mixedHealthFails: 3 });
  (r.pop as any).extras.onOutage = (a: number, b: number) => void flags.push([a, b]);
  const pods = (r.pop as any).cfg.pods;
  try {
    // unreachable only (a proxy blip): many failed checks, no pause
    (r.pop as any).cfg.pods = { pods: [{ name: "p1", llm: "http://x/v1", mixer: "http://127.0.0.1:9" }], explicit: true };
    for (let i = 0; i < 6; i++) {
      (r.pop as any).servingWatch.nextAt = 0;
      r.pop.checkServing();
      await until(r.pop, () => !(r.pop as any).servingWatch.polling, () => {});
    }
    assert.equal(r.pop.outage, null, "only unreachable: never paused");
    assert.ok((r.pop as any).servingWatch.fails >= 6);
    // vLLM down (a real not-ok, but nobody could have played wrongly): paused on the third failed check, nobody flagged
    (r.pop as any).cfg.pods = pods;
    (r.pop as any).servingWatch.fails = 0;
    r.mixer.setHealth({ vllm: "down" });
    await until(r.pop, () => r.pop.outage?.kind === "serving", () => r.pop.checkServing());
    const o1 = r.pop.outage as any;
    assert.equal(o1?.kind, "serving");
    assert.equal(o1?.flagged, false);
    assert.equal(flags.length, 0, "vLLM down: no life flagged");
    assert.equal(r.pop.servingGraceMs(), 0, "base grace 0 doubled is still 0");
    Object.assign((r.pop as any).cfg, { mixedHealthGraceMs: 1000 });
    assert.equal(r.pop.servingGraceMs(), 2000, "one serving pause in the last 2 hours: the grace doubles");
    r.mixer.setHealth({});
    await until(r.pop, () => r.pop.outage == null, () => r.pop.checkOutage());
    assert.equal(r.pop.outage, null);
    // a request that ran without its adapter: a hard problem, paused at the next check, lives flagged
    r.mixer.setHealth({ identity: { worker: { ok: false, alive: true, state: "1 request(s) reached the worker with invalid weights", invalid_requests: 1, last_invalid: { error: "bad" }, verified: { a0_sha256: "a".repeat(64), b_sha256: {} }, flags: { test_knobs: false, debug_dump: false, dual_stream: false, also_stock: false, batch_invariant: false }, serve_iter: "1" } } });
    (r.pop as any).servingWatch.nextAt = 0;
    await until(r.pop, () => r.pop.outage?.kind === "serving", () => r.pop.checkServing());
    const o2 = r.pop.outage as any;
    assert.match(o2.reason, /ran WITHOUT their adapter/);
    assert.equal(o2.flagged, true);
  } finally {
    await r.mixer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
