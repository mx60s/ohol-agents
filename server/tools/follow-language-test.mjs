// From the repo root, run agents/node_modules/.bin/tsx server/tools/follow-language-test.mjs
// after server/build.sh. This uses a fresh local world, native sockets, and no models.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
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
if (args[1] === "--compare-dialects") {
  async function coldGreeting(seed) {
    const script = fileURLToPath(import.meta.url);
    const result = await promisify(execFile)(process.execPath, [...process.execArgv, script, build, "--cold-greeting", seed]);
    return JSON.parse(result.stdout.trim());
  }
  const first = await coldGreeting(defaultSeed);
  await sleep(1100); // distinguish the wall-second seeds the stock game would use
  const second = await coldGreeting(defaultSeed);
  const other = await coldGreeting("818632245 2460700524");
  assert.deepEqual(first, second, "same terrain and founders changed the dialect between starts");
  assert.deepEqual(first.founders, other.founders);
  assert.notEqual(first.heard, other.heard, "changing terrain seed should change the dialect");
  console.log(JSON.stringify({ sameSeed: [first.heard, second.heard], differentSeed: other.heard, founders: first.founders }));
  process.exit(0);
}
const world = fs.mkdtempSync(path.join(os.tmpdir(), "ohol-follow-language-"));
const settings = path.join(world, "settings");
const nowFile = path.join(world, "mtsClockNow.txt");
const log = fs.openSync(path.join(world, "server.log"), "w");
const sockets = [];
const reservation = net.createServer();
reservation.listen(0, "127.0.0.1");
await once(reservation, "listening");
const port = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
const server = spawn(path.join(root, "server/run.sh"), [build, world], {
  stdio: ["ignore", log, log],
  env: {
    PATH: process.env.PATH, HOME: world, LC_ALL: "C", PORT_OVERRIDE: String(port),
    MAP_SEED: args[2] ?? defaultSeed, TURN_CLOCK: "1", TIME_SCALE: "0.1",
    OHOL_SETTING_forceAllPlayersEve: "1", OHOL_SETTING_forceEveAge: "22",
    OHOL_SETTING_forceEveLocationX: "-300", OHOL_SETTING_forceEveLocationY: "470",
    OHOL_SETTING_mtsEveScatter: "1", OHOL_SETTING_mtsEveScatterStartCount: "2",
    OHOL_SETTING_mtsFounderOffsets: "0,0;5,0", OHOL_SETTING_mtsForceEveSpread: "0",
    OHOL_SETTING_mtsFreeNames: "1", OHOL_SETTING_mtsAssignFounderSurnames: "0",
    OHOL_SETTING_mtsForceNameSeconds: "5000", OHOL_SETTING_mtsEveBirthCooldownSeconds: "0",
    OHOL_SETTING_mtsNoCooldownBypass: "0", OHOL_SETTING_mtsBirthCooldownMinSeconds: "0",
    OHOL_SETTING_mtsBirthCooldownMaxSeconds: "0", OHOL_SETTING_minActivePlayersForLanguages: "1",
    OHOL_SETTING_mtsLangFullSeconds: "0",
    OHOL_SETTING_mtsLangTickSeconds: "1", OHOL_SETTING_mtsLangLog: "1",
    OHOL_SETTING_mtsFollowLanguageFraction: "0.95",
  },
});
const ended = once(server, "exit");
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

async function checkWorld() {
  await until(async () => {
    if (!fs.existsSync(nowFile)) return false;
    return new Promise(resolve => {
      const probe = net.createConnection({ host: "127.0.0.1", port });
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", () => resolve(false));
    });
  }, "world did not start", 45000);
  // This is a game-content setting, separate from server settings. In the
  // actual game one race is polylingual; isolate the language barrier first.
  const racesFile = path.join(world, "contentSettings", "raceSpecialBiomes.ini");
  fs.writeFileSync(racesFile, "");
  await advance(1);
  const a = await login("leader"), b = await login("follower");
  assert.equal(a.lineages.get(a.id).eveId, a.id);
  assert.equal(b.lineages.get(b.id).eveId, b.id);
  await say(a, "I AM TASHA PINE");
  await say(b, "I AM NORA ELM");
  await until(() => b.names.get(a.id) === "TASHA PINE" && a.names.get(b.id) === "NORA ELM", "both founders must have their chosen names");

  const greeting = "HELLO FRIEND CAN YOU BRING BERRIES HOME TO MY FAMILY";
  const before = b.heard.length;
  await say(a, greeting);
  await until(() => b.heard.slice(before).some(h => h.id === a.id), "strangers did not hear ordinary speech");
  const heard = b.heard.slice(before).find(h => h.id === a.id).text;
  assert.notEqual(heard, greeting, "strangers should hear different words");
  if (args[1] === "--cold-greeting") {
    console.log(JSON.stringify({ founders: [a.id, b.id], heard }));
    return;
  }
  await refuses(b, "I FOLLOW YOU");
  await refuses(b, "I FOLLOW TASHA PINE");

  // With the opt-in absent, stock allows a cross-family link immediately.
  fs.unlinkSync(path.join(settings, "mtsFollowLanguageFraction.ini"));
  await say(b, "I FOLLOW TASHA PINE");
  await until(() => hasLeader(b, a), "stock voluntary follow failed");
  const instruction = "GATHER BERRIES FOR THE CHILDREN";
  await say(a, "ORDER, " + instruction);
  await advance(8);
  await until(() => b.notices.some(n => n.startsWith("ORDER FROM YOUR")), "stock order was not delivered");
  const order = b.notices.find(n => n.startsWith("ORDER FROM YOUR"));
  assert.ok(order.includes("TASHA PINE"), "order header did not identify its original issuer");
  assert.ok(!order.includes(instruction), "unknown language leaked the actual order body");

  setSetting("mtsFollowLanguageFraction", "0.95");
  assert.ok(hasLeader(b, a), "an existing link should survive enabling the gate");
  await say(b, "I FOLLOW MYSELF");
  await until(() => hasLeader(b, null), "self-unfollow was blocked");
  await refuses(b, "I FOLLOW YOU");

  // Any race can be configured as polylingual. Stock speech and the gate
  // should then agree these same two people already understand each other.
  const allRaces = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map(r => r + " -1 X").join("\n");
  fs.writeFileSync(racesFile, allRaces);
  await advance(1);
  const beforeClear = b.heard.length;
  await say(a, greeting);
  await until(() => b.heard.slice(beforeClear).some(h => h.id === a.id && h.text === greeting), "polylingual greeting was scrambled");
  await say(b, "I FOLLOW YOU");
  await until(() => hasLeader(b, a), "stock polylingual ability did not permit following");
  await say(b, "I FOLLOW MYSELF");
  await until(() => hasLeader(b, null), "could not leave polylingual leader");
  fs.writeFileSync(racesFile, "");
  await advance(1);

  // Let these two people learn organically using the real native learning step,
  // with a faster calibration so the smoke test does not simulate five minutes.
  setSetting("mtsLangFullSeconds", "4");
  await advance(2);
  await advance(12);
  await until(() => fs.existsSync(path.join(world, "mtsLanguageLearning.txt")), "no native learning maps");
  await say(b, "I FOLLOW YOU");
  await until(() => hasLeader(b, a), "learned strangers could not follow");
  console.log("Distinct founding lineages heard a greeting, failed both cold follow commands, and could follow after learning.");
  console.log("Stock order received before learning:", order);

  // Turn ordinary learning off for the birth. The child's leader comes from the
  // mother's link if she has one, otherwise from the mother herself.
  setSetting("mtsLangFullSeconds", "0");
  setSetting("forceAllPlayersEve", "0");
  const child = await login("child");
  const parent = child.lineages.get(child.id).ancestors[0];
  assert.ok(parent === a.id || parent === b.id, "third login should be a child");
  await until(() => hasLeader(child, a), "baby did not inherit the expected leader");
  const mother = parent === a.id ? a : b;
  await say(mother, "YOU ARE MIRA");
  await until(() => !!a.names.get(child.id), "could not name the same-family target");
  await say(mother, "I FOLLOW " + a.names.get(child.id));
  await until(() => hasLeader(mother, child), "same-family voluntary follow was blocked");
  console.log("Birth inheritance and a same-family declaration both passed.");
}

try {
  await checkWorld();
  passed = true;
} finally {
  for (const conn of sockets) conn.close();
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTSTP");
    const timer = setTimeout(() => server.kill("SIGKILL"), 5000);
    try { await ended; } finally { clearTimeout(timer); }
  }
  fs.closeSync(log);
  if (passed) fs.rmSync(world, { recursive: true });
  else console.error("Native smoke artifacts:", world);
}
