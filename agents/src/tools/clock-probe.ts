// Game-clock probe (zz-game-clock-modules.patch): the launch site's placement timer follows the
// game clock that the turn clock drives and pauses, and (mtsPersistPeriodicPlacements=1) survives a
// restart. Starts and restarts its own server from a build dir in a fresh run dir; never use a real one.
//
//   cd agents && npx tsx src/tools/clock-probe.ts <build dir> <fresh run dir> [port]
//
// The run dir's placement interval is cut to 30 game seconds. With the turn clock on and the clock
// paused, 45 wall seconds pass without a placement; letting the clock run 35 game seconds places it.
// Exits 1 if any check fails.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection } from "../protocol/connection.ts";
import { parseMessage } from "../protocol/messages.ts";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";

const [build, runDir, port = "8107"] = process.argv.slice(2);
if (!build || !runDir) {
  console.error("usage: clock-probe.ts <build dir> <fresh run dir> [port]");
  process.exit(2);
}
const runSh = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../server/run.sh");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: boolean[] = [];
function check(name: string, ok: boolean, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

let server: ChildProcess | null = null;
async function start() {
  mkdirSync(runDir, { recursive: true });
  server = spawn("bash", [runSh, build, runDir], { env: { ...process.env, PORT_OVERRIDE: port, TURN_CLOCK: "1", TIME_SCALE: "1" }, stdio: "ignore" });
  await sleep(6000);
  // the run dir's copy of the placement list: every 30 game seconds (run.sh rewrote it from the overlay)
  writeFileSync(path.join(runDir, "contentSettings", "periodicPlacements.ini"), "30.0 0.0 4998 2000#ORBITAL ALIGNMENT WITH ANOTHER PLANET DETECTED.**ROCKET CONSTRUCTION LOCATION IDENTIFIED.\n");
}
async function stop() {
  server?.kill("SIGTERM");
  await sleep(3000);
}
const gameNow = () => Number(readFileSync(path.join(runDir, "mtsClockNow.txt"), "utf8").trim().split(/\s+/)[0]);
const runClock = (s: number) => {
  const tmp = path.join(runDir, "mtsClockTarget.txt.tmp");
  writeFileSync(tmp, String(gameNow() + s));
  // rename for an atomic switch, as the agents service does
  return import("node:fs").then((fs) => fs.renameSync(tmp, path.join(runDir, "mtsClockTarget.txt")));
};
const savedStart = () => {
  const f = path.join(runDir, "mtsPeriodicPlacements.txt");
  if (!existsSync(f)) return null;
  const l = readFileSync(f, "utf8").split("\n").find((x) => x.startsWith("4998 "));
  return l ? Number(l.split(" ")[1]) : null;
};

await start();
const gd = new GameData();
const world = new World(gd);
const conn = new Connection({ host: "127.0.0.1", port: Number(port), email: `clock${Date.now()}@test.local` });
conn.on("message", (m) => world.handle(parseMessage(m)));
await conn.connect();
await sleep(2000);
const pausedAt = gameNow();
const start0 = savedStart();
check("the placement timer is saved (mtsPersistPeriodicPlacements=1)", start0 != null, `start ${start0}, game now ${pausedAt}`);
await sleep(45_000);
check("clock paused: 45 wall seconds pass, the game clock holds and nothing is placed", Math.abs(gameNow() - pausedAt) < 0.01 && !world.monument, `game ${pausedAt} -> ${gameNow()}, arrow ${JSON.stringify(world.monument)}`);
// the settings reload (every 30 game s) picks up the 30 s interval; the first interval started at boot
await runClock(40);
const t0 = Date.now();
while (!world.monument && Date.now() - t0 < 60_000) await sleep(500);
check("clock running: the site is placed once 30 game seconds have passed since boot", !!world.monument && world.monument.id === 4998, JSON.stringify(world.monument));
await sleep(2000);
const placedStart = savedStart();
check("the new interval's start is saved at the placement", placedStart != null && placedStart > (start0 ?? 0), `${start0} -> ${placedStart}`);
await runClock(10);
await sleep(12_000);
conn.close();
await stop();
await start();
check("after a restart the saved interval start is kept (not reset to the restart's game time)", savedStart() === placedStart, `${placedStart} -> ${savedStart()} (game now ${gameNow()})`);
await stop();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
