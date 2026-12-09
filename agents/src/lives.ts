// Lives and lineages: a pure, in-memory reducer over RunEvents (no I/O).
// Persistence lives in lifestore.ts. Contract types are in api-types.ts.
//
// A life = one character, birth to death; lifeId = `${runId}:${playerId}`, or
// `${runId}.<n>:${playerId}` when the game server restarted and recycled the id.
// Traits attach to a life (not to an agent slot): a genome drawn at birth (traits.ts drawGenome), from
// the mother's genotype and the civ's living adults. Whether they reach the model is decided elsewhere
// (agent/router.ts); this file only records them.

import type { DeathRecord, LifeActivity, LifeGenome, LifeInterruptions, LifeRecord, LineageRecord, RunEvent, TraitSource, Traits } from "./api-types.ts";
import { config } from "./config.ts";
import { canonicalFlower, isKnownFlower, pickFlower, type Flower } from "./flowers.ts";
import { asTraits, drawGenome, genomeParamsFromEnv, lifeSeed, meanGenome, simplexFounder, type DrawContext, type GenomeParams } from "./traits.ts";
import { cueOfSay } from "./cues.ts";

/** OHOL: one in-game year per real minute, death of old age at 60. */
export const LIFESPAN_YEARS = 60;
/** wall ms per game year at stock speed (TIME_SCALE 1) */
export const BASE_YEAR_MS = 60_000;
/** wall ms per game year of this life: the game clock ran timeScale x slower when it was born (old records: 1) */
export function yearMsOf(l: Pick<LifeCore, "timeScale">): number {
  const k = l.timeScale;
  return BASE_YEAR_MS * (typeof k === "number" && k > 0 ? k : 1);
}
/** an Eve appears at about this age */
const EVE_AGE = 14;
/** game seconds per game year (the server's clock; TIME_SCALE stretches only wall time) */
export const GAME_S_PER_YEAR = 60;
/**
 * How far, in game years, two logins' birth instants (the clock reading at age 0) may differ and still be the same body.
 * A body restored from a save comes back with its age at the save while the clock continues from where it was, so its
 * birth instant moves later by the rolled-back time (with round-end saves at most a round, 2.4 game s; the periodic
 * fallback 30 wall s); PU ages are rounded. A new body that was handed the same player id after a restart without saves
 * is born later by the old life's whole age since its own start age, so only a life lost within a year of its start is
 * mistaken for the same body.
 */
export const SAME_BIRTH_SLACK_YEARS = 1;

/**
 * Do two birth instants (same unit; perYear of that unit per game year) belong to the same body? laterBy: how much later
 * the second may be on top of the slack (without the turn clock a save's restore shifts it by the downtime).
 */
export function sameBirth(first: number, second: number, perYear: number, laterBy = 0): boolean {
  const d = second - first;
  const slack = SAME_BIRTH_SLACK_YEARS * perYear;
  return d >= -slack && d <= Math.max(0, laterBy) + slack;
}

/** What we store: the public record minus derived fields, plus the per-life log path. */
export type LifeCore = Omit<LifeRecord, "status" | "presumedEndAt"> & {
  /** per-life event log, relative to LOG_DIR; never exposed by the API */
  logPath: string | null;
};

export const LOGGED_KINDS = new Set(["birth", "death", "thought", "say", "action", "craft"]);

export function emptyActivity(): LifeActivity {
  return {
    thoughts: 0, actions: 0, failedActions: 0, moves: 0, tilesWalked: 0, maxDistFromBirth: 0, forage: 0, reflexForage: 0,
    eat: 0, pickUp: 0, drop: 0, craft: 0, wear: 0, babyPickups: 0, feeds: 0, says: 0, saysHeard: 0,
  };
}

/** Ages are 0..60 in OHOL; anything above is wall-clock drift (stalled server, sleeping host). */
export function clampAge(age: number): number {
  return Math.round(Math.min(LIFESPAN_YEARS, Math.max(0, age)) * 100) / 100;
}

export function lifeIdOf(runId: string, playerId: number) {
  return `${runId}:${playerId}`;
}

/**
 * Wall time per game year is only known without the turn clock: with it (TURN_CLOCK=1) the game
 * clock stands still while agents think, so a life lasts longer in wall time. setLifespanWallFactor
 * (from LifeBook, gameClockLags) stretches the wall-clock estimates by this much.
 */
/** ids a birth may arrive behind the highest seen without meaning the game server restarted */
const PID_REORDER_SLACK = 8;
/** ...and how soon after it (a game-server restart takes far longer) */
const PID_REORDER_MS = 5_000;

let lifespanWallFactor = 1;
export function setLifespanWallFactor(f: number) {
  lifespanWallFactor = f > 0 ? f : 1;
}

/** Latest time a character that we stopped watching can still be alive. */
export function presumedEndAt(l: LifeCore): number {
  const age0 = l.ageAtBirth ?? (l.generation === 1 ? EVE_AGE : 0);
  return l.bornAt + Math.max(0, LIFESPAN_YEARS - age0) * yearMsOf(l) * lifespanWallFactor;
}

/** Alive anywhere in the world, as far as we know. */
export function possiblyAlive(l: LifeCore, now: number): boolean {
  if (l.diedAt != null) return false;
  if (l.lostAt == null) return true;
  return now < presumedEndAt(l);
}

export function toRecord(l: LifeCore): LifeRecord {
  const { logPath, ...rest } = l;
  return {
    ...rest,
    timeScale: yearMsOf(l) / BASE_YEAR_MS,
    status: l.diedAt != null ? "dead" : l.lostAt != null ? "lost" : "alive",
    presumedEndAt: l.diedAt == null && l.lostAt != null ? presumedEndAt(l) : null,
    outage: l.outage === true,
    validForStudy: validForStudy(l),
  };
}

// ---------------------------------------------------------------------------
// failures and the validity rule (docs/data-format.md "Validity")

/** a life that missed this many turns (game time passed without its decision) in total is flagged */
export const MISSED_TURNS_FLAG = 3;
/** a hunger death this many act windows (one game year at TURN_GAME_S 2.4) or fewer after a missed turn is flagged */
export const HUNGER_AFTER_TURNS = 25;
/** a held stretch this long or longer counts as a pause lived through (shorter ones are ordinary slow turns) */
export const HOLD_RECORD_MS = 10_000;

export function emptyInterruptions(): LifeInterruptions {
  return { pauses: 0, pausedMs: 0, disconnects: 0, restored: 0, missedTurns: 0, stepsCut: 0, reasons: [] };
}

/** add a reason once */
export function addReason(i: LifeInterruptions, reason: string) {
  if (!i.reasons.includes(reason)) i.reasons.push(reason);
}

/** the missed-turns part of the rule, applied after a change to the count */
export function checkMissedTurns(i: LifeInterruptions) {
  if (i.missedTurns >= MISSED_TURNS_FLAG) addReason(i, "missed-turns");
}

/** false = exclude from study analyses (alive during an LLM outage that paused the run) */
export function validForStudy(l: Pick<LifeCore, "outage" | "validForStudy">): boolean {
  return l.validForStudy ?? l.outage !== true;
}

export function toDeath(l: LifeCore): DeathRecord {
  return {
    lifeId: l.lifeId, lineageId: l.lineageId, agentId: l.agentId, name: l.name, female: l.female, generation: l.generation,
    bornAt: l.bornAt, diedAt: l.diedAt!, timeScale: yearMsOf(l) / BASE_YEAR_MS, ageAtDeath: l.ageAtDeath, deathReason: l.deathReason, traits: l.traits, inherited: l.inherited,
    validForStudy: validForStudy(l),
  };
}

// ---------------------------------------------------------------------------
// activity classification

const FAIL_RE =
  /nothing happened|^couldn't|^can't|not holding|no path|isn't nearby|left$|^error|unknown action|^need |^no food|^nothing at|you're full|^no body|^no empty|surrounded|^said nothing/;

type Pos = [number, number];
const asPos = (v: unknown): Pos | null =>
  Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]) ? [Number(v[0]), Number(v[1])] : null;
const cheb = (a: Pos, b: Pos) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
const isEmptyHand = (s: string) => s === "nothing";
const isBaby = (s: string) => s.startsWith("baby");

/**
 * Activity deltas for one "action" event (see LifeActivity docs). Action
 * events have text "<action> -> <result>" and data { action: {type,...},
 * reflex?, from?, to?, heldBefore?, heldAfter? }.
 */
export function classifyAction(ev: Pick<RunEvent, "text" | "data">): Partial<LifeActivity> {
  const d = ev.data ?? {};
  // a "remember" or "forget" (the agent's own memory) is logged as an action event but is not a game action
  if (typeof d.remember === "string" || typeof d.forget === "string") return {};
  const reflex = d.reflex === true;
  const type = reflex ? "forage" : String((d.action as { type?: unknown } | undefined)?.type ?? "");
  const i = ev.text.indexOf(" -> ");
  const result = i >= 0 ? ev.text.slice(i + 4) : "";
  const failed = FAIL_RE.test(result);
  const out: Partial<LifeActivity> = { actions: 1 };
  if (failed) out.failedActions = 1;
  const ate = /(^|; )ate /.test(result);
  if (ate) out.eat = 1;
  // held before/after: from data (agent records them), else parsed from "holding A -> B"
  const hm = result.match(/holding (.+?) -> (.+?)(;|$)/);
  const heldBefore = typeof d.heldBefore === "string" ? d.heldBefore : hm ? hm[1] : null;
  const heldAfter = typeof d.heldAfter === "string" ? d.heldAfter : hm ? hm[2] : null;
  const placed = /tile \([^)]*\) nothing -> /.test(result) && heldAfter != null && isEmptyHand(heldAfter);
  switch (type) {
    case "go":
      out.moves = 1;
      break;
    case "forage":
      out.forage = 1;
      if (reflex) out.reflexForage = 1;
      break;
    case "use":
    case "pick_up":
      if (failed) break;
      if (heldBefore != null && isEmptyHand(heldBefore) && heldAfter != null && !isEmptyHand(heldAfter) && !isBaby(heldAfter)) out.pickUp = 1;
      else if (placed) out.drop = 1;
      else if (type === "use" && heldBefore != null && !isEmptyHand(heldBefore) && !isBaby(heldBefore)) out.craft = 1;
      break;
    case "drop":
      if (!failed) out.drop = 1;
      break;
    case "wear":
    case "use_on_self":
      if (!failed && !ate) out.wear = 1;
      break;
    case "pick_up_baby":
      if (/^picked up baby/.test(result)) out.babyPickups = 1;
      break;
    case "feed":
    case "use_on_person":
      if (/^gave\/used/.test(result)) out.feeds = 1;
      break;
  }
  return out;
}

function addActivity(a: LifeActivity, delta: Partial<LifeActivity>) {
  for (const [k, v] of Object.entries(delta) as [keyof LifeActivity, number][]) a[k] += v;
}

// ---------------------------------------------------------------------------

export interface LifeBookOptions {
  /** genome settings (traits.ts genomeParamsFromEnv); default: the study preset with the default seed */
  genome?: GenomeParams;
  traitSource: TraitSource;
  /**
   * The lifeIds of the run's living adults (age >= genome.adultAge) right now, with ages from the game
   * (population.ts); null = unknown, then ages are estimated from the records (wall time since birth).
   */
  livingAdults?: (runId: string) => string[] | null;
  /** clock for genome.drawnAt (default Date.now) */
  now?: () => number;
  /** game clock slowdown k stamped on new lives (default config.timeScale) */
  timeScale?: number;
  /**
   * TURN_CLOCK=1: the game clock is paused while agents think, so ages lag the
   * wall-time expectation (they never run ahead of it). See sameBody.
   */
  gameClockLags?: boolean;
}

export interface ApplyResult {
  /** life the event belongs to, if any */
  life: LifeCore | null;
  /** every record that changed (the life itself, a mother gaining a child, a slot's previous life marked lost) */
  changed: LifeCore[];
  /** births, deaths, names, lost: worth persisting right away */
  important: boolean;
  /** goes into the per-life log */
  loggable: boolean;
  created: boolean;
}

const NOTHING: ApplyResult = { life: null, changed: [], important: false, loggable: false, created: false };

export class LifeBook {
  readonly lives = new Map<string, LifeCore>();
  private byPlayer = new Map<number, string[]>();
  /** `${runId}|${playerId}` -> that run's latest life with this player id (ids repeat after a game-server restart) */
  private runPid = new Map<string, string>();
  /** highest player id born so far (the game server hands out increasing ids until it restarts) */
  private maxPid = -Infinity;
  private maxPidAt = -Infinity;
  /** bornAt of the first birth after the latest detected game-server restart; older lives can't be alive after it */
  epochStart = -Infinity;
  /** bornAt of every detected game-server restart, oldest first */
  private restartTimes: number[] = [];
  /** `${runId}|${agentId}` -> current lifeId */
  private slotLife = new Map<string, string>();

  /** lives whose genome was drawn since the last takeDrawn() (for the genomes log) */
  private drawnQueue: LifeCore[] = [];

  /** genomes drawn since the last call */
  takeDrawn(): LifeCore[] {
    const q = this.drawnQueue;
    this.drawnQueue = [];
    return q;
  }

  constructor(readonly opts: LifeBookOptions) {
    // turn clock: game time runs well behind wall time (11-15 turns of 2.4 game s per wall minute ~ 0.5x)
    setLifespanWallFactor(opts.gameClockLags ? 4 : 1);
  }

  /** Insert or replace a stored record (rebuild from disk). Children links are taken as stored. */
  load(l: LifeCore) {
    // records written before lives carried their time scale ran at stock speed
    if (!(typeof l.timeScale === "number" && l.timeScale > 0)) l.timeScale = 1;
    // records written before ages were capped
    if (l.ageAtDeath != null && l.ageAtDeath > LIFESPAN_YEARS) l.ageAtDeath = LIFESPAN_YEARS;
    const prev = this.lives.get(l.lifeId);
    this.lives.set(l.lifeId, l);
    if (!prev) {
      const ids = this.byPlayer.get(l.playerId) ?? [];
      ids.push(l.lifeId);
      this.byPlayer.set(l.playerId, ids);
    }
    const k = `${l.runId}|${l.playerId}`;
    const cur = this.lives.get(this.runPid.get(k) ?? "");
    if (!cur || cur.bornAt <= l.bornAt) this.runPid.set(k, l.lifeId);
  }

  /**
   * Recompute game-server epochs from the stored lives (after loading from
   * disk): player ids only grow while one server runs, so a birth with an id
   * at or below an earlier one means the server restarted in between.
   */
  rebuildEpochs() {
    this.maxPid = -Infinity;
    this.maxPidAt = -Infinity;
    this.epochStart = -Infinity;
    this.restartTimes = [];
    for (const l of [...this.lives.values()].sort((a, b) => a.bornAt - b.bornAt)) this.noteBirth(l.playerId, l.bornAt);
  }

  /**
   * A restarted game server hands out ids from the bottom again. Births can arrive a few ids out of
   * order (an Eve and her first baby in the same second), which is not a restart: treating it as one
   * cut every earlier life off as a possible mother (r9: 14 babies orphaned into their own families).
   */
  private noteBirth(playerId: number, t: number) {
    // a lower id within seconds of the highest and only a few below it: births arriving out of order
    const reordered = playerId < this.maxPid && this.maxPid - playerId <= PID_REORDER_SLACK && t - this.maxPidAt <= PID_REORDER_MS;
    if (playerId <= this.maxPid && !reordered) {
      this.epochStart = t;
      this.restartTimes.push(t);
      this.maxPid = playerId;
      this.maxPidAt = t;
    } else if (playerId > this.maxPid) {
      this.maxPid = playerId;
      this.maxPidAt = t;
    }
  }

  /**
   * Re-attach babies stored without a mother although the game named one (motherPlayerId) who was
   * alive when they were born; their own lineage, and their descendants', becomes the mother's.
   * Returns the lives changed.
   */
  relinkOrphans(onlyMotherPid?: number): LifeCore[] {
    const changed = new Set<LifeCore>();
    for (const l of [...this.lives.values()].sort((a, b) => a.bornAt - b.bornAt)) {
      if (l.motherLifeId != null || l.motherPlayerId == null) continue;
      if (onlyMotherPid != null && l.motherPlayerId !== onlyMotherPid) continue;
      let mother: LifeCore | null = null;
      for (const id of this.byPlayer.get(l.motherPlayerId) ?? []) {
        const m = this.lives.get(id);
        // born up to a few seconds after the baby: the two births arrived out of order
        if (!m || m.runId !== l.runId || m.lifeId === l.lifeId || m.bornAt > l.bornAt + 5_000) continue;
        // a game-server restart between them: the id belonged to someone else
        if (this.restartTimes.some((r) => m.bornAt < r && r <= l.bornAt)) continue;
        if (m.diedAt != null && m.diedAt < l.bornAt - 60_000) continue;
        if (m.female === false) continue;
        if (!mother || m.bornAt > mother.bornAt) mother = m;
      }
      if (!mother) continue;
      const oldLineage = l.lineageId;
      l.motherLifeId = mother.lifeId;
      if (l.genome == null && l.diedAt == null) this.drawGenomeOf(l, l.bornAt);
      if (!mother.childLifeIds.includes(l.lifeId)) mother.childLifeIds.push(l.lifeId);
      changed.add(mother);
      changed.add(l);
      if (oldLineage !== mother.lineageId) {
        for (const d of this.lives.values()) if (d.lineageId === oldLineage) {
          d.lineageId = mother.lineageId;
          changed.add(d);
        }
      }
    }
    return [...changed];
  }

  /** genome settings in force */
  get genomeParams(): GenomeParams {
    return (this.opts.genome ??= genomeParamsFromEnv({}));
  }

  /**
   * Draw a life's genome if it has none: a founder (an Eve of the run) by founding order, a child from
   * its mother's genotype and the mean genotype of the run's living adults, else (`noMother`, or a mother
   * whose record has no genotype) like a founder of the "normal" kind. Returns the life if it changed.
   */
  drawGenomeOf(l: LifeCore, t: number, noMother = false): LifeCore | null {
    if (l.genome) return null;
    const params = this.genomeParams;
    const names = params.traits;
    const mother = l.motherLifeId ? this.lives.get(l.motherLifeId) ?? null : null;
    const motherG = mother ? genotypeOf(mother, names, params.model === "legacy") : null;
    // a child of a known mother whose genotype isn't there (yet): hold, never draw it at random here. Only a
    // caller that has waited (LifeStore.ensureGenome via the router, after TRAIT_MOTHER_WAIT_S) draws it
    // without her, as a distinct, announced "no-mother" row with the reason
    if (l.motherPlayerId != null && !motherG && !noMother) return null;
    let ctx: DrawContext;
    let civ: LifeGenome["civ"] = null;
    let founder: { index: number; vertex: number | null; block: number | null } | null = null;
    let fallback: LifeGenome["fallback"] = null;
    if (l.motherPlayerId == null) {
      const index = this.nextFounderIndex(l.runId);
      const s = params.founders === "simplex" ? simplexFounder(params, index) : null;
      founder = { index, vertex: s?.vertex ?? null, block: s?.block ?? null };
      ctx = { kind: "founder", founderIndex: index };
    } else if (motherG) {
      civ = this.civMean(l.runId, t, names, l.lifeId);
      ctx = { kind: "child", motherG, civMean: civ.mean };
    } else {
      ctx = { kind: "no-mother" };
      fallback = !mother ? "mother-unknown" : "mother-without-genotype";
    }
    const seed = lifeSeed(params.seed, l.lifeId);
    const draw = drawGenome(params, ctx, seed);
    l.genome = {
      model: params.model, traits: [...names], kind: draw.kind, g: draw.g, e: draw.e, p: draw.p, seed,
      founderIndex: founder?.index ?? null, founderVertex: founder?.vertex ?? null, founderBlock: founder?.block ?? null,
      motherLifeId: draw.kind === "child" ? mother!.lifeId : null, motherG: draw.kind === "child" ? motherG : null, civ,
      params: {
        founders: params.founders, founderSd: params.founderSd, wMother: params.wMother, wCiv: params.wCiv, mutationSd: params.mutationSd,
        noiseSd: params.noiseSd, clip: params.clip, clipGenotype: params.clipGenotype, adultAge: params.adultAge, runSeed: params.seed,
      },
      drawnAt: (this.opts.now ?? Date.now)(),
      fallback,
    };
    l.traits = asTraits(names, draw.p);
    l.inherited = draw.kind === "child";
    this.drawnQueue.push(l);
    l.updatedAt = Math.max(l.updatedAt, t);
    return l;
  }

  /**
   * The founding position for the run's next founder: the smallest index no founder of the run has drawn yet,
   * so founders always get distinct simplex vertices, even two recorded in the same millisecond.
   */
  nextFounderIndex(runId: string): number {
    const used = new Set<number>();
    for (const x of this.lives.values()) if (x.runId === runId && x.genome?.kind === "founder" && x.genome.founderIndex != null) used.add(x.genome.founderIndex);
    let i = 0;
    while (used.has(i)) i++;
    return i;
  }

  /**
   * Genome problems of a run, for the startup and periodic checks (population.ts): a life drawn without its
   * mother's genotype, a playing life still without a genome after `pendingMs`, two founders on one vertex.
   */
  genomeProblems(runId: string, now: number, pendingMs: number): { lifeId: string; problem: string }[] {
    const out: { lifeId: string; problem: string }[] = [];
    const vertices = new Map<string, string>();
    for (const l of [...this.lives.values()].sort((a, b) => a.bornAt - b.bornAt)) {
      if (l.runId !== runId) continue;
      const g = l.genome;
      if (!g) {
        if (l.diedAt == null && l.lostAt == null && now - l.bornAt > pendingMs) out.push({ lifeId: l.lifeId, problem: "no genome yet" });
        continue;
      }
      if (g.kind === "no-mother") out.push({ lifeId: l.lifeId, problem: `drawn without its mother's genotype (${g.fallback ?? "mother-unknown"})` });
      if (g.kind === "founder" && g.founderVertex != null) {
        const k = `${g.founderBlock ?? 0}:${g.founderVertex}`;
        const other = vertices.get(k);
        if (other) out.push({ lifeId: l.lifeId, problem: `founder on the same simplex vertex as ${other}` });
        else vertices.set(k, l.lifeId);
      }
    }
    return out;
  }

  /**
   * Mean genotype of the run's living adults (the mother included), excluding `self`. Ages from the game
   * when the population supplies them (livingAdults), else estimated from the records.
   */
  civMean(runId: string, t: number, names: string[], self?: string): NonNullable<LifeGenome["civ"]> {
    const params = this.genomeParams;
    const fromGame = this.opts.livingAdults?.(runId) ?? null;
    let members: LifeCore[];
    if (fromGame) {
      members = fromGame.map((id) => this.lives.get(id)).filter((l): l is LifeCore => !!l && l.lifeId !== self);
    } else {
      members = [...this.lives.values()].filter((l) => {
        if (l.runId !== runId || l.lifeId === self || l.bornAt > t || !possiblyAlive(l, t) || (l.diedAt != null && l.diedAt <= t)) return false;
        const age = (l.ageAtBirth ?? 0) + (t - l.bornAt) / yearMsOf(l);
        return age >= params.adultAge;
      });
    }
    const withG = members.map((l) => ({ id: l.lifeId, g: genotypeOf(l, names, params.model === "legacy") })).filter((x): x is { id: string; g: number[] } => !!x.g);
    withG.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { n: withG.length, mean: meanGenome(withG.map((x) => x.g), names.length), lifeIds: withG.map((x) => x.id), source: fromGame ? "game" : "records" };
  }

  /** The run's current life for a player id. */
  byRunPlayer(runId: string, playerId: number): LifeCore | null {
    const id = this.runPid.get(`${runId}|${playerId}`) ?? lifeIdOf(runId, playerId);
    return this.lives.get(id) ?? null;
  }

  get(lifeId: string) {
    return this.lives.get(lifeId) ?? null;
  }

  current(runId: string, agentId: string): LifeCore | null {
    const id = this.slotLife.get(`${runId}|${agentId}`);
    return id ? this.lives.get(id) ?? null : null;
  }

  /** Our life with this player id that is (or may be) alive at `t`; latest-born wins. */
  findByPlayer(playerId: number, t: number): LifeCore | null {
    let best: LifeCore | null = null;
    for (const id of this.byPlayer.get(playerId) ?? []) {
      const l = this.lives.get(id)!;
      if (l.bornAt > t + 1000) continue;
      // born before the game server last restarted: that character is gone, the id now belongs to someone else
      if (t >= this.epochStart && l.bornAt < this.epochStart) continue;
      // alive at t: no death before t, and not past the max lifespan
      if (l.diedAt != null && l.diedAt < t - 60_000) continue;
      // turn clock: an open life (no death or loss seen) is alive whatever the wall clock says
      const open = this.opts.gameClockLags && l.diedAt == null && l.lostAt == null;
      if (!open && t > presumedEndAt(l) + 5 * 60_000) continue;
      if (!best || l.bornAt > best.bornAt) best = l;
    }
    return best;
  }

  /** highest lifeIndex this slot has had in the run (0 = none), so a restarted process keeps counting */
  lastLifeIndex(runId: string, agentId: string): number {
    let n = 0;
    for (const l of this.lives.values()) if (l.runId === runId && l.agentId === agentId && l.lifeIndex != null) n = Math.max(n, l.lifeIndex);
    return n;
  }

  /**
   * A family's place in the run's founding order (tester mode, agent/tester.ts):
   * 0 = the run's first Eve's lineage, 1 = the next, ... Founders are the run's
   * Eves (generation 1, founding their own lineage), ordered by bornAt, then
   * lifeId. Derived from the records alone, so it survives a restart. null =
   * no such founder in this run (e.g. an orphaned baby not yet re-attached).
   */
  founderIndex(runId: string, lineageId: string): number | null {
    const founders: LifeCore[] = [];
    for (const l of this.lives.values()) if (l.runId === runId && l.generation === 1 && l.lineageId === l.lifeId) founders.push(l);
    founders.sort((a, b) => a.bornAt - b.bornAt || (a.lifeId < b.lifeId ? -1 : a.lifeId > b.lifeId ? 1 : 0));
    const i = founders.findIndex((l) => l.lifeId === lineageId);
    return i >= 0 ? i : null;
  }

  /**
   * Would a login of `agentId` that landed in `playerId` at age `age` be the
   * run's still-open life again (a reconnect, e.g. after an agents-service
   * restart) rather than a new character? Same test as birth().
   */
  reconnectOf(runId: string, agentId: string, playerId: number, t: number, age: number | null, bornGame: number | null = null): LifeCore | null {
    const l = this.byRunPlayer(runId, playerId);
    if (!l || l.bornAt < this.epochStart || !sameBody(l, agentId, t, age, this.opts.gameClockLags, bornGame)) return null;
    // a life we saw die is never resumed: its body came back only because the game server rolled back to an older save
    if (l.diedAt != null) return null;
    return l;
  }

  /**
   * The login landed in the body of a life that our records saw die (the same body by the same test as reconnectOf): a
   * game server restored from a save taken before the death (kill -9 within its save interval). Returns that life, else
   * null. The agent ends the body (agent.ts endRolledBack); the record stays as it was.
   */
  deadBodyOf(runId: string, agentId: string, playerId: number, t: number, age: number | null, bornGame: number | null = null): LifeCore | null {
    const l = this.byRunPlayer(runId, playerId);
    // (sameBody refuses every dead life: the same test on the record as it was before the death)
    if (!l || l.diedAt == null || l.bornAt < this.epochStart || !sameBody({ ...l, diedAt: null }, agentId, t, age, this.opts.gameClockLags, bornGame)) return null;
    return l;
  }

  /**
   * Resume a run after a restart: its open lives become their slots' current
   * lives again (so a slot that gets a new body marks the old one lost).
   * Returns the agent ids that have an open life.
   */
  resumeRun(runId: string): string[] {
    const latest = new Map<string, LifeCore>();
    for (const l of this.lives.values()) {
      if (l.runId !== runId || l.diedAt != null || l.lostAt != null) continue;
      const cur = latest.get(l.agentId);
      if (!cur || cur.bornAt < l.bornAt) latest.set(l.agentId, l);
    }
    for (const [agentId, l] of latest) this.slotLife.set(`${runId}|${agentId}`, l.lifeId);
    return [...latest.keys()].sort();
  }

  apply(runId: string, ev: RunEvent): ApplyResult {
    if (!ev.agentId) return NOTHING;
    // a reconnect (system event with data.reconnect) goes through birth(), which resumes the open life
    if (ev.kind === "birth" || (ev.kind === "system" && ev.data?.reconnect === true)) return this.birth(runId, ev);

    const pid = Number(ev.data?.playerId ?? ev.playerId);
    const life = (Number.isFinite(pid) ? this.byRunPlayer(runId, pid) : null) ?? this.current(runId, ev.agentId);
    if (!life) return NOTHING;
    let important = false;
    if (ev.name && ev.name !== life.name) {
      life.name = ev.name;
      important = true;
    }
    switch (ev.kind) {
      case "death":
        if (life.diedAt == null) {
          life.diedAt = ev.t;
          const age = Number(ev.data?.age);
          life.ageAtDeath = Number.isFinite(age) ? clampAge(age) : null;
          const reason = ev.data?.reason;
          life.deathReason = typeof reason === "string" ? reason.replace(/^reason_/, "") : null;
          important = true;
        }
        break;
      case "thought":
        life.activity.thoughts++;
        // a decision made on the context guard's shorter observation (the prompt was over the model's context)
        if (ev.data?.contextTrimmed === true) life.contextTrimmed = (life.contextTrimmed ?? 0) + 1;
        break;
      case "system":
        if (ev.data?.contextTrimmed === true) life.contextTrimmed = (life.contextTrimmed ?? 0) + 1;
        break;
      case "say": {
        if (cueOfSay(ev.text)) break; // an emote, not speech
        life.activity.says++;
        const heard = ev.data?.heardBy;
        if (Array.isArray(heard) && heard.length > 0) life.activity.saysHeard++;
        break;
      }
      case "craft":
        life.activity.craft++;
        break;
      case "action": {
        addActivity(life.activity, classifyAction(ev));
        const from = asPos(ev.data?.from);
        const to = asPos(ev.data?.to);
        if (from && to) life.activity.tilesWalked += cheb(from, to);
        if (to && life.birthX != null && life.birthY != null)
          life.activity.maxDistFromBirth = Math.max(life.activity.maxDistFromBirth, cheb(to, [life.birthX, life.birthY]));
        break;
      }
      default:
        if (!important) return NOTHING;
    }
    life.updatedAt = ev.t;
    return { life, changed: [life], important, loggable: LOGGED_KINDS.has(ev.kind), created: false };
  }

  private birth(runId: string, ev: RunEvent): ApplyResult {
    const d = ev.data ?? {};
    const playerId = Number(d.playerId ?? ev.playerId);
    if (!Number.isFinite(playerId)) return NOTHING;
    const agentId = ev.agentId!;
    const slotKey = `${runId}|${agentId}`;
    const changed: LifeCore[] = [];
    const num = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
    const age = num(d.age);
    const bornGame = num(d.bornGame);

    // Same player id in this run: the same body again (a reconnect with the same login), or, after a
    // game-server restart, a different character that was handed a recycled id. Merging the latter into
    // the old record corrupted it (activity, lineage and children piled onto a dead Eve).
    let existing = this.byRunPlayer(runId, playerId);
    if (existing && (existing.bornAt < this.epochStart || !sameBody(existing, agentId, ev.t, age, this.opts.gameClockLags, bornGame))) existing = null;
    // a dead life is never resumed or merged into (a rolled-back body is ended by the agent, not played as that life)
    if (existing && existing.diedAt != null) existing = null;
    let lifeId = existing?.lifeId ?? lifeIdOf(runId, playerId);
    for (let n = 2; !existing && this.lives.has(lifeId); n++) lifeId = `${runId}.${n}:${playerId}`;

    // the slot moved on from a life we never saw die -> lost
    const prevId = this.slotLife.get(slotKey);
    if (prevId && prevId !== lifeId) {
      const prev = this.lives.get(prevId);
      if (prev && prev.diedAt == null && prev.lostAt == null) {
        prev.lostAt = ev.t;
        prev.updatedAt = ev.t;
        changed.push(prev);
      }
    }
    this.slotLife.set(slotKey, lifeId);

    if (existing) {
      // same body again (reconnect with the same login)
      existing.lostAt = null;
      existing.agentId = agentId;
      existing.updatedAt = ev.t;
      changed.push(existing);
      return { life: existing, changed, important: true, loggable: true, created: false };
    }

    this.noteBirth(playerId, ev.t);
    const motherPlayerId = d.motherId == null ? null : Number(d.motherId);
    const mother = motherPlayerId != null && Number.isFinite(motherPlayerId) ? this.findByPlayer(motherPlayerId, ev.t) : null;
    const gen = num(d.generation);
    const lineageId = mother ? mother.lineageId : lifeId;
    const { taken, inUse } = this.flowersInUse(runId, lineageId, ev.t);
    const life: LifeCore = {
      lifeId, runId, agentId,
      lifeIndex: num(d.lifeIndex),
      playerId,
      name: ev.name ?? null,
      female: typeof d.female === "boolean" ? d.female : null,
      displayId: num(d.displayId),
      lineageId,
      motherLifeId: mother?.lifeId ?? null,
      motherPlayerId: motherPlayerId != null && Number.isFinite(motherPlayerId) ? motherPlayerId : null,
      generation: gen ?? (mother ? mother.generation + 1 : 1),
      traits: null, inherited: false, traitSource: this.opts.traitSource, genome: null,
      bornAt: ev.t,
      timeScale: this.opts.timeScale ?? config.timeScale,
      ageAtBirth: age != null ? clampAge(age) : null,
      ...(bornGame != null ? { bornGame } : {}),
      birthX: num(d.x), birthY: num(d.y),
      diedAt: null, ageAtDeath: null, deathReason: null, lostAt: null,
      childLifeIds: [],
      activity: emptyActivity(),
      flower: pickFlower(lifeId, taken, inUse),
      updatedAt: ev.t,
      logPath: null,
      ...(d.thinkNudge && typeof d.thinkNudge === "object" ? { thinkNudge: d.thinkNudge as LifeCore["thinkNudge"] } : {}),
    };
    this.load(life);
    // the genome: now for a founder or a child of a known mother; an orphan's waits for its mother's
    // record (relinkOrphans) or for drawPending (the agent's first turn waits on it)
    if (motherPlayerId == null || mother) this.drawGenomeOf(life, ev.t);
    changed.push(life);
    if (mother) {
      mother.childLifeIds.push(lifeId);
      mother.updatedAt = ev.t;
      changed.push(mother);
    }
    // a baby whose birth arrived just before this mother's (same second) waited without her
    for (const c of this.relinkOrphans(playerId)) if (!changed.includes(c)) changed.push(c);
    return { life, changed, important: true, loggable: true, created: true };
  }

  /**
   * The flowers a new life of `runId` must not repeat at time `t`: its living relatives' (`taken`, which
   * pickFlower also keeps apart in shape and colour) and everyone else's in the run. Open lives (no
   * death or loss seen, born in the current game-server epoch) are `living`; lost lives until their
   * presumed end, and open lives from before a detected game-server restart, are `maybeLiving`. The
   * book is rebuilt from the stored records on a restart, so restored lives count with the flower
   * they were given at birth.
   */
  flowersInUse(runId: string, lineageId: string, t: number): { taken: Flower[]; inUse: { living: Flower[]; maybeLiving: Flower[] } } {
    const taken: Flower[] = [];
    const living: Flower[] = [];
    const maybeLiving: Flower[] = [];
    for (const l of this.lives.values()) {
      if (l.runId !== runId || !isKnownFlower(l.flower) || l.bornAt > t || !possiblyAlive(l, t)) continue;
      if (l.lineageId === lineageId) taken.push(l.flower);
      else if (l.lostAt == null && l.bornAt >= this.epochStart) living.push(l.flower);
      else maybeLiving.push(l.flower);
    }
    return { taken, inUse: { living, maybeLiving } };
  }

  /**
   * Bring stored flowers up to date with the catalogue. A retired shape id (flowers.ts
   * LEGACY_FLOWER_SHAPES, e.g. the old bellflower) becomes its replacement, same colour. Lives
   * still without a valid flower (records from before flowers existed) get one, oldest birth first:
   * one no life of the run wore that was born at or before it and still alive at its birth (lost
   * lives count until their presumed end), kept apart from its relatives' in shape and colour.
   * Flowers already stored are never changed. Returns the changed lives.
   */
  assignMissingFlowers(): LifeCore[] {
    const all = [...this.lives.values()].sort((a, b) => a.bornAt - b.bornAt);
    const out: LifeCore[] = [];
    for (const l of all) {
      if (l.flower == null || isKnownFlower(l.flower)) continue;
      const migrated = canonicalFlower(l.flower);
      if (!migrated) continue;
      l.flower = migrated;
      out.push(l);
    }
    for (const l of all) {
      if (isKnownFlower(l.flower)) continue;
      const taken: Flower[] = [];
      const living: Flower[] = [];
      for (const o of all) {
        if (o.bornAt > l.bornAt) break;
        if (o === l || o.runId !== l.runId || !isKnownFlower(o.flower)) continue;
        const end = o.diedAt ?? (o.lostAt != null ? presumedEndAt(o) : Infinity);
        if (end > l.bornAt) (o.lineageId === l.lineageId ? taken : living).push(o.flower);
      }
      l.flower = pickFlower(l.lifeId, taken, { living });
      out.push(l);
    }
    return out;
  }

  /**
   * Flag every life of `runId` that was alive at some point in [from, to]
   * (born by `to`, not dead or lost before `from`) as outage / not valid for
   * study. Returns the newly flagged lives.
   */
  /**
   * Record a failure's effect on one life (LifeRecord.interruptions); a reason from the rule flags it outage /
   * validForStudy false. Returns the life, or null if unknown.
   */
  interrupt(lifeId: string, f: (i: LifeInterruptions) => void, now: number): LifeCore | null {
    const l = this.lives.get(lifeId);
    if (!l) return null;
    const i = (l.interruptions ??= emptyInterruptions());
    f(i);
    if (i.reasons.length) {
      l.outage = true;
      l.validForStudy = false;
    }
    l.updatedAt = Math.max(l.updatedAt, now);
    return l;
  }

  markOutage(runId: string, from: number, to: number): LifeCore[] {
    const out: LifeCore[] = [];
    for (const l of this.lives.values()) {
      if (l.runId !== runId || l.outage === true || l.bornAt > to) continue;
      if ((l.diedAt ?? Infinity) < from || (l.lostAt ?? Infinity) < from) continue;
      l.outage = true;
      l.validForStudy = false;
      l.updatedAt = Math.max(l.updatedAt, to);
      out.push(l);
    }
    return out;
  }

  /**
   * Merge lives split by a missed reconnect back into one. Before the ghost
   * fix in sameBody(), a ghost's reconnect after an agents-service restart
   * counted as a birth; its low player id then looked like a game-server
   * restart, and every later reconnect became a new, motherless life
   * "<run>.<n>:<pid>" while the real one was marked lost at that moment.
   * A split copy: same run, player id and slot as a life marked lost within
   * 2 min of the copy's birth, with the age that life had then (or a ghost's 60).
   * The copy's death and activity move to the original, its children point to
   * the original, and motherless lives born after the split get their mother
   * (the run's life with that player id) and her lineage back. Returns the
   * changed lives; removed copies are dropped from the book.
   */
  healSplitReconnects(): { changed: LifeCore[]; removed: string[] } {
    const changed = new Set<LifeCore>();
    const removed: string[] = [];
    const ren = new Map<string, string>();
    const all = [...this.lives.values()].sort((a, b) => a.bornAt - b.bornAt);
    for (const dup of all) {
      if (!/\.\d+:\d+$/.test(dup.lifeId)) continue;
      const orig = all.find(
        (o) =>
          o !== dup && !ren.has(o.lifeId) && o.runId === dup.runId && o.playerId === dup.playerId && o.agentId === dup.agentId &&
          o.bornAt < dup.bornAt && o.diedAt == null && o.lostAt != null && Math.abs(o.lostAt - dup.bornAt) <= 120_000 &&
          (dup.ageAtBirth == null || o.ageAtBirth == null ||
            Math.abs(dup.ageAtBirth - Math.min(LIFESPAN_YEARS, o.ageAtBirth + (dup.bornAt - o.bornAt) / yearMsOf(o))) <= 3) &&
          // (a body born at another game time is another body: a recycled player id, not a split)
          (dup.bornGame == null || o.bornGame == null || sameBirth(o.bornGame, dup.bornGame, GAME_S_PER_YEAR)),
      );
      if (!orig) continue;
      ren.set(dup.lifeId, orig.lifeId);
      orig.lostAt = dup.lostAt;
      orig.diedAt = dup.diedAt;
      orig.ageAtDeath = dup.ageAtDeath;
      orig.deathReason = dup.deathReason;
      for (const k of Object.keys(orig.activity) as (keyof LifeActivity)[])
        orig.activity[k] = k === "maxDistFromBirth" ? Math.max(orig.activity[k], dup.activity[k]) : orig.activity[k] + dup.activity[k];
      orig.outage = orig.outage || dup.outage;
      orig.validForStudy = orig.validForStudy && dup.validForStudy;
      orig.updatedAt = Math.max(orig.updatedAt, dup.updatedAt);
      changed.add(orig);
      this.lives.delete(dup.lifeId);
      const ids = this.byPlayer.get(dup.playerId);
      if (ids) this.byPlayer.set(dup.playerId, ids.filter((i) => i !== dup.lifeId));
      const k = `${dup.runId}|${dup.playerId}`;
      if (this.runPid.get(k) === dup.lifeId) this.runPid.set(k, orig.lifeId);
      for (const [sk, id] of this.slotLife) if (id === dup.lifeId) this.slotLife.set(sk, orig.lifeId);
      removed.push(dup.lifeId);
    }
    if (!ren.size) return { changed: [], removed };
    const splitAt = Math.min(...[...ren.values()].map((id) => this.lives.get(id)!.lostAt ?? Infinity).filter(Number.isFinite), ...all.filter((l) => ren.has(l.lifeId)).map((l) => l.bornAt));
    for (const l of [...this.lives.values()].sort((a, b) => a.bornAt - b.bornAt)) {
      let mother = l.motherLifeId ? this.lives.get(ren.get(l.motherLifeId) ?? l.motherLifeId) ?? null : null;
      if (!mother && l.motherPlayerId != null && l.bornAt >= splitAt - 120_000) {
        const m = this.byRunPlayer(l.runId, l.motherPlayerId);
        if (m && m.bornAt < l.bornAt) mother = m;
      }
      if (!mother) continue;
      const lineageId = mother.lineageId;
      if (l.motherLifeId !== mother.lifeId || l.lineageId !== lineageId) {
        if (l.motherLifeId !== mother.lifeId) {
          const old = l.motherLifeId ? this.lives.get(l.motherLifeId) : null;
          if (old) old.childLifeIds = old.childLifeIds.filter((c) => c !== l.lifeId);
          if (!mother.childLifeIds.includes(l.lifeId)) mother.childLifeIds.push(l.lifeId);
          changed.add(mother);
        }
        l.motherLifeId = mother.lifeId;
        l.lineageId = lineageId;
        changed.add(l);
      }
    }
    for (const l of this.lives.values()) {
      const kids = l.childLifeIds.map((c) => ren.get(c) ?? c).filter((c, i, a) => this.lives.has(c) && a.indexOf(c) === i);
      if (kids.length !== l.childLifeIds.length || kids.some((c, i) => c !== l.childLifeIds[i])) {
        l.childLifeIds = kids;
        changed.add(l);
      }
    }
    return { changed: [...changed], removed };
  }

  /** Mark open lives matching `pred` as lost at time t (or at their last update if t is null). */
  markLost(pred: (l: LifeCore) => boolean, t: number | null): LifeCore[] {
    const out: LifeCore[] = [];
    for (const l of this.lives.values()) {
      if (l.diedAt != null || l.lostAt != null || !pred(l)) continue;
      l.lostAt = t ?? l.updatedAt;
      l.updatedAt = Math.max(l.updatedAt, l.lostAt);
      out.push(l);
    }
    for (const [k, id] of this.slotLife) if (out.some((l) => l.lifeId === id)) this.slotLife.delete(k);
    return out;
  }
}

/**
 * Is a birth event for a known player id the same character again? Only if
 * that life is still open, in the same slot, and the reported age matches the
 * age it should have reached by now (a recycled id comes with a newborn/Eve age).
 */
function sameBody(l: LifeCore, agentId: string, t: number, age: number | null, gameClockLags = false, bornGame: number | null = null): boolean {
  if (l.diedAt != null || l.agentId !== agentId) return false;
  // with a reported age the age test below decides: a ghost (allowGhosts) stays at 60 past the usual end
  if (age == null && t > presumedEndAt(l) + 5 * 60_000) return false;
  if (age != null && l.ageAtBirth != null) {
    const expected = Math.min(LIFESPAN_YEARS, l.ageAtBirth + (t - l.bornAt) / yearMsOf(l));
    // turn clock: anywhere from the age at birth up to the wall-time expectation
    if (gameClockLags ? age < l.ageAtBirth - 0.5 || age > expected + 3 : Math.abs(age - expected) > 3) return false;
  }
  // turn clock: the age test above lets a newborn or a fresh Eve pass for an open life with the same start age (a player id
  // the game server hands out again after a restart without its saves); the birth instant on the game clock does not
  if (gameClockLags && bornGame != null && l.bornGame != null && !sameBirth(l.bornGame, bornGame, GAME_S_PER_YEAR)) return false;
  return true;
}

/**
 * A life's genotype in `names` order: genome.g, or for records from before genomes (legacy traits, which
 * were the clipped genotype) the traits themselves; null if a trait is missing.
 */
export function genotypeOf(l: Pick<LifeCore, "genome" | "traits">, names: string[], legacyTraits = true): number[] | null {
  const g = l.genome;
  if (g && names.every((n, i) => g.traits[i] === n) && g.traits.length === names.length) return g.g;
  if (g) {
    const out = names.map((n) => g.g[g.traits.indexOf(n)]);
    return out.every((x) => Number.isFinite(x)) ? out : null;
  }
  // records from before genomes: their traits were the (clipped) legacy genotype; only the legacy model reads them
  if (!l.traits || !legacyTraits) return null;
  const out = names.map((n) => l.traits![n]);
  return out.every((x) => Number.isFinite(x)) ? out : null;
}

/** Lineages derived from lives. Pure; extinction depends on `now` because lost characters may still be alive. */
export function computeLineages(lives: Iterable<LifeCore>, dims: string[], now: number): LineageRecord[] {
  const groups = new Map<string, LifeCore[]>();
  for (const l of lives) {
    const g = groups.get(l.lineageId);
    if (g) g.push(l);
    else groups.set(l.lineageId, [l]);
  }
  const out: LineageRecord[] = [];
  for (const [lineageId, members] of groups) {
    const founder = members.find((m) => m.lifeId === lineageId) ?? members.reduce((a, b) => (a.bornAt <= b.bornAt ? a : b));
    const living = members.filter((m) => possiblyAlive(m, now));
    const meanTraits: Traits = {};
    const traitDims = new Set(dims);
    for (const m of members) if (m.traits) for (const k of Object.keys(m.traits)) traitDims.add(k);
    for (const k of traitDims) {
      const vals = members.map((m) => m.traits?.[k]).filter((v): v is number => Number.isFinite(v));
      if (vals.length) meanTraits[k] = Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 1e4) / 1e4;
    }
    out.push({
      lineageId,
      eveLifeId: founder.lifeId,
      eveName: founder.name,
      founderIsEve: founder.motherPlayerId == null,
      foundedAt: founder.bornAt,
      extinctAt: living.length ? null : Math.max(...members.map((m) => m.diedAt ?? presumedEndAt(m))),
      living: living.length,
      livingLifeIds: living.map((m) => m.lifeId),
      totalLives: members.length,
      maxGeneration: Math.max(...members.map((m) => m.generation)),
      meanTraits,
    });
  }
  return out.sort((a, b) => b.foundedAt - a.foundedAt);
}
