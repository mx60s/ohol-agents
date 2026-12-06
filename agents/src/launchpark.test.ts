// deploy/study/launch-park.sh: a configuration refusal is retried (exit 1) until the same one comes LAUNCH_PARK_AFTER
// times in a row, then it parks (exit 0: Fly's on-failure restart policy leaves the machine stopped). A refusal that may
// pass by itself (a probe that could not reach a pod, found it not ready or timed out: its verdict tagged "[transient]")
// is never parked: exit 2 with a capped, doubling wait to check again in place. A probe that reached the pod and got the
// wrong answer ("[config]": an identity or hash mismatch) parks like any configuration refusal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../deploy/study/launch-park.sh");

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "park-"));
  const refusal = path.join(dir, "refusal.txt"), state = path.join(dir, "research", "launch-refusals.txt");
  const env = { PATH: process.env.PATH ?? "", LAUNCH_RETRY_S: "0" };
  const run = (...args: string[]) => spawnSync("bash", [script, ...args], { env, encoding: "utf8" });
  return { dir, refusal, state, env, run };
}

test("launch-park.sh: a configuration refusal: two retries, then the same one parks; another reason starts over; --clear forgets", () => {
  const { dir, refusal, state, env, run } = setup();
  try {
    // the hashed reason is the verdict line alone: output above it may differ every time
    writeFileSync(refusal, "checking... took 812 ms\nuncommitted changes in /repo: commit them; a study world runs only a recorded commit\n");
    assert.equal(run(refusal, state).status, 1);
    writeFileSync(refusal, "checking... took 1377 ms\nuncommitted changes in /repo: commit them; a study world runs only a recorded commit\n");
    assert.equal(run(refusal, state).status, 1);
    assert.match(readFileSync(state, "utf8"), /^config [0-9a-f]{64} 2\n$/);
    const third = run(refusal, state);
    assert.equal(third.status, 0, "parked");
    assert.match(third.stderr, /parking/);
    assert.equal(existsSync(state), false, "parking clears the count for the next manual start");
    assert.equal(run(refusal, state).status, 1);
    writeFileSync(refusal, "a hot-update override exists at /data/app/current: start.sh would run it instead of /repo; remove it first\n");
    assert.equal(run(refusal, state).status, 1);
    assert.match(readFileSync(state, "utf8"), / 1\n$/);
    assert.equal(run("--clear", state).status, 0);
    assert.equal(existsSync(state), false);
    // on Fly each retry waits first (here 1 s x the count)
    const t0 = Date.now();
    const r = spawnSync("bash", [script, refusal, state], { env: { ...env, LAUNCH_RETRY_S: "1", FLY_MACHINE_ID: "test" }, encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.ok(Date.now() - t0 >= 900, "backed off before the restart");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launch-park.sh: a probe that could not reach a pod is never parked: exit 2, checked again after 30 s doubling to 10 min", () => {
  const { dir, refusal, state, run } = setup();
  try {
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      // latencies and model text in the probe output differ every time; the verdict names the probe
      writeFileSync(refusal, `mode-probe: pod1 HTTP 0 (connect ECONNREFUSED) after ${1000 + i} ms\nthe agents' model calls don't work as configured against the pods (mode-probe above): refusing to start [transient]\n`);
      const r = run(refusal, state);
      assert.equal(r.status, 2, r.stderr);
      waits.push(Number(r.stdout.match(/^retry (\d+)$/m)![1]));
    }
    assert.deepEqual(waits, [30, 60, 120, 240, 480, 600, 600, 600]);
    for (const v of ["the pods don't serve the mixed arm's pinned adapter identity, or adapters don't reach the model (mixed-probe above): refusing to start the mixed arm [transient]", "the backup repo can't be used (backup-check above): refusing to start [transient]"]) {
      writeFileSync(refusal, `${v}\n`);
      assert.equal(run(refusal, state).status, 2);
    }
    // a configuration refusal after transient ones starts its own count
    writeFileSync(refusal, "server/sources.env does not pin every game server source by a 40-hex commit (FILL AT STAGING?): refusing to start\n");
    assert.equal(run(refusal, state).status, 1);
    assert.match(readFileSync(state, "utf8"), /^config [0-9a-f]{64} 1\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launch-park.sh: a probe that reached the pod and got the wrong answer (identity, hash) is configuration: parked after three", () => {
  const { dir, refusal, state, run } = setup();
  try {
    for (const v of [
      "the pods don't serve the mixed arm's pinned adapter identity, or adapters don't reach the model (mixed-probe above): refusing to start the mixed arm [config]",
      "CONTROL_ADAPTER=concise (concise/x), but the pods don't serve it as pinned (adapter-probe above): refusing to start the control [config]",
      // an untagged probe verdict (an older launch-checks.sh) is configuration too: never retried forever
      "the agents' model calls don't work as configured against the pods (mode-probe above): refusing to start",
    ]) {
      writeFileSync(refusal, `[mixed-probe] FAIL pod1: B sha256 of O_high is 1a2b..., not the pinned 9f8e...\n${v}\n`);
      assert.equal(run(refusal, state).status, 1, v);
      assert.equal(run(refusal, state).status, 1, v);
      assert.equal(run(refusal, state).status, 0, `parked: ${v}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
