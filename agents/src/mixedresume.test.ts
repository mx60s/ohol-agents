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
    assert.deepEqual(r.interventions().map((x) => x.kind), ["pause", "resume-refused", "resume-recheck", "resume-served-ok", "resume"]);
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
