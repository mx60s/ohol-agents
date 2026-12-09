// Starting setup (few Eves, staggered joins), respawn delays and paused logins,
// against a fake game server that follows the stock Eve/baby rules (no game, no LLM).
import { test } from "node:test";
import assert from "node:assert/strict";
import { LoginScheduler, BURST_BORN_TIMEOUT_MS, type LoginPlanConfig } from "./logins.ts";
import { TurnCoordinator, type TurnAgent } from "./turnclock.ts";

/** Virtual time: sleep() timers fire only when the test advances the clock. */
class Clock {
  now = 1_000_000;
  private timers: { at: number; seq: number; fire: () => void }[] = [];
  private seq = 0;
  sleep = (ms: number) => new Promise<void>((r) => this.timers.push({ at: this.now + ms, seq: this.seq++, fire: r }));
  async flush() {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
  /** run timers up to now + ms, in order, letting promise chains settle between them */
  async advance(ms: number) {
    const end = this.now + ms;
    await this.flush();
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const t = this.timers[0];
      if (!t || t.at > end) break;
      this.timers.shift();
      this.now = Math.max(this.now, t.at);
      t.fire();
      await this.flush();
    }
    this.now = end;
    await this.flush();
  }
}

/**
 * Stock processLoggedInPlayer, reduced to what decides Eve vs baby for our
 * accounts (separate emails, <= 10 players, no curses, no homelands):
 * pass 0 = fertile women (14-40) off cooldown with < 4 living kids; else, if
 * some are fertile, pass 1 ignores cooldown but forces an Eve when helpless
 * babies (< 3 y) / adults >= 1.0 or babies / fertile moms >= 1.0.
 */
class FakeServer {
  players: { agentId: string; female: boolean; bornAt: number; age0: number; cooldownUntil: number; kids: number }[] = [];
  log: { agentId: string; eve: boolean; mother: string | null }[] = [];
  constructor(private clock: Clock, private rnd: () => number, private yearMs = 60_000) {}
  clockNow() {
    return this.clock.now;
  }
  rand() {
    return this.rnd();
  }
  age(p: FakeServer["players"][number]) {
    return p.age0 + (this.clock.now - p.bornAt) / this.yearMs;
  }
  login(agentId: string): { eve: boolean } {
    const now = this.clock.now;
    const fertile = this.players.filter((p) => p.female && this.age(p) >= 14 && this.age(p) <= 40);
    let moms = fertile.filter((p) => now >= p.cooldownUntil && p.kids < 4);
    if (!moms.length && fertile.length) {
      const babies = this.players.filter((p) => this.age(p) < 3).length;
      const adults = this.players.length - babies;
      if (babies / adults < 1 && babies / fertile.length < 1) moms = fertile;
    }
    const mom = moms.length ? moms[Math.floor(this.rnd() * moms.length)] : null;
    if (mom) {
      mom.kids++;
      mom.cooldownUntil = now + 300_000 * this.rnd();
    }
    this.players.push({ agentId, female: mom ? this.rnd() < 0.5 : true, bornAt: now, age0: mom ? 0 : 14, cooldownUntil: 0, kids: 0 });
    this.log.push({ agentId, eve: !mom, mother: mom?.agentId ?? null });
    return { eve: !mom };
  }
  /** what Population computes from our characters' ages: would a login now be born to a mother? */
  room = () => {
    const ages = this.players.map((p) => ({ p, age: this.age(p) }));
    const babies = ages.filter((a) => a.age < 3).length;
    const moms = ages.filter((a) => a.p.female && a.age >= 14 && a.age <= 40).length;
    return moms === 0 || (babies < moms && babies < ages.length - babies);
  };
}

function seeded(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const plan = (over: Partial<LoginPlanConfig> = {}): LoginPlanConfig => ({
  agentCount: 8, initialEves: 2, joinStaggerMs: 90_000, joinJitter: 0.3, respawnDelayMinMs: 30_000, respawnDelayMaxMs: 90_000, ...over,
});

/** start every slot like Population does; the fake server answers each login after a 600 ms handshake */
function startSlots(sched: LoginScheduler, server: FakeServer, clock: Clock, n: number) {
  const ids = Array.from({ length: n }, (_, i) => `a${String(i + 1).padStart(2, "0")}`);
  for (const id of ids)
    void sched.beforeLogin(id, true).then(async () => {
      await clock.sleep(600);
      sched.onBorn(id, server.login(id).eve);
    });
  return ids;
}

for (const n of [1, 2, 3, 4]) {
  test(`starting setup: ${n} Eve(s) from a quick burst, then everyone else joins as babies`, async () => {
    const clock = new Clock();
    const rnd = seeded(n * 7);
    const sched = new LoginScheduler(plan({ initialEves: n, agentCount: 10 }), { now: () => clock.now, sleep: clock.sleep, random: rnd, familyRoom: () => server.room() });
    const server = new FakeServer(clock, rnd);
    startSlots(sched, server, clock, 10);
    await clock.advance(60_000);
    const eves = server.log.filter((l) => l.eve).length;
    assert.equal(eves, n, `burst gave ${n} Eves: ${JSON.stringify(server.log)}`);
    // Eve, baby, Eve, baby, ... : 2n-1 logins
    assert.equal(server.log.length, 2 * n - 1);
    assert.deepEqual(server.log.map((l) => l.eve), Array.from({ length: 2 * n - 1 }, (_, i) => i % 2 === 0));
    assert.ok(sched.admissions.slice(0, 2 * n - 1).every((a) => a.phase === "burst"));
    // the rest join one at a time, JOIN_STAGGER_S +- 30% apart, all born to mothers
    await clock.advance(40 * 60_000);
    assert.equal(server.log.length, 10);
    assert.equal(server.log.filter((l) => l.eve).length, n, `no extra Eves from staggered joins: ${JSON.stringify(server.log)}`);
    const joins = sched.admissions.filter((a) => a.phase === "join");
    assert.equal(joins.length, 10 - (2 * n - 1));
    const gaps = sched.admissions.slice(2 * n - 2).map((a, i, arr) => (i ? a.at - arr[i - 1].at : null)).filter((g): g is number => g != null);
    // at least the jittered stagger; longer when the family had no room (waits in 5 s polls)
    for (const g of gaps) assert.ok(g >= 63_000 - 1, `join gap ${g}`);
  });
}

test("starting setup: leftover fertile women absorb the burst -> the burst stops after 2N+1 logins", async () => {
  const clock = new Clock();
  const rnd = seeded(3);
  const sched = new LoginScheduler(plan({ initialEves: 2, agentCount: 10 }), { now: () => clock.now, sleep: clock.sleep, random: rnd });
  const server = new FakeServer(clock, rnd);
  // many adult women from an abandoned run, all fertile and off cooldown
  for (let i = 0; i < 12; i++) server.players.push({ agentId: `old${i}`, female: true, bornAt: clock.now, age0: 20, cooldownUntil: 0, kids: 0 });
  startSlots(sched, server, clock, 10);
  await clock.advance(60_000);
  assert.equal(server.log.filter((l) => l.eve).length, 0, "not guaranteed: all became babies of leftover mothers");
  assert.equal(sched.burstLogins, 5, "burst capped at 2N+1");
  assert.equal(sched.phase, "join");
});

test("burst: a login that never gets born doesn't stall the others", async () => {
  const clock = new Clock();
  const sched = new LoginScheduler(plan(), { now: () => clock.now, sleep: clock.sleep, random: () => 0.5 });
  const admitted: string[] = [];
  for (const id of ["a01", "a02"]) void sched.beforeLogin(id, true).then(() => admitted.push(id));
  await clock.advance(1000);
  assert.deepEqual(admitted, ["a01"]);
  await clock.advance(BURST_BORN_TIMEOUT_MS + 2000);
  assert.deepEqual(admitted, ["a01", "a02"]);
});

test("respawn: a dead slot logs in again 30-90 s after its death; a retry after a failed login doesn't wait", async () => {
  for (const r of [0, 0.5, 0.999]) {
    const clock = new Clock();
    const sched = new LoginScheduler(plan(), { now: () => clock.now, sleep: clock.sleep, random: () => r });
    await (async () => {
      const p = sched.beforeLogin("a01", true);
      await clock.advance(0);
      await p;
    })();
    sched.onBorn("a01", true);
    const diedAt = clock.now;
    sched.onDied("a01", diedAt);
    await clock.advance(8000); // agent.ts waits ~8 s after a death before asking
    let at = 0;
    void sched.beforeLogin("a01", false).then(() => (at = clock.now));
    await clock.advance(120_000);
    const expected = 30_000 + 60_000 * r;
    assert.ok(Math.abs(at - diedAt - expected) < 2, `respawned after ${at - diedAt} ms, expected ${expected}`);
    // a failed connect (no death) retries without the delay
    let retried = false;
    void sched.beforeLogin("a01", false).then(() => (retried = true));
    await clock.advance(0);
    assert.equal(retried, true);
  }
});

test("paused: no one logs in until the pause ends; close() releases every waiter", async () => {
  const clock = new Clock();
  let paused = true;
  const sched = new LoginScheduler(plan(), { now: () => clock.now, sleep: clock.sleep, random: () => 0.5, paused: () => paused });
  const done: string[] = [];
  void sched.beforeLogin("a01", true).then(() => done.push("a01"));
  sched.onDied("a02", clock.now);
  void sched.beforeLogin("a02", false).then(() => done.push("a02"));
  await clock.advance(10 * 60_000);
  assert.deepEqual(done, []);
  paused = false;
  await clock.advance(2000);
  assert.deepEqual(done.sort(), ["a01", "a02"]);

  const s2 = new LoginScheduler(plan(), { now: () => clock.now, sleep: clock.sleep, random: () => 0.5, paused: () => true });
  let released = false;
  void s2.beforeLogin("a01", true).then(() => (released = true));
  await clock.advance(5000);
  s2.close();
  await clock.flush();
  assert.equal(released, true);
});

test("INITIAL_EVES=0: no burst, every first login is staggered", async () => {
  const clock = new Clock();
  const sched = new LoginScheduler(plan({ initialEves: 0 }), { now: () => clock.now, sleep: clock.sleep, random: () => 0.5 });
  for (const id of ["a01", "a02", "a03"]) void sched.beforeLogin(id, true);
  await clock.advance(1000);
  assert.equal(sched.admissions.length, 1);
  await clock.advance(90_000);
  assert.equal(sched.admissions.length, 2);
  assert.ok(sched.admissions.every((a) => a.phase === "join"));
});

test("starting setup holds across random cooldowns: 2 Eves and 8 babies for 25 seeds", async () => {
  const extra: number[] = [];
  for (let seed = 1; seed <= 25; seed++) {
    const clock = new Clock();
    const rnd = seeded(seed * 101);
    const server: FakeServer = new FakeServer(clock, rnd);
    const sched = new LoginScheduler(plan({ initialEves: 2, agentCount: 10 }), { now: () => clock.now, sleep: clock.sleep, random: rnd, familyRoom: () => server.room() });
    startSlots(sched, server, clock, 10);
    await clock.advance(40 * 60_000);
    assert.equal(server.log.length, 10);
    extra.push(server.log.filter((l) => l.eve).length - 2);
  }
  assert.deepEqual(extra, Array(25).fill(0), "extra Eves per seed");
});

test("family-room hold: 10 min by default; FAMILY_ROOM_MAX_HOLD_S=0 waits until a mother has room (no forced Eve)", async () => {
  for (const [hold, expectLoggedIn] of [[undefined, true], [0, false]] as const) {
    const clock = new Clock();
    let room = false;
    const sched = new LoginScheduler(plan({ initialEves: 0, joinStaggerMs: 1000, joinJitter: 0, familyRoomMaxHoldMs: hold }), {
      now: () => clock.now, sleep: clock.sleep, random: () => 0.5, familyRoom: () => room,
    });
    // the run's first login never waits (someone has to start the world); the next one does
    await Promise.all([sched.beforeLogin("a01", true), clock.advance(0)]);
    let in1 = false;
    void sched.beforeLogin("a02", true).then(() => (in1 = true));
    await clock.advance(15 * 60_000);
    assert.equal(in1, expectLoggedIn, `hold ${hold}: logged in after 15 min without room = ${in1}`);
    room = true;
    await clock.advance(60_000);
    assert.equal(in1, true, "logs in once there is room");
    sched.close();
  }
});

test("family-room hold: while the server says a mother is only on cooldown, the hold doesn't run out (no Eve instead)", async () => {
  const clock = new Clock();
  let room = false, coming = true;
  const sched = new LoginScheduler(plan({ initialEves: 0, joinStaggerMs: 1000, joinJitter: 0 }), {
    now: () => clock.now, sleep: clock.sleep, random: () => 0.5, familyRoom: () => room, motherComing: () => coming,
  });
  await Promise.all([sched.beforeLogin("a01", true), clock.advance(0)]);
  let in1 = false;
  void sched.beforeLogin("a02", true).then(() => (in1 = true));
  await clock.advance(30 * 60_000);
  assert.equal(in1, false, "still waiting after 30 min: a mother comes off cooldown later");
  coming = false;
  await clock.advance(60_000);
  assert.equal(in1, true, "past the 10 min hold and no mother coming: logs in");
  room = true;
  sched.close();
});

/**
 * The study's server: mtsNoCooldownBypass=1 (a mother on cooldown never gets the baby; no pass ignoring
 * cooldowns), the birth cooldown of birth-spacing.patch (the study's 240-300 game s), the cap of 4 living children, the
 * early cap of 3 births in generations 1-5, and optionally zz-eve-cooldown.patch (a new Eve starts on cooldown).
 */
class StudyServer extends FakeServer {
  gen = new Map<string, number>();
  constructor(clock: Clock, rnd: () => number, private eveCooldownMs: number) {
    super(clock, rnd);
  }
  override login(agentId: string): { eve: boolean } {
    const now = this.clockNow();
    const fertile = this.players.filter((p) => p.female && this.age(p) >= 14 && this.age(p) <= 40);
    const moms = this.readyMoms();
    const mom = moms.length ? moms[Math.floor(this.rand() * moms.length)] : null;
    if (mom) {
      mom.kids++;
      mom.cooldownUntil = now + (240 + 60 * this.rand()) * 1000;
    }
    this.players.push({ agentId, female: mom ? this.rand() < 0.5 : true, bornAt: now, age0: mom ? 0 : 14, cooldownUntil: mom ? 0 : now + this.eveCooldownMs, kids: 0 });
    this.gen.set(agentId, mom ? (this.gen.get(mom.agentId) ?? 1) + 1 : 1);
    this.log.push({ agentId, eve: !mom, mother: mom?.agentId ?? null });
    return { eve: !mom };
  }
  /** fertile women off cooldown, below the cap of 4 living children and the early cap (3 in generations 1-5) */
  readyMoms() {
    const now = this.clockNow();
    return this.players.filter((p) => p.female && this.age(p) >= 14 && this.age(p) <= 40 && now >= p.cooldownUntil && p.kids < 4 && !((this.gen.get(p.agentId) ?? 1) <= 5 && p.kids >= 3));
  }
  /**
   * Population.familyRoom with the server's mtsBirthReady.txt and NO_NEW_EVES=1: a login waits while no
   * woman can take a baby now (whether one is coming or not), then the helpless-babies rule
   */
  studyRoom = () => this.readyMoms().length > 0 && this.room();
  /** Population.foundersGraceOver: every living founder has lived `years` since she appeared */
  graceOver = (years: number) => () => this.players.filter((p) => p.age0 === 14).every((p) => this.age(p) - 14 >= years);
}

for (const [label, eveCooldownS] of [["with the server's Eve cooldown", 180], ["stock Eve cooldown (0)", 0]] as const) {
  test(`founders' grace, ${label}: 6 founders, no login for 3 game years after the last, no Eve afterwards`, async () => {
    for (let seed = 1; seed <= 10; seed++) {
      const clock = new Clock();
      const rnd = seeded(seed * 31);
      const server = new StudyServer(clock, rnd, eveCooldownS * 1000);
      const years = 3;
      const sched = new LoginScheduler(plan({ initialEves: 6, agentCount: 36, founderGraceYears: years, familyRoomMaxHoldMs: 0 }), {
        now: () => clock.now, sleep: clock.sleep, random: rnd,
        familyRoom: () => server.studyRoom(),
        foundersGraceOver: server.graceOver(years),
      });
      startSlots(sched, server, clock, 36);
      await clock.advance(60_000);
      const burst = server.log.length;
      assert.equal(server.log.filter((l) => l.eve).length, 6, `seed ${seed}: ${JSON.stringify(server.log)}`);
      if (eveCooldownS > 0) assert.deepEqual(server.log.map((l) => l.eve), Array(6).fill(true), "every burst login is a founder, no baby");
      else assert.equal(burst, 11, "stock: the burst interleaves 5 babies (Eve, baby, Eve, ...)");
      const lastFounderAt = server.players.filter((p) => p.age0 === 14).at(-1)!.bornAt;
      // nobody logs in during the grace years
      await clock.advance(lastFounderAt + years * 60_000 - 1000 - clock.now);
      assert.equal(server.log.length, burst, `seed ${seed}: a login during the grace period`);
      // afterwards everyone joins as a baby; never another Eve
      await clock.advance(10 * 3_600_000);
      assert.equal(server.log.filter((l) => l.eve).length, 6, `seed ${seed}: an Eve after the founders`);
      assert.ok(server.log.length > burst, "joins resume after the grace period");
      const firstJoin = server.players[burst];
      assert.ok(firstJoin.bornAt >= lastFounderAt + years * 60_000, "the first join comes after 3 game years");
    }
  });
}

test("founders' grace 0: the starting setup is as before", async () => {
  const clock = new Clock();
  const rnd = seeded(7);
  const server = new FakeServer(clock, rnd);
  const sched = new LoginScheduler(plan({ initialEves: 2, agentCount: 10, founderGraceYears: 0 }), {
    now: () => clock.now, sleep: clock.sleep, random: rnd, familyRoom: () => server.room(), foundersGraceOver: () => false,
  });
  startSlots(sched, server, clock, 10);
  await clock.advance(40 * 60_000);
  assert.equal(server.log.length, 10, "foundersGraceOver is not consulted with 0 years");
  assert.equal(server.log.filter((l) => l.eve).length, 2);
});

test("founders' grace holds respawns too", async () => {
  const clock = new Clock();
  let over = false;
  const sched = new LoginScheduler(plan({ initialEves: 0, founderGraceYears: 3 }), { now: () => clock.now, sleep: clock.sleep, random: () => 0.5, foundersGraceOver: () => over });
  sched.onDied("a01", clock.now);
  let back = false;
  void sched.beforeLogin("a01", false).then(() => (back = true));
  await clock.advance(10 * 60_000);
  assert.equal(back, false);
  over = true;
  await clock.advance(10_000);
  assert.equal(back, true);
});

test("lockstep admission runs once per committed boundary, with the same births under slow decisions and held retries", async () => {
  async function run(latency: number, retries: number) {
    let game = 100, held = false, tries = 0, finished = false;
    const actors: TurnAgent[] = [];
    let firstRoster: string[] | null = null;
    const cfg = plan({ turnClock: true, agentCount: 3, initialEves: 2, joinJitter: 0, joinStaggerMs: 9_000 });
    const sched = new LoginScheduler(cfg, { held: () => held });
    const births: [string, number][] = [];
    const coords = new TurnCoordinator({
      read: () => ({ gameTime: game, paused: true }),
      writeTarget: t => { game = t; },
    }, () => actors, {
      turnGameS: 2.4, timeScale: 1, decideTimeoutMs: 200, babyIdleTurns: 1, idleMs: 1, pollMs: 1, holdMs: 1,
      paused: () => finished,
      onHold: () => { held = true; },
      onActEnd: () => { held = false; if (births.length === 3) finished = true; },
      onAdmissionBoundary: g => sched.admissionBoundary(g),
    });
    // Requests arrive in reverse order. The first decision after each birth must see the new actor.
    const requests = ["a03", "a02", "a01"].map(async id => {
      const permit = await sched.beforeLogin(id, true);
      assert.equal(permit, undefined);
      await new Promise(r => setTimeout(r, latency));
      actors.push({
        id, turnStatus: () => ({ ready: true, life: 1, baby: false, news: true }),
        decideTurn: async () => {
          firstRoster ??= actors.map(a => a.id);
          await new Promise(r => setTimeout(r, latency));
          if (game === 102.4 && id === "a01" && tries++ < retries) return null;
          return { kind: "reply" };
        },
        actTurn: async () => {},
      });
      births.push([id, game]);
      sched.onBorn(id, id !== "a03");
    });
    coords.start();
    try {
      await Promise.all(requests);
      assert.deepEqual(firstRoster, ["a01", "a02"]);
      return births;
    } finally {
      sched.close();
      await coords.stop();
    }
  }
  const fast = await run(1, 0);
  assert.deepEqual(fast, [["a01", 100], ["a02", 100], ["a03", 109.6]]);
  assert.deepEqual(await run(9, 3), fast);
});

test("two respawns contend for one place, a paused or held world spends no delay, and a restart preserves the due time", async () => {
  let paused = false, held = false, room = true;
  const cfg = plan({ turnClock: true, initialEves: 0, joinStaggerMs: 0, joinJitter: 0,
    respawnDelayMinMs: 4500, respawnDelayMaxMs: 4500, familyRoomMaxHoldMs: 0 });
  const deps = { paused: () => paused, held: () => held, familyRoom: () => room };
  const s = new LoginScheduler(cfg, deps);
  s.onBorn("a01", false);
  s.onBorn("a02", false);
  s.onDied("a01", 900_000);
  s.onDied("a02", 1000);
  await s.admissionBoundary(100);
  const saved = s.snapshot();
  assert.deepEqual(saved.respawns, { a01: 104500, a02: 104500 });
  s.close();
  const resumed = new LoginScheduler(cfg, deps);
  resumed.restore(saved);
  const born: string[] = [];
  const requests = ["a02", "a01"].map(async id => {
    if (await resumed.beforeLogin(id, false) === "stopped") return;
    born.push(id);
    room = false;
    resumed.onBorn(id, false);
  });
  held = true;
  await resumed.admissionBoundary(100);
  held = false;
  paused = true;
  await resumed.admissionBoundary(100);
  paused = false;
  await resumed.admissionBoundary(104.4);
  assert.deepEqual(born, []);
  await resumed.admissionBoundary(104.8);
  await resumed.admissionBoundary(104.8);
  await resumed.admissionBoundary(107.2);
  assert.deepEqual(born, ["a01"]);
  room = true;
  await resumed.admissionBoundary(109.6);
  await Promise.all(requests);
  assert.deepEqual(born, ["a01", "a02"]);
});

test("a failed or stopped login releases its boundary; resumed and orphan bodies use reconnect-only permits", async () => {
  const sched = new LoginScheduler(plan({ turnClock: true, respawnDelayMinMs: 2_000_000, respawnDelayMaxMs: 2_000_000 }), {}, ["a01"]);
  assert.equal(await sched.beforeLogin("a01", true), "reconnect");
  const pending = sched.beforeLogin("a02", true);
  sched.admitNow("a02");
  assert.equal(await pending, "end-body");
  sched.onDied("a02", 1);
  const stopped = sched.beforeLogin("a02", false);
  const first = sched.beforeLogin("a03", true).then(() => sched.loginFinished("a03"));
  await sched.admissionBoundary(100);
  await sched.admissionBoundary(1000);
  sched.close();
  await first;
  assert.equal(await stopped, "stopped");
});

test("an empty world advances to a respawn deadline and stays paused when no family has space now or later", async () => {
  let game = 100, room = true, done = false, births = 0;
  const alive: TurnAgent[] = [];
  const cfg = plan({ turnClock: true, agentCount: 1, initialEves: 1, respawnDelayMinMs: 4_000, respawnDelayMaxMs: 4_000, familyRoomMaxHoldMs: 0 });
  const scheduler = new LoginScheduler(cfg, { familyRoom: () => room });
  const admitted: number[] = [];
  const coords = new TurnCoordinator({
    read: () => ({ gameTime: game, paused: true }), writeTarget: t => { game = t; },
  }, () => alive, {
    turnGameS: 2.4, timeScale: 1, decideTimeoutMs: 100, babyIdleTurns: 1, idleMs: 1, pollMs: 1,
    onAdmissionBoundary: g => scheduler.admissionBoundary(g),
    onActEnd: () => {
      if (!alive.length) return;
      alive.pop();
      scheduler.onDied("a01", Date.now());
      if (births === 2) { room = false; done = true; }
      void request(false);
    },
  });
  async function request(first: boolean) {
    if (await scheduler.beforeLogin("a01", first) === "stopped") return;
    births++;
    admitted.push(game);
    alive.push({ id: "a01", turnStatus: () => ({ ready: true, life: births, baby: false, news: true }),
      decideTurn: async () => ({ kind: "reply" }), actTurn: async () => {} });
    scheduler.onBorn("a01", first);
  }
  void request(true);
  coords.start();
  try {
    for (let i = 0; i < 200 && !(done && coords.phase === "idle"); i++) await new Promise(r => setTimeout(r, 3));
    assert.deepEqual(admitted, [100, 107.2]);
    assert.equal(coords.phase, "idle");
    assert.equal(game, 114.4);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(game, 114.4, "an extinct family does not spin the empty game clock");
  } finally {
    scheduler.close();
    await coords.stop();
  }
});
