// Owner pause (distress monitor, docs/monitor.md): while LOG_DIR/research/pause.flag
// exists the run is paused like an LLM outage (logins held, not "playing", so the
// turn clock holds), with the pause and resume in the interventions log; lives stay
// valid. No game, no model calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config, type Config } from "./config.ts";
import { EventLog } from "./events.ts";
import { Population, pauseFlagPath } from "./population.ts";
import type { GameData } from "./game/gameData.ts";

test("pause.flag pauses the run (logins held, turn clock held) and removing it resumes; both are logged", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ownerpause-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "p", llmBaseUrl: "http://127.0.0.1:9", llmApiKey: "k", llmModel: "m", narratorIntervalMs: 0, continuous: true };
    const log = new EventLog(dir, "p");
    const pop = new Population(cfg, {} as GameData, log, {});
    pop.started = true; // as if start() ran; no agents here
    assert.equal(pop.playing, true);
    pop.checkOwnerPause();
    assert.equal(pop.ownerPause, null, "no flag, no pause");

    const flag = pauseFlagPath(dir);
    mkdirSync(path.dirname(flag), { recursive: true });
    writeFileSync(flag, "monitor alert: repetition, a01\n");
    pop.checkOwnerPause();
    assert.ok(pop.ownerPause);
    assert.equal(pop.playing, false, "not playing: the turn clock holds");
    assert.equal(pop.state().run.status, "paused");
    assert.equal(pop.state().run.pauseKind, "owner");
    assert.match(pop.state().run.pauseReason!, /monitor alert: repetition, a01/);
    assert.equal(pop.state().run.resumesAt, null);
    // the login gate is held (LoginScheduler deps.paused)
    assert.equal((pop.logins as unknown as { deps: { paused(): boolean } }).deps.paused(), true);
    assert.ok(log.recent.some((e) => e.kind === "system" && /^paused by the owner: monitor alert/.test(e.text)));
    pop.checkOwnerPause();
    assert.equal(log.recent.filter((e) => /^paused by the owner/.test(e.text)).length, 1, "announced once");

    rmSync(flag);
    pop.checkOwnerPause();
    assert.equal(pop.ownerPause, null);
    assert.equal(pop.playing, true);
    assert.equal((pop.logins as unknown as { deps: { paused(): boolean } }).deps.paused(), false);
    assert.ok(log.recent.some((e) => /^resumed: owner pause lifted/.test(e.text)));

    // the API path writes and removes the same file
    assert.equal(pop.setOwnerPause(true, "from the API"), "paused");
    assert.ok(existsSync(flag));
    assert.equal(pop.setOwnerPause(false), "running");
    assert.ok(!existsSync(flag));

    const iv = readFileSync(path.join(dir, "research", "interventions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(iv.map((x) => x.kind), ["pause", "resume", "pause", "resume"]);
    assert.equal(iv[0].by, "owner");
    assert.equal(iv[0].runId, "p");
    assert.equal(iv[2].reason, "from the API");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a halted run ignores the flag", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ownerpause-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "p", llmBaseUrl: "http://127.0.0.1:9", llmApiKey: "k", llmModel: "m", narratorIntervalMs: 0 };
    const pop = new Population(cfg, {} as GameData, new EventLog(dir, "p"), {});
    pop.started = true;
    pop.halt("test");
    mkdirSync(path.join(dir, "research"), { recursive: true });
    writeFileSync(pauseFlagPath(dir), "x");
    pop.checkOwnerPause();
    assert.equal(pop.ownerPause, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
