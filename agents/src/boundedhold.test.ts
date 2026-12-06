// The pieces behind the bounded hold and the crash fixes (docs/turn-clock.md "Failures"): one agent's own failures never
// reach the shared provider health; a dead life is never resumed; the game server's player saves are read; a body on a
// walk is not "changed"; a held world holds births but not reconnects; the alert names the agent and says what it costs.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config, type Config } from "./config.ts";
import { Llm, LlmHealth, LlmHttpError, requestOnlyError } from "./agent/llm.ts";
import { bodyChanges } from "./agent/agent.ts";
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
    for (let i = 0; i < 3; i++) await assert.rejects(llm.chat([{ role: "user", content: "hi" }], { noFallback: true, caller: "a01" }));
    const st = health.status();
    assert.equal(st.ok, true, JSON.stringify(st));
    assert.equal(st.retryAt, null);
    assert.equal(health.outageSince, null);
    assert.equal(llm.failures, 3, "still counted as failed calls");
  } finally {
    p.close();
  }
});

test("a solo caller's 5xx leaves the shared health alone; forgive() clears a streak made of one caller's failures only", async () => {
  const p = provider(500);
  try {
    const health = new LlmHealth();
    const llm = new Llm(llmCfg(await p.url), undefined, health);
    await assert.rejects(llm.chat([{ role: "user", content: "hi" }], { caller: "a01", solo: true }));
    assert.equal(health.status().ok, true, "a solo failure never starts a backoff");
    // before it was marked solo: its failure started a backoff and the outage clock; forgiving it clears them
    await assert.rejects(llm.chat([{ role: "user", content: "hi" }], { caller: "a01" }));
    assert.equal(health.status().ok, false);
    assert.ok(health.outageSince != null);
    health.forgive("a01");
    assert.equal(health.status().ok, true);
    assert.equal(health.outageSince, null);
    // a streak with someone else's failure in it stays
    health.failure(new LlmHttpError(500, "x"), "a01");
    health.failure(new LlmHttpError(500, "x"), "a02");
    health.forgive("a01");
    assert.equal(health.status().ok, false, "a02 failed too: a shared failure, not forgiven");
    health.success();
    health.failure(new LlmHttpError(500, "x"));
    health.forgive("a01");
    assert.equal(health.status().ok, false, "a failure without a caller is never forgiven");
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
  assert.deepEqual(bodyChanges(mark, { x: 6, y: 0, food: 4, held: 0 }), ["food"]);
});

test("a held world holds new lives' logins but not reconnects; admitNow lets a slot in at once, also out of its respawn wait", async () => {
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
  // a03 died just now: its respawn wait is cut short by admitNow
  const died = now;
  s.onDied("a03", died);
  const q = s.beforeLogin("a03", false);
  s.admitNow("a03");
  await q;
  assert.ok(now - died < 60_000, `admitted after ${now - died} ms, not the 60 s respawn delay`);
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
    P.noteHold({ n: 1, missing: [{ id: "a01", why: "failed" }], rule: false, shared: false }, t);
    P.noteHold({ n: 2, missing: [{ id: "a01", why: "failed" }], rule: false, shared: false }, t + 2000);
    P.noteStuck({ agent: a, why: "failed", since: t, heldMs: 120_000 });
    const all = alerts.map((x) => `${x.subject}\n${x.body}`).join("\n---\n");
    assert.doesNotMatch(all, /no life is harmed/);
    assert.match(all, /no game time passes and no life misses a turn/);
    assert.match(all, /goes on without each of them after TURN_STUCK_HOLD_S/);
    assert.match(all, /the world goes on without a01/);
    assert.match(all, /life v:1/);
    assert.match(all, /HTTP 400: prompt too long/);
    assert.match(all, /missed turn/);
    const rows = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(rows.some((r) => r.event === "without" && r.agentId === "a01" && r.lifeId === "v:1" && r.error === "HTTP 400: prompt too long"));
    pop.halt("over");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
