// TurnCoordinator against a fake server clock and fake agents (docs/turn-clock.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileClockPort, TurnCoordinator, holdClassOf, parseClockNow, type StuckInfo, type TurnAgent, type TurnClockOptions, type TurnLink, type TurnStatus } from "./turnclock.ts";
import { FakeClockPort } from "./game/fakeClock.ts";
import { turnClock, turnsFor, turnsText, turnsAgo } from "./agent/turns.ts";
import { craftBudgetMs } from "./game/craft.ts";
import { buildSystemPrompt } from "./agent/prompt.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class FakeAgent implements TurnAgent<string> {
  status: TurnStatus = { ready: true, life: 1, baby: false, news: false };
  decideMs = 2;
  /** turn numbers of each decision / act / missed turn (the world went on without it) */
  decided: number[] = [];
  acted: number[] = [];
  slow: number[] = [];
  /** was the clock paused when the model was called? */
  pausedAtDecide: boolean[] = [];
  link!: TurnLink;
  hang = false;
  act: (plan: string) => Promise<void> = async () => {};
  constructor(readonly id: string, private h: Harness) {}
  turnStatus() {
    return { ...this.status };
  }
  async decideTurn() {
    this.decided.push(this.h.coord.n);
    this.pausedAtDecide.push(this.h.port.paused);
    if (this.hang) await new Promise(() => {});
    await sleep(this.decideMs);
    return `plan-${this.h.coord.n}`;
  }
  async actTurn(plan: string) {
    this.acted.push(this.h.coord.n);
    await this.act(plan);
  }
  missedTurn() {
    this.slow.push(this.h.coord.n);
  }
}

interface Harness {
  port: FakeClockPort;
  coord: TurnCoordinator;
  agents: FakeAgent[];
  warnings: string[];
  add(id: string): FakeAgent;
  until(pred: () => boolean, ms?: number): Promise<void>;
}

/** 2.4 game s per turn at 200 game s per wall s: a 12 ms act window */
function harness(o: { decideTimeoutMs?: number; babyIdleTurns?: number; paused?: () => boolean; onActEnd?: (n: number, gameTime: number | null) => void; holdWhen?: (plans: unknown[]) => boolean; extra?: Partial<TurnClockOptions> } = {}): Harness {
  const port = new FakeClockPort(1000, 200);
  const agents: FakeAgent[] = [];
  const warnings: string[] = [];
  const coord = new TurnCoordinator(port, () => agents, {
    turnGameS: 2.4, timeScale: 1, decideTimeoutMs: o.decideTimeoutMs ?? 150, babyIdleTurns: o.babyIdleTurns ?? 4,
    pollMs: 2, idleMs: 5, paused: o.paused, warn: (t) => warnings.push(t), onActEnd: o.onActEnd, holdWhen: o.holdWhen, holdMs: 5,
    ...o.extra,
  });
  const h: Harness = {
    port, coord, agents, warnings,
    add(id) {
      const a = new FakeAgent(id, h);
      a.link = coord.link();
      agents.push(a);
      return a;
    },
    async until(pred, ms = 3000) {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error("timed out waiting");
        await sleep(2);
      }
    },
  };
  return h;
}

test("parseClockNow reads '<gameTime> <paused>'", () => {
  assert.deepEqual(parseClockNow("1234.5 1\n"), { gameTime: 1234.5, paused: true });
  assert.deepEqual(parseClockNow("17 0"), { gameTime: 17, paused: false });
  assert.equal(parseClockNow(""), null);
  assert.equal(parseClockNow("12.5"), null);
  assert.equal(parseClockNow("x 1"), null);
});

test("a delayed substep waits for an open window even when another agent is still deciding", async () => {
  const h = harness();
  const a = h.add("a"), b = h.add("b");
  function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const releaseStep = signal();
  const deciding = signal();
  const releaseDecision = signal();
  const sent: number[] = [];
  a.act = async () => {
    await releaseStep.promise;
    await a.link.mutationWindow!();
    assert.equal(h.port.paused, false);
    sent.push(h.coord.acts);
  };
  await h.coord.turn();
  b.decideTurn = async () => {
    deciding.resolve();
    await releaseDecision.promise;
    return "continue";
  };
  const next = h.coord.turn();
  await deciding.promise;
  releaseStep.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(sent, []);
  releaseDecision.resolve();
  await next;
  assert.deepEqual(sent, [2]);
  const interrupted = a.link.mutationWindow!();
  const cancelled = assert.rejects(interrupted, /stopped/);
  await h.coord.stop();
  await cancelled;
});

test("dispatch rotates by committed window regardless of which model replied first", async () => {
  async function dispatch(slow: string, previous: number) {
    const h = harness();
    const sent: string[] = [];
    h.coord.seedCounters({ totalActs: previous });
    for (const id of ["b", "a"]) {
      const agent = h.add(id);
      agent.decideMs = id === slow ? 12 : 1;
      agent.act = async () => { sent.push(id); };
    }
    await h.coord.turn();
    return sent;
  }
  assert.deepEqual(await dispatch("a", 0), ["a", "b"]);
  assert.deepEqual(await dispatch("b", 0), ["a", "b"]);
  assert.deepEqual(await dispatch("b", 1), ["b", "a"]);
});

test("parseClockNow reads the failed player saves the server adds once one failed (zz-save-failures.patch); the coordinator reports them", () => {
  assert.deepEqual(parseClockNow("1796692696.997000 1 3\n"), { gameTime: 1796692696.997, paused: true, saveFailures: 3 });
  assert.deepEqual(parseClockNow("17 0 0"), { gameTime: 17, paused: false });
  assert.equal(parseClockNow("17 0 x"), null);
  let r: { gameTime: number; paused: boolean; saveFailures?: number } = { gameTime: 100, paused: true };
  const c = new TurnCoordinator({ read: () => r, writeTarget: () => {} }, () => [], { turnGameS: 2.4, timeScale: 1 } as TurnClockOptions);
  const read = () => (c as unknown as { read(): unknown }).read();
  read();
  assert.equal(c.saveFailures(), 0);
  r = { gameTime: 100, paused: true, saveFailures: 2 };
  read();
  assert.equal(c.saveFailures(), 2);
});

test("FileClockPort writes the target atomically and reads the server's report", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "clock-"));
  try {
    const p = new FileClockPort(dir);
    assert.equal(p.read(), null);
    p.writeTarget(1002.4);
    assert.equal(readFileSync(path.join(dir, "mtsClockTarget.txt"), "utf8").trim(), "1002.400");
    writeFileSync(path.join(dir, "mtsClockNow.txt"), "1001.25 0\n");
    assert.deepEqual(p.read(), { gameTime: 1001.25, paused: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every agent decides while the world is frozen, then all act; the target rises by TURN_GAME_S per turn", async () => {
  const h = harness();
  const a = h.add("a"), b = h.add("b"), c = h.add("c");
  b.decideMs = 20;
  h.coord.start();
  await h.until(() => h.coord.n >= 4);
  await h.coord.stop();
  for (const x of [a, b, c]) {
    assert.ok(x.decided.length >= 3);
    assert.ok(x.pausedAtDecide.every((p) => p), "clock paused while thinking");
    // acted in the turn it decided, after everyone decided
    for (const t of x.decided.slice(0, 3)) assert.ok(x.acted.includes(t));
  }
  const w = h.port.writes;
  assert.ok(w.length >= 3);
  for (let i = 1; i < w.length; i++) assert.ok(Math.abs(w[i] - w[i - 1] - 2.4) < 1e-6, `step ${w[i] - w[i - 1]}`);
  assert.equal(w[0], 1002.4);
});

test("onActEnd runs once after each act window with the turn and the game time reached (positions.jsonl)", async () => {
  const ends: [number, number | null][] = [];
  const h = harness({ onActEnd: (n, g) => ends.push([n, g]) });
  h.add("a");
  h.coord.start();
  await h.until(() => ends.length >= 3);
  await h.coord.stop();
  assert.deepEqual(ends.slice(0, 3).map((e) => e[0]), [1, 2, 3]);
  for (const [n, g] of ends.slice(0, 3)) assert.ok(g != null && Math.abs(g - (1000 + 2.4 * n)) < 0.01, `turn ${n}: ${g}`);
});

test("a slow agent past the timeout holds the turn: no act window, its late reply is kept and acted on, it is never told it was too slow", async () => {
  const holds: string[][] = [];
  const h = harness({ decideTimeoutMs: 40 });
  (h.coord as any).o.onHold = (i: { missing: { id: string; why: string }[] }) => holds.push(i.missing.map((m) => `${m.id}:${m.why}`));
  const fast = h.add("fast");
  const slow = h.add("slow");
  slow.decideMs = 120;
  h.coord.start();
  await h.until(() => slow.acted.length >= 1 && fast.acted.length >= 1);
  const writesAtFirstAct = h.port.writes.length;
  await h.coord.stop();
  assert.deepEqual(slow.slow, [], "a held turn tells nobody anything");
  assert.deepEqual(holds[0], ["slow:timeout"]);
  // turn 1's decisions (both) were acted on together in one window, after the slow reply came back
  assert.equal(slow.acted[0], fast.acted[0]);
  assert.equal(writesAtFirstAct, 1, "no act window ran while the slow reply was out");
  // neither was asked again while its decision was kept or its call still running
  assert.deepEqual(slow.decided.slice(0, 1), [1]);
  assert.equal(fast.decided.filter((n) => n < slow.acted[0]).length, 1);
});

test("a failed call holds the turn and only that agent is asked again; the others keep their decisions", async () => {
  const h = harness({ decideTimeoutMs: 200 });
  const ok = h.add("ok");
  const bad = h.add("bad");
  let fails = 2;
  bad.decideTurn = async function () {
    this.decided.push(h.coord.n);
    if (fails-- > 0) return null as unknown as string;
    return `plan-${h.coord.n}`;
  };
  h.coord.start();
  await h.until(() => bad.acted.length >= 1);
  await h.coord.stop();
  assert.equal(h.coord.held >= 2, true);
  assert.deepEqual(ok.decided.slice(0, 1), [1], "asked once; its decision waited for the act window");
  assert.equal(ok.acted[0], bad.acted[0]);
  assert.deepEqual(bad.decided.slice(0, 3), [1, 2, 3]);
  assert.equal(h.port.writes[0], 1002.4, "the first act window starts where the world stood");
});

test("an agent out of reach (away) holds the turns; one that goes away mid-window freezes the clock at once", async () => {
  const h = harness();
  h.port.speed = 2; // a 1.2 s act window
  const a = h.add("a");
  const b = h.add("b");
  h.coord.start();
  await h.until(() => h.coord.phase === "act" && h.port.target != null && h.port.gameTime < h.port.target - 1);
  const target = h.port.target!;
  b.status = { ...b.status, ready: false, away: true };
  await h.until(() => h.port.paused);
  assert.ok(h.port.gameTime < target - 0.5, `frozen at ${h.port.gameTime}, target was ${target}`);
  const g = h.port.gameTime;
  const writes = h.port.writes.length;
  await sleep(80);
  assert.equal(h.port.writes.length, writes, "no act window while b is away");
  assert.equal(h.port.gameTime, g);
  assert.ok(h.coord.held >= 1);
  b.status = { ...b.status, ready: true, away: false, life: 2 };
  await h.until(() => h.port.writes.length > writes);
  await h.coord.stop();
  assert.ok(a.acted.length >= 1);
});

test("a stalled server clock (running, never reaching the target) holds the turns until it reports paused", async () => {
  const h = harness();
  const a = h.add("a");
  (h.coord as any).o.actTimeoutMs = 60;
  h.coord.start();
  await h.until(() => h.port.writes.length >= 1);
  const stall = h.port.read.bind(h.port);
  h.port.read = () => ({ gameTime: 1000.5, paused: false });
  const n = h.coord.n;
  await sleep(250);
  assert.ok(h.coord.n <= n + 1, "no new turns while the clock is stuck");
  assert.ok(h.warnings.some((w) => /no new turn until it reports paused/.test(w)));
  h.port.read = stall;
  await h.until(() => h.coord.n >= n + 2);
  await h.coord.stop();
  assert.ok(a.acted.length >= 2);
});

test("a busy walker skips decide phases until its action list finishes", async () => {
  const h = harness();
  const walker = h.add("walker");
  const other = h.add("other");
  let first = true;
  walker.act = async () => {
    if (!first) return;
    first = false;
    // a walk that needs 3 act windows (7.2 game s)
    const until = h.port.gameTime + 7;
    while (h.port.gameTime < until) {
      await sleep(2);
      await walker.link.actWindow();
    }
  };
  h.coord.start();
  await h.until(() => h.coord.n >= 7);
  await h.coord.stop();
  assert.equal(walker.decided[0], 1);
  // walking through turns 2..3 at least: no decisions then
  assert.ok(walker.decided[1] >= 4, `next decision at turn ${walker.decided[1]}`);
  assert.ok(other.decided.includes(2) && other.decided.includes(3));
});

test("wait 3 skips exactly 3 decide phases", async () => {
  const h = harness();
  const a = h.add("a");
  h.add("b");
  let waited: number | null = null;
  a.act = async () => {
    if (waited == null) waited = await a.link.turns(3, () => false);
  };
  h.coord.start();
  await h.until(() => h.coord.n >= 7);
  await h.coord.stop();
  assert.equal(waited, 3);
  assert.deepEqual(a.decided.slice(0, 2), [1, 5]);
});

test("wait ends early at a decide phase when something salient happened", async () => {
  const h = harness();
  const a = h.add("a");
  let news = false;
  let waited: number | null = null;
  a.act = async () => {
    if (waited == null) waited = await a.link.turns(4, () => news);
  };
  h.coord.start();
  await h.until(() => h.coord.n >= 2);
  news = true;
  await h.until(() => waited != null);
  await h.until(() => a.decided.length >= 2);
  await h.coord.stop();
  assert.ok(waited! < 4);
  assert.ok(a.decided[1] <= 4);
});

test("held retries spend no wait windows or baby idle turns, at either time scale", async () => {
  for (const k of [1, 0.33]) {
    let hold = false;
    const h = harness({ babyIdleTurns: 2, holdWhen: () => hold, extra: { timeScale: k, holdMs: 1 } });
    const adult = h.add("adult");
    const baby = h.add("baby");
    baby.status.baby = true;
    let waited: number | null = null;
    adult.act = async () => {
      if (waited == null) waited = await adult.link.turns(2, () => false);
    };
    await h.coord.turn();
    hold = true;
    for (let retry = 0; retry < 4; retry++) await h.coord.turn();
    assert.equal(h.coord.acts, 1);
    assert.equal(h.port.gameTime, 1002.4);
    assert.deepEqual(baby.decided, [1]);
    assert.equal(waited, null);
    hold = false;
    await h.coord.turn();
    assert.equal(waited, null);
    await h.coord.turn();
    assert.equal(waited, 2);
    assert.deepEqual(baby.decided, [1, 7], "exactly two committed windows between decisions");
    await h.coord.stop();
  }
});

test("salient early wake and stop report only committed windows during holds", async () => {
  let hold = false;
  const h = harness({ holdWhen: () => hold, extra: { holdMs: 1 } });
  h.add("adult");
  await h.coord.turn();
  let urgent = false;
  const early = h.coord.turns(4, () => urgent);
  const onStop = h.coord.actWindows(4, () => false);
  await h.coord.turn();
  hold = true;
  await h.coord.turn();
  urgent = true;
  await h.coord.turn();
  assert.equal(await early, 1);
  await h.coord.stop();
  assert.equal(await onStop, 1);
});

test("an agent dying mid-decide doesn't hold up the turn", async () => {
  const h = harness({ decideTimeoutMs: 5000 });
  const a = h.add("a");
  const dying = h.add("dying");
  dying.hang = true;
  h.coord.start();
  await h.until(() => dying.decided.length === 1);
  const t0 = Date.now();
  dying.status = { ...dying.status, ready: false };
  await h.until(() => a.acted.includes(1));
  assert.ok(Date.now() - t0 < 1000, "turn went on without waiting for the timeout");
  await h.until(() => h.coord.n >= 3);
  await h.coord.stop();
  assert.deepEqual(dying.slow, []);
  assert.deepEqual(dying.decided, [1]);
});

test("a login mid-turn joins at the next decide phase; a new life isn't blocked by the old one's work", async () => {
  const h = harness();
  const a = h.add("a");
  const late = h.add("late");
  late.status = { ...late.status, ready: false };
  let hold = true;
  late.act = async () => {
    while (hold) await sleep(2);
  };
  h.coord.start();
  await h.until(() => h.coord.n >= 2);
  late.status = { ...late.status, ready: true };
  await h.until(() => late.decided.length === 1);
  assert.ok(late.decided[0] > 2);
  // stuck in its action list; then it dies and logs in again (a new life)
  await h.until(() => late.acted.length === 1);
  const stuckAt = h.coord.n;
  await h.until(() => h.coord.n >= stuckAt + 2);
  assert.equal(late.decided.length, 1, "busy: skipped");
  late.status = { ...late.status, life: 2 };
  await h.until(() => late.decided.length === 2);
  hold = false;
  await h.coord.stop();
  assert.ok(a.decided.length >= 3);
});

test("nobody to play: no turns, the clock stays paused", async () => {
  const h = harness();
  const a = h.add("a");
  a.status = { ...a.status, ready: false };
  h.coord.start();
  await sleep(60);
  assert.deepEqual(h.port.writes, []);
  assert.equal(h.coord.info().phase, "idle");
  assert.ok(h.port.paused);
  // the run is paused (outage, daily cap): same
  const paused = true;
  const h2 = harness({ paused: () => paused });
  h2.add("b");
  h2.coord.start();
  await sleep(40);
  assert.deepEqual(h2.port.writes, []);
  await h.coord.stop();
  await h2.coord.stop();
});

test("babies decide on salient events, else every BABY_IDLE_TURNS turns", async () => {
  const h = harness({ babyIdleTurns: 4 });
  const baby = h.add("baby");
  baby.status = { ...baby.status, baby: true };
  h.add("adult");
  h.coord.start();
  await h.until(() => h.coord.n >= 9);
  assert.deepEqual(baby.decided.slice(0, 3), [1, 5, 9]);
  baby.status = { ...baby.status, news: true };
  const n = h.coord.n;
  await h.until(() => h.coord.n >= n + 2);
  await h.coord.stop();
  assert.ok(baby.decided.some((t) => t > n && t < n + 3), "salient event: decides at once");
});

test("stop freezes an open act window where the clock is and writes nothing more", async () => {
  const h = harness();
  h.port.speed = 2; // a 1.2 s act window
  h.add("a");
  h.coord.start();
  await h.until(() => h.coord.phase === "act" && h.port.target != null && h.port.gameTime < h.port.target - 1);
  const target = h.port.target!;
  await h.coord.stop();
  assert.deepEqual(h.agents[0].slow, [], "nobody is told they were too slow because we stopped");
  const writes = h.port.writes.length;
  const last = h.port.writes[writes - 1];
  assert.ok(last < target - 0.5, "the window was cut short");
  await sleep(40);
  assert.equal(h.port.writes.length, writes);
  assert.ok(h.port.paused);
  assert.equal(h.port.gameTime, last);
});

test("server clock silent: one warning, no turns", async () => {
  const h = harness();
  h.port.reporting = false;
  h.add("a");
  h.coord.start();
  await sleep(40);
  await h.coord.stop();
  assert.equal(h.coord.n, 0);
  assert.equal(h.warnings.length, 1);
});

test("the game-paced clock stands still while paused and runs in act windows", async () => {
  const h = harness({ decideTimeoutMs: 1000 });
  const a = h.add("a");
  a.decideMs = 60;
  const link = h.coord.link();
  h.coord.start();
  await h.until(() => h.coord.phase === "decide" && a.decided.length === 1);
  const t0 = link.now();
  await sleep(40);
  const t1 = link.now();
  assert.equal(t1, t0);
  await h.until(() => h.coord.n >= 3);
  await h.coord.stop();
  // two act windows of 2.4 game s at k = 1 -> ~4800 ms on the game-paced clock
  const t2 = link.now();
  assert.ok(t2 - t1 > 4000 && t2 - t1 < 8000, `ran ${t2 - t1}`);
});

test("a server rollback preserves local timestamp order and the next window advances immediately", async () => {
  const h = harness({ extra: { timeScale: 0.33 } });
  h.add("a");
  await h.coord.turn();
  const before = h.coord.now();
  h.port.gameTime = 900;
  h.port.target = null;
  await h.coord.turn();
  assert.equal(h.coord.gameTimeNow(), 902.4, "persistent gameplay timers use the restored server clock");
  assert.ok(Math.abs(h.coord.now() - before - 792) < 0.01, "the local World clock gained one full scaled window");
  await h.coord.stop();
});

test("turn units at TURN_GAME_S 2.4: a year is 25 turns, at any TIME_SCALE", () => {
  for (const k of [1, 3]) {
    const clock = turnClock({ turnClock: true, turnGameS: 2.4, timeScale: k, decisionCycleMs: 8000 });
    assert.equal(clock.lockstep, true);
    assert.ok(Math.abs(turnsFor(60, clock) - 25) < 1e-9);
    assert.equal(turnsText(60, clock), "about 25 turns");
    assert.equal(turnsText(2.4, clock), "1 turn");
    // the game-paced clock runs 2.4 * k s per turn
    assert.equal(turnsAgo(0, 2 * 2400 * k, clock), "2 turns ago");
    // craft budget: at least 30 game s (12.5 turns) on the game-paced clock
    assert.equal(craftBudgetMs(clock.turnGameMs ?? clock.cycleMs, k), 30_000 * k);
    const prompt = buildSystemPrompt(clock, { craft: false, actionListMax: 4, foodBonusS: 18, baseline: "new" });
    assert.match(prompt, /A year passes every 25 turns\./);
  }
  // off: unchanged
  assert.deepEqual(turnClock({ decisionCycleMs: 8000, timeScale: 1, turnGameS: 2.4 }), { cycleMs: 8000, timeScale: 1 });
});

test("holdWhen: a turn where nobody got a reply leaves the clock paused (no target written) until replies come back", async () => {
  let down = true;
  const h = harness({ holdWhen: () => down });
  const a = h.add("a");
  h.coord.start();
  await h.until(() => h.coord.held >= 3);
  assert.equal(h.port.writes.length, 0, "no act window while the model is down");
  assert.equal(a.acted.length, 0);
  assert.ok(h.warnings.some((w) => /stays paused/.test(w)));
  down = false;
  await h.until(() => h.port.writes.length >= 2);
  await h.coord.stop();
  assert.ok(a.acted.length >= 1);
});

/** an agent whose every call fails until `fixed`: "refused" (a permanent 400), "adapter" (failed for good), "failed" (transport) */
function failing(h: Harness, id: string, why: "failed" | "adapter" | "refused" = "refused") {
  const a = h.add(id);
  const st = { fixed: false, why };
  a.decideTurn = async function () {
    this.decided.push(h.coord.n);
    await sleep(1);
    return st.fixed ? `plan-${h.coord.n}` : (null as unknown as string);
  };
  (a as TurnAgent).whyNone = () => st.why;
  return { a, st };
}

test("holdClassOf: the cause decides the bound (transport and an unreachable server: outage; a refused request, an adapter: life)", () => {
  assert.equal(holdClassOf("failed"), "outage");
  assert.equal(holdClassOf("timeout"), "outage");
  assert.equal(holdClassOf("refused"), "life");
  assert.equal(holdClassOf("adapter"), "life");
  assert.equal(holdClassOf("away"), "away");
  assert.equal(holdClassOf("away", true), "outage");
});

test("one life failing for its own cause holds the world for at most TURN_STUCK_HOLD_S, then the world goes on without it", async () => {
  const stuck: StuckInfo[] = [];
  const back: StuckInfo[] = [];
  const missed: string[] = [];
  let writesAtStuck = -1;
  const holds: { cause: string; missing: string[] }[] = [];
  const lifeHeld: number[] = [];
  const h = harness({
    extra: {
      stuckHoldMs: 150, stuckRetryMs: 60,
      onStuck: (i) => ((writesAtStuck = h.port.writes.length), stuck.push(i)), onBack: (i) => back.push(i), onMissed: (a, _n, why) => missed.push(`${a.id}:${why}`),
      onHold: (i) => holds.push({ cause: i.cause, missing: i.missing.map((m) => `${m.id}:${m.why}`) }), onLifeHeld: (_a, ms) => lifeHeld.push(ms),
    },
  });
  const ok1 = h.add("ok1");
  const ok2 = h.add("ok2");
  const { a: bad, st } = failing(h, "bad", "adapter");
  const t0 = Date.now();
  h.coord.start();
  await h.until(() => stuck.length === 1);
  const heldFor = Date.now() - t0;
  assert.equal(writesAtStuck, 0, "no act window before the bound");
  assert.ok(heldFor >= 140, `held ${heldFor} ms`);
  assert.equal(stuck[0].agent, bad);
  assert.equal(stuck[0].why, "adapter");
  assert.equal(stuck[0].boundMs, 150);
  assert.ok((stuck[0].lifeHeldMs ?? 0) >= 140, "the life's held time is recorded");
  assert.ok(lifeHeld.reduce((x, y) => x + y, 0) >= 140);
  assert.ok(holds.every((x) => x.cause === "bounded" && x.missing.join() === "bad:adapter"));
  // the world goes on: windows run with the others' decisions, each a missed turn for bad
  await h.until(() => ok1.acted.length >= 5);
  assert.ok(ok2.acted.length >= 5);
  assert.ok(missed.length >= 4 && missed.every((m) => m === "bad:adapter"), JSON.stringify(missed));
  assert.equal(bad.slow.length, missed.length, "told once per window it could not act (counted for its next decision)");
  assert.equal(h.coord.missedTurns, missed.length);
  // re-asked only every stuckRetryMs (60 ms), not every turn
  const asksBefore = bad.decided.length;
  const turnsBefore = h.coord.n;
  await sleep(200);
  const asks = bad.decided.length - asksBefore;
  const turns = h.coord.n - turnsBefore;
  assert.ok(turns > asks * 2, `asked ${asks} times in ${turns} turns`);
  assert.equal(h.coord.info().without!.length, 1);
  // fixed: its next retry decides, and the world waits for it again
  st.fixed = true;
  await h.until(() => back.length === 1 && bad.acted.length >= 2);
  assert.ok((back[0].missed ?? 0) >= 4);
  assert.equal(h.coord.info().without!.length, 0);
  await h.coord.stop();
  assert.ok(h.coord.heldMs >= 140 && (h.coord.heldMsBy.adapter ?? 0) >= 140, JSON.stringify(h.coord.info()));
});

test("the same life failing again is released after the short hold: a decision does not give the allowance back", async () => {
  const stuck: StuckInfo[] = [];
  const h = harness({ extra: { stuckHoldMs: 200, reholdMs: 30, stuckRetryMs: 20, onStuck: (i) => stuck.push(i) } });
  h.add("ok");
  const { a: bad, st } = failing(h, "bad", "refused");
  h.coord.start();
  await h.until(() => stuck.length === 1);
  assert.equal(stuck[0].boundMs, 200);
  // it decides again (back), then fails again in the same life
  st.fixed = true;
  await h.until(() => bad.acted.length >= 2);
  st.fixed = false;
  const t1 = Date.now();
  await h.until(() => stuck.length === 2);
  assert.equal(stuck[1].boundMs, 30, "the second hold of the life is the short one");
  assert.ok(Date.now() - t1 < 180, `released after ${Date.now() - t1} ms`);
  assert.ok((stuck[1].lifeHeldMs ?? 0) >= (stuck[0].lifeHeldMs ?? 0) + 25, "the life's held time adds up across holds");
  // a new life (another character) gets the full allowance again
  st.fixed = true;
  await h.until(() => bad.acted.length >= 4);
  bad.status = { ...bad.status, life: 2, char: 99 };
  st.fixed = false;
  await h.until(() => stuck.length === 3);
  assert.equal(stuck[2].boundMs, 200);
  await h.coord.stop();
});

test("a transport failure holds the world with no bound and releases nobody, even for one agent among many fine ones", async () => {
  const stuck: StuckInfo[] = [];
  const causes: string[] = [];
  const h = harness({ extra: { stuckHoldMs: 30, reholdMs: 10, onStuck: (i) => stuck.push(i), onHold: (i) => causes.push(`${i.cause}:${i.failing}/${i.fine}`) } });
  for (let i = 0; i < 6; i++) h.add(`ok${i}`);
  const { st } = failing(h, "slow", "failed");
  h.coord.start();
  await sleep(250);
  assert.equal(stuck.length, 0, "nobody released");
  assert.equal(h.port.writes.length, 0, "no act window");
  assert.ok(causes.length > 3 && causes.every((c) => c === "outage:1/6"), causes.join());
  st.fixed = true;
  await h.until(() => h.port.writes.length >= 2);
  await h.coord.stop();
  assert.equal(h.coord.missedTurns, 0);
});

test("three lives with refused requests among many: each bounded, the world goes on without them (no count makes it an outage)", async () => {
  const stuck: StuckInfo[] = [];
  const h = harness({ extra: { stuckHoldMs: 60, onStuck: (i) => stuck.push(i) } });
  for (let i = 0; i < 5; i++) h.add(`ok${i}`);
  for (let i = 0; i < 3; i++) failing(h, `bad${i}`, "refused");
  h.coord.start();
  await h.until(() => stuck.length === 3);
  const w = h.port.writes.length;
  await h.until(() => h.port.writes.length > w + 3);
  await h.coord.stop();
});

test("a lone survivor with a refused request is bounded too: the world goes on without it", async () => {
  const stuck: StuckInfo[] = [];
  const h = harness({ extra: { stuckHoldMs: 60, onStuck: (i) => stuck.push(i) } });
  failing(h, "alone", "refused");
  h.coord.start();
  await h.until(() => stuck.length === 1);
  await h.until(() => h.port.writes.length >= 3);
  await h.coord.stop();
  assert.ok(h.coord.missedTurns >= 3);
});

test("the safety net: two or more lives failing for their own causes and nobody else playing hold the world (no release)", async () => {
  const stuck: StuckInfo[] = [];
  const causes: string[] = [];
  const h = harness({ extra: { stuckHoldMs: 30, reholdMs: 10, onStuck: (i) => stuck.push(i), onHold: (i) => causes.push(i.cause) } });
  const fs = [failing(h, "a", "refused"), failing(h, "b", "adapter"), failing(h, "c", "refused")];
  h.coord.start();
  await sleep(250);
  assert.equal(stuck.length, 0, "nobody released while nobody else plays");
  assert.equal(h.port.writes.length, 0, "the world never runs unplayed");
  assert.ok(causes.length > 3 && causes.every((c) => c === "systemic"), causes.join());
  // one recovers: the world runs again, the others are bounded as usual
  fs[0].st.fixed = true;
  await h.until(() => stuck.length === 2 && h.port.writes.length >= 2);
  await h.coord.stop();
});

test("a lone failing agent among busy walkers is bounded too (the walkers need act windows)", async () => {
  const stuck: StuckInfo[] = [];
  const h = harness({ extra: { stuckHoldMs: 40, onStuck: (i) => stuck.push(i) } });
  const walker = h.add("walker");
  let walking = true;
  walker.act = async () => {
    while (walking) await walker.link.actWindow().then(() => sleep(3));
  };
  await (async () => {
    h.coord.start();
    await h.until(() => walker.acted.length === 1);
  })();
  failing(h, "bad");
  await h.until(() => stuck.length === 1, 2000);
  const w = h.port.writes.length;
  await h.until(() => h.port.writes.length > w + 2);
  walking = false;
  await h.coord.stop();
});

test("one gone on without for its own cause that then fails in transport is held again (an outage releases nobody)", async () => {
  const stuck: StuckInfo[] = [];
  const back: StuckInfo[] = [];
  const h = harness({ extra: { stuckHoldMs: 40, stuckRetryMs: 20, onStuck: (i) => stuck.push(i), onBack: (i) => back.push(i) } });
  h.add("ok");
  const { st } = failing(h, "bad", "refused");
  h.coord.start();
  await h.until(() => stuck.length === 1);
  st.why = "failed";
  await h.until(() => back.length === 1);
  const w = h.port.writes.length;
  await sleep(120);
  assert.ok(h.port.writes.length <= w + 1, "held while it fails in transport");
  await h.coord.stop();
});

test("an agent away while the game server does not answer holds with no bound; when the server answers, TURN_AWAY_HOLD_S applies", async () => {
  const stuck: StuckInfo[] = [];
  const h = harness({ extra: { awayHoldMs: 60, onStuck: (i) => stuck.push(i) } });
  h.add("ok");
  const away = h.add("away");
  away.status = { ready: false, life: 3, baby: false, news: false, away: true, char: 7, unreachable: true };
  h.coord.start();
  await sleep(200);
  assert.equal(stuck.length, 0);
  assert.equal(h.port.writes.length, 0);
  away.status = { ...away.status, unreachable: false };
  await h.until(() => stuck.length === 1);
  // gone on without: a window is no longer frozen because of it
  await h.until(() => h.port.writes.length >= 3);
  await h.coord.stop();
});

test("an agent away (not back in its body) holds the world for at most TURN_AWAY_HOLD_S; back in its body, the world waits for it again", async () => {
  const stuck: StuckInfo[] = [];
  const back: StuckInfo[] = [];
  const missed: string[] = [];
  const h = harness({ extra: { stuckHoldMs: 10_000, awayHoldMs: 120, onStuck: (i) => stuck.push(i), onBack: (i) => back.push(i), onMissed: (a, _n, why) => missed.push(`${a.id}:${why}`) } });
  const ok = h.add("ok");
  const away = h.add("away");
  away.status = { ready: false, life: 3, baby: false, news: false, away: true, char: 7 };
  const t0 = Date.now();
  h.coord.start();
  await h.until(() => stuck.length === 1);
  assert.ok(Date.now() - t0 >= 110);
  assert.equal(stuck[0].why, "away");
  // its login attempts change the connection's life; the bound follows the character
  away.status = { ...away.status, life: 4 };
  await h.until(() => ok.acted.length >= 3);
  assert.ok(missed.length >= 2 && missed.every((m) => m === "away:away"));
  away.status = { ready: true, life: 5, baby: false, news: false, char: 7 };
  await h.until(() => back.length === 1 && away.acted.length >= 1);
  assert.equal(back[0].ended, false);
  await h.coord.stop();
});

test("a decision kept through a held turn is dropped and asked again when the agent reports it stale (a baby born to her meanwhile)", async () => {
  const discarded: string[] = [];
  const h = harness({ decideTimeoutMs: 30 });
  const mother = h.add("mother");
  (mother as TurnAgent<string>).discard = (p) => discarded.push(p);
  const slow = h.add("slow");
  slow.decideMs = 150;
  h.coord.start();
  // the mother decided in turn 1; the turn is held (slow is still thinking); a baby is born to her meanwhile
  await h.until(() => mother.decided.length === 1 && h.coord.held >= 1);
  mother.status = { ...mother.status, stale: true };
  await h.until(() => mother.decided.length === 2);
  mother.status = { ...mother.status, stale: false };
  await h.until(() => mother.acted.length >= 1);
  await h.coord.stop();
  assert.deepEqual(discarded, ["plan-1"]);
  assert.equal(mother.acted[0], slow.acted[0]);
});

test("one life always past its deadline while the server answers others: after TURN_SLOW_AFTER timeouts its own cause, bounded; shared timeouts stay an outage", async () => {
  for (const nSlow of [1, 2]) {
    const stuck: StuckInfo[] = [];
    const own: string[] = [];
    let answers = false;
    const h = harness({ extra: { stuckHoldMs: 60, stuckRetryMs: 10, slowAfter: 3, serverAnswersSince: () => answers, onOwnCause: (a, on) => own.push(`${a.id}:${on}`), onStuck: (i) => stuck.push(i) } });
    h.add("ok1");
    h.add("ok2");
    const slow = Array.from({ length: nSlow }, (_, i) => {
      const f = failing(h, `slow${i}`, "failed");
      (f.a as TurnAgent).lastTimedOut = () => true;
      return f;
    });
    h.coord.start();
    await h.until(() => slow.every((f) => f.a.decided.length >= 4));
    assert.equal(own.length, 0, "not while the server answers nobody");
    assert.equal(h.port.writes.length, 0);
    answers = true;
    await sleep(250);
    if (nSlow === 1) {
      assert.deepEqual(own, ["slow0:true"]);
      assert.equal(stuck.length, 1);
      assert.equal(stuck[0].why, "slow");
      assert.ok(h.port.writes.length > 0, "the world goes on without it");
      // a decision: no longer its own cause
      slow[0].st.fixed = true;
      await h.until(() => own.length === 2);
      assert.deepEqual(own, ["slow0:true", "slow0:false"]);
    } else {
      assert.equal(own.length, 0, "two agents timing out: an outage");
      assert.equal(stuck.length, 0);
      assert.equal(h.port.writes.length, 0);
    }
    await h.coord.stop();
  }
});

test("hold allowances survive a restart: a life whose long hold was spent gets the short one after it", async () => {
  const h1 = harness({ extra: { stuckHoldMs: 80, reholdMs: 20, stuckRetryMs: 10 } });
  h1.add("ok");
  const { a: bad1 } = failing(h1, "bad", "refused");
  bad1.status = { ...bad1.status, char: 7 };
  h1.coord.start();
  await h1.until(() => h1.port.writes.length >= 1);
  await h1.coord.stop();
  const saved = JSON.parse(JSON.stringify(h1.coord.exportHolds()));
  assert.equal(saved["bad|c7"].used, true);
  assert.ok(saved["bad|c7"].totalMs >= 70);
  const stuck: StuckInfo[] = [];
  const h2 = harness({ extra: { stuckHoldMs: 80, reholdMs: 20, stuckRetryMs: 10, onStuck: (i) => stuck.push(i) } });
  h2.coord.seedCounters({ lifeHolds: saved });
  h2.add("ok");
  const { a: bad2 } = failing(h2, "bad", "refused");
  bad2.status = { ...bad2.status, char: 7 };
  h2.coord.start();
  await h2.until(() => stuck.length === 1);
  await h2.coord.stop();
  assert.equal(stuck[0].boundMs, 20, "the short hold: the long one was spent before the restart");
  assert.ok((stuck[0].lifeHeldMs ?? 0) >= 90, "held time continues");
});
