// Founders on fixed tiles (zz-founder-tiles.patch) on the real server: two fresh worlds with the study's map
// seed, founding spot and founder offsets place their six founders on the same six tiles, the ones recorded
// in deploy/study/shared.env (STUDY_FOUNDER_TILES), with no fallback; and each tile is walkable with no
// dangerous animal (anything with a deadly distance) within 15 tiles at the start, as far as the first founder's
// map shows. Starts its own servers (game clock 4x fast) from a build dir in fresh run dirs under <scratch dir>;
// never use a real one. --repeat N runs the whole check N times (fresh worlds each time) and passes only if
// every run passes.
//
//   cd agents && npx tsx src/tools/founder-tiles-probe.ts <build dir> <scratch dir> [port] [--repeat N]
//
// Exits 1 on failure.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection } from "../protocol/connection.ts";
import { parseMessage } from "../protocol/messages.ts";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import { parseEnvFile } from "./study-config.ts";

const argv = process.argv.slice(2);
const ri = argv.indexOf("--repeat");
const repeat = ri >= 0 ? Math.max(1, Number(argv[ri + 1])) : 1;
if (ri >= 0) argv.splice(ri, 2);
const [build, scratch, port = "8110"] = argv;
const DANGER_R = 15;
if (!build || !scratch) {
  console.error("usage: founder-tiles-probe.ts <build dir> <scratch dir> [port]");
  process.exit(2);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const runSh = path.resolve(here, "../../../server/run.sh");
const shared = parseEnvFile(path.resolve(here, "../../../deploy/study/shared.env"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gd = new GameData();
const results: boolean[] = [];
function check(name: string, ok: boolean, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}
const expected = shared.STUDY_FOUNDER_TILES.split(";").map((t) => t.split(",").map(Number) as [number, number]);

async function world(name: string, override: Record<string, string> = {}, logins = expected.length): Promise<{ tiles: [number, number][]; stdout: string; first: World | null }> {
  const runDir = path.join(scratch, `${name}-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  const env: Record<string, string> = { ...(process.env as Record<string, string>), PORT_OVERRIDE: port, TIME_SCALE: "0.25", TURN_CLOCK: "0", MAP_SEED: shared.MAP_SEED };
  for (const [k, v] of Object.entries(shared)) if (k.startsWith("OHOL_SETTING_")) env[k] = v;
  Object.assign(env, override);
  const out: string[] = [];
  const server: ChildProcess = spawn("script", ["-q", "/dev/null", "bash", runSh, build, runDir], { env, stdio: ["ignore", "pipe", "ignore"], detached: true });
  server.stdout!.on("data", (d) => out.push(String(d)));
  await sleep(8000);
  const conns: Connection[] = [];
  const tiles: [number, number][] = [];
  let first: World | null = null;
  try {
    for (let i = 0; i < logins; i++) {
      const conn = new Connection({ host: "127.0.0.1", port: Number(port), email: `${name}-f${i}-${Date.now()}@test.local` });
      const w = new World(gd);
      conn.on("message", (m) => w.handle(parseMessage(m)));
      await conn.connect();
      conns.push(conn);
      for (let j = 0; j < 40 && !w.self; j++) await sleep(100);
      await sleep(700);
      if (i === 0) first = w;
      const me = w.self;
      tiles.push(me ? [me.x, me.y] : [NaN, NaN]);
      if (me && me.ancestors.length) console.log(`  (login ${i} was born a baby, not a founder)`);
    }
  } finally {
    for (const c of conns.slice(1)) c.close();
    await sleep(500);
    conns[0]?.close();
    process.kill(-server.pid!, "SIGTERM");
    await sleep(2000);
  }
  return { tiles, stdout: out.join(""), first };
}

let runsPassed = 0;
for (let run = 1; run <= repeat; run++) {
  const before = results.length;
  if (repeat > 1) console.log(`--- run ${run} of ${repeat}`);
  const a = await world(`tilesA${run}`);
  const b = await world(`tilesB${run}`);
  const fmt = (t: [number, number][]) => t.map(([x, y]) => `(${x},${y})`).join(" ");
  check("world A: the six founders on the recorded tiles", JSON.stringify(a.tiles) === JSON.stringify(expected), `${fmt(a.tiles)} vs ${fmt(expected)}`);
  check("world B: the same six tiles", JSON.stringify(b.tiles) === JSON.stringify(a.tiles), fmt(b.tiles));
  check("no fallback logged", !/FOUNDER TILE FALLBACK/.test(a.stdout + b.stdout));
  for (const [label, w] of [["A", a.first], ["B", b.first]] as const) {
    if (!w) continue;
    const problems: string[] = [];
    let seen = 0, unseen = 0;
    for (const [x, y] of expected) {
      if (!w.cell(x, y)) problems.push(`(${x},${y}) not seen`);
      else if (!w.walkable(x, y)) problems.push(`(${x},${y}) blocked by ${gd.name(w.objAt(x, y).id)}`);
    }
    const near = new Map<string, string>();
    for (const [x, y] of expected) for (let dx = -DANGER_R; dx <= DANGER_R; dx++) for (let dy = -DANGER_R; dy <= DANGER_R; dy++) {
      if (dx * dx + dy * dy > DANGER_R * DANGER_R) continue;
      const cx = x + dx, cy = y + dy;
      if (!w.cell(cx, cy)) {
        unseen++;
        continue;
      }
      seen++;
      const id = w.objAt(cx, cy).id;
      if (id > 0 && (gd.get(id)?.deadlyDistance ?? 0) > 0) near.set(`${cx},${cy}`, gd.name(id));
    }
    for (const [k, v] of near) problems.push(`${v} at (${k})`);
    if (process.env.SCAN && label === "A") {
      const [sx, sy] = expected[0];
      for (let y = sy + 8; y >= sy - 8; y--) {
        let row = `${String(y).padStart(5)} `;
        for (let x = sx - 8; x <= sx + 8; x++) row += !w.cell(x, y) ? " " : !w.walkable(x, y) ? "#" : x === sx && y === sy ? "S" : ".";
        console.log(row);
      }
    }
    check(`world ${label}: each tile walkable, no dangerous animal within ${DANGER_R} tiles`, problems.length === 0, problems.join("; ") || `${seen} tile checks seen, ${unseen} outside the first founder's map`);
  }
  if (results.slice(before).every(Boolean)) runsPassed++;
}
if (repeat > 1) console.log(`\n${runsPassed} of ${repeat} runs passed every check`);
// a malformed offsets setting: the server says so loudly (the study's settings check refuses it before a start)
const bad = await world("malformed", { OHOL_SETTING_mtsFounderOffsets: "0,0;5;x" }, 1);
check("a malformed mtsFounderOffsets is logged loudly by the server", /MTS FOUNDER OFFSETS MALFORMED/.test(bad.stdout));
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
