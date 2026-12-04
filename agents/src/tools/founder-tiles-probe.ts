// Founders on fixed tiles (zz-founder-tiles.patch) on the real server: two fresh worlds with the study's map
// seed, founding spot and founder offsets place their six founders on the same six tiles, the ones recorded
// in deploy/study/shared.env (STUDY_FOUNDER_TILES), with no fallback; and each tile is walkable with nothing
// deadly on it or within 2 tiles at the start (from the map the first founder sees). Starts its own servers
// (game clock 4x fast) from a build dir in fresh run dirs under <scratch dir>; never use a real one.
//
//   cd agents && npx tsx src/tools/founder-tiles-probe.ts <build dir> <scratch dir> [port]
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

const [build, scratch, port = "8110"] = process.argv.slice(2);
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

async function world(name: string): Promise<{ tiles: [number, number][]; stdout: string; first: World | null }> {
  const runDir = path.join(scratch, `${name}-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  const env: Record<string, string> = { ...(process.env as Record<string, string>), PORT_OVERRIDE: port, TIME_SCALE: "0.25", TURN_CLOCK: "0", MAP_SEED: shared.MAP_SEED };
  for (const [k, v] of Object.entries(shared)) if (k.startsWith("OHOL_SETTING_")) env[k] = v;
  const out: string[] = [];
  const server: ChildProcess = spawn("script", ["-q", "/dev/null", "bash", runSh, build, runDir], { env, stdio: ["ignore", "pipe", "ignore"], detached: true });
  server.stdout!.on("data", (d) => out.push(String(d)));
  await sleep(8000);
  const conns: Connection[] = [];
  const tiles: [number, number][] = [];
  let first: World | null = null;
  try {
    for (let i = 0; i < expected.length; i++) {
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

const a = await world("tilesA");
const b = await world("tilesB");
const fmt = (t: [number, number][]) => t.map(([x, y]) => `(${x},${y})`).join(" ");
check("world A: the six founders on the recorded tiles", JSON.stringify(a.tiles) === JSON.stringify(expected), `${fmt(a.tiles)} vs ${fmt(expected)}`);
check("world B: the same six tiles", JSON.stringify(b.tiles) === JSON.stringify(a.tiles), fmt(b.tiles));
check("no fallback logged", !/FOUNDER TILE FALLBACK/.test(a.stdout + b.stdout));
if (a.first) {
  const w = a.first;
  const problems: string[] = [];
  for (const [x, y] of expected) {
    if (!w.cell(x, y)) problems.push(`(${x},${y}) not seen`);
    else if (!w.walkable(x, y)) problems.push(`(${x},${y}) blocked by ${gd.name(w.objAt(x, y).id)}`);
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
      const id = w.objAt(x + dx, y + dy).id;
      if (id > 0 && (gd.get(id)?.deadlyDistance ?? 0) > 0) problems.push(`deadly ${gd.name(id)} at (${x + dx},${y + dy})`);
    }
  }
  if (process.env.SCAN) {
    // candidate tiles within 8 of the spot: "." walkable with nothing deadly within 2, "#" blocked, "!" deadly near, " " not seen
    const [sx, sy] = expected[0];
    for (let y = sy + 8; y >= sy - 8; y--) {
      let row = `${String(y).padStart(5)} `;
      for (let x = sx - 8; x <= sx + 8; x++) {
        let ch = !w.cell(x, y) ? " " : !w.walkable(x, y) ? "#" : ".";
        if (ch === ".") for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) if ((gd.get(w.objAt(x + dx, y + dy).id)?.deadlyDistance ?? 0) > 0) ch = "!";
        row += x === sx && y === sy ? (ch === "." ? "S" : "X") : ch;
      }
      console.log(row);
    }
    console.log(`      x from ${sx - 8} to ${sx + 8}`);
  }
  const what = expected.map(([x, y]) => `(${x},${y}) ${w.objAt(x, y).id ? gd.name(w.objAt(x, y).id) : "empty"}`).join("; ");
  check("each tile walkable, nothing deadly within 2 tiles", problems.length === 0, problems.join("; ") || what);
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
