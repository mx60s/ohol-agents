// Lineage-limit probe: with lineageLimitOtherLineHours=0 (ours) a login that has used up its time at
// a birth place is not blocked from being born there again (lineageLimit.cpp skips the test); with
// the stock rule it is. Starts its own server (game clock 4x fast) from a build dir in a fresh run
// dir; never use a real one.
//
//   cd agents && npx tsx src/tools/lineage-probe.ts <build dir> <fresh run dir> [port]
//
// 12 Eves side by side (the stock test only applies above 10 players), then a baby that is left to die; its login
// comes back. lineageLimitOneLineHours is cut to a moment so any life uses it up. Stock
// (lineageLimitOtherLineHours 1.5): the server prints "... blocked" and the mother search drops the
// limit in a later pass. Ours (0): no block, a mother in the first pass. Exits 1 on failure.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection } from "../protocol/connection.ts";
import { parseMessage } from "../protocol/messages.ts";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";

const [build, runDir, port = "8108"] = process.argv.slice(2);
if (!build || !runDir) {
  console.error("usage: lineage-probe.ts <build dir> <fresh run dir> [port]");
  process.exit(2);
}
const runSh = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../server/run.sh");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: boolean[] = [];
function check(name: string, ok: boolean, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}
const setting = (n: string, v: string) => writeFileSync(path.join(runDir, "settings", `${n}.ini`), v);
const gd = new GameData();
const stdout: string[] = [];

mkdirSync(runDir, { recursive: true });
// through script(1) so the server's stdout is a terminal and its printf lines arrive at once
const server: ChildProcess = spawn("script", ["-q", "/dev/null", "bash", runSh, build, runDir], { env: { ...process.env, PORT_OVERRIDE: port, TIME_SCALE: "0.25", TURN_CLOCK: "0" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
server.stdout!.on("data", (d) => stdout.push(String(d)));
await sleep(6000);
const appLog = () => (existsSync(path.join(runDir, "log.txt")) ? readFileSync(path.join(runDir, "log.txt"), "utf8") : "");
const blocked = () => stdout.join("").split("\n").filter((l) => /in this line .* blocked/.test(l)).length;

async function login(email: string) {
  const conn = new Connection({ host: "127.0.0.1", port: Number(port), email });
  const world = new World(gd);
  conn.on("message", (m) => world.handle(parseMessage(m)));
  await conn.connect();
  for (let i = 0; i < 40 && !world.self; i++) await sleep(100);
  await sleep(500);
  return { conn, world };
}

// all Eves next to each other, so every mother is within the birth-place radius (minRebirthDistance, 100)
setting("mtsEveScatterStartCount", "12");
setting("forceAllPlayersEve", "1");
const eves = [];
for (let i = 0; i < 12; i++) eves.push(await login(`lin-eve${i}-${Date.now()}@test.local`));
setting("forceAllPlayersEve", "0");
setting("lineageLimitOneLineHours", "0.00001");
check("12 Eves alive (the stock test needs more than 10 players)", eves.filter((e) => e.world.self && e.world.self.ancestors.length === 0).length === 12);

async function liveAndDie(email: string) {
  const b = await login(email);
  const mother = b.world.self?.ancestors[0];
  const t0 = Date.now();
  while (!b.world.dead && Date.now() - t0 < 120_000) await sleep(1000);
  b.conn.close();
  await sleep(1500);
  return { mother, died: b.world.dead };
}

// stock rule
setting("lineageLimitOtherLineHours", "1.5");
const x = `lin-x-${Date.now()}@test.local`;
const first = await liveAndDie(x);
check("stock: the baby is born to an Eve and dies unheld", first.mother != null && first.died, `mother ${first.mother}`);
const b0 = blocked();
const again = await login(x);
await sleep(1000);
check("stock (lineageLimitOtherLineHours 1.5): coming back, the login is blocked at its birth place", blocked() > b0, `${blocked() - b0} blocked checks`);
again.conn.close();

// ours
setting("lineageLimitOtherLineHours", "0");
const y = `lin-y-${Date.now()}@test.local`;
const firstY = await liveAndDie(y);
check("ours: the baby is born and dies", firstY.mother != null && firstY.died, `mother ${firstY.mother}`);
const b1 = blocked();
const logBefore = appLog().length;
const back = await login(y);
await sleep(1000);
const passLog = appLog().slice(logBefore);
check("ours (0): coming back, no block, and a mother in the first pass", blocked() === b1 && !!back.world.self?.ancestors.length && !/ignoring lineage limit|Trying again ignoring cooldowns/.test(passLog), `mother ${back.world.self?.ancestors[0]}, blocked ${blocked() - b1}`);

for (const e of [...eves, back]) e.conn.close();
process.kill(-server.pid!, "SIGTERM"); // the whole group: script, run.sh's exec of the server
await sleep(2000);
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
