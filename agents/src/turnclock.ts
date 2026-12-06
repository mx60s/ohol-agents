// Turn-based clock (TURN_CLOCK=1): the game server's clock runs only in act
// windows the agents service opens. Contract: docs/turn-clock.md.
//
// Each turn:
//   1. decide: every eligible agent gets one model call, all at once, while the
//      world is frozen. Ends when all replies are in, or at TURN_DECIDE_TIMEOUT_S.
//   2. act: the target in mtsClockTarget.txt goes up by TURN_GAME_S, the agents
//      run their action lists, and the phase ends when mtsClockNow.txt reports
//      the clock paused at the target.
//
// The act window opens only when every agent that was due this turn has its
// decision. Anyone whose call failed, is still running at the timeout, or
// whose character is in the world but out of reach (connection lost, logging
// back in: TurnStatus.away) holds the turn: no act window, the clock stays
// paused, and the next decide phase (after holdMs) asks only those still
// without a decision. Decisions already made are kept for the next act window
// (the world has not moved since they were made); a reply that comes back
// after the timeout is kept the same way. So no failure lets game time pass
// without a living agent's turn (docs/turn-clock.md "Failures").
//
// Eligible = in the world (alive, connected), not still running an earlier
// action list (a long walk, a `wait N`), not still waiting for a call, and
// without a kept decision. A baby (age < 3) is eligible only when something
// salient happened since its last decision, or every BABY_IDLE_TURNS turns.
//
// Nobody to play (no one in the world, run paused or halted): no turns, the
// clock stays paused. stop() ends the loop and, if an act window is open,
// freezes the clock where it is (the target is set to the current game time).
// A server clock that stops answering (no report, or running but never
// reaching the target) holds the turns until it reports paused again.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TurnInfo } from "./api-types.ts";

export const CLOCK_TARGET_FILE = "mtsClockTarget.txt";
export const CLOCK_NOW_FILE = "mtsClockNow.txt";

/** What the server reports in mtsClockNow.txt. */
export interface ClockReading {
  /** game time in seconds (MTSGameTime::getCurrentTime) */
  gameTime: number;
  paused: boolean;
}

/** The two clock files, injectable so tests can use a fake server clock. */
export interface ClockPort {
  /** the server's latest report; null = no (valid) report yet */
  read(): ClockReading | null;
  /** let the clock run up to this game time */
  writeTarget(gameTime: number): void;
}

/** "<gameTimeSeconds> <paused 0|1>" -> reading, or null */
export function parseClockNow(text: string): ClockReading | null {
  const m = text.trim().match(/^(-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)\s+([01])$/i);
  if (!m) return null;
  const gameTime = Number(m[1]);
  return Number.isFinite(gameTime) ? { gameTime, paused: m[2] === "1" } : null;
}

/** The files in the game server's run dir. The target is written atomically (temp file + rename). */
export class FileClockPort implements ClockPort {
  constructor(readonly dir: string) {}

  read(): ClockReading | null {
    try {
      return parseClockNow(readFileSync(path.join(this.dir, CLOCK_NOW_FILE), "utf8"));
    } catch {
      return null;
    }
  }

  writeTarget(gameTime: number) {
    const file = path.join(this.dir, CLOCK_TARGET_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${gameTime.toFixed(3)}\n`);
    renameSync(tmp, file);
  }
}

/** What the coordinator needs to know about an agent right now. */
export interface TurnStatus {
  /** in the world: alive, connected, with a body */
  ready: boolean;
  /** changes with every life (login); work from an earlier life is ignored */
  life: number;
  /** age < 3: decides only on salient events or every babyIdleTurns */
  baby: boolean;
  /** something salient happened since its last decision */
  news: boolean;
  /** its character is alive in the world but out of reach (connection lost, logging back in): the world holds until it is back */
  away?: boolean;
}

/** Why a turn was held (TurnClockOptions.onHold): per agent, what it lacked. */
export interface HoldInfo {
  /** the turn (TurnInfo.n) */
  n: number;
  /** agents without a decision: "failed" (the call failed or returned nothing), "timeout" (still running at TURN_DECIDE_TIMEOUT_S), "away" */
  missing: { id: string; why: "failed" | "timeout" | "away" }[];
  /** holdWhen said so (the model failing and nobody got a reply) */
  rule: boolean;
}

/** One agent slot as the coordinator drives it (Agent implements it). */
export interface TurnAgent<P = unknown> {
  readonly id: string;
  turnStatus(): TurnStatus;
  /** observe and call the model (world frozen); null = nothing to do this turn */
  decideTurn(): Promise<P | null>;
  /** run the decided actions; may outlast the act window (steps wait for the next one via TurnLink.actWindow) */
  actTurn(plan: P): Promise<void>;
  /**
   * Its decision came back after an act window had already run without it (only possible when the hold was bypassed:
   * holdWhen never bypasses it, so in practice never): the decision is dropped and it is told so. Held turns say nothing:
   * nothing moved.
   */
  tooSlow(): void;
  /**
   * Thinking turns (agent/thinkturn.ts): true = it is eligible now and back from a thinking turn whose reply still has to
   * be awaited and applied. The decide phase first runs awaitReturn() for every such agent (all at once; each bounded by
   * its call's THINK_DEADLINE_S), then starts the decision calls and the decide timeout for everyone.
   */
  returning?(): boolean;
  awaitReturn?(): Promise<void>;
}

/** What an agent gets from the coordinator (AgentHooks.turns). */
export interface TurnLink {
  /** resolves when an act window is open (at once if one is) */
  actWindow(): Promise<void>;
  /**
   * `wait N`: resolves when the act window N turns from now opens, so the agent
   * skips N decide phases; or at the start of an earlier decide phase where
   * wake() is true. Resolves with the turns waited.
   */
  turns(n: number, wake: () => boolean): Promise<number>;
  /** the game-paced clock for World (stands still while the server is paused) */
  now(): number;
  /** turns started so far this run (TurnInfo.n) */
  n?(): number;
  /** act windows opened so far (turns whose act window was withheld are not counted) */
  acts?(): number;
  /** turns whose act window was withheld so far (holdWhen) */
  heldTurns?(): number;
  /**
   * As turns(), counted in act windows: resolves when the act window n windows after the current one opens (held
   * turns don't count), or at the start of an earlier decide phase where wake() is true.
   */
  actWindows?(n: number, wake: () => boolean): Promise<number>;
  /** the server's game time (s; continuous across restarts), for counts of rounds that must survive a restart */
  gameTime?(): number;
}

export interface TurnClockOptions {
  /** game seconds per turn (TURN_GAME_S) */
  turnGameS: number;
  /** TIME_SCALE k: the act window lasts turnGameS * k wall seconds */
  timeScale: number;
  decideTimeoutMs: number;
  babyIdleTurns: number;
  /** act window timeout (server not responding); default 4x the window + 5 s */
  actTimeoutMs?: number;
  /** poll interval for the clock file and replies (default 50 ms) */
  pollMs?: number;
  /** poll interval while there is nobody to play (default 250 ms) */
  idleMs?: number;
  /** true = no turns now (run paused/halted): the clock stays paused */
  paused?: () => boolean;
  /**
   * After a decide phase, with its plans: true = don't open the act window (the clock stays
   * paused) and try again after holdMs. Wired to "the model is failing and nobody got a reply",
   * so the world never runs on with nobody thinking (r9: a dead endpoint let everyone starve).
   */
  holdWhen?: (plans: unknown[], deciding: number) => boolean;
  /** wait before the next decide phase after a held turn (default 5 s) */
  holdMs?: number;
  /** the phase changed (idle, decide, act): research/turn-state.json, so a restart knows whether a window was open */
  onPhase?: (phase: TurnInfo["phase"]) => void;
  /** each held turn, with who held it and why (outages.jsonl hold records) */
  onHold?: (info: HoldInfo) => void;
  /** a decision came back after an act window had run without it (tooSlow): a missed turn for its life (docs/data-format.md) */
  onMissed?: (agent: TurnAgent, n: number) => void;
  /** problems worth a system event (server clock silent, act window timed out) */
  warn?: (text: string) => void;
  /** after each act window closes (turn n, game time reached): e.g. the positions log */
  onActEnd?: (n: number, gameTime: number | null) => void;
  /** wall clock (tests) */
  wall?: () => number;
}

/** "window over" = paused and gameTime >= target - this (the server prints 6 decimals of an epoch-sized number) */
const TARGET_EPS = 0.001;
/** while the server is paused the game-paced clock still creeps at this rate, so timestamps stay strictly ordered */
const PAUSED_CREEP = 0.001;

interface Waiter {
  until: number;
  from: number;
  /** count act windows (actWindows) instead of turns */
  byActs?: boolean;
  wake: () => boolean;
  resolve: (n: number) => void;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const tick = () => new Promise<void>((r) => setImmediate(r));

export class TurnCoordinator {
  /** turns started so far (the current one while running) */
  n = 0;
  phase: TurnInfo["phase"] = "idle";
  /** turns whose act window was withheld (holdWhen) */
  held = 0;
  /** act windows opened */
  acts = 0;
  /** this turn's wait for returning thinkers' calls before the decide phase (ms; 0 = none) */
  returnWaitMs = 0;
  private decided = 0;
  private deciding = 0;
  private stopped = false;
  private loop: Promise<void> | null = null;
  private target: number | null = null;
  private last: ClockReading | null = null;
  private lastReadAt = 0;
  private running = false;
  private actOpen = false;
  private openWaiters: (() => void)[] = [];
  private turnWaiters: Waiter[] = [];
  /** agent -> life of its unfinished action list */
  private busy = new Map<TurnAgent, number>();
  /** agent -> its model call still in flight: life, act windows opened when it was asked, a token per call */
  private thinking = new Map<TurnAgent, { life: number; acts: number; token: number }>();
  /** decisions made while the world was frozen, kept until the next act window (held turns, late replies) */
  private kept = new Map<TurnAgent, { life: number; plan: unknown }>();
  /** asked this phase or earlier and came back with nothing (re-asked at the next decide phase) */
  private failed = new Map<TurnAgent, number>();
  private callToken = 0;
  /** agent -> life and turn of its last decision */
  private lastDecision = new Map<TurnAgent, { life: number; turn: number }>();
  private warned = new Set<string>();
  private readonly wall: () => number;
  private readonly k: number;
  // game-paced clock: origin + gameTime * k * 1000 + creep
  private origin: number;
  private readonly wall0: number;
  private lastNow = -Infinity;

  constructor(
    private port: ClockPort,
    private agents: () => readonly TurnAgent[],
    private o: TurnClockOptions,
  ) {
    this.wall = o.wall ?? Date.now;
    this.k = o.timeScale > 0 ? o.timeScale : 1;
    this.wall0 = this.origin = this.wall();
  }

  start() {
    if (!this.loop) this.loop = this.run();
    return this;
  }

  /**
   * Stop after the current step. An open act window is cut short: the target is set to the current game time, so the
   * world stops at once instead of running to the end of the window with nobody acting.
   */
  async stop() {
    if (this.actOpen || this.running) this.freeze();
    this.stopped = true;
    this.actOpen = false;
    for (const r of this.openWaiters.splice(0)) r();
    for (const w of this.turnWaiters.splice(0)) w.resolve(this.n - w.from);
    await this.loop;
  }

  get stoppedNow() {
    return this.stopped;
  }

  /** for /api/state (run.turn) */
  info(): TurnInfo {
    const r = this.last;
    return {
      n: this.n,
      phase: this.phase,
      decided: this.decided,
      total: this.deciding,
      gameTime: r ? Math.round(this.gameTime() * 1000) / 1000 : null,
      target: this.target,
      busy: this.busy.size,
      turnGameS: this.o.turnGameS,
    };
  }

  /** The link agents use (AgentHooks.turns). */
  link(): TurnLink {
    return {
      actWindow: () => this.actWindow(),
      turns: (n, wake) => this.turns(n, wake),
      now: () => this.now(),
      n: () => this.n,
      acts: () => this.acts,
      heldTurns: () => this.held,
      actWindows: (n, wake) => this.actWindows(n, wake),
      gameTime: () => {
        // before the first turn (a restart resuming lives): read the server's report now
        if (!this.last) this.read();
        return this.gameTime();
      },
    };
  }

  actWindow(): Promise<void> {
    if (this.actOpen || this.stopped) return Promise.resolve();
    return new Promise((r) => this.openWaiters.push(r));
  }

  turns(n: number, wake: () => boolean): Promise<number> {
    if (this.stopped || n <= 0) return Promise.resolve(0);
    return new Promise((resolve) => this.turnWaiters.push({ until: this.n + n, from: this.n, wake, resolve }));
  }

  actWindows(n: number, wake: () => boolean): Promise<number> {
    if (this.stopped || n <= 0) return Promise.resolve(0);
    return new Promise((resolve) => this.turnWaiters.push({ until: this.acts + n, from: this.acts, byActs: true, wake, resolve }));
  }

  /** game time now (s), extrapolated while the clock runs */
  private gameTime(): number {
    const r = this.last;
    if (!r) return 0;
    if (!this.running) return r.gameTime;
    const t = r.gameTime + (this.wall() - this.lastReadAt) / 1000 / this.k;
    return this.target != null ? Math.min(this.target, Math.max(r.gameTime, t)) : t;
  }

  /** The game-paced clock (ms): advances like wall time while the game clock runs, (almost) stands still while it is paused. */
  now(): number {
    const v = this.origin + this.gameTime() * this.k * 1000 + (this.wall() - this.wall0) * PAUSED_CREEP;
    if (v > this.lastNow) this.lastNow = v;
    return this.lastNow;
  }

  /**
   * Freeze the clock now (stop, an agent out of reach mid-window): the target becomes the current game time (the server
   * never moves its clock back, so it holds where it is within its ~20 ms stat). Best effort; returns the new target.
   */
  freeze(): number | null {
    const r = this.port.read();
    if (!r || r.paused || this.target == null) return null;
    const t = Math.ceil(r.gameTime * 1000) / 1000;
    if (t >= this.target) return null;
    try {
      this.port.writeTarget(t);
    } catch {
      return null;
    }
    this.target = t;
    this.frozenTurns++;
    return t;
  }

  /** act windows cut short by freeze() */
  frozenTurns = 0;

  private read(): ClockReading | null {
    const r = this.port.read();
    if (!r) return null;
    if (!this.last) {
      // first report: keep now() continuous
      const v = this.now();
      this.origin = v - r.gameTime * this.k * 1000 - (this.wall() - this.wall0) * PAUSED_CREEP;
    }
    this.last = r;
    this.lastReadAt = this.wall();
    if (this.target != null && r.paused && r.gameTime >= this.target - TARGET_EPS) this.running = false;
    return r;
  }

  private setPhase(p: TurnInfo["phase"]) {
    if (p === this.phase) return;
    this.phase = p;
    try {
      this.o.onPhase?.(p);
    } catch (e) {
      console.error("turn clock: onPhase failed", e);
    }
  }

  private warnOnce(key: string, text: string) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.o.warn?.(text);
  }

  private get pollMs() {
    return this.o.pollMs ?? 50;
  }

  private get actTimeoutMs() {
    return this.o.actTimeoutMs ?? this.o.turnGameS * this.k * 1000 * 4 + 5000;
  }

  private async run() {
    while (!this.stopped) {
      const ready = this.agents().filter((a) => a.turnStatus().ready);
      if (!ready.length || this.o.paused?.()) {
        this.setPhase("idle");
        this.decided = this.deciding = 0;
        await sleep(this.o.idleMs ?? 250);
        continue;
      }
      const r = this.read();
      if (!r) {
        this.setPhase("idle");
        this.warnOnce("noclock", "turn clock: no report from the game server yet (mtsClockNow.txt); waiting");
        await sleep(this.o.idleMs ?? 250);
        continue;
      }
      if (!r.paused) {
        // the clock is still running (to an earlier target): let it reach it first; a clock that doesn't (stalled
        // server) holds the turns: no decide phase until it reports paused
        if (!(await this.waitPaused(this.target ?? r.gameTime))) continue;
        if (this.stopped) break;
      }
      this.warned.delete("noclock");
      await this.turn();
    }
    this.setPhase("idle");
    this.actOpen = false;
  }

  /** One decide + act turn. */
  async turn() {
    this.n++;
    await this.wakeWaiters();
    const { plans, missing } = await this.decide();
    if (this.stopped) return;
    // paused meanwhile (an outage, the owner): no act window; the decisions stay kept for when it resumes
    if (this.o.paused?.()) {
      this.setPhase("idle");
      return;
    }
    const rule = !!this.o.holdWhen?.([...plans.values()], this.deciding);
    for (const a of this.agents()) if (a.turnStatus().away) missing.push({ id: a.id, why: "away" });
    if (rule || missing.length) {
      this.held++;
      this.setPhase("idle");
      if (rule) this.warnOnce("held", "turn clock: no agent got a reply from the model this turn; the clock stays paused until one does");
      else this.warnOnce("held-missing", `turn clock: ${missing.length} agent(s) without a decision (${[...new Set(missing.map((m) => m.why))].join(", ")}); the clock stays paused until every agent in the world has one`);
      try {
        this.o.onHold?.({ n: this.n, missing, rule });
      } catch (e) {
        console.error("turn clock: onHold failed", e);
      }
      await sleep(this.o.holdMs ?? 5000);
      return;
    }
    this.warned.delete("held");
    this.warned.delete("held-missing");
    await this.act(plans);
  }

  /** `wait` that ends early (wake() true at the start of a decide phase) */
  private async wakeWaiters() {
    let woke = false;
    for (const w of [...this.turnWaiters]) {
      if (!w.wake()) continue;
      this.turnWaiters.splice(this.turnWaiters.indexOf(w), 1);
      w.resolve(w.byActs ? this.acts - w.from : this.n - 1 - w.from);
      woke = true;
    }
    // let the woken action lists finish, so their agents can decide this turn
    if (woke) for (let i = 0; i < 5; i++) await tick();
  }

  private eligible(a: TurnAgent): boolean {
    const s = a.turnStatus();
    if (!s.ready) return false;
    if (this.busy.get(a) === s.life || this.thinking.get(a)?.life === s.life || this.kept.get(a)?.life === s.life) return false;
    // its last call failed: asked again whatever the baby rule says (it was due)
    if (this.failed.get(a) === s.life) return true;
    if (s.baby && !s.news) {
      const last = this.lastDecision.get(a);
      if (last && last.life === s.life && this.n - last.turn < this.o.babyIdleTurns) return false;
    }
    return true;
  }

  /**
   * The decide phase: ask every eligible agent, then wait (up to the timeout) for them and for calls still running from
   * an earlier held phase. Returns the decisions for the act window (this phase's and those kept from held phases) and
   * who is still without one.
   */
  private async decide(): Promise<{ plans: Map<TurnAgent, unknown>; missing: HoldInfo["missing"] }> {
    this.setPhase("decide");
    const all = this.agents();
    // kept decisions of lives that ended (died, new login) are dropped; one whose agent is only away stays kept
    for (const [a, k] of this.kept) {
      const s = a.turnStatus();
      if (s.life !== k.life || (!s.ready && !s.away)) this.kept.delete(a);
    }
    for (const [a, life] of this.failed) if (a.turnStatus().life !== life) this.failed.delete(a);
    const eligible = all.filter((a) => this.eligible(a));
    // thinkers back this turn: their thinking calls first (bounded by each call's own deadline), then everyone's
    // decide phase with its full timeout; slow thinking costs wall time, never game time or a decision
    this.returnWaitMs = 0;
    const returning = eligible.filter((a) => a.returning?.());
    if (returning.length) {
      const t0 = this.wall();
      await Promise.all(returning.map((a) => a.awaitReturn!().catch((e) => console.error(a.id, "think return failed", e))));
      this.returnWaitMs = this.wall() - t0;
      if (this.stopped) return { plans: new Map(), missing: [] };
    }
    this.decided = 0;
    this.deciding = eligible.length;
    for (const a of eligible) {
      const life = a.turnStatus().life;
      const token = ++this.callToken;
      const acts = this.acts;
      this.failed.delete(a);
      this.thinking.set(a, { life, acts, token });
      this.lastDecision.set(a, { life, turn: this.n });
      const done = (plan: unknown) => {
        if (this.thinking.get(a)?.token === token) this.thinking.delete(a);
        const s = a.turnStatus();
        // a new life, or gone (died, logged in again): the reply belongs to nobody
        if (s.life !== life) return;
        if (this.acts !== acts) {
          // an act window ran since it was asked: its observation is stale; dropped, and it is told it missed that turn
          if (s.ready && !this.stopped) {
            a.tooSlow();
            try {
              this.o.onMissed?.(a, this.n);
            } catch (e) {
              console.error("turn clock: onMissed failed", e);
            }
          }
          return;
        }
        this.decided++;
        if (plan != null) this.kept.set(a, { life, plan });
        else {
          this.failed.set(a, life);
          // due again at once (a baby's idle rule doesn't apply to a turn it never got)
          this.lastDecision.delete(a);
        }
      };
      let p: Promise<unknown>;
      try {
        p = a.decideTurn();
      } catch (e) {
        p = Promise.reject(e);
      }
      p.then(done, (e) => {
        console.error(a.id, "decide failed", e);
        done(null);
      });
    }
    // everyone still to hear from: this phase's calls and those still running from a held phase
    const pending = () => [...this.thinking].filter(([a, t]) => {
      const s = a.turnStatus();
      return s.life === t.life && s.ready && t.acts === this.acts;
    });
    const deadline = this.wall() + this.o.decideTimeoutMs;
    while (!this.stopped && pending().length && this.wall() < deadline) {
      await sleep(Math.min(this.pollMs, Math.max(1, deadline - this.wall())));
    }
    const plans = new Map<TurnAgent, unknown>();
    const missing: HoldInfo["missing"] = [];
    if (this.stopped) return { plans, missing };
    for (const [a] of pending()) missing.push({ id: a.id, why: "timeout" });
    for (const [a, life] of this.failed) {
      const s = a.turnStatus();
      if (s.life === life && s.ready) missing.push({ id: a.id, why: "failed" });
    }
    for (const [a, k] of this.kept) {
      const s = a.turnStatus();
      if (s.life === k.life && s.ready) plans.set(a, k.plan);
    }
    return { plans, missing };
  }

  private async act(plans: Map<TurnAgent, unknown>) {
    this.setPhase("act");
    const r = this.read() ?? this.last!;
    const target = Math.round((r.gameTime + this.o.turnGameS) * 1000) / 1000;
    try {
      this.port.writeTarget(target);
    } catch (e) {
      this.warnOnce("write", `turn clock: can't write ${CLOCK_TARGET_FILE}: ${(e as Error).message}`);
      await sleep(this.o.idleMs ?? 250);
      return;
    }
    this.warned.delete("write");
    this.target = target;
    this.running = true;
    this.lastReadAt = this.wall();
    for (const a of plans.keys()) this.kept.delete(a);
    this.acts++;
    this.actOpen = true;
    for (const r of this.openWaiters.splice(0)) r();
    for (const w of [...this.turnWaiters]) {
      if ((w.byActs ? this.acts : this.n) < w.until) continue;
      this.turnWaiters.splice(this.turnWaiters.indexOf(w), 1);
      w.resolve((w.byActs ? this.acts : this.n) - w.from);
    }
    for (const [a, plan] of plans) {
      const life = a.turnStatus().life;
      this.busy.set(a, life);
      let p: Promise<void>;
      try {
        p = a.actTurn(plan);
      } catch (e) {
        p = Promise.reject(e);
      }
      p.catch((e) => console.error(a.id, "act failed", e)).finally(() => {
        if (this.busy.get(a) === life) this.busy.delete(a);
      });
    }
    await this.waitPaused(target);
    this.actOpen = false;
    this.windowFrozen = false;
    try {
      this.o.onActEnd?.(this.n, this.last ? Math.round(this.last.gameTime * 1000) / 1000 : null);
    } catch (e) {
      console.error("turn clock: onActEnd failed", e);
    }
  }

  /** set once an open act window was frozen because an agent went out of reach */
  private windowFrozen = false;

  /**
   * Until the server reports paused at the target (true), or the act timeout (false: a stalled or restarted server;
   * the run loop then holds the turns until the clock reports paused). While a window runs, an agent going out of
   * reach (TurnStatus.away) freezes the clock at once.
   */
  private async waitPaused(target: number): Promise<boolean> {
    const deadline = this.wall() + this.actTimeoutMs;
    while (!this.stopped) {
      await sleep(this.pollMs);
      if (this.actOpen && !this.windowFrozen && this.agents().some((a) => a.turnStatus().away)) {
        this.windowFrozen = true;
        const t = this.freeze();
        if (t != null) target = t;
      }
      const r = this.read();
      if (r && r.paused && (r.gameTime >= target - TARGET_EPS || this.wall() >= deadline)) {
        // paused below the target after the timeout: the server restarted (it boots paused and ignores the old target)
        this.running = false;
        this.warned.delete("act");
        return true;
      }
      if (this.wall() >= deadline) {
        this.warnOnce("act", `turn clock: the game clock didn't reach ${target.toFixed(1)} s within ${Math.round(this.actTimeoutMs / 1000)} s (last report: ${r ? `${r.gameTime.toFixed(1)} s, ${r.paused ? "paused" : "running"}` : "none"}); no new turn until it reports paused`);
        this.running = false;
        return false;
      }
    }
    return true;
  }
}
