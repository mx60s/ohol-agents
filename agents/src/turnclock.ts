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
// decision, with one bound. Anyone whose call failed, is still running at the
// timeout, or whose character is in the world but out of reach (connection
// lost, logging back in, not yet back after a restart: TurnStatus.away) holds
// the turn: no act window, the clock stays paused, and the next decide phase
// (after holdMs) asks only those still without a decision. Decisions already
// made are kept for the next act window (the world has not moved since they
// were made); a reply that comes back after the timeout is kept the same way.
//
// What a missing decision does depends on its cause, never on how many agents
// are missing (docs/turn-clock.md "Failures"; holdClassOf):
//   - outage (the call failed in transport: network error, timeout, 5xx, 429,
//     the shared backoff; a call still running at the timeout; away while the
//     game server does not answer): the world holds with no bound, nobody is
//     released, the provider's health and the outage pause take over.
//   - life (that life's request refused: a 4xx such as an over-long prompt or
//     invalid weights; its adapter not ready or failed for good): the world holds
//     for a bounded time per life, then goes on without it (onStuck). The first
//     such hold of a life may last stuckHoldMs, every later one in the same life
//     reholdMs; a decision does not give the allowance back. Every act window
//     that then runs while it is in the world without a decision is a missed turn
//     for its life (onMissed); it is asked again only every stuckRetryMs, without
//     its calls holding a decide phase. A decision ends that (onBack).
//   - away (connection down or not back in its body while the server answers):
//     bounded by awayHoldMs per absence, the same way.
// Hold time counts only on turns held for bounded causes alone (a turn an
// outage holds anyway costs no life its allowance). Safety net: when two or
// more lives fail for life causes and nobody else in the world is playing (no
// decision in hand, no action list running), nobody is released: the world
// holds (HoldInfo.cause "systemic"), and the population records a pause after
// LLM_OUTAGE_PAUSE_S instead of letting the whole world run unplayed.
//
// Eligible = in the world (alive, connected), not still running an earlier
// action list (a long walk, a `wait N`), not still waiting for a call, and
// without a kept decision. A baby (age < 3) is eligible only when something
// salient happened since its last decision, or every BABY_IDLE_TURNS turns.
//
// Nobody to play (no one in the world, run paused or halted): no turns, the
// clock stays paused. stop() ends the loop and, if an act window is open,
// freezes the clock where it is (the target is set to the current game time)
// and waits until the server reports it paused.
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
  /**
   * player saves the server failed to write since it started (zz-save-failures.patch: a third field, present only once
   * one failed); absent = none
   */
  saveFailures?: number;
}

/** The two clock files, injectable so tests can use a fake server clock. */
export interface ClockPort {
  /** the server's latest report; null = no (valid) report yet */
  read(): ClockReading | null;
  /** let the clock run up to this game time */
  writeTarget(gameTime: number): void;
}

/** "<gameTimeSeconds> <paused 0|1>[ <failed player saves>]" -> reading, or null */
export function parseClockNow(text: string): ClockReading | null {
  const m = text.trim().match(/^(-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)\s+([01])(?:\s+(\d+))?$/i);
  if (!m) return null;
  const gameTime = Number(m[1]);
  if (!Number.isFinite(gameTime)) return null;
  return { gameTime, paused: m[2] === "1", ...(m[3] != null && Number(m[3]) > 0 ? { saveFailures: Number(m[3]) } : {}) };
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
  /** its character is alive in the world but out of reach (connection lost, logging back in, not yet back after a restart): the world holds until it is back (bounded: awayHoldMs) */
  away?: boolean;
  /** the character's player id (also while away): the per-agent hold bound follows the character, not the connection */
  char?: number | null;
  /** something happened since its decision that the decision could not know (a baby born to her): a kept decision is dropped and it is asked again */
  stale?: boolean;
  /** away, and its last login attempt got no answer from the game server (refused, timed out): the server is down, an outage */
  unreachable?: boolean;
}

/**
 * why an agent due this turn has no decision: "failed" (the call failed in transport: network, timeout, 5xx, 429, the
 * shared backoff), "timeout" (still running at TURN_DECIDE_TIMEOUT_S), "refused" (the provider refused this life's
 * request: a 4xx such as an over-long prompt or invalid weights), "adapter" (its adapter not ready or failed for good:
 * mixed arm), "away", "slow" (its calls keep timing out while the provider answers the others: TurnClockOptions.slowAfter)
 */
export type MissingWhy = "failed" | "timeout" | "away" | "adapter" | "refused" | "slow";

/** how a missing decision holds the world: "outage" with no bound, "life" and "away" bounded per life */
export type HoldClass = "outage" | "life" | "away";

/** the cause decides the bound, never the number of agents missing */
export function holdClassOf(why: MissingWhy, unreachable = false): HoldClass {
  if (why === "refused" || why === "adapter" || why === "slow") return "life";
  if (why === "away") return unreachable ? "outage" : "away";
  return "outage";
}

/** Why a turn was held (TurnClockOptions.onHold): per agent, what it lacked. */
export interface HoldInfo {
  /** the turn (TurnInfo.n) */
  n: number;
  /**
   * agents without a decision that hold this turn: "failed" (the call failed or returned nothing), "adapter" (its
   * adapter was not ready: mixed arm), "timeout" (still running at TURN_DECIDE_TIMEOUT_S), "away"
   */
  missing: { id: string; why: MissingWhy }[];
  /** holdWhen said so (the model failing and nobody got a reply) */
  rule: boolean;
  /**
   * what holds it: "outage" (a transport failure, the rule, or the game server unreachable: no bound), "systemic" (two or
   * more lives failing for life causes and nobody else playing: no bound, a recorded pause after LLM_OUTAGE_PAUSE_S),
   * "bounded" (only life and away causes, each bounded per life)
   */
  cause: "outage" | "systemic" | "bounded";
  /** agents in the world failing now (missing, or gone on without) and those fine (everyone else in the world) */
  failing: number;
  fine: number;
}

/** An agent the world went on without (TurnClockOptions.onStuck), or that came back (onBack). */
export interface StuckInfo {
  agent: TurnAgent;
  why: MissingWhy;
  /** wall ms of the first held turn it caused */
  since: number;
  /** wall ms this hold counted toward its bound before the world went on without it */
  heldMs: number;
  /** wall ms this life's own failures have held the world in all (life causes; the budget is per life) */
  lifeHeldMs?: number;
  /** the bound that applied (ms): stuckHoldMs for a life's first hold, reholdMs for later ones, awayHoldMs */
  boundMs?: number;
  /** onBack: act windows that ran without it meanwhile (missed turns) */
  missed?: number;
  /** onBack: true = its life (character) ended meanwhile instead */
  ended?: boolean;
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
   * An act window ran while it was in the world without a decision (the world went on without it: onStuck). It is told at
   * its next decision how many turns it could not act. Held turns say nothing: nothing moved.
   */
  missedTurn?(): void;
  /** why its last decideTurn() returned null: "refused" / "adapter" (its own life's cause) or "failed" (transport); default "failed" */
  whyNone?(): "failed" | "adapter" | "refused";
  /** the last problem behind a missing decision, for the alert (an error text) */
  lastProblem?(): string | null;
  /** its last decideTurn() returned null because the call timed out (deadline, attempt timeout, stalled stream) */
  lastTimedOut?(): boolean;
  /** a kept decision is dropped unused (TurnStatus.stale): what its observation consumed is shown again */
  discard?(plan: P): void;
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
  /** Last client-side check before a gameplay command. Rejects on shutdown. */
  mutationWindow?(): Promise<void>;
  stopped?(): boolean;
  /**
   * `wait N`: resolves when N more act windows have opened, or at a decide
   * boundary where wake() is true. Returns the number of additional windows
   * actually opened. Retrying a held decision spends no game turn.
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
   * Same committed-window wait, used by thinking turns.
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
  /** an act window ran without this agent's decision while it was in the world (the world went on without it): a missed turn for its life */
  onMissed?: (agent: TurnAgent, n: number, why: MissingWhy) => void;
  /** how long a life's first life-cause failure may hold the world (wall ms of held turns; default 120 s) */
  stuckHoldMs?: number;
  /** ... and every later one in the same life (default 10 s): a decision in between does not give the allowance back */
  reholdMs?: number;
  /** how long one absence of an agent away may hold the world (connection down, not back in its body; default 300 s) */
  awayHoldMs?: number;
  /** an agent the world went on without is asked again this often (wall ms; default 30 s) */
  stuckRetryMs?: number;
  /** the world goes on without this agent (alert, outages.jsonl) */
  onStuck?: (info: StuckInfo) => void;
  /** it is back: it has a decision again, is back in its body, its failure became an outage, or its life ended */
  onBack?: (info: StuckInfo) => void;
  /**
   * One life's timeouts as its own cause: when it is the only agent failing in transport, its calls have timed out this
   * many times in one held stretch (no act window between), and serverAnswersSince says the provider answered since the
   * first of them (a probe, the others' calls), its failure counts as its own ("slow") from then on in that life, with the
   * life bounds; timeouts shared by several agents stay an outage (default 3)
   */
  slowAfter?: number;
  /** the provider answered a call (anyone's, a probe) after this ms epoch */
  serverAnswersSince?: (t: number) => boolean;
  /** on = this agent's failures are now its own cause (its calls must stay off the shared provider health); off = no longer */
  onOwnCause?: (agent: TurnAgent, on: boolean) => void;
  /** after each held turn whose hold counted toward life bounds: this agent's life held the world `ms` more (per-life held time) */
  onLifeHeld?: (agent: TurnAgent, ms: number, why: MissingWhy) => void;
  /** problems worth a system event (server clock silent, act window timed out) */
  warn?: (text: string) => void;
  /** after each act window closes (turn n, game time reached): e.g. the positions log */
  onActEnd?: (n: number, gameTime: number | null) => void;
  /** At a confirmed server pause before observations. True permits an empty window for a future scheduled admission. */
  onAdmissionBoundary?: (gameTime: number) => Promise<boolean>;
  /** wall clock (tests) */
  wall?: () => number;
}

/** "window over" = paused and gameTime >= target - this (the server prints 6 decimals of an epoch-sized number) */
const TARGET_EPS = 0.001;

interface Waiter {
  until: number;
  from: number;
  wake: () => boolean;
  resolve: (n: number) => void;
}

/** one life's hold budget (TurnCoordinator.lifeHolds) */
interface LifeHold {
  /** the character key it belongs to */
  key: string;
  /** its first (long) hold has been given */
  used: boolean;
  /** the hold in progress: when it began (null = none), its held ms so far and its bound */
  since: number | null;
  epMs: number;
  bound?: number;
  /** held ms of every hold of this life */
  totalMs: number;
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
  private priorActs = 0;

  get totalActs(): number {
    return this.priorActs + this.acts;
  }
  /** this turn's wait for returning thinkers' calls before the decide phase (ms; 0 = none) */
  returnWaitMs = 0;
  /** wall ms spent in held turns (no act window) since this run started: per cause (a held turn counts for each cause in it) and in all */
  heldMs = 0;
  heldMsBy: Record<string, number> = {};
  /** act windows that ran without the decision of an agent in the world (the world went on without it) */
  missedTurns = 0;
  /** agents the world is going on without now (StuckInfo by agent) */
  private released = new Map<TurnAgent, { key: string; why: MissingWhy; since: number; heldMs: number; nextAskAt: number; missed: number }>();
  /**
   * per life (character key) of each agent: whether its first long hold is spent, the held ms of the hold in progress
   * (life causes) and in all; and per absence, the held ms of an agent away
   */
  private lifeHolds = new Map<TurnAgent, LifeHold>();
  private awayHolds = new Map<TurnAgent, { key: string; ms: number; since: number }>();
  /** timeouts of each agent's calls in the held stretch now (reset by an act window), and the lives whose timeouts are their own */
  private timeouts = new Map<TurnAgent, { key: string; n: number; since: number }>();
  private slowLives = new Map<TurnAgent, string>();
  /** hold allowances saved before a restart, by "<agent id>|<character key>" (seedCounters) */
  private seededHolds = new Map<string, { used: boolean; totalMs: number; slow?: boolean }>();
  /** held ms per agent and cause, since this process started (the held-share alert) */
  heldMsByAgent: Record<string, Record<string, number>> = {};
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
  /** why its last call came back with nothing */
  private failedWhy = new Map<TurnAgent, "failed" | "adapter" | "refused" | "slow">();
  private callToken = 0;
  /** agent -> life and number of opened act windows when its last decision was requested */
  private lastDecision = new Map<TurnAgent, { life: number; acts: number }>();
  private warned = new Set<string>();
  private readonly wall: () => number;
  private readonly k: number;
  // World uses scaled ms to match the server's reported age rates and movement ETAs.
  private origin: number;
  private lastNow = -Infinity;

  constructor(
    private port: ClockPort,
    private agents: () => readonly TurnAgent[],
    private o: TurnClockOptions,
  ) {
    this.wall = o.wall ?? Date.now;
    this.k = o.timeScale > 0 ? o.timeScale : 1;
    this.origin = this.wall();
  }

  start() {
    if (!this.loop) this.loop = this.run();
    return this;
  }

  /**
   * Stop after the current step. An open act window is cut short: the target is set to the current game time, so the
   * world stops at once instead of running to the end of the window with nobody acting.
   */
  async stop(settleMs = 1000) {
    const froze = this.actOpen || this.running;
    if (froze) this.freeze();
    this.stopped = true;
    this.actOpen = false;
    for (const r of this.openWaiters.splice(0)) r();
    for (const w of this.turnWaiters.splice(0)) w.resolve(this.acts - w.from);
    await this.loop;
    // the server stops the clock within its ~20 ms stat: wait until it reports paused, so what is saved after the stop
    // (each agent's body) is the body as the world froze it (a food tick in that gap was flagged as a rollback)
    if (froze) {
      const end = this.wall() + settleMs;
      for (;;) {
        const r = this.port.read();
        if (!r || r.paused || this.wall() >= end) break;
        await sleep(this.pollMs);
      }
    }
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
      held: this.held,
      acts: this.acts,
      heldMs: Math.round(this.heldMs),
      heldMsBy: Object.fromEntries(Object.entries(this.heldMsBy).map(([k, v]) => [k, Math.round(v)])),
      missedTurns: this.missedTurns,
      without: [...this.released.entries()].map(([a, r]) => ({ id: a.id, why: r.why, since: r.since, missed: r.missed })),
    };
  }

  /** The link agents use (AgentHooks.turns). */
  link(): TurnLink {
    return {
      actWindow: () => this.actWindow(),
      mutationWindow: () => this.mutationWindow(),
      stopped: () => this.stopped,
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

  private async mutationWindow(): Promise<void> {
    while (!this.stopped) {
      if (this.actOpen && !this.windowFrozen && this.target != null && this.gameTime() < this.target) {
        // The server can have reached its target since the coordinator last polled.
        // An old paused report below a newly written target is normal at act start.
        const reading = this.port.read();
        if (reading && !(reading.paused && reading.gameTime >= this.target - TARGET_EPS)) return;
      }
      await new Promise<void>((resolve) => this.openWaiters.push(resolve));
    }
    throw new Error("turn clock stopped before the action could run");
  }

  turns(n: number, wake: () => boolean): Promise<number> {
    return this.actWindows(n, wake);
  }

  actWindows(n: number, wake: () => boolean): Promise<number> {
    if (this.stopped || n <= 0) return Promise.resolve(0);
    return new Promise((resolve) => this.turnWaiters.push({ until: this.acts + n, from: this.acts, wake, resolve }));
  }

  /** the server's game time now (s; continuous across restarts), reading its report first if there is none yet; null = no report */
  gameTimeNow(): number | null {
    if (!this.last) this.read();
    return this.last ? this.gameTime() : null;
  }

  /** player saves the game server failed to write since it started, as its last clock report says (0: none or no report) */
  saveFailures(): number {
    return this.last?.saveFailures ?? 0;
  }

  /** game time now (s), extrapolated while the clock runs */
  private gameTime(): number {
    const r = this.last;
    if (!r) return 0;
    if (!this.running) return r.gameTime;
    const t = r.gameTime + (this.wall() - this.lastReadAt) / 1000 / this.k;
    return this.target != null ? Math.min(this.target, Math.max(r.gameTime, t)) : t;
  }

  /** The game-paced clock (ms): a frozen server reports the same time for every event in that instant. */
  now(): number {
    const v = this.origin + this.gameTime() * this.k * 1000;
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

  /** a restarted process continues the run's held-time counters (research/turn-state.json) */
  seedCounters(c: { totalActs?: number; heldMs?: number; heldMsBy?: Record<string, number>; missedTurns?: number; lifeHolds?: Record<string, { used?: boolean; totalMs?: number; slow?: boolean }> } | null | undefined) {
    if (!c) return;
    if (c.totalActs != null && Number.isSafeInteger(c.totalActs) && c.totalActs >= 0) this.priorActs = c.totalActs;
    // each life's hold allowance (its long hold spent, its held time; its timeouts its own) continues across a restart
    for (const [k, v] of Object.entries(c.lifeHolds ?? {})) if (v && typeof v === "object") this.seededHolds.set(k, { used: v.used === true, totalMs: Number(v.totalMs) || 0, slow: v.slow === true });
    if (Number.isFinite(c.heldMs)) this.heldMs += c.heldMs!;
    for (const [k, v] of Object.entries(c.heldMsBy ?? {})) if (Number.isFinite(v)) this.heldMsBy[k] = (this.heldMsBy[k] ?? 0) + v;
    if (Number.isFinite(c.missedTurns)) this.missedTurns += c.missedTurns!;
  }

  private read(): ClockReading | null {
    const r = this.port.read();
    if (!r) return null;
    if (!this.last || r.gameTime < this.last.gameTime - TARGET_EPS) {
      // A restored server can report an earlier game time. Keep this process's
      // World timestamps continuous, then advance from the restored report.
      const v = this.now();
      this.origin = v - r.gameTime * this.k * 1000;
      if (r.paused) this.running = false;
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
      if (this.o.paused?.() || (!this.o.onAdmissionBoundary && !this.agents().some(a => a.turnStatus().ready))) {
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
      let advanceEmpty = false;
      // Held attempts reuse decisions already collected at this same game instant. Reconnects use RLOGIN independently.
      if (this.o.onAdmissionBoundary && ![...this.kept].some(([a, p]) => { const s = a.turnStatus(); return s.ready && s.life === p.life; }) &&
          !this.agents().some(a => { const s = a.turnStatus(); return s.away && !this.releasedNow(a, s); })) {
        advanceEmpty = await this.o.onAdmissionBoundary(this.last!.gameTime);
      }
      if (this.stopped) break;
      if (this.o.paused?.() || (!advanceEmpty && !this.agents().some(a => a.turnStatus().ready))) {
        this.setPhase("idle");
        this.decided = this.deciding = 0;
        await sleep(this.o.idleMs ?? 250);
        continue;
      }
      await this.turn();
    }
    this.setPhase("idle");
    this.actOpen = false;
  }

  /** One decide + act turn. */
  async turn() {
    const turnStart = this.wall();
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
    const all = this.agents();
    for (const a of all) {
      const s = a.turnStatus();
      if (s.away && !this.releasedNow(a, s)) missing.push({ id: a.id, why: "away" });
    }
    const byId = new Map(all.map((a) => [a.id, a] as [string, TurnAgent]));
    this.noteSlow(missing, byId, rule);
    const classOf = (m: { id: string; why: MissingWhy }) => holdClassOf(m.why, !!byId.get(m.id)?.turnStatus().unreachable);
    // the cause decides: any outage-class failure (or the rule) holds the world with no bound and releases nobody
    const outage = rule || missing.some((m) => classOf(m) === "outage");
    // lives failing for their own causes now: missing for one, or gone on without for one
    const lifeFailing = new Set(missing.filter((m) => classOf(m) === "life").map((m) => m.id));
    const releasedLife: { id: string; why: MissingWhy }[] = [];
    for (const [a, r] of this.released) {
      if (r.key !== this.keyOf(a.turnStatus()) || holdClassOf(r.why) !== "life") continue;
      lifeFailing.add(a.id);
      releasedLife.push({ id: a.id, why: r.why });
    }
    // someone in the world is playing: a decision in hand, or an action list running
    const playing = plans.size > 0 || all.some((a) => {
      const s = a.turnStatus();
      return s.ready && this.busy.get(a) === s.life;
    });
    // the safety net: two or more lives failing for their own causes and nobody else playing (a bad deploy, say): nobody
    // is released, so the whole world never runs unplayed; the population records a pause after LLM_OUTAGE_PAUSE_S
    const systemic = !outage && !playing && lifeFailing.size >= 2;
    const now = this.wall();
    const holding: HoldInfo["missing"] = [];
    for (const m of missing) {
      const cls = classOf(m);
      const a = byId.get(m.id);
      if (!a || cls === "outage" || outage || systemic) {
        holding.push(m);
        continue;
      }
      const s = a.turnStatus();
      const key = this.keyOf(s);
      let bound: number;
      let held: number;
      let since: number;
      let lh: LifeHold | undefined;
      if (cls === "away") {
        let ah = this.awayHolds.get(a);
        if (!ah || ah.key !== key) this.awayHolds.set(a, (ah = { key, ms: 0, since: now }));
        bound = this.o.awayHoldMs ?? 300_000;
        held = ah.ms;
        since = ah.since;
      } else {
        lh = this.lifeHold(a, key);
        // a hold starts: the life's first one may last stuckHoldMs, every later one reholdMs (decisions in between don't
        // give the allowance back)
        if (lh.since == null) {
          lh.since = now;
          lh.epMs = 0;
          lh.bound = lh.used ? this.o.reholdMs ?? 10_000 : this.o.stuckHoldMs ?? 120_000;
          lh.used = true;
        }
        bound = lh.bound!;
        held = lh.epMs;
        since = lh.since;
      }
      if (held < bound) {
        holding.push(m);
        continue;
      }
      // held the world as long as its cause allows: the world goes on without this agent (each window now is a missed
      // turn for its life)
      if (cls === "away") this.awayHolds.delete(a);
      else {
        lh!.since = null;
        lh!.epMs = 0;
      }
      const rel = { key, why: m.why, since, heldMs: held, nextAskAt: now + (this.o.stuckRetryMs ?? 30_000), missed: 0 };
      this.released.set(a, rel);
      try {
        this.o.onStuck?.({ agent: a, why: m.why, since, heldMs: held, boundMs: bound, ...(lh ? { lifeHeldMs: lh.totalMs } : {}) });
      } catch (e) {
        console.error("turn clock: onStuck failed", e);
      }
    }
    if (rule || holding.length || systemic) {
      this.held++;
      this.setPhase("idle");
      const cause: HoldInfo["cause"] = outage ? "outage" : systemic ? "systemic" : "bounded";
      if (rule) this.warnOnce("held", "turn clock: no agent got a reply from the model this turn; the clock stays paused until one does");
      else this.warnOnce("held-missing", `turn clock: ${holding.length || lifeFailing.size} agent(s) without a decision (${[...new Set([...holding, ...releasedLife].map((m) => m.why))].join(", ")}); the clock stays paused until every agent in the world has one${cause === "bounded" ? " or the bound for each has passed" : ""}`);
      const inWorld = all.filter((a) => {
        const s = a.turnStatus();
        return s.ready || s.away;
      });
      const failingIds = new Set([...holding.map((m) => m.id), ...lifeFailing]);
      const failing = inWorld.filter((a) => failingIds.has(a.id)).length;
      try {
        this.o.onHold?.({ n: this.n, missing: systemic ? [...holding, ...releasedLife.filter((r) => !holding.some((m) => m.id === r.id))] : holding, rule, cause, failing, fine: inWorld.length - failing });
      } catch (e) {
        console.error("turn clock: onHold failed", e);
      }
      await sleep(this.o.holdMs ?? 5000);
      // the wall time this turn held the world, per cause (a turn with several causes counts for each)
      const ms = this.wall() - turnStart;
      this.heldMs += ms;
      const causes = new Set<string>(holding.map((m) => m.why));
      if (systemic) for (const r of releasedLife) causes.add(r.why);
      if (rule) causes.add("model");
      for (const c of causes) this.heldMsBy[c] = (this.heldMsBy[c] ?? 0) + ms;
      for (const m of systemic ? [...holding, ...releasedLife] : holding) {
        const by = (this.heldMsByAgent[m.id] ??= {});
        by[m.why] = (by[m.why] ?? 0) + ms;
      }
      // a turn held for bounded causes alone counts toward each holder's bound and its life's held time; one an outage
      // or the safety net holds anyway counts toward nobody's
      if (cause === "bounded") {
        for (const m of holding) {
          const a = byId.get(m.id);
          if (!a) continue;
          const key = this.keyOf(a.turnStatus());
          if (m.why === "away") {
            const ah = this.awayHolds.get(a);
            if (ah && ah.key === key) ah.ms += ms;
            continue;
          }
          const lh = this.lifeHolds.get(a);
          if (!lh || lh.key !== key) continue;
          lh.epMs += ms;
          lh.totalMs += ms;
          try {
            this.o.onLifeHeld?.(a, ms, m.why);
          } catch (e) {
            console.error("turn clock: onLifeHeld failed", e);
          }
        }
      }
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
      w.resolve(this.acts - w.from);
      woke = true;
    }
    // let the woken action lists finish, so their agents can decide this turn
    if (woke) for (let i = 0; i < 5; i++) await tick();
  }

  /** what the per-agent bound follows: the character (also while away), else the connection's life */
  private keyOf(s: TurnStatus): string {
    return s.char != null ? `c${s.char}` : `l${s.life}`;
  }

  /** the world goes on without it now (its entry is still its character's) */
  private releasedNow(a: TurnAgent, s = a.turnStatus()) {
    const r = this.released.get(a);
    return r && r.key === this.keyOf(s) ? r : null;
  }

  /** it is back (a decision, its body again) or its character ended: the world waits for it again */
  private unrelease(a: TurnAgent, ended = false) {
    const r = this.released.get(a);
    if (!r) return;
    this.released.delete(a);
    try {
      this.o.onBack?.({ agent: a, why: r.why, since: r.since, heldMs: r.heldMs, missed: r.missed, ended });
    } catch (e) {
      console.error("turn clock: onBack failed", e);
    }
  }

  /**
   * A life whose calls keep timing out while the provider answers the others: its failure becomes its own cause ("slow").
   * Only when it is the only agent failing in transport this turn; rewrites its entry in `missing`.
   */
  private noteSlow(missing: HoldInfo["missing"], byId: Map<string, TurnAgent>, rule: boolean) {
    for (const m of missing) {
      const a = byId.get(m.id);
      if (a && this.slowLives.get(a) === this.keyOf(a.turnStatus()) && (m.why === "failed" || m.why === "timeout")) m.why = "slow";
    }
    if (rule) return;
    const transport = missing.filter((m) => holdClassOf(m.why, !!byId.get(m.id)?.turnStatus().unreachable) === "outage");
    if (transport.length !== 1) return;
    const m = transport[0];
    const a = byId.get(m.id);
    if (!a || (m.why !== "failed" && m.why !== "timeout")) return;
    const key = this.keyOf(a.turnStatus());
    const t = this.timeouts.get(a);
    if (!t || t.key !== key || t.n < (this.o.slowAfter ?? 3) || !this.o.serverAnswersSince?.(t.since)) return;
    this.slowLives.set(a, key);
    m.why = "slow";
    try {
      this.o.onOwnCause?.(a, true);
    } catch (e) {
      console.error("turn clock: onOwnCause failed", e);
    }
    this.o.warn?.(`turn clock: ${a.id}'s calls timed out ${t.n} times while the model server answered others: its own cause from now on in this life (bounded like a refused request)`);
  }

  /** its timeouts are no longer its own (a decision, another life) */
  private clearSlow(a: TurnAgent) {
    const key = this.slowLives.get(a);
    if (key == null) return;
    this.slowLives.delete(a);
    const seed = this.seededHolds.get(`${a.id}|${key}`);
    if (seed) seed.slow = false;
    try {
      this.o.onOwnCause?.(a, false);
    } catch (e) {
      console.error("turn clock: onOwnCause failed", e);
    }
  }

  /** this agent's hold budget for its current life (a new character: a new budget; one saved before a restart: that one) */
  private lifeHold(a: TurnAgent, key: string): LifeHold {
    let lh = this.lifeHolds.get(a);
    if (!lh || lh.key !== key) {
      const seed = this.seededHolds.get(`${a.id}|${key}`);
      this.lifeHolds.set(a, (lh = { key, used: seed?.used ?? false, since: null, epMs: 0, totalMs: seed?.totalMs ?? 0 }));
    }
    return lh;
  }

  /** each life's hold allowance, by "<agent id>|<character key>", for research/turn-state.json (seedCounters reads it back) */
  exportHolds(): Record<string, { used: boolean; totalMs: number; slow?: boolean }> {
    const out: Record<string, { used: boolean; totalMs: number; slow?: boolean }> = {};
    for (const [k, v] of this.seededHolds) out[k] = v;
    for (const [a, lh] of this.lifeHolds) out[`${a.id}|${lh.key}`] = { used: lh.used, totalMs: Math.round(lh.totalMs), ...(this.slowLives.get(a) === lh.key ? { slow: true } : {}) };
    for (const [a, key] of this.slowLives) out[`${a.id}|${key}`] ??= { used: false, totalMs: 0, slow: true };
    return out;
  }

  /** wall ms this agent's current life has held the world for its own causes (0 if none) */
  lifeHeldMs(a: TurnAgent): number {
    const lh = this.lifeHolds.get(a);
    return lh && lh.key === this.keyOf(a.turnStatus()) ? lh.totalMs : 0;
  }

  private eligible(a: TurnAgent): boolean {
    const s = a.turnStatus();
    if (!s.ready) return false;
    if (this.busy.get(a) === s.life || this.thinking.get(a)?.life === s.life || this.kept.get(a)?.life === s.life) return false;
    // the world goes on without it: asked again only every stuckRetryMs
    const rel = this.releasedNow(a, s);
    if (rel) {
      if (this.wall() < rel.nextAskAt) return false;
      rel.nextAskAt = this.wall() + (this.o.stuckRetryMs ?? 30_000);
      return true;
    }
    // its last call failed: asked again whatever the baby rule says (it was due)
    if (this.failed.get(a) === s.life) return true;
    if (s.baby && !s.news) {
      const last = this.lastDecision.get(a);
      if (last && last.life === s.life && this.acts - last.acts < this.o.babyIdleTurns) return false;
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
      else if (s.stale) {
        // something happened since that the decision could not know (a baby born to her during a hold): asked again
        this.kept.delete(a);
        try {
          a.discard?.(k.plan);
        } catch (e) {
          console.error(a.id, "discard failed", e);
        }
      }
    }
    for (const [a, life] of this.failed) if (a.turnStatus().life !== life) this.failed.delete(a);
    // agents the world went on without: back in their body (away), or their character ended
    for (const [a, r] of [...this.released]) {
      const s = a.turnStatus();
      if (r.key !== this.keyOf(s)) this.unrelease(a, true);
      else if (r.why === "away" && s.ready) this.unrelease(a);
    }
    // budgets of lives that ended go; an absence ends when the agent is back in its body
    for (const [a, h] of [...this.lifeHolds]) if (h.key !== this.keyOf(a.turnStatus())) this.lifeHolds.delete(a);
    for (const [a, key] of [...this.slowLives]) if (key !== this.keyOf(a.turnStatus())) this.clearSlow(a);
    // a life whose timeouts were its own before a restart: still its own
    if (this.seededHolds.size) for (const a of all) {
      const key = this.keyOf(a.turnStatus());
      if (this.slowLives.get(a) !== key && this.seededHolds.get(`${a.id}|${key}`)?.slow) {
        this.slowLives.set(a, key);
        try {
          this.o.onOwnCause?.(a, true);
        } catch (e) {
          console.error("turn clock: onOwnCause failed", e);
        }
      }
    }
    for (const [a, h] of [...this.awayHolds]) {
      const s = a.turnStatus();
      if (h.key !== this.keyOf(s) || !s.away) this.awayHolds.delete(a);
    }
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
      this.lastDecision.set(a, { life, acts });
      const callAt = this.wall();
      const done = (plan: unknown) => {
        if (this.thinking.get(a)?.token === token) this.thinking.delete(a);
        const s = a.turnStatus();
        // a new life, or gone (died, logged in again): the reply belongs to nobody
        if (s.life !== life) return;
        let why: "failed" | "adapter" | "refused" | "slow" | null = plan == null ? a.whyNone?.() ?? "failed" : null;
        if (plan == null && why === "failed" && a.lastTimedOut?.()) {
          const key = this.keyOf(s);
          const t = this.timeouts.get(a);
          if (!t || t.key !== key) this.timeouts.set(a, { key, n: 1, since: callAt });
          else t.n++;
          if (this.slowLives.get(a) === key) why = "slow";
        }
        // a decision: the model works for it again (the world waits for it from now on); its hold in progress ends, but the
        // life's long hold stays spent
        if (plan != null) {
          const lh = this.lifeHolds.get(a);
          if (lh) {
            lh.since = null;
            lh.epMs = 0;
          }
          this.unrelease(a);
          this.clearSlow(a);
          this.timeouts.delete(a);
        } else if (holdClassOf(why!) === "outage" && this.released.has(a)) {
          // gone on without for its own cause, now failing in transport: an outage holds the world for everyone, it too
          this.unrelease(a);
        }
        if (this.acts !== acts) {
          // an act window ran since it was asked (only for an agent the world went on without: its call holds no phase):
          // its observation is stale, so the reply is dropped; the windows it missed were counted (onMissed) and it is told
          // at its next decision
          if (plan == null) {
            this.failed.set(a, life);
            this.failedWhy.set(a, why!);
            this.lastDecision.delete(a);
          }
          return;
        }
        this.decided++;
        if (plan != null) this.kept.set(a, { life, plan });
        else {
          this.failed.set(a, life);
          this.failedWhy.set(a, why!);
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
    // (an agent the world goes on without holds no phase: its reply counts only if it comes in time)
    const pending = () => [...this.thinking].filter(([a, t]) => {
      const s = a.turnStatus();
      return s.life === t.life && s.ready && t.acts === this.acts && !this.releasedNow(a, s);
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
      if (s.life === life && s.ready && !this.releasedNow(a, s)) missing.push({ id: a.id, why: this.failedWhy.get(a) ?? "failed" });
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
    // a held stretch is over: timeouts are counted afresh
    this.timeouts.clear();
    // agents the world goes on without: this window is a missed turn for each one in the world without a decision
    for (const [a, r] of this.released) {
      const s = a.turnStatus();
      if (r.key !== this.keyOf(s) || plans.has(a)) continue;
      if (!(s.away || (s.ready && this.busy.get(a) !== s.life))) continue;
      r.missed++;
      this.missedTurns++;
      try {
        a.missedTurn?.();
        this.o.onMissed?.(a, this.n, r.why);
      } catch (e) {
        console.error("turn clock: onMissed failed", e);
      }
    }
    this.actOpen = true;
    for (const r of this.openWaiters.splice(0)) r();
    for (const w of [...this.turnWaiters]) {
      if (this.acts < w.until) continue;
      this.turnWaiters.splice(this.turnWaiters.indexOf(w), 1);
      w.resolve(this.acts - w.from);
    }
    // Rotate first choice among the actors each window. Promise completion order
    // depends on inference latency and must not determine who gets sent first.
    const actors = [...plans.keys()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    for (let i = 0; i < actors.length; i++) {
      const a = actors[(this.totalActs - 1 + i) % actors.length];
      const plan = plans.get(a);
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
   * reach (TurnStatus.away) freezes the clock at once, unless the world is going on without it.
   */
  private async waitPaused(target: number): Promise<boolean> {
    const deadline = this.wall() + this.actTimeoutMs;
    while (!this.stopped) {
      await sleep(this.pollMs);
      if (this.actOpen && !this.windowFrozen && this.agents().some((a) => {
        const s = a.turnStatus();
        return s.away && !this.releasedNow(a, s);
      })) {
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
