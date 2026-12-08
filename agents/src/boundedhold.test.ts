// The pieces behind the bounded hold and the crash fixes (docs/turn-clock.md "Failures"): a life's own failures (a 4xx
// refusal, its route) never reach the shared provider health, transport failures always do; a dead life is never
// resumed; the game server's player saves are read; a body on a walk is not "changed" along its path; a held world holds
// births but not reconnects; a body is ended by a reconnect-only login that keeps the slot's login rules; the alerts name
// the agent and say what it costs.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config, type Config } from "./config.ts";
import { Llm, LlmHealth, LlmHttpError, lifeCauseError, requestOnlyError } from "./agent/llm.ts";
import { bodyChanges, onWalkPath } from "./agent/agent.ts";
import { parsePlayerSaves } from "./playersaves.ts";
import { playerSavesText } from "./game/fakeServer.ts";
import { LifeBook } from "./lives.ts";
import { LoginScheduler } from "./logins.ts";
import { EventLog } from "./events.ts";
import { Population } from "./population.ts";
import { LifeStore } from "./lifestore.ts";
import { legacyGenome } from "./test-helpers.ts";
import type { GameData } from "./game/gameData.ts";

function provider(status: number) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.statusCode = status;
      res.end(status === 200 ? JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: {} }) : JSON.stringify({ error: { message: `status ${status}` } }));
    });
  });
  server.listen(0, "127.0.0.1");
  return {
    url: new Promise<string>((r) => server.once("listening", () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
    close: () => (server.closeAllConnections(), server.close()),
  };
}

const llmCfg = (url: string): Config => ({ ...config, llmBaseUrl: url, llmApiKey: "k", llmModel: "m", llmStream: false, llmReasoningCap: false, llmPromptCache: false, llmTimeoutRetries: 0 } as Config);

test("a provider's 400 / 413 / 422 for one request is that caller's problem: no backoff, no outage clock for everyone", async () => {
  assert.ok(requestOnlyError(new LlmHttpError(400, "prompt too long")));
  assert.ok(requestOnlyError(new LlmHttpError(422, "x")));
  assert.ok(requestOnlyError(new LlmHttpError(413, "x")));
  for (const st of [401, 402, 403, 404, 408, 429, 500, 503]) assert.equal(requestOnlyError(new LlmHttpError(st, "x")), false, String(st));
  const p = provider(400);
  try {
    const health = new LlmHealth();
    const llm = new Llm(llmCfg(await p.url), undefined, health);
    for (let i = 0; i < 3; i++) await assert.rejects(llm.chat([{ role: "user", content: "hi" }], { noFallback: true }));
    const st = health.status();
    assert.equal(st.ok, true, JSON.stringify(st));
    assert.equal(st.retryAt, null);
    assert.equal(health.outageSince, null);
    assert.equal(llm.failures, 3, "still counted as failed calls");
  } finally {
    p.close();
  }
});

test("transport failures (5xx, 429) always reach the shared health, whoever makes the call; a life's own 4xx never does", async () => {
  for (const st of [400, 413, 422]) assert.equal(lifeCauseError(new LlmHttpError(st, "x")), true, String(st));
  assert.equal(lifeCauseError(new LlmHttpError(404, "agent model x is not registered with the mixer")), true);
  for (const st of [401, 403, 404, 408, 429, 500, 503]) assert.equal(lifeCauseError(new LlmHttpError(st, "x")), false, String(st));
  assert.equal(lifeCauseError(new Error("fetch failed")), false);
  const p = provider(503);
  try {
    const health = new LlmHealth();
    const llm = new Llm(llmCfg(await p.url), undefined, health);
    await assert.rejects(llm.chat([{ role: "user", content: "hi" }]));
    assert.equal(health.status().ok, false, "one agent's 503 is the provider's: backoff and outage clock");
    assert.ok(health.outageSince != null);
  } finally {
    p.close();
  }
});

test("a life our records saw die is never resumed; its rolled-back body is recognised as that dead life's", () => {
  const book = new LifeBook({ gameClockLags: true, traitSource: "mock" } as never);
  const t0 = 1_800_000_000_000;
  book.apply("r", { t: t0, kind: "birth", agentId: "a01", playerId: 7, text: "", data: { playerId: 7, eve: true, age: 14 } } as never);
  assert.equal(book.reconnectOf("r", "a01", 7, t0 + 60_000, 14.5)?.lifeId, "r:7");
  book.apply("r", { t: t0 + 120_000, kind: "death", agentId: "a01", playerId: 7, text: "", data: { playerId: 7, age: 15, reason: "reason_hunger" } } as never);
  assert.equal(book.reconnectOf("r", "a01", 7, t0 + 130_000, 14.8), null, "a dead life is not resumed");
  assert.equal(book.deadBodyOf("r", "a01", 7, t0 + 130_000, 14.8)?.lifeId, "r:7");
  assert.equal(book.deadBodyOf("r", "a02", 7, t0 + 130_000, 14.8), null, "another slot's body is not ours");
  // a reconnect event for that player id never reopens the dead record
  book.apply("r", { t: t0 + 140_000, kind: "system", agentId: "a01", playerId: 7, text: "", data: { reconnect: true, playerId: 7, age: 14.8 } } as never);
  assert.ok(book.get("r:7")!.diedAt != null);
});

test("player saves: the email and player id of each saved player (our fake server writes the same format)", () => {
  const text = playerSavesText({ gameTime: 5, nextId: 9, players: [{ id: 3, email: "fi-a01@mts.local" }, { id: 8, email: "with space@x" }] as never });
  assert.deepEqual(parsePlayerSaves(text), [{ email: "fi-a01@mts.local", playerId: 3 }, { email: "with space@x", playerId: 8 }]);
  assert.deepEqual(parsePlayerSaves("garbage\nP a 1 "), []);
});

test("a body that was on a walk is not 'changed' when it comes back anywhere along that walk", () => {
  const mark = { x: 10, y: 0, food: 5, held: 0, walk: { from: [2, 0] as [number, number], to: [10, 0] as [number, number] } };
  assert.deepEqual(bodyChanges(mark, { x: 6, y: 0, food: 5, held: 0 }), [], "part way along");
  assert.deepEqual(bodyChanges(mark, { x: 10, y: 1, food: 5, held: 0 }), [], "one tile of slack for the path");
  assert.deepEqual(bodyChanges(mark, { x: 14, y: 0, food: 5, held: 0 }), ["position"], "off the walk");
  assert.deepEqual(bodyChanges({ x: 10, y: 0, food: 5, held: 0 }, { x: 9, y: 0, food: 5, held: 0 }), ["position"], "no walk: any move is a change");
  // an L-shaped walk: a point inside its bounding box but off its path is a change
  const ell = { x: 5, y: 5, food: 5, held: 0, walk: { from: [0, 0] as [number, number], to: [5, 5] as [number, number], path: [[1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [5, 1], [5, 2], [5, 3], [5, 4], [5, 5]] as [number, number][] } };
  assert.deepEqual(bodyChanges(ell, { x: 5, y: 2, food: 5, held: 0 }), [], "on the path");
  assert.deepEqual(bodyChanges(ell, { x: 4, y: 3, food: 5, held: 0 }), [], "one tile beside the path");
  assert.deepEqual(bodyChanges(ell, { x: 1, y: 4, food: 5, held: 0 }), ["position"], "in the box, off the path");
  assert.equal(onWalkPath({ from: [0, 0], to: [6, 6] }, 3, 3), true, "without a saved path: the straight line");
  assert.equal(onWalkPath({ from: [0, 0], to: [6, 6] }, 0, 6), false);
  assert.deepEqual(bodyChanges(mark, { x: 6, y: 0, food: 4, held: 0 }), ["food"]);
});

test("a held world holds new lives' logins but not reconnects; admitNow gives one reconnect-only login that keeps the slot's respawn delay", async () => {
  let held = true;
  let now = 0;
  const sleeps: number[] = [];
  const s = new LoginScheduler(
    { agentCount: 3, initialEves: 0, joinStaggerMs: 0, joinJitter: 0, respawnDelayMinMs: 60_000, respawnDelayMaxMs: 60_000 } as never,
    { now: () => now, random: () => 0, paused: () => false, held: () => held, familyRoom: () => true, sleep: async (ms) => { sleeps.push(ms); now += ms; await new Promise((r) => setImmediate(r)); } },
  );
  let reconnected = false;
  await s.beforeLogin("a01", false, true).then(() => (reconnected = true));
  assert.ok(reconnected, "a reconnect is not held");
  let joined = false;
  const p = s.beforeLogin("a02", false).then(() => (joined = true));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(joined, false, "a new life waits while the world is held");
  held = false;
  await p;
  assert.ok(joined);
  // a03 died just now: admitNow interrupts its respawn wait for one reconnect-only login ("end-body": RLOGIN, which can
  // only end a body the server holds and creates nothing); its next ordinary login still waits out the delay, and a held
  // world still holds it
  const died = now;
  s.onDied("a03", died);
  const q = s.beforeLogin("a03", false);
  s.admitNow("a03");
  assert.equal(await q, "end-body");
  assert.ok(now - died < 60_000, `the reconnect-only login after ${now - died} ms`);
  held = true;
  let next = false;
  const r = s.beforeLogin("a03", false).then((v) => ((next = true), v));
  await new Promise((res) => setTimeout(res, 5));
  assert.equal(next, false);
  held = false;
  assert.equal(await r, undefined, "an ordinary login");
  assert.ok(now - died >= 60_000, `the ordinary login waited out the respawn delay (${now - died} ms)`);
});

test("the alerts say what a bounded hold costs: the world is frozen while held; the world going on without an agent names it, its life and the error", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bounded-"));
  const alerts: { subject: string; body: string }[] = [];
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "v", llmBaseUrl: "http://127.0.0.1:9", llmApiKey: "k", llmModel: "m", llmOutagePauseMs: 1000, continuous: true, turnClock: true, turnStuckHoldMs: 120_000 };
    const lives = new LifeStore({ logDir: dir, genome: legacyGenome(["x"], 0.1, 1), traitSource: "mock", gameClockLags: true });
    const log = new EventLog(dir, "v");
    lives.attach(log, "v");
    const pop = new Population(cfg, {} as GameData, log, { lives, alert: (subject: string, body: string) => void alerts.push({ subject, body }) } as never);
    pop.started = true;
    log.emitEvent("birth", { agentId: "a01", playerId: 1, text: "birth", data: { playerId: 1, eve: true, generation: 1, age: 14 } });
    const a = { id: "a01", status: "alive", world: { selfId: 1 }, turnStatus: () => ({ ready: true, life: 1, baby: false, news: false, char: 1 }), lastProblem: () => "HTTP 400: prompt too long", stop: () => {} };
    pop.agents.push(a as never);
    const P = pop as unknown as { noteStuck: (i: unknown) => void; noteHold: (i: unknown, t: number) => void };
    const t = Date.now();
    P.noteHold({ n: 1, missing: [{ id: "a01", why: "refused" }], rule: false, cause: "bounded", failing: 1, fine: 5 }, t);
    P.noteHold({ n: 2, missing: [{ id: "a01", why: "refused" }], rule: false, cause: "bounded", failing: 1, fine: 5 }, t + 2000);
    P.noteStuck({ agent: a, why: "refused", since: t, heldMs: 120_000, boundMs: 120_000, lifeHeldMs: 120_000 });
    const all = alerts.map((x) => `${x.subject}\n${x.body}`).join("\n---\n");
    assert.doesNotMatch(all, /no life is harmed/);
    assert.match(all, /no game time passes and no life misses a turn/);
    assert.match(all, /goes on without each of them after TURN_STUCK_HOLD_S/);
    assert.match(all, /TURN_STUCK_REHOLD_S/);
    assert.match(all, /1 agent\(s\) failing, 5 fine/);
    assert.equal(pop.heldPauseReason, null, "a bounded hold is no pause");
    assert.match(all, /the world goes on without a01/);
    assert.match(all, /life v:1/);
    assert.match(all, /HTTP 400: prompt too long/);
    assert.match(all, /missed turn/);
    const rows = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(rows.some((r) => r.event === "without" && r.agentId === "a01" && r.lifeId === "v:1" && r.error === "HTTP 400: prompt too long" && r.lifeHeldMs === 120_000));
    pop.halt("over");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hold with no bound (an outage, the safety net) that lasts LLM_OUTAGE_PAUSE_S becomes a recorded pause: status paused, alert with counts, resumed when the world runs", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "heldpause-"));
  const alerts: { subject: string; body: string }[] = [];
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "v", llmBaseUrl: "http://127.0.0.1:9", llmApiKey: "k", llmModel: "m", llmOutagePauseMs: 1000, continuous: true, turnClock: true };
    const lives = new LifeStore({ logDir: dir, genome: legacyGenome(["x"], 0.1, 1), traitSource: "mock", gameClockLags: true });
    const log = new EventLog(dir, "v");
    lives.attach(log, "v");
    const pop = new Population(cfg, {} as GameData, log, { lives, alert: (subject: string, body: string) => void alerts.push({ subject, body }) } as never);
    pop.started = true;
    const a = { id: "a01", status: "alive", world: { selfId: 1 }, turnStatus: () => ({ ready: true, life: 1, baby: false, news: false, char: 1 }), lastProblem: () => "timed out", stop: () => {} };
    pop.agents.push(a as never);
    const P = pop as unknown as { noteHold: (i: unknown, t: number) => void; endHold: (t: number) => void };
    const t = Date.now();
    const info = { n: 1, missing: [{ id: "a01", why: "failed" }], rule: false, cause: "outage", failing: 1, fine: 35 };
    P.noteHold(info, t);
    assert.equal(pop.heldPauseReason, null);
    P.noteHold({ ...info, n: 2 }, t + 1500);
    // (/api/state: status "paused", pauseKind "held", pauseReason this text)
    assert.match(String(pop.heldPauseReason), /1 agent\(s\) failing, 35 fine/);
    assert.match(alerts.map((x) => x.subject + x.body).join(), /paused: world held .*outage.*A human should look/s);
    P.endHold(t + 3000);
    assert.equal(pop.heldPauseReason, null);
    const rows = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(rows.some((r) => r.event === "paused" && r.kind === "held" && r.cause === "outage" && r.failing === 1 && r.fine === 35));
    assert.ok(rows.some((r) => r.event === "resumed" && r.kind === "held"));
    pop.halt("over");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("held-share alert: held over half the wall time in the window names the agents that held it most; at most one per window", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "heldshare-"));
  const alerts: { subject: string; body: string }[] = [];
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "v", llmBaseUrl: "http://127.0.0.1:9", llmApiKey: "k", llmModel: "m", continuous: true, turnClock: true, turnHeldAlertShare: 0.5, turnHeldAlertWindowMs: 600_000 };
    const log = new EventLog(dir, "v");
    const pop = new Population(cfg, {} as GameData, log, { alert: (subject: string, body: string) => void alerts.push({ subject, body }) } as never);
    pop.started = true;
    pop.agents.push({ id: "a03", stop: () => {}, lastProblem: () => "call deadline passed", turnStatus: () => ({ ready: true, life: 1, baby: false, news: false }) } as never);
    const turns = { heldMs: 0, heldMsByAgent: {} as Record<string, Record<string, number>> };
    (pop as unknown as { turns: unknown }).turns = turns;
    const t0 = 1_800_000_000_000;
    // 40% held: no alert
    for (let s = 0; s <= 600; s += 5) {
      turns.heldMs = s * 400;
      turns.heldMsByAgent = { a03: { timeout: s * 300 }, a01: { refused: s * 100 } };
      pop.checkHeldShare(t0 + s * 1000);
    }
    assert.equal(alerts.length, 0);
    // then 70% held for a window: one alert, naming a03 first with its cause and error
    for (let s = 605; s <= 1500; s += 5) {
      turns.heldMs = 600 * 400 + (s - 600) * 700;
      turns.heldMsByAgent = { a03: { timeout: 600 * 300 + (s - 600) * 600 }, a01: { refused: 600 * 100 + (s - 600) * 100 } };
      pop.checkHeldShare(t0 + s * 1000);
    }
    // (15 min of data: the window crosses 50% once the held stretch began, then at most one more a window later)
    assert.equal(alerts.length, 2, alerts.map((a) => a.subject).join());
    assert.match(alerts[1].subject, /world held 7\d% of the last 10 min/);
    assert.match(alerts[1].body, /a03 \(timeout: call deadline passed\): \d+ s, a01 \(refused\)/);
    const rows = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(rows.some((r) => r.event === "held-share" && r.top[0].id === "a03"));
    (pop as unknown as { turns: unknown }).turns = null;
    pop.halt("over");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed player saves (the game server's count with its clock report): one alert, repeated at most every PAUSE_REMIND_MS while the count grows", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "savefail-"));
  const alerts: { subject: string; body: string }[] = [];
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "v", llmBaseUrl: "http://127.0.0.1:9", llmApiKey: "k", llmModel: "m", continuous: true, turnClock: true };
    const log = new EventLog(dir, "v");
    const pop = new Population(cfg, {} as GameData, log, { alert: (subject: string, body: string) => void alerts.push({ subject, body }) } as never);
    pop.started = true;
    let n = 0;
    (pop as unknown as { turns: unknown }).turns = { saveFailures: () => n };
    const t0 = 1_800_000_000_000;
    // none reported: nothing
    for (let s = 0; s < 60; s += 5) pop.checkPlayerSaves(t0 + s * 1000);
    assert.equal(alerts.length, 0);
    // a save fails every round for 40 min: one alert, then one more after PAUSE_REMIND_MS
    for (let s = 60; s <= 60 + 40 * 60; s += 5) {
      n += 2;
      pop.checkPlayerSaves(t0 + s * 1000);
    }
    assert.equal(alerts.length, 2, alerts.map((a) => a.subject).join());
    assert.equal(alerts[0].subject, "game server: player saves failing");
    assert.match(alerts[0].body, /2 failed since it started/);
    // saves work again (the count stops growing): no more alerts, however long
    for (let s = 3000; s <= 3000 + 3600; s += 5) pop.checkPlayerSaves(t0 + s * 1000);
    assert.equal(alerts.length, 2);
    // a restarted server counts from 0 again: a new failure after the repeat gap alerts
    n = 1;
    pop.checkPlayerSaves(t0 + 7000 * 1000);
    assert.equal(alerts.length, 3);
    const rows = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const failed = rows.filter((r) => r.event === "player-save-failed").map((r) => r.failures);
    assert.equal(failed.length, 3);
    assert.equal(failed[0], 2);
    assert.equal(failed[2], 1);
    (pop as unknown as { turns: unknown }).turns = null;
    pop.halt("over");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a decision on the context guard's shorter observation is counted on its life (contextTrimmed)", () => {
  const book = new LifeBook({ gameClockLags: true, traitSource: "mock" } as never);
  const t0 = 1_800_000_000_000;
  book.apply("r", { t: t0, kind: "birth", agentId: "a01", playerId: 7, text: "", data: { playerId: 7, eve: true, age: 14 } } as never);
  book.apply("r", { t: t0 + 1, kind: "thought", agentId: "a01", playerId: 7, text: "eat", data: { contextTrimmed: true } } as never);
  book.apply("r", { t: t0 + 2, kind: "thought", agentId: "a01", playerId: 7, text: "walk" } as never);
  book.apply("r", { t: t0 + 3, kind: "system", agentId: "a01", playerId: 7, text: "decided on a shortened observation", data: { contextTrimmed: true } } as never);
  assert.equal(book.get("r:7")!.contextTrimmed, 2);
});
