// Failure checks of the birth-readiness report in a paused TURN_CLOCK world (zzzzz-birth-readiness-clock.patch),
// launched by turn-clock-test.sh after its other checks, on a server it started with mtsNoCooldownBypass=1 and player
// saves on.
//   a. The report for a settled boundary can't be written (mtsBirthReady.txt is a directory): the failure is counted in
//      mtsClockNow.txt, and once the file can be written again the owed report for that same game time appears without
//      another window.
//   b. Player saves fail (playerSaves.txt.tmp is a directory) when a new body arrives while paused: the save is retried
//      at a backed-off rate, not on every loop pass, the new body is still published, and saving resumes when it can.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Connection } from "../../agents/src/protocol/connection.ts";
import { parseMessage } from "../../agents/src/protocol/messages.ts";

const [host = "127.0.0.1", port = "8005", runDir = "."] = process.argv.slice(2);
const nowFile = path.join(runDir, "mtsClockNow.txt");
const targetFile = path.join(runDir, "mtsClockTarget.txt");
const readyFile = path.join(runDir, "mtsBirthReady.txt");
const saveTmp = path.join(runDir, "playerSaves.txt.tmp");

function now() {
  const [g, paused, failures = 0] = fs.readFileSync(nowFile, "utf8").trim().split(/\s+/).map(Number);
  return { g, paused: paused === 1, failures };
}
function ready() {
  const [, , stamp, issued] = fs.readFileSync(readyFile, "utf8").trim().split(/\s+/).map(Number);
  return { stamp, issued };
}
async function until(test: () => boolean, label: string, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (test()) return;
    } catch {
      // a file being replaced, or a directory standing in for it: try again
    }
    if (Date.now() > deadline) throw new Error(label);
    await sleep(20);
  }
}
async function advance(seconds: number) {
  const target = Number((now().g + seconds).toFixed(3));
  fs.writeFileSync(targetFile + ".tmp", target.toFixed(3));
  fs.renameSync(targetFile + ".tmp", targetFile);
  await until(() => {
    const tick = now();
    return tick.paused && tick.g >= target - 0.001;
  }, "server did not hold at its new target", seconds * 1000 + 5000);
  return now().g;
}

const clients: Connection[] = [];
try {
  // a. an owed report is retried at the same paused game time
  assert.ok(now().paused);
  fs.rmSync(readyFile, { force: true });
  fs.mkdirSync(readyFile);
  const before = now().failures;
  const g = await advance(2.4);
  await until(() => now().failures > before, "a report that could not be written was not counted in mtsClockNow.txt", 3000);
  const counted = now().failures - before;
  await sleep(1000);
  assert.equal(now().failures - before, counted, "one boundary that keeps failing counts once");
  fs.rmdirSync(readyFile);
  await until(() => Math.abs(ready().stamp - g) < 0.001, "the owed report for the paused boundary never appeared", 3000);
  assert.deepEqual({ g: now().g, paused: now().paused }, { g, paused: true }, "publishing the owed report moved the clock");
  console.log(`   a. owed report published at ${g.toFixed(6)} after the directory was removed (counted ${counted} failure)`);

  // b. failing saves when a new body arrives while paused: no save on every loop pass
  fs.mkdirSync(saveTmp);
  const f0 = now().failures;
  const email = `turnfault${Date.now()}@test.local`;
  const conn = new Connection({ host, port: Number(port), email });
  clients.push(conn);
  let id = 0;
  conn.on("error", e => console.error(e.message));
  conn.on("message", raw => {
    const m = parseMessage(raw);
    if (m.type === "PU" && !id && m.updates.length) id = m.updates.at(-1)!.id;
  });
  assert.equal(await conn.connect(), "ACCEPTED");
  await until(() => id > 0, "no self update after login");
  await until(() => ready().issued >= id, "the new body was not published while saves fail", 3000);
  const t0 = Date.now();
  await sleep(4000);
  const tries = now().failures - f0;
  // tries at about 0, 1, 3 s (gap 1 s, doubling): at most 4 in 4 s, where one per 20 ms loop pass would be ~200
  assert.ok(tries >= 1 && tries <= 4, `failed saves of the new body in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${tries} (expected 1-4)`);
  fs.rmdirSync(saveTmp);
  await until(() => fs.readFileSync(path.join(runDir, "playerSaves.txt"), "utf8").split("\n").some(l => l.startsWith(`P ${email} ${id} `)), "the new body was never saved once saves worked again", 10000);
  const settled = now().failures;
  await sleep(1500);
  assert.equal(now().failures, settled, "saves kept failing after the run dir was writable again");
  assert.ok(now().paused);
  console.log(`   b. ${tries} failed save(s) of new body ${id} in 4 s while saves failed; saved once they worked`);
} finally {
  for (const c of clients) c.close();
  for (const dir of [readyFile, saveTmp]) {
    try {
      if (fs.statSync(dir).isDirectory()) fs.rmdirSync(dir);
    } catch {
      // already gone
    }
  }
}
