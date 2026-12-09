// From the repo root, run agents/node_modules/.bin/tsx server/tools/founder-languages-test.mjs
// after server/build.sh. A fresh local world, native sockets, no models (zzzzzzz-founder-languages.patch):
// the two founders who enter together understand each other from the first turn and may follow each other
// under mtsFollowLanguageFraction 0.95; a later Eve does not; a founder's baby understands what its mother does;
// the founder set and the maps are on disk for a restart.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Connection } from "../../agents/src/protocol/connection.ts";
import { parseMessage } from "../../agents/src/protocol/messages.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const args = process.argv.slice(2);
const build = path.resolve(args[0] ?? path.join(root, ".ohol-build"));
const defaultSeed = "818632245 2460700523";
// FOUNDER_TEST_MODE=mid-run: the setting is off at world start and switched on later: nobody may become a founder;
// mid-run-no-eve: the same, switched on when no Eve is alive (the world's first player has died): a new Eve is no
// founder either; restart-early: a restart inside the founders' window whose restore shifts the game time (the paused
// downtime) keeps the window open, so the second founder still joins
const mode = process.env.FOUNDER_TEST_MODE ?? "";
const midRun = mode === "mid-run" || mode === "mid-run-no-eve";
if (mode && !["mid-run", "mid-run-no-eve", "restart-early"].includes(mode)) throw Error("unknown FOUNDER_TEST_MODE " + mode);
const world = fs.mkdtempSync(path.join(os.tmpdir(), "ohol-founder-languages-"));
const settings = path.join(world, "settings");
const nowFile = path.join(world, "mtsClockNow.txt");
const log = fs.openSync(path.join(world, "server.log"), "w");
const sockets = [];
const reservation = net.createServer();
reservation.listen(0, "127.0.0.1");
await once(reservation, "listening");
const port = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
let server, ended;
function startServer() {
server = spawn(path.join(root, "server/run.sh"), [build, world], {
  stdio: ["ignore", log, log],
  env: {
    PATH: process.env.PATH, HOME: world, LC_ALL: "C", PORT_OVERRIDE: String(port),
    MAP_SEED: defaultSeed, TURN_CLOCK: "1", TIME_SCALE: "0.1",
    OHOL_SETTING_forceAllPlayersEve: "1", OHOL_SETTING_forceEveAge: "22",
    OHOL_SETTING_forceEveLocationX: "-300", OHOL_SETTING_forceEveLocationY: "470",
    OHOL_SETTING_mtsEveScatter: "1", OHOL_SETTING_mtsEveScatterStartCount: "2",
    OHOL_SETTING_mtsFounderOffsets: "0,0;5,0", OHOL_SETTING_mtsForceEveSpread: "0",
    OHOL_SETTING_mtsFreeNames: "1", OHOL_SETTING_mtsAssignFounderSurnames: "0",
    OHOL_SETTING_mtsForceNameSeconds: "5000", OHOL_SETTING_mtsEveBirthCooldownSeconds: "0",
    OHOL_SETTING_mtsNoCooldownBypass: "0", OHOL_SETTING_mtsBirthCooldownMinSeconds: "0",
    OHOL_SETTING_mtsBirthCooldownMaxSeconds: "0", OHOL_SETTING_minActivePlayersForLanguages: "1",
    // the pilot's learning by living together (shared.env / server settings): on, a tick every 6 game seconds
    OHOL_SETTING_mtsLangFullSeconds: "300",
    OHOL_SETTING_mtsLangTickSeconds: "6", OHOL_SETTING_mtsLangLog: "0",
    OHOL_SETTING_mtsFollowLanguageFraction: "0.95",
    OHOL_SETTING_mtsFounderLanguagesShared: midRun ? "0" : "1",
  },
});
ended = once(server, "exit");
}
startServer();
async function stopServer() {
  for (const conn of sockets.splice(0)) conn.close();
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTSTP");
    const timer = setTimeout(() => server.kill("SIGKILL"), 5000);
    try { await ended; } finally { clearTimeout(timer); }
  }
}
let passed = false;

async function until(test, label, timeout = 7000) {
  const end = Date.now() + timeout;
  do {
    if (server.exitCode !== null || server.signalCode !== null) throw Error("native server exited");
    if (await test()) return;
    await sleep(40);
  } while (Date.now() < end);
  throw Error(label);
}
function setSetting(name, value) {
  const filename = path.join(settings, name + ".ini");
  fs.writeFileSync(filename + ".tmp", value);
  fs.renameSync(filename + ".tmp", filename);
}
async function advance(seconds) {
  const read = () => fs.readFileSync(nowFile, "utf8").trim().split(/\s+/).map(Number);
  const target = read()[0] + seconds;
  const filename = path.join(world, "mtsClockTarget.txt");
  fs.writeFileSync(filename + ".tmp", target.toFixed(3));
  fs.renameSync(filename + ".tmp", filename);
  await until(() => {
    const [time, paused] = read();
    return paused && time >= target - 0.001;
  }, "game clock did not advance", 10000);
}
async function login(label) {
  const conn = new Connection({ host: "127.0.0.1", port, email: label + "@local.invalid" });
  sockets.push(conn);
  conn.on("error", error => console.error("Client socket:", error.message));
  const life = { conn, id: null, names: new Map(), leaders: new Map(), lineages: new Map(), heard: [], notices: [] };
  conn.on("message", raw => {
    const m = parseMessage(raw);
    if (m.type === "PU" && life.id == null && m.updates.length) life.id = m.updates.at(-1).id;
    if (m.type === "NM") for (const n of m.names) life.names.set(n.id, [n.first, n.last].filter(Boolean).join(" "));
    if (m.type === "LN") for (const l of m.lineages) life.lineages.set(l.id, l);
    if (m.type === "FW") for (const f of m.follows) life.leaders.set(f.followerId, f.leaderId);
    if (m.type === "PS") life.heard.push(...m.says);
    if (m.type === "MS") life.notices.push(m.text);
  });
  assert.equal(await conn.connect(), "ACCEPTED");
  await until(() => life.lineages.has(life.id), "missing lineage for " + label);
  return life;
}
async function say(speaker, words) {
  await advance(1.2); // one game second between utterances
  const from = speaker.heard.length;
  speaker.conn.send("SAY 0 0 " + words);
  await advance(0.8);
  await until(() => speaker.heard.slice(from).some(h => h.id === speaker.id), "missing echo for " + words);
}
function hasLeader(follower, leader) { return (follower.leaders.get(follower.id) ?? -1) === (leader?.id ?? -1); }
async function refuses(speaker, words) {
  const before = speaker.notices.length;
  await say(speaker, words);
  await advance(8); // private game notices are queued if two arrive within 7 game seconds
  await until(() => speaker.notices.slice(before).some(n => n.includes("UNDERSTAND EACH OTHER BETTER")), "no refusal for " + words);
  assert.ok(hasLeader(speaker, null), "refused declaration created a link");
}

async function worldUp() {
  await until(async () => {
    if (!fs.existsSync(nowFile)) return false;
    return new Promise(resolve => {
      const probe = net.createConnection({ host: "127.0.0.1", port });
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", () => resolve(false));
    });
  }, "world did not start", 45000);
}

async function checkMidRun() {
  await worldUp();
  fs.writeFileSync(path.join(world, "contentSettings", "raceSpecialBiomes.ini"), "");
  await advance(1);
  const a = await login("founder-a"), b = await login("founder-b");
  await advance(2);
  await say(a, "I AM TASHA PINE");
  // the world runs on for longer than the founders' window, then the setting is switched on
  for (let i = 0; i < 14; i++) await advance(10);
  setSetting("mtsFounderLanguagesShared", "1");
  await advance(3);
  const set = fs.readFileSync(path.join(world, "mtsFounderLanguages.txt"), "utf8");
  assert.doesNotMatch(set, /^F /m, "a living Eve became a founder mid-run: " + set);
  assert.match(set, /^C$/m);
  const before = b.heard.length;
  await say(a, "HELLO FRIEND CAN YOU BRING BERRIES HOME TO MY FAMILY");
  await until(() => b.heard.slice(before).some(h => h.id === a.id), "no speech heard");
  assert.notEqual(b.heard.slice(before).find(h => h.id === a.id).text, "HELLO FRIEND CAN YOU BRING BERRIES HOME TO MY FAMILY", "founders understood each other after a mid-run switch");
  console.log("Switched on mid-run: no founders, speech still scrambled.");
}

// a restart: SIGTSTP saves the players; `jump` game seconds pass while the server is down (the game clock file moved
// on, as the time-scale clock does in real time), which the player-saves restore shifts every saved time by
async function restart(jump = 0) {
  await stopServer();
  if (jump) {
    const clock = path.join(world, "mtsClockGame.txt");
    fs.writeFileSync(clock, (Number(fs.readFileSync(clock, "utf8").trim()) + jump).toFixed(6) + "\n");
  }
  fs.rmSync(nowFile, { force: true });
  startServer();
  await worldUp();
  await advance(1);
}

async function checkMidRunNoEve() {
  await worldUp();
  fs.writeFileSync(path.join(world, "contentSettings", "raceSpecialBiomes.ini"), "");
  await advance(1);
  const a = await login("founder-a");
  await advance(2);
  // the world's first player dies (a restored player may end itself: player-saves.patch mtsEndRestored)
  await restart();
  const a2 = await login("founder-a");
  assert.equal(a2.id, a.id, "player saves should restore founder a");
  a2.conn.send("DIE 0 0");
  const logFile = path.join(world, "log.txt");
  await until(async () => (await advance(0.5), true) && new RegExp(`restored player ${a.id} \\(.*\\) ended by`).test(fs.readFileSync(logFile, "utf8")), "founder a did not die", 20000);
  // no Eve alive; the world runs on past the founders' window, then the setting is switched on and a new Eve arrives
  for (let i = 0; i < 14; i++) await advance(10);
  setSetting("mtsFounderLanguagesShared", "1");
  await advance(2);
  const late = await login("late-eve");
  assert.equal(late.lineages.get(late.id).eveId, late.id);
  await advance(3);
  const set = fs.readFileSync(path.join(world, "mtsFounderLanguages.txt"), "utf8");
  assert.doesNotMatch(set, /^F /m, "a new Eve became a founder in an old world: " + set);
  assert.match(set, /^T /m);
  assert.match(set, /^C$/m);
  console.log("Switched on with no Eve alive in an old world: no founders.");
}

async function checkRestartEarly() {
  await worldUp();
  fs.writeFileSync(path.join(world, "contentSettings", "raceSpecialBiomes.ini"), "");
  await advance(1);
  const a = await login("founder-a");
  await advance(5);
  assert.match(fs.readFileSync(path.join(world, "mtsFounderLanguages.txt"), "utf8"), new RegExp(`^F ${a.id} `, "m"));
  // 500 game seconds of downtime, paused by the restore: the world is still 6 s old
  await restart(500);
  const a2 = await login("founder-a");
  assert.equal(a2.id, a.id, "player saves should restore founder a");
  assert.match(fs.readFileSync(path.join(world, "log.txt"), "utf8"), /game time shifted by (49\d|50\d) s/);
  const b = await login("founder-b");
  await advance(3);
  const set = fs.readFileSync(path.join(world, "mtsFounderLanguages.txt"), "utf8");
  assert.match(set, new RegExp(`^F ${b.id} ${b.id}$`, "m"), "the second founder did not join after an early restart: " + set);
  assert.match(set, /^C$/m);
  console.log("A restart inside the founders' window kept it open: the second founder joined.");
}

async function checkWorld() {
  if (mode === "mid-run-no-eve") return checkMidRunNoEve();
  if (mode === "restart-early") return checkRestartEarly();
  if (midRun) return checkMidRun();
  await worldUp();
  // no polylingual race: the language barrier alone decides
  const racesFile = path.join(world, "contentSettings", "raceSpecialBiomes.ini");
  fs.writeFileSync(racesFile, "");
  await advance(1);
  const a = await login("founder-a"), b = await login("founder-b");
  assert.equal(a.lineages.get(a.id).eveId, a.id);
  assert.equal(b.lineages.get(b.id).eveId, b.id);
  await advance(2);
  await say(a, "I AM TASHA PINE");
  await say(b, "I AM NORA ELM");
  await until(() => b.names.get(a.id) === "TASHA PINE" && a.names.get(b.id) === "NORA ELM", "both founders must have their chosen names");

  const greeting = "HELLO FRIEND CAN YOU BRING BERRIES HOME TO MY FAMILY";
  const heardBy = async (listener, speaker) => {
    const before = listener.heard.length;
    await say(speaker, greeting);
    await until(() => listener.heard.slice(before).some(h => h.id === speaker.id), "no speech heard");
    return listener.heard.slice(before).find(h => h.id === speaker.id).text;
  };
  assert.equal(await heardBy(b, a), greeting, "founders understand each other from the start");
  assert.equal(await heardBy(a, b), greeting);
  await say(b, "I FOLLOW YOU");
  await until(() => hasLeader(b, a), "a founder could not follow another founder under the 0.95 gate");
  await say(b, "I FOLLOW MYSELF");
  await until(() => hasLeader(b, null), "self-unfollow");
  console.log("Two founders understood each other and could follow from the first turn.");

  // the set is on disk and closed (two of two), the maps too
  const set = fs.readFileSync(path.join(world, "mtsFounderLanguages.txt"), "utf8");
  assert.match(set, new RegExp(`^F ${a.id} ${a.id}$`, "m"));
  assert.match(set, new RegExp(`^F ${b.id} ${b.id}$`, "m"));
  assert.match(set, /^C$/m);
  const maps = fs.readFileSync(path.join(world, "mtsLanguageLearning.txt"), "utf8").trim().split("\n");
  for (const id of [a.id, b.id]) {
    const line = maps.find(l => l.startsWith(`M ${id} `));
    assert.ok(line, "no saved map for founder " + id);
    assert.ok(!line.split(" ").slice(5).join("").includes("0"), "a founder's saved map is not full");
  }

  // a later Eve is no founder: she learns as anyone does
  setSetting("mtsEveScatter", "0"); // she appears at the forced Eve spot, within earshot
  const late = await login("late-eve");
  assert.equal(late.lineages.get(late.id).eveId, late.id);
  await advance(2);
  assert.notEqual(await heardBy(late, a), greeting, "a later Eve understood a founder at once");
  await refuses(late, "I FOLLOW TASHA PINE");
  assert.doesNotMatch(fs.readFileSync(path.join(world, "mtsFounderLanguages.txt"), "utf8"), new RegExp(`^F ${late.id} `, "m"));
  console.log("A later Eve heard scrambled speech and was refused.");

  // children of both founder families, with the learning tick running (it makes their first maps blank: no parent)
  setSetting("forceAllPlayersEve", "0");
  const kids = new Map();
  for (let i = 0; i < 8 && (!kids.has(a.id) || !kids.has(b.id)); i++) {
    const k = await login("child-" + i);
    const mother = k.lineages.get(k.id).ancestors[0];
    if ((mother === a.id || mother === b.id) && !kids.has(mother)) kids.set(mother, k);
    await advance(1);
  }
  assert.ok(kids.has(a.id) && kids.has(b.id), "no child of each founder");
  const ka = kids.get(a.id), kb = kids.get(b.id);
  await advance(14); // two learning ticks and founder steps
  assert.equal(await heardBy(ka, b), greeting, "founder a's baby did not understand founder b");
  assert.equal(await heardBy(kb, a), greeting, "founder b's baby did not understand founder a");
  // the two children's own maps for the pair are full, so the follow gate (the union of both maps against
  // mtsFollowLanguageFraction 0.95) passes between them; a baby can't say "I FOLLOW ..." itself (the server cuts a
  // baby's speech to a letter a year), so the gate is checked on the maps it reads
  const kidMaps = fs.readFileSync(path.join(world, "mtsLanguageLearning.txt"), "utf8").trim().split("\n");
  for (const k of [ka, kb]) {
    const line = kidMaps.find(l => l.startsWith(`M ${k.id} `));
    assert.ok(line, "no saved map for child " + k.id);
    assert.ok(!line.split(" ").slice(5).join("").includes("0"), "child " + k.id + "'s map is not full: " + line.slice(0, 60));
  }
  // their mothers' family members also pass the real follow gate: founder b follows founder a's child
  await say(a, "YOU ARE MIRA");
  await until(() => !!b.names.get(ka.id), "founder a could not name her baby");
  await say(b, "I FOLLOW " + b.names.get(ka.id));
  await until(() => hasLeader(b, ka), "a founder could not follow the other founder's child under the 0.95 gate");
  await say(b, "I FOLLOW MYSELF");
  await until(() => hasLeader(b, null), "self-unfollow");
  console.log("Children of both founder families understood the other family, with full maps, while learning ran.");

  // a restart: the founder set comes back from mtsFounderLanguages.txt, and the founders (restored by player saves)
  // understand each other again even without the saved maps
  await stopServer();
  fs.rmSync(path.join(world, "mtsLanguageLearning.txt"), { force: true });
  fs.rmSync(nowFile, { force: true });
  startServer();
  await worldUp();
  await advance(1);
  const a2 = await login("founder-a"), b2 = await login("founder-b");
  assert.equal(a2.id, a.id, "player saves should restore founder a");
  assert.equal(b2.id, b.id, "player saves should restore founder b");
  await advance(2);
  assert.equal(await heardBy(b2, a2), greeting, "founders understand each other after a restart");
  assert.match(fs.readFileSync(path.join(world, "log.txt"), "utf8"), /MTS founder languages: 2 founders loaded from mtsFounderLanguages\.txt \(closed\)/);
  console.log("After a restart the founder set was loaded and the founders still understood each other.");
}

try {
  await checkWorld();
  passed = true;
} finally {
  await stopServer();
  fs.closeSync(log);
  if (passed) fs.rmSync(world, { recursive: true });
  else console.error("Native smoke artifacts:", world);
}
