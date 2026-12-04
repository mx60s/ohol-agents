// Curse probe (zz-no-curses.patch): with mtsNoCurses=1 (ours) "CURSE YOU" records nothing and the
// cursed login is born normally afterwards; with 0 (stock) the curse is recorded (the speech line
// carries the curse flag) and the login, curse-blocked near every mother, comes back as a
// Donkeytown Eve. Starts its own server (game clock 4x fast) from a build dir in a fresh run dir.
//
//   cd agents && npx tsx src/tools/curse-probe.ts <build dir> <fresh run dir> [port]
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection } from "../protocol/connection.ts";
import { parseMessage } from "../protocol/messages.ts";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import { Body } from "../game/body.ts";

const [build, runDir, port = "8109"] = process.argv.slice(2);
if (!build || !runDir) {
  console.error("usage: curse-probe.ts <build dir> <fresh run dir> [port]");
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

mkdirSync(runDir, { recursive: true });
const server: ChildProcess = spawn("bash", [runSh, build, runDir], { env: { ...process.env, PORT_OVERRIDE: port, TIME_SCALE: "0.25", TURN_CLOCK: "0" }, stdio: "ignore", detached: true });
await sleep(6000);

interface C { conn: Connection; world: World; body: Body; ps: string[] }
async function login(email: string): Promise<C> {
  const conn = new Connection({ host: "127.0.0.1", port: Number(port), email });
  const world = new World(gd);
  const c: C = { conn, world, body: null as unknown as Body, ps: [] };
  conn.on("message", (m) => {
    if (m.type === "PS") c.ps.push(...m.lines);
    world.handle(parseMessage(m));
  });
  await conn.connect();
  for (let i = 0; i < 40 && !world.self; i++) await sleep(100);
  await sleep(500);
  c.body = new Body(conn, world, gd);
  return c;
}

// four Eves side by side, and a curse block radius that covers them all
setting("mtsEveScatterStartCount", "8");
setting("curseBlockRadius", "60");
setting("forceAllPlayersEve", "1");
const eves: C[] = [];
for (let i = 0; i < 4; i++) eves.push(await login(`curse-eve${i}-${Date.now()}@test.local`));
setting("forceAllPlayersEve", "0");
check("four Eves", eves.every((e) => e.world.self && e.world.self.ancestors.length === 0));

/** a baby is born; its mother says CURSE YOU at it; it dies unheld; it comes back */
async function round(tag: string) {
  const email = `curse-${tag}-${Date.now()}@test.local`;
  const x = await login(email);
  const motherId = x.world.self?.ancestors[0];
  const mother = eves.find((e) => e.world.selfId === motherId);
  if (!mother) return { motherId, said: "", flagged: false, again: null as C | null };
  const said = mother.body.say("CURSE YOU");
  await sleep(1500);
  const line = mother.ps.find((l) => l.startsWith(`${motherId}/`) && /CURSE YOU/.test(l)) ?? "";
  const t0 = Date.now();
  while (!x.world.dead && Date.now() - t0 < 120_000) await sleep(1000);
  x.conn.close();
  await sleep(1500);
  const again = await login(email);
  return { motherId, said, flagged: /\/1 /.test(line), line, again };
}

setting("mtsNoCurses", "1");
const ours = await round("ours");
check("ours (mtsNoCurses=1): the mother says CURSE YOU at her baby; the line carries no curse flag (nothing recorded)", !!ours.line && !ours.flagged, ours.line);
check("ours: the cursed login comes back as a baby, born normally", (ours.again?.world.self?.ancestors.length ?? 0) > 0, `mother ${ours.again?.world.self?.ancestors[0]}`);
ours.again?.conn.close();

setting("mtsNoCurses", "0");
const stock = await round("stock");
check("stock (0): the curse is recorded (curse flag on the line)", stock.flagged, stock.line);
check("stock: the cursed login, blocked near every mother, comes back as a Donkeytown Eve", stock.again?.world.self?.ancestors.length === 0, `ancestors ${JSON.stringify(stock.again?.world.self?.ancestors)}`);

for (const e of [...eves, stock.again]) e?.conn.close();
process.kill(-server.pid!, "SIGTERM");
await sleep(2000);
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
