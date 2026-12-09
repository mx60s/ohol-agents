// The game server's gameplay randomness boots (seed, epoch, game time) are copied into the run dir (gameplayrandom.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GameplayRandomRecorder, parseRandomLog, RANDOM_LOG_FILE, RANDOM_RECORD_FILE } from "./gameplayrandom.ts";

test("gameplay randomness: each server boot's seed, epoch and game time is appended to the run dir once", () => {
  const world = mkdtempSync(path.join(tmpdir(), "randlog-world-"));
  const run = mkdtempSync(path.join(tmpdir(), "randlog-run-"));
  try {
    const written: unknown[] = [];
    const write = (file: string, rec: unknown) => {
      written.push(rec);
      appendFileSync(path.join(run, file), JSON.stringify(rec) + "\n");
    };
    const rec = new GameplayRandomRecorder(world, run, write);
    assert.equal(rec.sync(), 0, "no log yet (a server without the patch, or turn clock off)");
    writeFileSync(path.join(world, RANDOM_LOG_FILE), "MTSGAMESEEDLOG 1 818632245 2460700523 0 1796688000.000000 1796791077\n");
    assert.equal(rec.sync(1), 1);
    assert.equal(rec.sync(2), 0);
    appendFileSync(path.join(world, RANDOM_LOG_FILE), "garbage\nMTSGAMESEEDLOG 1 818632245 2460700523 1 1796688007.733000 1796791109\n");
    assert.equal(rec.sync(3), 1);
    const lines = readFileSync(path.join(run, RANDOM_RECORD_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.epoch, l.gameTime]), [[0, 1796688000], [1, 1796688007.733]]);
    assert.deepEqual(lines[1], { t: 3, seed: [818632245, 2460700523], epoch: 1, gameTime: 1796688007.733, bootAt: 1796791109000 });
    // an agents-service restart into the same run dir copies nothing twice; a new run dir gets the whole history
    assert.equal(new GameplayRandomRecorder(world, run, write).sync(4), 0);
    const run2 = path.join(run, "next");
    mkdirSync(run2);
    const into2: unknown[] = [];
    assert.equal(new GameplayRandomRecorder(world, run2, (_f, r) => void into2.push(r)).sync(5), 2);
    assert.equal(parseRandomLog("MTSGAMESEEDLOG 1 1 2 3 4\n").length, 0, "a short line is skipped");
  } finally {
    rmSync(world, { recursive: true, force: true });
    rmSync(run, { recursive: true, force: true });
  }
});
