// When each agent slot logs in: the starting setup (a few Eves, the rest
// joining over time as babies), respawn delays, and holding logins while the
// run is paused. Pure timing logic; Population wires it to the agents
// (Agent hooks.beforeLogin) and feeds it birth/death events.
//
// How the stock server decides Eve vs baby (server.cpp, processLoggedInPlayer;
// line numbers are upstream OneLife_liveServer v438, see README "Run setup"):
// - A login becomes an Eve only when no candidate mother is left (:10712).
//   A candidate is a woman aged 14-40 (isFertileAge :4312) standing in her
//   homeland (:10077), not SIDS/curse-blocked by this email (:10089, :10130).
// - Pass 0 also skips mothers on birth cooldown (random 0-5 min after each
//   birth, pickBirthCooldownSeconds :2141, set at :11079; 0 for a new Eve,
//   :11640) or with maxLivingChildrenPerMother (4) living kids (:10101).
// - If only cooled-down mothers are left, passes 1-2 ignore cooldown (and
//   the lineage limit), but the login becomes an Eve anyway when helpless
//   babies (age < 3) / adults >= maxBabyAdultRatio (1.0) or babies / fertile
//   mothers >= maxBabyMomRatio (1.0) (:10227-10294).
// So logins in quick succession alternate: Eve, her baby (her cooldown is 0),
// Eve (the only mother is on cooldown and babies/adults = 1), that Eve's
// baby, Eve... 2N-1 quick logins give N Eves, N-1 of them with a newborn.
// We don't assume it: the burst logs in one slot at a time, waits for each
// birth, and stops as soon as INITIAL_EVES Eves have appeared (or after
// 2N+1 logins, e.g. when leftover fertile women from an earlier run absorb
// the logins as their babies). Everyone else joins JOIN_STAGGER_S apart.
//
// The same ratio rule would turn a staggered join into an extra Eve whenever
// every mother is on cooldown and babies >= adults or babies >= mothers
// (e.g. 2 Eves with a newborn each, both on cooldown). So after the stagger a
// join (and a respawn) also waits until the family has room: helpless babies
// < fertile women and < adults among our characters, or no fertile woman at
// all (then it's an Eve anyway). It waits at most FAMILY_ROOM_MAX_HOLD_MS.
// That is a player choosing when to log in, not a rule change. Not
// guaranteed: we can't see cooldowns, and leftover players count too.
// Except with our server's mtsNoCooldownBypass=1 (wait-for-mothers.patch):
// no mom on cooldown is ever used, and the server writes mtsBirthReady.txt
// (ready moms, soonest cooldown end) next to the clock files. Then a join
// waits while no mom is ready but one is coming off cooldown, past the hold
// limit too (Population.familyRoom / motherComing).
//
// Founders' grace (FOUNDER_GRACE_YEARS, default 3 game years; 0 = off): once the burst is over, no login
// at all until every living founder has lived that long since she appeared, so the founding women can find
// food and each other before any of them carries a child. Game years come from the founders' ages in the
// game (Population.foundersGraceOver), so the turn clock's pauses don't count. The server side of it is
// mtsEveBirthCooldownSeconds (server/patches/zz-eve-cooldown.patch): stock gives a new Eve no birth cooldown,
// so the burst itself would interleave babies (Eve, baby, Eve, ...); with the Eves on cooldown and
// mtsNoCooldownBypass=1 every burst login is an Eve.

import { unitHash } from "./agent/thinknudge.ts";

export interface LoginPlanConfig {
  agentCount: number;
  initialEves: number;
  joinStaggerMs: number;
  /** 0..1, relative jitter on joinStaggerMs */
  joinJitter: number;
  respawnDelayMinMs: number;
  respawnDelayMaxMs: number;
  /** longest a join or respawn waits for family room (ms); 0 = no limit (a new Eve only when no woman can have a baby). Default FAMILY_ROOM_MAX_HOLD_MS */
  familyRoomMaxHoldMs?: number;
  /**
   * Founders' grace period (FOUNDER_GRACE_YEARS, game years; 0 = off): once the burst is over, no login
   * (no join, no respawn) until the founders have had this long, on the game clock (deps.foundersGraceOver).
   */
  founderGraceYears?: number;
  eveMinGapMs?: number;
  turnClock?: boolean;
  genome?: { seed: number };
  gameAdmissions?: { joinStaggerMs: number; respawnDelayMinMs: number; respawnDelayMaxMs: number; familyRoomMaxHoldMs: number; eveMinGapMs: number };
}

export type LoginPermit = void | "end-body" | "reconnect" | "stopped";

/** Game milliseconds are the server's absolute, committed game seconds multiplied by 1000. */
export interface AdmissionState {
  phase: "burst" | "join";
  eves: number;
  burstLogins: number;
  births: Record<string, number>;
  /** null = death observed during a window, to be dated at its next confirmed boundary */
  respawns: Record<string, number | null>;
  roomSince: Record<string, number>;
  lastFirst: number | null;
  lastGrant: number | null;
  lastEve: number | null;
}

export interface LoginDeps {
  now(): number;
  /** resolves after ms (the scheduler can cut its own sleeps short on close()) */
  sleep(ms: number): Promise<void>;
  random(): number;
  /** true = hold every login (run paused) */
  paused(): boolean;
  /**
   * true = hold new lives' logins (births, joins), not reconnects: the turn clock is holding the world (a held turn), as
   * during a pause, so no baby is born to a mother whose decision was made before the birth. Reconnects go on: an agent
   * logging back in may be what the world is waiting for.
   */
  held?(): boolean;
  /**
   * true = a login now would be born to a mother rather than forced to Eve
   * (see above). Ages come from the game, so this works at any time scale.
   */
  familyRoom(): boolean;
  /** No post-founder Eve may fill an empty slot, even once a finite room wait ends. */
  requireFamilyRoom?(): boolean;
  /** Confirm the server sampled its family room at this game boundary before granting a new life. */
  roomReportReady?(gameSeconds: number): Promise<boolean>;
  /** Persist a changed lockstep reservation or life between ordinary turn checkpoints. */
  saveAdmission?(): void;
  /**
   * true = the server says a mother is only on birth cooldown (mtsBirthReady.txt):
   * keep waiting past familyRoomMaxHoldMs, since logging in now would make an Eve.
   */
  motherComing?(): boolean;
  /**
   * Founders' grace: true once every living founder has lived founderGraceYears game years since she
   * appeared (ages from the game, so it follows the game clock and the turn clock's pauses), or none is alive.
   */
  foundersGraceOver?(): boolean;
}

/** gap between burst logins once the previous one was born, so the server sees them in order */
export const BURST_GAP_MS = 1000;
/** max wait for a burst login to be born before moving on */
export const BURST_BORN_TIMEOUT_MS = 30_000;
/** longest a join or respawn waits for family room before logging in anyway */
export const FAMILY_ROOM_MAX_HOLD_MS = 10 * 60_000;
const PAUSE_POLL_MS = 1000;
const ROOM_POLL_MS = 5000;

const realDeps: LoginDeps = {
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref()),
  random: Math.random,
  paused: () => false,
  familyRoom: () => true,
};

export class LoginScheduler {
  /** "burst" = starting Eves, one login at a time; "join" = staggered */
  phase: "burst" | "join";
  eves = 0;
  burstLogins = 0;
  readonly maxBurst: number;
  /** This process's first admission of each slot, including committed game ms in lockstep. */
  readonly admissions: { agentId: string; phase: "burst" | "join"; at: number; gameMs?: number }[] = [];
  private chain: Promise<void> = Promise.resolve();
  private admitted = new Set<string>();
  private born = new Set<string>();
  private bornWaiters = new Map<string, () => void>();
  private diedAt = new Map<string, number>();
  /** the respawn delay drawn for each slot's latest death */
  private delays = new Map<string, number>();
  private lastAdmitted: string | null = null;
  private wakers = new Set<() => void>();
  private closed = false;
  private deps: LoginDeps;

  /** slots of a resumed run that still have a living character: they log in at once to reconnect */
  private resumeSlots: Set<string>;
  /** slots to log in once, reconnect-only (RLOGIN), to end a rolled-back body the game server holds for their email */
  private endBodySlots = new Set<string>();
  /** constructed for a resumed run: even the first new login waits its stagger and family room */
  private readonly resuming: boolean;
  private readonly pending = new Map<string, (permit?: LoginPermit) => void>();
  private readonly births = new Map<string, number>();
  private readonly respawns = new Map<string, number | null>();
  private readonly roomSince = new Map<string, number>();
  private lastFirst: number | null = null;
  private lastGrant: number | null = null;
  private lastEve: number | null = null;
  private boundaryMs: number | null = null;
  private active: { id: string; finish(): void } | null = null;
  private cleanup = new Set<string>();

  /**
   * resumeSlots: a resumed run (CONTINUOUS restart, see runstate.ts). Those
   * slots log in immediately (the server hands back their bodies), and there
   * is no starting burst: the world already has our families, so any other
   * slot joins on the stagger.
   */
  constructor(private plan: LoginPlanConfig, deps: Partial<LoginDeps> = {}, resumeSlots: Iterable<string> = []) {
    this.deps = { ...realDeps, ...deps };
    this.resumeSlots = new Set(resumeSlots);
    this.resuming = this.resumeSlots.size > 0;
    const n = Math.max(0, Math.floor(plan.initialEves));
    this.maxBurst = Math.min(plan.agentCount, n > 0 ? 2 * n + 1 : 0);
    this.phase = n > 0 && this.resumeSlots.size === 0 ? "burst" : "join";
  }

  /**
   * This slot logs in at once, reconnect-only (RLOGIN), to end a body the game server holds for its email that belongs to
   * no open life of ours (Population: a rolled-back body). That login can only reach an existing body: without one the
   * server answers REJECTED and creates nothing, so it never bypasses the login rules for a new life (respawn delay,
   * founders' grace, family room, a held world), which the slot's next ordinary login still waits for.
   */
  admitNow(agentId: string) {
    const pending = this.pending.get(agentId);
    if (pending) {
      this.pending.delete(agentId);
      void this.endBody().then(pending);
      return;
    }
    this.endBodySlots.add(agentId);
    for (const w of [...this.wakers]) w();
  }

  /** a slot's character was born (first life or later) */
  onBorn(agentId: string, eve: boolean, reconnect = false) {
    if (this.plan.turnClock) {
      this.resumeSlots.delete(agentId);
      const first = !this.births.has(agentId);
      this.births.set(agentId, reconnect ? (this.births.get(agentId) ?? 1) : (this.births.get(agentId) ?? 0) + 1);
      if (first && !reconnect) {
        this.lastFirst = this.boundaryMs;
        if (this.phase === "burst") this.burstLogins++;
      }
      if (eve && this.phase === "join") this.lastEve = this.boundaryMs;
      this.respawns.delete(agentId);
      this.roomSince.delete(agentId);
      this.loginFinished(agentId);
    }
    if (!this.born.has(agentId) && eve) this.eves++;
    this.born.add(agentId);
    if (this.plan.turnClock && (this.eves >= this.plan.initialEves || this.burstLogins >= this.maxBurst)) this.phase = "join";
    if (this.plan.turnClock) this.deps.saveAdmission?.();
    const w = this.bornWaiters.get(agentId);
    if (w) {
      this.bornWaiters.delete(agentId);
      w();
    }
  }

  /** a slot's character died at t (starts its respawn delay) */
  onDied(agentId: string, t: number) {
    if (this.plan.turnClock) {
      this.resumeSlots.delete(agentId);
      if (!this.respawns.has(agentId)) {
        this.respawns.set(agentId, null);
        this.deps.saveAdmission?.();
      }
      return;
    }
    if (this.diedAt.get(agentId) !== t) this.delays.delete(agentId);
    this.diedAt.set(agentId, t);
  }

  /**
   * Resolves when this slot may log in. firstLife = the slot has never been born. "end-body": log in reconnect-only (RLOGIN)
   * to end a rolled-back body (admitNow); the slot's own rules are untouched for its next login.
   */
  async beforeLogin(agentId: string, firstLife: boolean, reconnect = false): Promise<LoginPermit> {
    if (this.closed) return "stopped";
    if (this.endBodySlots.delete(agentId)) return this.endBody();
    if (this.plan.turnClock) {
      if (this.resumeSlots.has(agentId) || reconnect) {
        await this.whilePaused(true);
        return this.closed ? "stopped" : "reconnect";
      }
      return new Promise((resolve) => this.pending.set(agentId, resolve));
    }
    if (firstLife && this.resumeSlots.delete(agentId)) {
      this.admitted.add(agentId);
      this.admissions.push({ agentId, phase: this.phase, at: this.deps.now() });
      return this.whilePaused(true);
    }
    // logging back in to a living character (a dropped connection): no stagger, not held by a held world
    if (reconnect) return this.whilePaused(true);
    if (firstLife && !this.admitted.has(agentId)) {
      const turn = this.chain.then(() => this.firstLoginTurn(agentId));
      this.chain = turn.catch(() => {});
      return turn;
    }
    const died = this.diedAt.get(agentId);
    if (died != null) {
      const until = died + this.respawnDelay(agentId);
      // admitNow interrupts the respawn wait for one reconnect-only login that ends a restored body; the death and its
      // delay stay, so the next ordinary login waits out the rest
      while (!this.closed && this.deps.now() < until) {
        if (this.endBodySlots.delete(agentId)) return this.endBody();
        await this.sleep(Math.min(1000, until - this.deps.now()));
      }
      if (this.endBodySlots.delete(agentId)) return this.endBody();
      this.diedAt.delete(agentId);
      this.delays.delete(agentId);
      await this.waitGrace();
      await this.waitFamilyRoom();
    }
    await this.whilePaused();
  }

  /** a reconnect-only login to end a body: like a reconnect, it waits out a pause but not a held world */
  private async endBody(): Promise<"end-body" | "stopped"> {
    await this.whilePaused(true);
    return this.closed ? "stopped" : "end-body";
  }

  /** The agent has observed a body or the attempt ended. Transport deadlines stay in Connection and Agent.live. */
  loginFinished(agentId: string) {
    if (this.active?.id === agentId) this.active.finish();
  }

  rollbackCleanup(agentId: string, running: boolean) {
    if (running) {
      this.cleanup.add(agentId);
      this.loginFinished(agentId);
    } else this.cleanup.delete(agentId);
  }

  eveGapOver(gapMs: number): boolean {
    return this.lastEve == null || (this.boundaryMs != null && this.boundaryMs >= this.lastEve + gapMs);
  }

  /** Each delay uses its own draw, independent of request arrival order, arm name, or process restart. */
  private gameDelay(id: string, respawn: boolean): number {
    const timing = this.plan.gameAdmissions ?? this.plan;
    const u = unitHash(`admission|${this.plan.genome?.seed ?? 0}|${id}|${respawn ? "respawn" : "join"}|${this.births.get(id) ?? 0}`);
    if (respawn) return timing.respawnDelayMinMs + u * Math.max(0, timing.respawnDelayMaxMs - timing.respawnDelayMinMs);
    const jitter = Math.min(1, Math.max(0, this.plan.joinJitter));
    return Math.max(0, timing.joinStaggerMs * (1 + jitter * (2 * u - 1)));
  }

  /**
   * Called at a confirmed pause, before the next roster is observed. The starting burst shares one instant.
   * After startup, at most one new life can take a place per distinct game timestamp.
   * Wait for the admitted slot's birth/reconnect or failed attempt, so another call cannot claim the same opening.
   * True lets an otherwise empty world advance to a pending gameplay deadline.
   */
  async admissionBoundary(gameSeconds: number): Promise<boolean> {
    if (this.closed || this.active || this.deps.paused() || this.deps.held?.()) return false;
    if (this.cleanup.size) return true;
    const now = this.boundaryMs = Math.round(gameSeconds * 1000);
    for (const [id, due] of this.respawns) {
      if (due == null) this.respawns.set(id, now + this.gameDelay(id, true));
    }
    if (this.phase === "burst") {
      const slots = [...this.pending.keys()].filter(id => !this.births.has(id) && !this.respawns.has(id)).sort();
      const wallStart = this.deps.now();
      let failed = false;
      for (const id of slots.slice(0, this.maxBurst)) {
        if (this.phase !== "burst" || this.closed || this.deps.paused() || this.deps.held?.() || this.cleanup.size) break;
        if (failed && this.deps.now() - wallStart >= BURST_BORN_TIMEOUT_MS) break;
        await this.grant(id, now);
        if (!this.births.has(id)) failed = true;
      }
    }
    const first = [...this.pending.keys()].filter(id => !this.births.has(id) && !this.respawns.has(id)).sort()[0];
    // An old resume without a checkpoint starts staggering remaining slots from its first confirmed boundary.
    if (this.lastFirst == null && (this.resuming || this.births.size)) this.lastFirst = now;
    let advanceEmpty = false;
    let reportReady = false;
    const due: { id: string; when: number }[] = [];
    for (const id of this.pending.keys()) {
      const respawn = this.respawns.has(id) || this.births.has(id);
      if (!respawn && id !== first) continue;
      const firstEver = !respawn && this.lastFirst == null;
      if (!respawn && this.phase === "burst") continue;
      const when = respawn ? this.respawns.get(id) ?? now
        : firstEver ? now : this.lastFirst! + this.gameDelay(id, false);
      if (now < when) { advanceEmpty = true; continue; }
      if (!firstEver) {
        if ((this.plan.founderGraceYears ?? 0) > 0 && this.phase !== "burst" && this.deps.foundersGraceOver?.() === false) continue;
        if (!this.eveGapOver((this.plan.gameAdmissions ?? this.plan).eveMinGapMs ?? 0)) { advanceEmpty = true; continue; }
        if (!reportReady) {
          if (this.deps.roomReportReady && !await this.deps.roomReportReady(gameSeconds)) return false;
          reportReady = true;
        }
        if (!this.deps.familyRoom()) {
          const since = this.roomSince.get(id) ?? now;
          this.roomSince.set(id, since);
          const hold = (this.plan.gameAdmissions ?? this.plan).familyRoomMaxHoldMs ?? FAMILY_ROOM_MAX_HOLD_MS;
          if (this.deps.motherComing?.()) { advanceEmpty = true; continue; }
          if (!hold || this.deps.requireFamilyRoom?.()) continue;
          if (now < since + hold) { advanceEmpty = true; continue; }
        }
      }
      due.push({ id, when });
    }
    if (this.closed || this.deps.paused() || this.deps.held?.()) return false;
    if (!due.length || this.active) return advanceEmpty;
    if (this.lastGrant === now) return true;
    due.sort((a, b) => a.when - b.when || a.id.localeCompare(b.id));
    await this.grant(due[0].id, now);
    return this.pending.size > 0 || this.cleanup.size > 0;
  }

  private async grant(id: string, now: number) {
    const allow = this.pending.get(id);
    if (!allow || this.active) return;
    this.pending.delete(id);
    this.lastGrant = now;
    this.deps.saveAdmission?.();
    if (!this.admitted.has(id)) {
      this.admitted.add(id);
      this.admissions.push({ agentId: id, phase: this.phase, at: this.deps.now(), gameMs: now });
    }
    await new Promise<void>((resolve) => {
      this.active = { id, finish: () => { this.active = null; resolve(); } };
      allow();
    });
  }

  snapshot(): AdmissionState {
    return {
      phase: this.phase, eves: this.eves, burstLogins: this.burstLogins,
      births: Object.fromEntries(this.births), respawns: Object.fromEntries(this.respawns), roomSince: Object.fromEntries(this.roomSince),
      lastFirst: this.lastFirst, lastGrant: this.lastGrant, lastEve: this.lastEve,
    };
  }

  restore(state: AdmissionState) {
    this.phase = state.phase;
    this.eves = state.eves;
    this.burstLogins = state.burstLogins;
    for (const [id, n] of Object.entries(state.births)) { this.births.set(id, n); this.born.add(id); }
    for (const [id, due] of Object.entries(state.respawns)) this.respawns.set(id, due);
    for (const [id, t] of Object.entries(state.roomSince)) this.roomSince.set(id, t);
    this.lastFirst = state.lastFirst;
    this.lastGrant = state.lastGrant;
    this.lastEve = state.lastEve;
  }

  /** this death's respawn delay, drawn once (an interrupted wait goes on with the same one) */
  private respawnDelay(agentId: string): number {
    let d = this.delays.get(agentId);
    if (d == null) this.delays.set(agentId, (d = this.respawnDelayMs()));
    return d;
  }

  /** uniform in [respawnDelayMinMs, respawnDelayMaxMs] */
  respawnDelayMs(): number {
    const { respawnDelayMinMs: lo, respawnDelayMaxMs: hi } = this.plan;
    return lo + Math.max(0, hi - lo) * this.deps.random();
  }

  /** joinStaggerMs +- joinJitter */
  joinDelayMs(): number {
    const j = Math.min(1, Math.max(0, this.plan.joinJitter));
    return Math.max(0, this.plan.joinStaggerMs * (1 + j * (2 * this.deps.random() - 1)));
  }

  /** stop waiting: every pending login resolves now (the agents see they were stopped) */
  close() {
    this.closed = true;
    for (const allow of this.pending.values()) allow("stopped");
    this.pending.clear();
    this.active?.finish();
    for (const w of [...this.wakers]) w();
    for (const w of [...this.bornWaiters.values()]) w();
    this.bornWaiters.clear();
  }

  private async firstLoginTurn(agentId: string) {
    const prev = this.lastAdmitted;
    if ((prev != null || this.resuming) && !this.closed) {
      if (this.phase === "burst") {
        if (prev != null) await this.waitBorn(prev, BURST_BORN_TIMEOUT_MS);
        if (this.eves < this.plan.initialEves && this.burstLogins < this.maxBurst) await this.sleep(BURST_GAP_MS);
        else {
          this.phase = "join";
          await this.sleep(this.joinDelayMs());
        }
      } else await this.sleep(this.joinDelayMs());
      if (this.phase === "join") {
        await this.waitGrace();
        await this.waitFamilyRoom();
      }
    }
    await this.whilePaused();
    if (this.phase === "burst") this.burstLogins++;
    this.admitted.add(agentId);
    this.lastAdmitted = agentId;
    this.admissions.push({ agentId, phase: this.phase, at: this.deps.now() });
  }

  private waitBorn(agentId: string, timeoutMs: number): Promise<void> {
    if (this.born.has(agentId) || this.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.bornWaiters.delete(agentId);
        resolve();
      };
      this.bornWaiters.set(agentId, finish);
      void this.sleep(timeoutMs).then(finish);
    });
  }

  /** founders' grace (founderGraceYears > 0): after the burst, hold every login until the founders have had their years */
  private async waitGrace() {
    if (!(this.plan.founderGraceYears && this.plan.founderGraceYears > 0) || !this.deps.foundersGraceOver) return;
    if (this.phase === "burst") return;
    while (!this.closed && !this.deps.foundersGraceOver()) await this.sleep(ROOM_POLL_MS);
  }

  /** hold until a login would be born into a family (see top), at most familyRoomMaxHoldMs (0 = until then) */
  private async waitFamilyRoom() {
    const hold = this.plan.familyRoomMaxHoldMs ?? FAMILY_ROOM_MAX_HOLD_MS;
    const until = hold > 0 ? this.deps.now() + hold : Infinity;
    while (!this.closed && !this.deps.familyRoom() && (this.deps.now() < until || (this.deps.motherComing?.() ?? false))) await this.sleep(ROOM_POLL_MS);
  }

  private async whilePaused(reconnect = false) {
    while (!this.closed && (this.deps.paused() || (!reconnect && (this.deps.held?.() ?? false)))) await this.sleep(PAUSE_POLL_MS);
  }

  private sleep(ms: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        this.wakers.delete(done);
        resolve();
      };
      this.wakers.add(done);
      void this.deps.sleep(ms).then(done);
    });
  }
}
