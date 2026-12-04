// Endgame probe: the server settings and patches that let one civilisation finish the tech tree,
// checked on a THROWAWAY local world through the harness's World and Body. It writes setting files
// into the run dir while it runs (the server reads them live), so never point it at a real world.
//
//   server/build.sh <build dir>           # with server/patches (zz-homeland-births.patch included)
//   PORT_OVERRIDE=8106 OHOL_SETTING_allowVOGMode=1 OHOL_SETTING_vogAllowAccounts='*' \
//     server/run.sh <build dir> <fresh run dir>
//   cd agents && npx tsx src/tools/endgame-probe.ts 127.0.0.1 8106 <that run dir>
//
// A wild animal can wound a test character and spoil a check; rerun on a fresh world if so.
// The ride's Steam-key request goes to ahapGateURL (log.txt: "Request to ahapGate server failed").
// Checks: births near another family's well with mtsNoHomelandBirthRule 0 (stock) and 1; the launch
// site's placement reaching an agent (the run dir's periodicPlacements interval is cut to 20 s for
// this); race biomes staying off with 30+ players (no bad biomes sent) and switching on at the stock
// threshold; the nearPop notice reaching an agent at the Launch Pad. Exits 1 if any check fails.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Connection } from "../protocol/connection.ts";
import { parseMessage } from "../protocol/messages.ts";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import { Body } from "../game/body.ts";

const [host = "127.0.0.1", port = "8106", runDir] = process.argv.slice(2);
if (!runDir) {
  console.error("usage: endgame-probe.ts <host> <port> <run dir>");
  process.exit(2);
}
const gd = new GameData();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const setting = (name: string, v: string) => writeFileSync(path.join(runDir, "settings", `${name}.ini`), v);
const results: { ok: boolean; name: string }[] = [];
function check(name: string, ok: boolean, detail = "") {
  results.push({ ok, name });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

interface Client { conn: Connection; world: World; body: Body; bb: string[][] }
let seq = 0;
async function login(tag: string): Promise<Client> {
  const conn = new Connection({ host, port: Number(port), email: `endgame-${tag}-${Date.now()}-${seq++}@test.local` });
  const world = new World(gd);
  const c: Client = { conn, world, body: null as unknown as Body, bb: [] };
  conn.on("message", (m) => {
    if (m.type === "BB") c.bb.push(m.lines.filter((l: string) => l.trim()));
    world.handle(parseMessage(m));
  });
  await conn.connect();
  for (let i = 0; i < 40 && !world.self; i++) await sleep(100);
  await sleep(800);
  c.body = new Body(conn, world, gd);
  return c;
}

// the launch site every 20 s instead of every 5 h (test only; the repo's overlay keeps 18000)
writeFileSync(path.join(runDir, "contentSettings", "periodicPlacements.ini"), "20.0 0.0 4998 2000#ORBITAL ALIGNMENT WITH ANOTHER PLANET DETECTED.**ROCKET CONSTRUCTION LOCATION IDENTIFIED.\n");

// --- two founding families
setting("forceAllPlayersEve", "1");
const A = await login("a");
const B = await login("b");
setting("forceAllPlayersEve", "0");
const a = A.world.self!, b = B.world.self!;
check("two Eves of two families", a.ancestors.length === 0 && b.ancestors.length === 0 && a.id !== b.id, `#${a.id} at (${a.x},${a.y}), #${b.id} at (${b.x},${b.y})`);

// --- B builds a well next to A (her family's homeland covers A)
B.conn.send("VOGS 0 0");
await sleep(400);
B.conn.send(`VOGI ${b.x + 1} ${b.y} 1096`);
B.conn.send(`VOGI ${b.x} ${b.y + 1} ${gd.idByName("Stone")}`);
await sleep(400);
B.conn.send("VOGX 0 0");
await sleep(1200);
console.log(await B.body.use(b.x, b.y + 1));
console.log(await B.body.use(b.x + 1, b.y));
check("B's Stone on the Well Site makes a Ready Well Site (+famUse100: B's homeland)", B.world.objAt(b.x + 1, b.y).id === 3963, gd.name(B.world.objAt(b.x + 1, b.y).id));
const dAB = Math.max(Math.abs(a.x - b.x - 1), Math.abs(a.y - b.y));
check("A stands inside it (within 100 tiles)", dAB < 100, `${dAB} tiles`);

// --- stock rule: A can't have a baby there; B can
setting("mtsNoHomelandBirthRule", "0");
const C1 = await login("c1");
check("stock (mtsNoHomelandBirthRule=0): the baby goes to B, not to A in B's homeland", C1.world.self?.ancestors[0] === b.id, `mother ${C1.world.self?.ancestors[0]}`);
const C2 = await login("c2");
check("stock: with B resting after her birth, the next login can't go to A: a new Eve", (C2.world.self?.ancestors.length ?? -1) === 0, `ancestors ${JSON.stringify(C2.world.self?.ancestors)}`);
// the new Eve would otherwise get the next baby (the weakest family is preferred): VOG mode takes her out of the mother search
C2.conn.send("VOGS 0 0");
await sleep(500);
setting("mtsNoHomelandBirthRule", "1");
const C3 = await login("c3");
check("mtsNoHomelandBirthRule=1: A has the baby inside B's homeland", C3.world.self?.ancestors[0] === a.id, `mother ${C3.world.self?.ancestors[0]}`);

// --- the launch site
const t0 = Date.now();
while (!A.world.monument && Date.now() - t0 < 45_000) await sleep(500);
check("launch site placed: the monument call (MN) reaches the agent as the LNCH arrow", A.world.monument?.label === "LNCH" && A.world.monument.id === 4998, JSON.stringify(A.world.monument));
check("and the global message as a notice", A.world.heard.some((h) => h.notice && /ORBITAL ALIGNMENT/.test(h.text)));

// --- 30+ players: race biomes stay off
setting("forceAllPlayersEve", "1");
const crowd: Client[] = [];
for (let i = 0; i < 28; i++) crowd.push(await login(`crowd${i}`));
setting("forceAllPlayersEve", "0");
await sleep(3000);
const all = [A, B, C1, C2, C3, ...crowd];
const alive = all.filter((c) => c.world.self && !c.world.dead).length;
const named = all.filter((c) => c.bb.some((l) => l.length > 0)).length;
check(`${alive} alive (>= 30): no bad biomes sent to anyone (minActivePlayersForSpecialBiomes=1000)`, alive >= 30 && named === 0, `${named} got bad biome names`);
setting("minActivePlayersForSpecialBiomes", "30");
const t1 = Date.now();
while (!all.some((c) => c.bb.some((l) => l.length > 0)) && Date.now() - t1 < 30_000) await sleep(500);
const got = all.find((c) => c.bb.some((l) => l.length > 0));
check("at the stock threshold (30) they switch on: bad biomes are sent", !!got, got ? JSON.stringify(got.bb.at(-1)) : "none in 30 s");
setting("minActivePlayersForSpecialBiomes", "1000");

// --- the Launch Pad's nearPop gate: the notice reaches the agent
const p = A.world.self!;
A.conn.send("VOGS 0 0");
await sleep(400);
A.conn.send(`VOGI ${p.x + 1} ${p.y} 2677`);
A.conn.send(`VOGI ${p.x} ${p.y + 1} 5002`);
await sleep(400);
A.conn.send("VOGX 0 0");
await sleep(1200);
if (A.world.self!.held.id) console.log(await A.body.drop());
console.log(await A.body.use(p.x, p.y + 1));
const n0 = A.world.heard.length;
console.log(await A.body.use(p.x + 1, p.y));
await sleep(1500);
const need = A.world.heard.slice(n0).find((h) => h.notice && /NEED .* NEARBY|TOO FAR/.test(h.text));
check("Launch Pad with too few people near: the +NEED N OTHER PLAYERS NEARBY+ notice reaches the agent", !!need, need?.text ?? `tile: ${gd.name(A.world.objAt(p.x + 1, p.y).id)}`);

// --- the ride (rocketEnabled=1): a crowd member rides from a placed Rocket Launch Ready; everyone sees it
const R = crowd[0];
const r0 = R.world.self!;
if (R.world.self!.held.id) console.log(await R.body.drop());
R.conn.send("VOGS 0 0");
await sleep(400);
R.conn.send(`VOGI ${r0.x + 1} ${r0.y} 4962`);
await sleep(400);
R.conn.send("VOGX 0 0");
await sleep(1200);
console.log(await R.body.use(r0.x + 1, r0.y));
await sleep(2000);
const saw = all.filter((c) => c !== R && c.world.seen.some((e) => e.kind === "rocket")).length;
check("rocket ride: the server shows everyone the ride (RR), seen as 'rode the rocket'", saw > 0 && R.world.seen.some((e) => e.kind === "rocket"), `${saw} others saw it`);
const t2 = Date.now();
while (!R.world.dead && Date.now() - t2 < 60_000) await sleep(1000);
// (the server's life log records the cause, rocket_ride_completed; the death update to clients carries none)
check("the rider dies when the ride ends", R.world.dead, R.world.dead ? `reason sent: ${R.world.deathReason}` : "alive after 60 s");

for (const c of all) c.conn.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
