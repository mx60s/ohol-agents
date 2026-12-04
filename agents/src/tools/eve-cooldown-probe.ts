// Founders' grace on the real server (zz-eve-cooldown.patch): with mtsEveBirthCooldownSeconds = s a new Eve
// starts on birth cooldown, so with mtsNoCooldownBypass=1 (ours) quick logins all become Eves and the first baby
// comes only after s game seconds; with 0 (stock) the login after an Eve is her baby. Starts its own servers
// (game clock 4x fast) from a build dir in fresh run dirs under <scratch dir>; never use a real one.
//
//   cd agents && npx tsx src/tools/eve-cooldown-probe.ts <build dir> <scratch dir> [port]
//
// Exits 1 on failure.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection } from "../protocol/connection.ts";
import { parseMessage } from "../protocol/messages.ts";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";

const [build, scratch, port = "8109"] = process.argv.slice(2);
if (!build || !scratch) {
  console.error("usage: eve-cooldown-probe.ts <build dir> <scratch dir> [port]");
  process.exit(2);
}
const runSh = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../server/run.sh");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gd = new GameData();
const results: boolean[] = [];
function check(name: string, ok: boolean, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

async function withServer(name: string, eveCooldownS: number, body: (login: (tag: string) => Promise<World>, runDir: string) => Promise<void>) {
  const runDir = path.join(scratch, `${name}-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  const server: ChildProcess = spawn("script", ["-q", "/dev/null", "bash", runSh, build, runDir], {
    env: { ...process.env, PORT_OVERRIDE: port, TIME_SCALE: "0.25", TURN_CLOCK: "0", OHOL_SETTING_mtsEveBirthCooldownSeconds: String(eveCooldownS), OHOL_SETTING_mtsNoCooldownBypass: "1" },
    stdio: ["ignore", "ignore", "ignore"], detached: true,
  });
  await sleep(6000);
  const conns: Connection[] = [];
  const login = async (tag: string) => {
    const conn = new Connection({ host: "127.0.0.1", port: Number(port), email: `${tag}-${Date.now()}@test.local` });
    const world = new World(gd);
    conn.on("message", (m) => world.handle(parseMessage(m)));
    await conn.connect();
    conns.push(conn);
    for (let i = 0; i < 40 && !world.self; i++) await sleep(100);
    await sleep(500);
    return world;
  };
  try {
    await body(login, runDir);
  } finally {
    for (const c of conns) c.close();
    process.kill(-server.pid!, "SIGTERM");
    await sleep(2000);
  }
}

const isEve = (w: World) => !!w.self && w.self.ancestors.length === 0;
const birthReady = (runDir: string) => (existsSync(path.join(runDir, "mtsBirthReady.txt")) ? readFileSync(path.join(runDir, "mtsBirthReady.txt"), "utf8").trim() : "(none)");

await withServer("stock", 0, async (login) => {
  const a = await login("stock-a");
  const b = await login("stock-b");
  check("stock (0): the login after an Eve is her baby", isEve(a) && !isEve(b) && b.self?.ancestors[0] === a.selfId, `a eve=${isEve(a)}, b mother=${b.self?.ancestors[0]}`);
});

// 120 game seconds = 30 wall seconds at TIME_SCALE 0.25
await withServer("grace", 120, async (login, runDir) => {
  const ws: World[] = [];
  for (let i = 0; i < 4; i++) ws.push(await login(`grace-${i}`));
  check("grace (120 game s): four quick logins are four Eves", ws.every(isEve), ws.map((w) => (isEve(w) ? "Eve" : `baby of ${w.self?.ancestors[0]}`)).join(", "));
  const br = birthReady(runDir);
  check("mtsBirthReady.txt: no mother ready, one coming", /^0 [1-9]/.test(br), br);
  await sleep(31_000);
  const kid = await login("grace-kid");
  check("after the cooldown the next login is a baby of a founder", !isEve(kid) && ws.some((w) => w.selfId === kid.self?.ancestors[0]), `mother ${kid.self?.ancestors[0]}`);
});

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
