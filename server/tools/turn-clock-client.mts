// Native protocol checks for a TURN_CLOCK world, launched by turn-clock-test.sh.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Connection } from "../../agents/src/protocol/connection.ts";
import { parseMessage } from "../../agents/src/protocol/messages.ts";

const [host = "127.0.0.1", port = "8005", runDir = ".", pauseArg = "30"] = process.argv.slice(2);
const pauseS = Number(pauseArg);
const nowFile = path.join(runDir, "mtsClockNow.txt");
const targetFile = path.join(runDir, "mtsClockTarget.txt");
function now() {
  const [g, paused] = fs.readFileSync(nowFile, "utf8").trim().split(/\s+/).map(Number);
  return { g, paused: paused === 1 };
}
async function until(test: () => boolean, label: string, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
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
}

const email = `turnclock${Date.now()}@test.local`;
const clients: Connection[] = [];
async function login(reconnect = false) {
  const conn = new Connection({ host, port: Number(port), email, reconnectStatus: reconnect });
  clients.push(conn);
  const life = {
    conn, id: 0, x: 0, y: 0, said: [] as string[], pongs: new Set<string>(), owners: 0,
    walks: [] as { totalSec: number; path: [number, number][] }[],
    arrivals: new Map<number, { x: number | null; y: number | null }>(),
  };
  conn.on("error", e => console.error(e.message));
  conn.on("message", raw => {
    const m = parseMessage(raw);
    if (m.type === "PU") {
      if (!life.id && m.updates.length) life.id = m.updates.at(-1)!.id;
      for (const u of m.updates) {
        if (u.id !== life.id || u.x === null || u.y === null) continue;
        life.x = u.x;
        life.y = u.y;
        if (u.forced) conn.send(`FORCE ${u.x} ${u.y}`);
        if (u.doneMovingSeq != null) life.arrivals.set(u.doneMovingSeq, { x: u.x, y: u.y });
      }
    } else if (m.type === "PS") {
      for (const s of m.says) if (s.id === life.id) life.said.push(s.text);
    } else if (m.type === "PM") {
      for (const walk of m.moves) if (walk.id === life.id) life.walks.push(walk);
    } else if (m.type === "PONG") {
      life.pongs.add(m.id);
    } else if (m.type === "OW") {
      life.owners++;
    }
  });
  assert.equal(await conn.connect(), "ACCEPTED");
  await until(() => life.id > 0, "no self update after login");
  return life;
}

let pingId = 0;
async function ping(life: Awaited<ReturnType<typeof login>>) {
  const id = String(++pingId);
  life.conn.send(`PING 0 0 ${id}`);
  await until(() => life.pongs.has(id), "PING could not pass held gameplay input");
}

try {
  const { g, paused } = now();
  assert.ok(paused);
  const absent = email.replace("@", "-missing@");
  const legacyProbe = new Connection({ host, port: Number(port), email: absent, reconnect: true });
  clients.push(legacyProbe);
  let oldRefusal = false;
  legacyProbe.on("message", raw => { if (raw.type === "REJECTED") oldRefusal = true; });
  await legacyProbe.connect();
  await until(() => oldRefusal, "stock reconnect-only response after authentication");
  legacyProbe.close();
  const statusProbe = new Connection({ host, port: Number(port), email: absent, reconnectStatus: true });
  clients.push(statusProbe);
  assert.equal(await statusProbe.connect(), "NO_RECONNECT_BODY", "the server confirmed this account has no saved body");
  statusProbe.close();
  assert.equal(now().g, g, "checking a missing body advanced no game time");
  const life = await login();
  const readinessFile = path.join(runDir, "mtsBirthReady.txt");
  await until(() => {
    const [, , stamp, issued] = fs.readFileSync(readinessFile, "utf8").trim().split(/\s+/).map(Number);
    return Math.abs(stamp - g) < 0.001 && issued >= life.id;
  }, "new player's ID not published at the frozen boundary");
  const save = fs.readFileSync(path.join(runDir, "playerSaves.txt"), "utf8").split("\n");
  assert.ok(save.some(line => line.startsWith(`P ${email} ${life.id} `)), "new body was published before its save");
  assert.ok(Math.abs(Number(save[0].split(" ")[3]) - g) < 0.001, "birth was saved at a different game time");
  assert.deepEqual(now(), { g, paused: true });
  life.conn.send("SAY 0 0 FIRST");
  life.conn.send("SAY 0 0 EARLY");
  life.conn.send(`OWNER ${life.x} ${life.y}`);
  await ping(life);
  await until(() => life.owners > 0, "read-only OWNER was blocked behind speech");
  await sleep(Math.max(1200, pauseS * 1000));
  assert.deepEqual(now(), { g, paused: true });
  assert.deepEqual(life.said, []);
  assert.equal(life.conn.closed, false);

  await advance(0.2);
  await ping(life);
  assert.deepEqual(life.said, ["FIRST"], "first-ever speech should execute in order immediately");
  await sleep(1200);
  life.conn.send("SAY 0 0 TOO SOON");
  await advance(0.2);
  await ping(life);
  assert.deepEqual(life.said, ["FIRST"], "wall time must not unlock the speech throttle");
  await advance(1.1);
  life.conn.send("SAY 0 0 LATER");
  await advance(0.2);
  await ping(life);
  assert.deepEqual(life.said, ["FIRST", "LATER"], "a game second should unlock the speech throttle");

  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  let seq = 1;
  for (const [dx, dy] of dirs) {
    ++seq;
    const steps = Array.from({ length: 8 }, (_, i) => `${dx * (i + 1)} ${dy * (i + 1)}`).join(" ");
    life.conn.send(`MOVE ${life.x} ${life.y} @${seq} ${steps}`);
    await ping(life);
    assert.equal(life.walks.length, 0, "MOVE started in the frozen world");
    await advance(0.1);
    await ping(life);
    if (life.walks.length) break;
  }
  assert.ok(life.walks.length > 0, "no walk was accepted");
  const walk = life.walks[0];
  assert.ok(walk.totalSec > 0.1);
  await sleep(Math.max(1200, walk.totalSec * 1000));
  assert.equal(life.arrivals.has(seq), false, "wall time advanced a walk");
  await advance(walk.totalSec + 0.2);
  await ping(life);
  const dest = walk.path.at(-1)!;
  assert.deepEqual(life.arrivals.get(seq), { x: dest[0], y: dest[1] });

  life.conn.send("SAY 0 0 STALE");
  await ping(life);
  life.conn.close();
  const resumed = await login(true);
  assert.equal(resumed.id, life.id);
  await advance(1.2);
  await ping(resumed);
  assert.equal(resumed.said.includes("STALE"), false, "disconnected gameplay input leaked into a new connection");
  resumed.conn.close();
  for (const attempt of [1, 2]) {
    const missing = new Connection({ host, port: Number(port), email: absent, reconnectStatus: true });
    clients.push(missing);
    assert.equal(await missing.connect(), "NO_RECONNECT_BODY");
    missing.close();
    // A failed reconnect must release its socket, including when the OS reuses its descriptor.
    const next = await login(true);
    assert.equal(next.id, life.id, `live body found on reconnect ${attempt}`);
    next.conn.close();
  }
  console.log(JSON.stringify({ login: life.id, said: life.said, pauseS, birthSavedWhilePaused: true, walkTiles: walk.path.length, reconnected: resumed.id }));
} finally {
  for (const conn of clients) conn.close();
}
