// Native regression check. From the repo root after server/build.sh:
// agents/node_modules/.bin/tsx server/tools/founder-names-test.mts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection } from "../../agents/src/protocol/connection.ts";
import { parseMessage } from "../../agents/src/protocol/messages.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const build = path.resolve(process.argv[2] ?? path.join(repo, ".ohol-build"));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, label: string, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(label);
    await sleep(40);
  }
}

async function unusedPort(): Promise<number> {
  const listener = net.createServer();
  await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as net.AddressInfo;
  await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));
  return port;
}

async function login(port: number, number: number, reconnect = false) {
  const conn = new Connection({ host: "127.0.0.1", port, email: `player${number}@founder-test.local`, reconnect });
  const life = { id: -1, displayId: -1, pos: [0, 0], names: new Map<number, string>(), eves: new Map<number, number>(), speech: [] as string[], conn };
  conn.on("error", e => console.error(e.message));
  conn.on("message", raw => {
    // Inspect the exact native wire format, including the pending-name marker.
    if (raw.type === "NM") {
      for (const line of raw.lines) {
        const match = /^(\d+) (.+)$/.exec(line);
        if (match) life.names.set(Number(match[1]), match[2]);
      }
    }
    const message = parseMessage(raw);
    if (message.type === "PU" && life.id < 0 && message.updates.length > 0) {
      const self = message.updates[message.updates.length - 1];
      life.id = self.id;
      life.displayId = self.displayId;
      life.pos = [self.x!, self.y!];
    } else if (message.type === "LN") {
      for (const l of message.lineages) life.eves.set(l.id, l.eveId);
    } else if (message.type === "PS") {
      for (const s of message.says) if (s.id === life.id) life.speech.push(s.text);
    }
  });
  assert.equal(await conn.connect(), "ACCEPTED");
  await waitFor(() => life.id > 0 && life.eves.has(life.id), "initial self and lineage updates");
  return life;
}

type Life = Awaited<ReturnType<typeof login>>;

async function advance(folder: string, seconds: number) {
  const read = () => readFileSync(path.join(folder, "mtsClockNow.txt"), "utf8").trim().split(/\s+/).map(Number);
  const target = Number((read()[0] + seconds).toFixed(3));
  const filename = path.join(folder, "mtsClockTarget.txt");
  writeFileSync(filename + ".tmp", target.toFixed(3));
  renameSync(filename + ".tmp", filename);
  await waitFor(() => { const [g, paused] = read(); return paused === 1 && g >= target - 0.001; }, "clock did not hold");
}

async function speak(folder: string, life: Life, words: string) {
  const before = life.speech.length;
  await advance(folder, 1.2);
  life.conn.send(`SAY 0 0 ${words}`);
  await advance(folder, 0.8);
  await waitFor(() => life.speech.length > before, `speech echo for ${words}`);
  assert.equal(life.speech.at(-1), words);
}

const studySeed = "818632245 2460700523";
async function runWorld(folder: string, assigned: boolean, check: (port: number) => Promise<void>, seed = studySeed) {
  const port = await unusedPort();
  const fd = openSync(path.join(folder, "server.log"), "a");
  const server = spawn(path.join(repo, "server/run.sh"), [build, folder], {
    stdio: ["ignore", fd, fd],
    env: {
      ...process.env, PORT_OVERRIDE: String(port), TURN_CLOCK: "1", TIME_SCALE: "0.2",
      MAP_SEED: seed, OHOL_SETTING_forceEveLocationX: "-300", OHOL_SETTING_forceEveLocationY: "470",
      OHOL_SETTING_mtsFounderOffsets: "0,0;5,0", OHOL_SETTING_mtsForceEveSpread: "0",
      OHOL_SETTING_forceEveAge: "22", OHOL_SETTING_forceAllPlayersEve: "1", OHOL_SETTING_mtsNoCooldownBypass: process.argv[3] === "--compare-game-random" ? "1" : "0",
      OHOL_SETTING_mtsEveBirthCooldownSeconds: "0", OHOL_SETTING_mtsBirthCooldownMinSeconds: "0",
      OHOL_SETTING_mtsBirthCooldownMaxSeconds: "0", OHOL_SETTING_mtsForceNameSeconds: "5000",
      OHOL_SETTING_mtsPlayerSaves: "1", OHOL_SETTING_mtsAssignFounderSurnames: assigned ? "1" : "0",
    },
  });
  closeSync(fd);
  const exited = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("exit", () => resolve());
  });
  try {
    // The listening socket opens after the boot-time clock data loads.
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 20000;
      function poll() {
        if (server.exitCode !== null || server.signalCode !== null) {
          reject(new Error(`Server exited. See ${folder}/server.log`));
          return;
        }
        const socket = net.createConnection(port, "127.0.0.1");
        socket.once("connect", () => { socket.destroy(); resolve(); });
        socket.once("error", err => Date.now() < deadline ? setTimeout(poll, 100) : reject(err));
      }
      poll();
    });
    await check(port);
  } finally {
    server.kill("SIGTSTP"); // graceful save, including disconnected players
    const timeout = setTimeout(() => server.kill("SIGKILL"), 10000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
}

async function scenario(assigned: boolean) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ohol-founder-names-"));
  const clients: Connection[] = [];
  async function player(port: number, n: number, reconnect = false) {
    const p = await login(port, n, reconnect);
    clients.push(p.conn);
    return p;
  }
  const expected = new Map<number, string>();
  let second = -1;
  try {
    await runWorld(dir, assigned, async port => {
      const a = await player(port, 1), b = await player(port, 2);
      assert.equal(a.eves.get(a.id), a.id);
      assert.equal(b.eves.get(b.id), b.id);
      assert.ok(Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1]) < 20);
      if (assigned) await waitFor(() => a.names.has(b.id) && b.names.has(a.id), "pending surname announcements");
      const before = new Map(a.names);
      await speak(dir, a, "YOU ARE SERA");
      await speak(dir, a, "YOU ARE EVE SERA");
      assert.deepEqual(a.names, before);
      assert.deepEqual(b.names, before);
      if (!assigned) {
        assert.equal(before.size, 0);
        await speak(dir, a, "I AM LUNA AMBER");
        await waitFor(() => b.names.get(a.id) === "LUNA AMBER", "legacy first-and-last self naming");
        return;
      }
      const firstFamily = before.get(a.id)!.slice(2), secondFamily = before.get(b.id)!.slice(2);
      assert.match(before.get(a.id)!, /^\? [A-Z]+$/);
      assert.match(before.get(b.id)!, /^\? [A-Z]+$/);
      assert.notEqual(firstFamily, secondFamily);
      await speak(dir, a, `I AM LUNA ${secondFamily} V`);
      assert.deepEqual(a.names, before);
      writeFileSync(path.join(dir, "settings/forceAllPlayersEve.ini"), "0");
      const child = await player(port, 3);
      const mother = child.eves.get(child.id) === a.id ? a : b;
      assert.equal(child.eves.get(child.id), mother.id);
      await speak(dir, mother, "YOU ARE MIRA");
      const childName = "MIRA " + before.get(mother.id)!.slice(2);
      await waitFor(() => child.names.get(child.id) === childName, "child inherits a surname before her mother chooses a first name");
      await speak(dir, a, "I AM EVE");
      await waitFor(() => b.names.get(a.id) === "EVE " + firstFamily, "EVE as an actual first name");
      second = b.id;
      expected.set(a.id, "EVE " + firstFamily).set(b.id, "? " + secondFamily).set(child.id, childName);
    });
    if (assigned) {
      await runWorld(dir, true, async port => {
        for (const n of [1, 2, 3]) {
          const p = await player(port, n, true);
          await waitFor(() => p.names.size === expected.size, "restored name snapshot");
          assert.deepEqual(p.names, expected);
          assert.ok(expected.has(p.id));
          if (p.id === second) {
            await speak(dir, p, "I AM LUNA");
            expected.set(second, expected.get(second)!.replace("? ", "LUNA "));
            await waitFor(() => p.names.get(second) === expected.get(second), "pending founder can name herself after restore");
          }
        }
        assert.equal(readFileSync(path.join(dir, "mtsFamilyNames.txt"), "utf8").trim().split("\n").length, 2);
      });
    }
    rmSync(dir, { recursive: true });
  } catch (err) {
    console.error(`Test world retained in ${dir}`);
    throw err;
  } finally {
    for (const c of clients) c.close();
  }
}

async function drawFamilies(seed: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ohol-family-random-"));
  const draws: { founders: { surname: string; display: number }[]; child: { family: number; display: number } }[] = [];
  try {
    for (const epoch of [0, 1]) {
      await runWorld(dir, true, async port => {
        const record = readFileSync(path.join(dir, "mtsGameplayRandomEpoch.txt"), "utf8").trim();
        assert.equal(record, `MTSGAMESEED 1 ${seed} ${epoch}`);
        const clients: Life[] = [];
        try {
          for (const n of [1, 2]) clients.push(await login(port, epoch * 3 + n));
          const [a, b] = clients;
          await waitFor(() => a.names.has(a.id) && b.names.has(b.id), "founder assignment");
          assert.equal(a.eves.get(a.id), a.id);
          assert.equal(b.eves.get(b.id), b.id);
          writeFileSync(path.join(dir, "settings/forceAllPlayersEve.ini"), "0");
          const child = await login(port, epoch * 3 + 3);
          clients.push(child);
          const family = child.eves.get(child.id)!;
          assert.notEqual(family, child.id, "third player should be a child");
          await advance(dir, 1.5);
          const save = readFileSync(path.join(dir, "playerSaves.txt"), "utf8");
          for (const c of clients) assert.ok(save.split("\n").some(line => line.startsWith("P ") && Number(line.split(" ")[2]) === c.id));
          draws.push({ founders: [a, b].map(f => ({ surname: f.names.get(f.id)!, display: f.displayId })),
            child: { family, display: child.displayId } });
        } finally {
          for (const c of clients) c.conn.close();
        }
      }, seed);
    }
    rmSync(dir, { recursive: true });
    return draws;
  } catch (err) {
    console.error(`Family draw test world retained in ${dir}`);
    throw err;
  }
}

if (process.argv[3] === "--compare-game-random") {
  const first = await drawFamilies(studySeed);
  await sleep(1100);
  const second = await drawFamilies(studySeed);
  const other = await drawFamilies("818632245 2460700524");
  assert.deepEqual(first, second, "changing only wall start affected family assignments");
  assert.notDeepEqual(first, other, "different terrain seed did not change the family draws");
  assert.notDeepEqual(first[0].founders, first[1].founders, "restart repeated the opening founder draws");
  console.log(JSON.stringify({ sameSeed: first, differentSeed: other }));
} else {
  await scenario(true);
  await scenario(false);
  console.log("Native founder naming, child inheritance, and same-life restore passed.");
}
