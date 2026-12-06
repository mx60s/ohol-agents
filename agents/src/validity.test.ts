// The validity rule with the turn clock (docs/data-format.md "Validity"): a frozen pause is recorded per life but flags
// nobody; missed turns, a hunger death soon after one, a body that came back changed, lost memory or a life not given
// back do. No game, no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config, type Config } from "./config.ts";
import { EventLog } from "./events.ts";
import { Population } from "./population.ts";
import { LifeStore } from "./lifestore.ts";
import { LlmHealth } from "./agent/llm.ts";
import { legacyGenome } from "./test-helpers.ts";
import { HOLD_RECORD_MS, MISSED_TURNS_FLAG } from "./lives.ts";
import type { GameData } from "./game/gameData.ts";

function world() {
  const dir = mkdtempSync(path.join(tmpdir(), "validity-"));
  let now = 1_800_000_000_000;
  const health = new LlmHealth(() => now);
  const cfg: Config = { ...config, logDir: dir, runId: "v", llmBaseUrl: "http://127.0.0.1:9", llmApiKey: "k", llmModel: "m", llmOutagePauseMs: 60_000, continuous: true, turnClock: true };
  const lives = new LifeStore({ logDir: dir, genome: legacyGenome(["x"], 0.1, 1), traitSource: "mock", gameClockLags: true });
  const log = new EventLog(dir, "v");
  lives.attach(log, "v");
  const pop = new Population(cfg, {} as GameData, log, { llmHealth: health, lives, alert: () => {} });
  pop.started = true;
  const P = pop as unknown as Record<string, any>;
  let acts = 100;
  let game = 5000;
  P.turns = { get acts() { return acts; }, info: () => ({ gameTime: game }), gameTimeNow: () => game, stop: async () => {} };
  const closed: string[] = [];
  for (const [id, pid] of [["a01", 1], ["a02", 2], ["a03", 3]] as const) {
    log.emitEvent("birth", { agentId: id, playerId: pid, text: "birth", data: { playerId: pid, eve: true, generation: 1, age: 14 } });
    pop.agents.push({ id, status: "alive", world: { selfId: pid }, conn: { close: () => closed.push(id) }, turnStatus: () => ({ ready: true, life: 1, baby: false, news: false }), stop: () => {} } as never);
  }
  const outages = () => readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { dir, pop, P, lives, log, health, closed, outages, setNow: (t: number) => (now = t), now: () => now, act: (n: number) => ((acts += n), (game += n * cfg.turnGameS)), restartActs: () => (acts = 0) };
}

test("with the turn clock an outage pause freezes the world: nobody disconnected, nobody flagged, each life records the pause", async () => {
  const w = world();
  try {
    await assert.rejects(w.pop.llm.chat([{ role: "user", content: "hi" }]));
    w.setNow(w.now() + 61_000);
    w.pop.checkOutage(w.now());
    assert.ok(w.pop.outage, "paused");
    assert.match(w.pop.outage!.reason, /the world is frozen until it recovers/);
    assert.deepEqual(w.closed, [], "connections stay open");
    for (const id of ["v:1", "v:2", "v:3"]) assert.equal(w.lives.get(id)!.validForStudy, true);
    // the resume (as checkOutage does when the provider is back)
    w.P.endOutage(w.now() + 600_000);
    const r = w.lives.get("v:1")!;
    assert.equal(r.validForStudy, true);
    assert.equal(r.interruptions!.pauses, 1);
    assert.equal(r.interruptions!.pausedMs, 600_000);
    const res = w.outages().find((o) => o.event === "resumed")!;
    assert.equal(res.lives, 3);
    assert.equal(res.frozen, true);
  } finally {
    w.pop.halt("over");
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("missed turns flag a life at MISSED_TURNS_FLAG; a hunger death within HUNGER_AFTER_TURNS turns of game time of one flags it too", () => {
  const w = world();
  try {
    for (let i = 0; i < MISSED_TURNS_FLAG - 1; i++) w.pop.noteMissed("a01");
    assert.equal(w.lives.get("v:1")!.validForStudy, true);
    w.pop.noteMissed("a01");
    assert.deepEqual(w.lives.get("v:1")!.interruptions!.reasons, ["missed-turns"]);
    // a02 misses one turn, then dies of hunger 10 act windows later; a03 dies of hunger with no missed turn
    w.pop.noteMissed("a02");
    w.act(10);
    w.log.emitEvent("death", { agentId: "a02", playerId: 2, text: "death", data: { playerId: 2, age: 20, reason: "reason_hunger" } });
    w.log.emitEvent("death", { agentId: "a03", playerId: 3, text: "death", data: { playerId: 3, age: 20, reason: "reason_hunger" } });
    assert.deepEqual(w.lives.get("v:2")!.interruptions!.reasons, ["hunger-after-missed-turns"]);
    assert.equal(w.lives.get("v:3")!.validForStudy, true);
    assert.equal(w.lives.get("v:2")!.interruptions!.lastMissedGameS, 5000 + 0, "game time of the missed turn");
  } finally {
    w.pop.halt("over");
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("the hunger flag counts game time, so an agents-service restart (act counts start at 0 again) changes nothing", () => {
  const w = world();
  try {
    // a01 misses a turn; the process restarts (acts back to 0) and 30 turns of game time pass: not within a year
    w.pop.noteMissed("a01");
    w.restartActs();
    w.act(30);
    w.log.emitEvent("death", { agentId: "a01", playerId: 1, text: "death", data: { playerId: 1, age: 20, reason: "reason_hunger" } });
    assert.equal(w.lives.get("v:1")!.validForStudy, true, "30 turns of game time after the missed turn: not flagged");
    // a02 misses one; restart; 5 turns later it starves: flagged although the act count went back from 100 to 5
    w.pop.noteMissed("a02");
    w.restartActs();
    w.act(5);
    w.log.emitEvent("death", { agentId: "a02", playerId: 2, text: "death", data: { playerId: 2, age: 20, reason: "reason_hunger" } });
    assert.deepEqual(w.lives.get("v:2")!.interruptions!.reasons, ["hunger-after-missed-turns"]);
  } finally {
    w.pop.halt("over");
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("reconnects: the same body as it was is fine; a changed body, lost memory or a body not given back flag the life", () => {
  const w = world();
  try {
    const a = (id: string) => w.pop.agents.find((x) => x.id === id)!;
    w.P.noteConnectionLost(a("a01"), 1);
    w.P.noteResumed(a("a01"), { playerId: 1, sameProcess: true, changed: [], memory: "kept", stepsCut: 1, clean: false });
    const r1 = w.lives.get("v:1")!;
    assert.equal(r1.validForStudy, true);
    assert.deepEqual([r1.interruptions!.disconnects, r1.interruptions!.restored, r1.interruptions!.stepsCut], [1, 1, 1]);
    w.P.noteResumed(a("a02"), { playerId: 2, sameProcess: false, changed: ["position"], memory: "restored", stepsCut: 0, clean: true });
    assert.deepEqual(w.lives.get("v:2")!.interruptions!.reasons, ["restored-changed"]);
    w.P.noteResumed(a("a03"), { playerId: 3, sameProcess: false, changed: [], memory: "lost", stepsCut: 0, clean: false });
    assert.deepEqual(w.lives.get("v:3")!.interruptions!.reasons, ["memory-lost"]);
    w.P.noteNotRestored(a("a01"), 1);
    assert.deepEqual(w.lives.get("v:1")!.interruptions!.reasons, ["not-restored"]);
    assert.deepEqual(w.outages().map((o) => o.event), ["connection-lost", "reconnected", "reconnected", "reconnected", "not-restored"]);
  } finally {
    w.pop.halt("over");
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("a held stretch of HOLD_RECORD_MS or more is written (held, unheld) and counts as a pause; a short one is not", () => {
  const w = world();
  try {
    const t = Date.now();
    w.pop.noteHold({ n: 5, missing: [{ id: "a01", why: "timeout" }], rule: false, cause: "outage", failing: 1, fine: 1 }, t);
    w.P.endHold(t + 2000);
    assert.equal(w.lives.get("v:1")!.interruptions, undefined, "a short hold is an ordinary slow turn");
    w.pop.noteHold({ n: 6, missing: [{ id: "a02", why: "away" }], rule: false, cause: "bounded", failing: 1, fine: 1 }, t + 3000);
    w.pop.noteHold({ n: 7, missing: [{ id: "a02", why: "away" }], rule: false, cause: "bounded", failing: 1, fine: 1 }, t + 3000 + HOLD_RECORD_MS);
    w.P.endHold(t + 4000 + HOLD_RECORD_MS);
    const rows = w.outages();
    assert.deepEqual(rows.map((o) => o.event), ["held", "unheld"]);
    assert.deepEqual(rows[1].missing, { a02: "away" });
    assert.equal(rows[1].turns, 2);
    const r = w.lives.get("v:3")!;
    assert.equal(r.interruptions!.pauses, 1);
    assert.equal(r.validForStudy, true);
  } finally {
    w.pop.halt("over");
    rmSync(w.dir, { recursive: true, force: true });
  }
});
