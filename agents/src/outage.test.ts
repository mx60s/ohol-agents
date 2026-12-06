// LLM outage pause: a fake provider returning 402 pauses the run, disconnects
// the agents, flags the lives alive during the outage, and the run resumes by
// itself when the provider recovers. No game, no paid calls.
import { test } from "node:test";
import { legacyGenome } from "./test-helpers.ts";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config, type Config } from "./config.ts";
import { EventLog } from "./events.ts";
import { Population } from "./population.ts";
import { LifeStore } from "./lifestore.ts";
import { LlmHealth } from "./agent/llm.ts";
import type { GameData } from "./game/gameData.ts";

async function fakeProvider() {
  let status = 402;
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on("end", () => {
      res.statusCode = status;
      if (status !== 200) return res.end(JSON.stringify({ error: { message: "Insufficient credits", code: status } }));
      res.end(JSON.stringify({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }], usage: { cost: 0, prompt_tokens: 5, completion_tokens: 1 } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    set: (s: number) => (status = s),
    hits: () => hits,
    close: () => (server.closeAllConnections(), server.close()),
  };
}

test("provider down (402) past LLM_OUTAGE_PAUSE_S: paused with a reason, agents disconnected, lives flagged; resumes on recovery", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outage-"));
  const p = await fakeProvider();
  try {
    let now = 1_800_000_000_000;
    const health = new LlmHealth(() => now);
    const cfg: Config = { ...config, logDir: dir, runId: "o", llmBaseUrl: p.base, llmApiKey: "k", llmModel: "m", narratorIntervalMs: 0, llmOutagePauseMs: 60_000, continuous: true };
    const lives = new LifeStore({ logDir: dir, genome: legacyGenome(["x"], 0.1, 1), traitSource: "mock", now: () => now });
    const log = new EventLog(dir, "o");
    lives.attach(log, "o");
    const pop = new Population(cfg, {} as GameData, log, { llmHealth: health, lives, onOutage: (from, to) => lives.markOutage("o", from, to) });
    pop.started = true; // as if start() ran; no agents log in here

    // three lives: one died long before the outage, one dies during it, one is alive throughout
    const ev = (kind: "birth" | "death", agentId: string, playerId: number, data: Record<string, unknown>) => {
      log.emitEvent(kind, { agentId, playerId, text: kind, data: { playerId, ...data } });
    };
    // EventLog stamps Date.now(); LifeStore reads ev.t, so give the records explicit times instead
    const at = (t: number, fn: () => void) => {
      const real = Date.now;
      Date.now = () => t;
      try {
        fn();
      } finally {
        Date.now = real;
      }
    };
    at(now - 600_000, () => ev("birth", "a01", 1, { eve: true, generation: 1, age: 14 }));
    at(now - 500_000, () => ev("death", "a01", 1, { age: 20, reason: "reason_hunger" }));
    at(now - 400_000, () => ev("birth", "a02", 2, { eve: true, generation: 1, age: 14 }));
    at(now - 300_000, () => ev("birth", "a03", 3, { eve: false, motherId: 2, generation: 2, age: 0 }));

    // fake agents with open connections
    const closed: string[] = [];
    for (const id of ["a02", "a03"]) pop.agents.push({ id, status: "alive", conn: { close: () => closed.push(id) }, stop: () => {}, view: () => ({ agentId: id, status: "alive" }) } as never);

    // the provider starts failing: 402 on every call
    await assert.rejects(pop.llm.chat([{ role: "user", content: "hi" }]));
    const outageStart = now;
    assert.equal(health.outageSince, outageStart);
    at(now + 30_000, () => ev("death", "a03", 3, { age: 0.5, reason: "reason_hunger" }));

    now += 30_000;
    pop.checkOutage(now);
    assert.equal(pop.state().run.status, "running", "not yet past LLM_OUTAGE_PAUSE_S");
    assert.deepEqual(closed, []);

    now += 31_000;
    pop.checkOutage(now);
    const run = pop.state().run;
    assert.equal(run.status, "paused");
    assert.equal(run.pauseKind, "llm-outage");
    assert.match(run.pauseReason!, /LLM provider outage since .*HTTP 402: Insufficient credits/);
    assert.equal(run.resumesAt, health.status().retryAt);
    assert.deepEqual(closed.sort(), ["a02", "a03"], "every agent disconnected");
    assert.ok(log.recent.some((e) => e.kind === "system" && /^paused: LLM provider outage/.test(e.text)));

    const rec = (id: string) => lives.get(id)!;
    assert.equal(rec("o:1").outage, false, "died before the outage");
    assert.equal(rec("o:1").validForStudy, true);
    assert.equal(rec("o:2").outage, true, "alive through the outage");
    assert.equal(rec("o:2").validForStudy, false);
    assert.equal(rec("o:3").validForStudy, false, "died during the outage");
    assert.equal(lives.deaths(10).find((d) => d.lifeId === "o:3")!.validForStudy, false);

    // logins are held while paused
    let loggedIn = false;
    void pop.logins.beforeLogin("a04", true).then(() => (loggedIn = true));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(loggedIn, false, "no one logs in while paused");

    // still down: the probe at retryAt fails, backoff doubles, still paused
    const hits = p.hits();
    now = health.status().retryAt!;
    pop.checkOutage(now);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(p.hits(), hits + 1, "one probe call");
    assert.equal(pop.state().run.status, "paused");

    // provider recovers: the next probe succeeds and the run resumes
    p.set(200);
    now = health.status().retryAt!;
    pop.checkOutage(now);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(health.status().ok, true);
    pop.checkOutage(now);
    assert.equal(pop.state().run.status, "running");
    assert.equal(pop.state().run.pauseKind, null);
    assert.ok(log.recent.some((e) => e.kind === "system" && /^resumed: LLM provider recovered/.test(e.text)));
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(loggedIn, true, "logins resume");
    const outages = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(outages.map((o) => o.event), ["paused", "probe", "probe", "resumed"]);
    assert.deepEqual(outages.filter((o) => o.event === "probe").map((o) => [o.kind, o.n, o.ok]), [["provider", 1, false], ["provider", 2, true]]);
    assert.match(outages[1].detail, /402/);
    assert.equal(outages[3].probes, 2);
    assert.equal(outages[3].affected, 2, "both lives alive in the outage");

    // a life born after the outage is valid
    at(now + 1000, () => ev("birth", "a04", 4, { eve: false, motherId: 2, generation: 2, age: 0 }));
    assert.equal(rec("o:4").validForStudy, true);
    pop.halt("test over");
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("429s and bad requests don't count as an outage; LLM_OUTAGE_PAUSE_S=0 never pauses", async () => {
  let now = 1_000_000;
  const h = new LlmHealth(() => now);
  const { LlmHttpError } = await import("./agent/llm.ts");
  h.failure(new LlmHttpError(429, "slow down"));
  h.failure(new LlmHttpError(400, "bad"));
  assert.equal(h.outageSince, null);
  now += 5000;
  h.failure(new LlmHttpError(503, "down"));
  assert.equal(h.outageSince, now);
  h.success();
  assert.equal(h.outageSince, null);
  h.failure(new Error("timeout"));
  assert.equal(h.outageSince, now, "network errors / timeouts count");

  const dir = mkdtempSync(path.join(tmpdir(), "outage-"));
  try {
    const pop = new Population({ ...config, logDir: dir, runId: "z", narratorIntervalMs: 0, llmOutagePauseMs: 0 }, {} as GameData, new EventLog(dir, "z"), { llmHealth: h });
    pop.started = true;
    pop.checkOutage(now + 3_600_000);
    assert.equal(pop.state().run.status, "running");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an outage pause alerts when it begins, reminds every 30 min with how long and how many lives, and sends the totals when it resumes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outage-alert-"));
  const p = await fakeProvider();
  try {
    let now = 1_800_000_000_000;
    const health = new LlmHealth(() => now);
    const alerts: { subject: string; text: string; data: any }[] = [];
    const cfg: Config = { ...config, logDir: dir, runId: "o", llmBaseUrl: p.base, llmApiKey: "k", llmModel: "m", narratorIntervalMs: 0, llmOutagePauseMs: 60_000, continuous: true };
    const log = new EventLog(dir, "o");
    let flagged = 3;
    const pop = new Population(cfg, {} as GameData, log, { llmHealth: health, onOutage: () => { const n = flagged; flagged = 0; return n; }, alert: (subject, text, data) => void alerts.push({ subject, text, data }) });
    pop.started = true;
    await assert.rejects(pop.llm.chat([{ role: "user", content: "hi" }]));
    now += 61_000;
    pop.checkOutage(now);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].subject, /^paused: LLM provider outage/);
    assert.match(alerts[0].text, /3 life\/lives alive since then were flagged/);
    // 29 minutes: no reminder; 30: one; 45: none; 60: another
    now += 29 * 60_000;
    pop.checkOutage(now);
    assert.equal(alerts.length, 1);
    now += 60_000;
    pop.checkOutage(now);
    assert.equal(alerts.length, 2);
    assert.match(alerts[1].subject, /^still paused \(30 min\): LLM provider outage/);
    assert.match(alerts[1].text, /3 life\/lives flagged outage so far/);
    now += 15 * 60_000;
    pop.checkOutage(now);
    now += 15 * 60_000;
    pop.checkOutage(now);
    assert.equal(alerts.filter((a) => /^still paused/.test(a.subject)).length, 2);
    // recovery: the totals
    p.set(200);
    (health as any).retryAt = 0;
    pop.checkOutage(now);
    await new Promise((r) => setTimeout(r, 50));
    pop.checkOutage(now);
    assert.equal(pop.state().run.status, "running");
    const last = alerts.at(-1)!;
    assert.match(last.subject, /^resumed after 60 min: LLM provider outage/);
    assert.match(last.text, /Totals: 3 life\/lives flagged outage .*; 1 probe\(s\)/);
    const rem = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((o) => o.event === "reminder");
    assert.equal(rem.length, 2);
    pop.halt("test over");
  } finally {
    p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a host suspend (wall clock jumps past the monotonic clock) is recorded, and the pause records and alerts say how long", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outage-sleep-"));
  try {
    let now = 1_800_000_000_000;
    // (the suspend is detected at the first tick after waking; the outage that follows is attributed to it)
    const health = new LlmHealth(() => now);
    const alerts: { subject: string; text: string }[] = [];
    const log = new EventLog(dir, "s");
    const pop = new Population({ ...config, logDir: dir, runId: "s", narratorIntervalMs: 0, llmOutagePauseMs: 60_000, continuous: true }, {} as GameData, log, { llmHealth: health, alert: (subject, text) => void alerts.push({ subject, text }) });
    pop.started = true;
    pop.checkClock(now, 1000);
    pop.checkClock(now + 5_000, 6_000);
    assert.equal(pop.suspends.length, 0, "a normal tick");
    // two hours asleep: the wall clock moved 2 h, the monotonic clock 5 s
    pop.checkClock(now + 5_000 + 7_200_000, 11_000);
    assert.equal(pop.suspends.length, 1);
    assert.equal(pop.suspends[0].ms, 7_195_000, "wall 7,200 s minus monotonic 5 s");
    now += 7_205_000;
    health.failure(new Error("timeout"));
    const since = now;
    now += 61_000;
    pop.checkOutage(now);
    const rows = readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows[0].event, "host-suspended");
    assert.equal(rows[0].suspendedMs, 7_195_000);
    assert.equal(rows[1].event, "paused");
    assert.equal(rows[1].hostSuspendedMs, 7_195_000, "the suspend ended just before the outage began: it is the outage's");
    assert.match(alerts[0].text, /host was suspended \(asleep\) for about 120 min/);
    assert.equal(pop.suspendedIn(since - 7_300_000, now), 7_195_000);
    assert.ok(log.recent.some((e) => /host was suspended for about 7195 s/.test(e.text)));
    pop.halt("test over");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("life summaries have their own health: a failing summary never starts the shared backoff or the outage clock; a thinking call neither; decisions do", async () => {
  const p = await fakeProvider();
  try {
    p.set(503);
    const now = Date.now();
    const health = new LlmHealth();
    const { Llm } = await import("./agent/llm.ts");
    const llm = new Llm({ ...config, llmBaseUrl: p.base, llmApiKey: "k", llmModel: "m", llmTimeoutRetries: 0 } as Config, undefined, health);
    await assert.rejects(llm.chat([{ role: "user", content: "year" }], { accounting: "summary", json: false }));
    assert.equal(health.status().ok, true, "the summary's failure is not the provider's");
    assert.equal(health.outageSince, null);
    assert.deepEqual([llm.summaryHealth.failures, llm.summaryHealth.consecutiveFailures, llm.failures, llm.isolatedFailures], [1, 1, 0, 0]);
    await assert.rejects(llm.chat([{ role: "user", content: "think" }], { isolated: true, json: false }));
    assert.equal(health.status().ok, true, "a thinking call stays isolated");
    assert.deepEqual([llm.isolatedFailures, llm.summaryHealth.failures], [1, 1]);
    await assert.rejects(llm.chat([{ role: "user", content: "decide" }]));
    assert.ok(health.outageSince != null && health.outageSince >= now, "a decision's 503 starts the outage clock");
    // while the decisions back off, summaries are not sent either (not counted as failures)
    await assert.rejects(llm.chat([{ role: "user", content: "year" }], { accounting: "summary", json: false }), /backing off/);
    assert.equal(llm.summaryHealth.calls, 1);
    p.set(200);
    (health as any).retryAt = 0;
    (health as any).probing = false;
    await llm.chat([{ role: "user", content: "decide" }], { json: false });
    await llm.chat([{ role: "user", content: "year" }], { accounting: "summary", json: false });
    assert.deepEqual([llm.summaryHealth.consecutiveFailures, llm.summaryHealth.calls], [0, 2]);
  } finally {
    p.close();
  }
});

test("persistent summary failures alert (once), and a note when they work again; /api/state shows their counts", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sumhealth-"));
  try {
    const alerts: string[] = [];
    const pop = new Population({ ...config, logDir: dir, runId: "h", narratorIntervalMs: 0, continuous: true }, {} as GameData, new EventLog(dir, "h"), { alert: (s) => void alerts.push(s) });
    const sh = pop.llm.summaryHealth as any;
    const t0 = Date.now();
    sh.now = () => t0;
    for (let i = 0; i < 6; i++) sh.failure(new Error("call deadline passed after 120003 ms"));
    pop.checkSummaries(t0);
    assert.deepEqual(alerts, [], "not yet 15 minutes");
    sh.now = () => t0 + 16 * 60_000;
    pop.checkSummaries(t0 + 16 * 60_000);
    pop.checkSummaries(t0 + 17 * 60_000);
    assert.deepEqual(alerts, ["life summaries failing: 6 in a row"]);
    assert.equal(pop.state().stats.summaries!.consecutiveFailures, 6);
    sh.success();
    pop.checkSummaries(t0 + 18 * 60_000);
    assert.deepEqual(alerts.at(-1), "life summaries work again");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a deadline missed across a host suspend is reported on the monotonic clock, with the suspended time", async () => {
  const { LlmDeadlineError } = await import("./agent/llm.ts");
  const e = new LlmDeadlineError(30_004, 1, 113_000);
  assert.equal(e.elapsedMs, 30_004);
  assert.equal(e.hostSuspendedMs, 82_996);
  assert.match(e.message, /after 30004 ms \(1 attempt\); aborted; the host was suspended for about 83 s meanwhile \(wall clock 113000 ms\)/);
  assert.doesNotMatch(new LlmDeadlineError(30_004, 1, 30_050).message, /suspended/);
});
