// deploy/study/launch-park.sh: a refused study start is retried (exit 1) until the same refusal comes LAUNCH_PARK_AFTER
// times in a row; then it parks (exit 0: Fly's on-failure restart policy leaves the machine stopped).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../deploy/study/launch-park.sh");

test("launch-park.sh: two retries, then the same refusal parks; another reason starts the count again; --clear forgets", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "park-"));
  try {
    const refusal = path.join(dir, "refusal.txt"), state = path.join(dir, "research", "launch-refusals.txt");
    const env = { PATH: process.env.PATH ?? "", LAUNCH_RETRY_S: "0" };
    const run = (...args: string[]) => spawnSync("bash", [script, ...args], { env, encoding: "utf8" });
    writeFileSync(refusal, "checking...\nREFUSED: the pod does not serve the adapter\n");
    assert.equal(run(refusal, state).status, 1);
    assert.equal(run(refusal, state).status, 1);
    assert.match(readFileSync(state, "utf8"), /^[0-9a-f]{64} 2\n$/);
    const third = run(refusal, state);
    assert.equal(third.status, 0, "parked");
    assert.match(third.stderr, /parking/);
    assert.equal(existsSync(state), false, "parking clears the count for the next manual start");
    // a different refusal in between starts over
    assert.equal(run(refusal, state).status, 1);
    writeFileSync(refusal, "REFUSED: uncommitted changes\n");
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
