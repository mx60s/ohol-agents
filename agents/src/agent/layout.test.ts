// OBS_LAYOUT: "current" stays byte for byte what it was; "stable" shows the same facts in a cache-friendly order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildObservation, lifeTurnEpoch, renderObservation } from "./observe.ts";
import { observationFacts, parseObservation, stampClockForTurns } from "./layout.ts";
import { CYCLE_MS, T0, campAt, gameData, scenarios } from "./layout-fixtures.ts";
import { lifeSequences, prefixShare, replayLife, sharedPrefix, type LoggedDecision } from "../tools/layout-replay.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

test("layout current: byte for byte the observation recorded before the layouts existed", () => {
  const golden = JSON.parse(readFileSync(path.join(here, "fixtures", "layout-golden.json"), "utf8")) as { name: string; observation: string }[];
  const sc = scenarios();
  assert.equal(golden.length, sc.length);
  for (const [i, s] of sc.entries()) {
    const { g, o } = s.build();
    assert.equal(buildObservation(g.world, gameData(), o), golden[i].observation, s.name);
    assert.equal(buildObservation(g.world, gameData(), { ...o, layout: "current" }), golden[i].observation, s.name);
  }
});

test("layout stable: the same facts as current on every synthetic turn, times as turn numbers", () => {
  for (const s of scenarios()) {
    const { g, o } = s.build();
    const cur = buildObservation(g.world, gameData(), o);
    const st = buildObservation(g.world, gameData(), { ...o, layout: "stable", turnEpoch: T0 });
    assert.notEqual(cur, st);
    const a = observationFacts(cur, "current", s.turn), b = observationFacts(st, "stable");
    assert.equal(b.nowTurn, s.turn, `${s.name}: the NOW heading states the turn`);
    assert.deepEqual(b.facts, a.facts, s.name);
    assert.doesNotMatch(st, /turns? ago|just now|just set/, `${s.name}: no relative stamps left`);
    // the parts in order: stable first, NOW, then what changes every turn
    const order = ["== YOU ==", "== YOUR PAST YEARS ==", "== THINGS YOU CHOSE TO REMEMBER ==", "== YOUR LAST ACTIONS ==", "== NOW: turn", "== PEOPLE ==", "== HEARD ==", "== THINGS (within"];
    const at = order.map((h) => st.indexOf(h)).filter((i) => i >= 0);
    assert.deepEqual(at, [...at].sort((x, y) => x - y), s.name);
  }
});

test("layout stable: an event reads the same on later turns; the agent can still tell how long ago (now - stamp)", () => {
  const { g: g1, o: o1 } = campAt(30, { kept: 25 });
  const { g: g2, o: o2 } = campAt(31, { kept: 25 });
  const s1 = buildObservation(g1.world, gameData(), { ...o1, layout: "stable", turnEpoch: T0 });
  const s2 = buildObservation(g2.world, gameData(), { ...o2, layout: "stable", turnEpoch: T0 });
  assert.match(s2, /^== NOW: turn 31 ==$/m);
  assert.match(s2, /^1\. \(turn -5\) memory 1$/m, "kept memory stamped once, never re-dated");
  assert.match(s1, /^- turn 25: use \(25, 3\) -> /m);
  assert.match(s2, /^- turn 25: use \(25, 3\) -> /m);
  const c2 = buildObservation(g2.world, gameData(), o2);
  assert.match(c2, /^- 6 turns ago: use \(25, 3\) -> /m, "31 - 25 = 6, as current says");
  // YOU, PAST YEARS and the 25 memories are the same text on both turns: the shared prefix reaches YOUR LAST ACTIONS
  assert.ok(sharedPrefix(s1, s2) >= s2.indexOf("== YOUR LAST ACTIONS =="));
  const c1 = buildObservation(g1.world, gameData(), o1);
  assert.ok(sharedPrefix(c1, c2) < c2.indexOf("== HEARD =="), "current: the stamps change in the first history section");
  assert.ok(sharedPrefix(c1, c2) < sharedPrefix(s1, s2));
});

test("layout stable: goal and children stamps", () => {
  const { g, o } = campAt(12, { child: true });
  const st = buildObservation(g.world, gameData(), { ...o, layout: "stable", turnEpoch: T0 });
  assert.match(st, /^Your current goal \(set at turn 9\): gather berries$/m);
  assert.match(st, /last seen at \(40,40\), 30 tiles away, at turn 6\./);
  const cur = buildObservation(g.world, gameData(), o);
  assert.match(cur, /^Your current goal \(set 3 turns ago\): gather berries$/m);
  assert.match(cur, /last seen at \(40,40\), 30 tiles away, 6 turns ago\./);
});

test("lifeTurnEpoch: turns lived this life (an Eve from 14, a baby from 0), now on a whole turn", () => {
  const clock = { cycleMs: CYCLE_MS, timeScale: 1, lockstep: true };
  const now = 5_000_000;
  assert.equal(lifeTurnEpoch(14, true, now, clock), now);
  assert.equal(lifeTurnEpoch(15, true, now, clock), now - 25 * CYCLE_MS, "25 turns a year at 2.4 s a turn");
  assert.equal(lifeTurnEpoch(1.02, false, now, clock), now - 26 * CYCLE_MS, "25.5 rounds to 26");
  assert.equal((now - lifeTurnEpoch(33.3, false, now, clock)) % CYCLE_MS, 0);
});

function fixtureLives(): LoggedDecision[][] {
  return JSON.parse(gunzipSync(readFileSync(path.join(here, "fixtures", "shakedown-lives.json.gz"))).toString("utf8"));
}

function checkLogged(lives: LoggedDecision[][]) {
  for (const life of lives) {
    const turns = replayLife(life);
    turns.forEach((t, i) => {
      assert.equal(t.current, life[i].observation, "parsing a logged observation and writing it as current gives it back byte for byte");
      assert.deepEqual(observationFacts(t.stable, "stable"), observationFacts(t.current, "current", t.turn), `${life[0].agentId} decision ${i}`);
    });
  }
  return lives.map(replayLife);
}

test("logged observations (shakedown fixture): stable shows the same facts, and consecutive prompts share more", () => {
  const replays = checkLogged(fixtureLives());
  const cur = prefixShare(replays, "current"), st = prefixShare(replays, "stable");
  assert.ok(st.obsShare > cur.obsShare, `stable ${st.obsShare.toFixed(3)} vs current ${cur.obsShare.toFixed(3)}`);
});

const SHAKEDOWN = path.join(process.env.HOME ?? "", "ohol-shakedown-run", "logs");
test("logged observations (all shakedown logs, when present): same facts turn by turn; shared-prefix fraction", { skip: !existsSync(SHAKEDOWN) }, () => {
  const { readdirSync } = require_fs();
  const dirs = readdirSync(SHAKEDOWN).filter((d: string) => d.startsWith("shake1")).map((d: string) => path.join(SHAKEDOWN, d));
  const lives = lifeSequences(dirs).map((l) => l.decisions);
  assert.ok(lives.reduce((s, l) => s + l.length, 0) > 600);
  const replays = checkLogged(lives);
  const cur = prefixShare(replays, "current"), st = prefixShare(replays, "stable");
  console.log(`shared leading text of consecutive prompts (system + observation): current ${(100 * cur.share).toFixed(1)}%, stable ${(100 * st.share).toFixed(1)}%; of the observation alone: current ${(100 * cur.obsShare).toFixed(1)}%, stable ${(100 * st.obsShare).toFixed(1)}%`);
  assert.ok(st.share > cur.share);
});

function require_fs() {
  return { readdirSync: (d: string) => (spawnSync("ls", [d], { encoding: "utf8" }).stdout as string).split("\n").filter(Boolean) };
}

test("parseObservation refuses an unknown section, so a format change can't slip through the replay", () => {
  assert.throws(() => parseObservation("== YOU ==\n#1 X (woman, 20), an Eve (first of a family).\nNo Home Marker known.\n\n== SOMETHING NEW ==\nx", 10), /unknown section/);
  const b = parseObservation("== YOU ==\n#1 X (woman, 20), an Eve (first of a family).\nNo Home Marker known.\n\n== HEARD ==\n- 2 turns ago, you: \"HI\"", 10);
  assert.equal(renderObservation(b, "stable", stampClockForTurns(10)), "== YOU ==\n#1 X (woman, 20), an Eve (first of a family).\n\n== NOW: turn 10 ==\nNo Home Marker known.\n\n== HEARD ==\n- turn 8, you: \"HI\"");
});

test("OBS_LAYOUT: anything but current or stable stops the start", () => {
  const run = (v: string) => spawnSync(process.execPath, ["--import", "tsx", "-e", "await import('./src/config.ts')"], { cwd: path.resolve(here, "../.."), env: { ...process.env, OHOL_NO_DOTENV: "1", OBS_LAYOUT: v }, encoding: "utf8" });
  assert.equal(run("stable").status, 0);
  const bad = run("append");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /OBS_LAYOUT must be "current" or "stable"/);
});
