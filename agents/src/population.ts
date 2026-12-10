// Keeps N agent slots running, and assembles the run-wide view for the API.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Agent, type AgentHooks, type SpeechSink } from "./agent/agent.ts";
import { describeLlmError, HOST_SUSPEND_MIN_MS, Llm, type LlmHealth, type SpendGate } from "./agent/llm.ts";
import { decisionCall, traceProbeRequest } from "./agent/agent.ts";
import { FileMailer } from "./monitor/mailer.ts";
import { parseReply, checkActions, parseExclusiveReply, checkExclusiveAction } from "./agent/reply.ts";
import { decisionQuestion, systemPromptFor } from "./agent/prompt.ts";

/** the cut's recovery probes: the first 15 s after the pause, then doubling to at most 5 min apart */
const CUT_PROBE_FIRST_MS = 15_000;
/** a pause that lasts sends a reminder this often (how long, how many lives flagged) */
export const PAUSE_REMIND_MS = 30 * 60_000;
/** nobody alive with no Eve allowed must hold this long before it is called a dead end (checkEmptyWorld) */
export const DEAD_END_CONFIRM_MS = 30_000;
/** a host suspend that ended this long before an outage began counts as the outage's (the calls in flight fail on waking) */
export const SUSPEND_LOOKBACK_MS = 10 * 60_000;
/** life summaries failing persistently: this many failures in a row over at least this long sends an alert (repeated every 6 h) */
export const SUMMARY_ALERT_FAILS = 5;
export const SUMMARY_ALERT_MS = 15 * 60_000;
const SUMMARY_ALERT_REPEAT_MS = 6 * 3600_000;
const CUT_PROBE_MAX_GAP_MS = 300_000;
import type { GameData } from "./game/gameData.ts";
import type { Config } from "./config.ts";
import type { EventLog } from "./events.ts";
import type { LifeStore } from "./lifestore.ts";
import type { LeadershipResponse, MapCellTuple, MapResponse, MinimapResponse, PlayerView, StateResponse } from "./api-types.ts";
import { buildLeadership } from "./leadership.ts";
import { GraveBook, type Player, type TriedNothing, type World } from "./game/world.ts";
import { LoginScheduler, type AdmissionState, type LoginDeps } from "./logins.ts";
import { LANGUAGES_MIN_PLAYERS } from "./agent/observe.ts";
import { FileClockPort, TurnCoordinator, type ClockPort, type TurnClockOptions } from "./turnclock.ts";
import { LiveTesterGoals, taskFor } from "./agent/tester.ts";
import { LifeRouter, type LifeRoute } from "./agent/router.ts";
import { servedIdentityProblem } from "./agent/served-adapter.ts";
import { mixedServedCheck } from "./agent/mixed-identity.ts";
import { runAlert } from "./runalert.ts";
import { GameplayRandomRecorder } from "./gameplayrandom.ts";
import { ThinkGate } from "./agent/thinkturn.ts";
import { turnClock } from "./agent/turns.ts";
import { makeTimedGoalReminder, GOAL_REMINDER_TEXT } from "./tools/goal-reminder.ts";
import { readBackupStatus } from "./backup/backup.ts";
import { readPlayerSaves } from "./playersaves.ts";
import { addReason, checkMissedTurns, GAME_S_PER_YEAR, HOLD_RECORD_MS, HUNGER_AFTER_TURNS, MISSED_TURNS_FLAG, type LifeCore } from "./lives.ts";
import type { HoldInfo, StuckInfo } from "./turnclock.ts";
import type { ResumeInfo } from "./agent/agent.ts";

/** after the clock reports paused at a stop: the server's last messages (a food tick, a walk's end) land before the save */
const STOP_SETTLE_MS = 150;

/** positions.jsonl without the turn clock: one snapshot this often */
export const POSITIONS_INTERVAL_MS = 10_000;

/** how long a character's own lines are kept for speechScrambled (heard lines are shown for 90 s) */
const SPOKEN_KEEP_MS = 120_000;

/** Shared across runs (owned by RunController). All optional. */
export interface PopulationExtras {
  /** Optional goal check for local experiments. Unset in the deployed study. */
  reviewGoal?: AgentHooks["reviewGoal"];
  goalReviewHint?: string;
  /** lives/lineages/traits store; decorates agent and player views */
  lives?: LifeStore;
  /** rolling daily spend gate for this run's LLM */
  spend?: SpendGate & { last24hUsd(): number; resumesAt(): number | null };
  /** called once when the run halts */
  onHalt?: (reason: string) => void;
  /** an LLM outage paused the run: flag lives alive in [from, to] (LifeStore.markOutage) */
  onOutage?: (from: number, to: number) => number | void;
  /** test hook: where the run's alerts go (default runalert.ts: the owner's mail chain and interventions.jsonl) */
  alert?: (subject: string, text: string, data: unknown) => void;
  /** LLM provider health, shared across runs (backoff survives a run restart) */
  llmHealth?: LlmHealth;
  /** test hook: timing for the login scheduler (default real timers) */
  loginDeps?: Partial<LoginDeps>;
  /**
   * CONTINUOUS: this run is being resumed after a restart (runstate.ts). Its
   * first start keeps startedAt, and the slots with an open life log in right
   * away to reconnect to their bodies instead of going through the starting setup.
   */
  resume?: { startedAt: number | null; slots: string[] };
  /** true = hold every login (the run is extinct and the world may be regenerated, regen.ts) */
  holdLogins?: () => boolean;
  /** TURN_CLOCK=1: the game server's clock files (default: FileClockPort in cfg.clockDir) */
  clockPort?: ClockPort;
  /** test hook: overrides for the turn coordinator's timing (holdMs, pollMs, actTimeoutMs, ...) */
  turnOptions?: Partial<TurnClockOptions>;
  /** the server's mtsBirthReady.txt (default: read from cfg.clockDir); null = not available */
  birthReady?: () => BirthReady | null;
}

/** mtsBirthReady.txt (server/patches/wait-for-mothers.patch): women who could take a baby now, soonest cooldown end (game s, 0 = none) */
export interface BirthReady {
  ready: number;
  soonest: number;
  sampledGameS?: number;
  highestPlayerId?: number;
}

/** the server rewrites it at least every 3 s; older than this = the server isn't writing it (setting off, or down) */
export const BIRTH_READY_STALE_MS = 30_000;

/** Reads `<dir>/mtsBirthReady.txt`; null when missing, unreadable or stale. */
export function readBirthReady(dir: string, nowMs = Date.now()): BirthReady | null {
  try {
    const f = path.join(dir, "mtsBirthReady.txt");
    if (nowMs - statSync(f).mtimeMs > BIRTH_READY_STALE_MS) return null;
    const [r, s, sampled, highest] = readFileSync(f, "utf8").trim().split(/\s+/).map(Number);
    if (!Number.isFinite(r)) return null;
    return { ready: r, soonest: Number.isFinite(s) ? s : 0,
      ...(Number.isFinite(sampled) ? { sampledGameS: sampled } : {}), ...(Number.isInteger(highest) ? { highestPlayerId: highest } : {}) };
  } catch {
    return null;
  }
}

/** An LLM outage that paused the run (see checkOutage). */
export interface OutagePause {
  /** first outage-class failure */
  since: number;
  /** when the run was paused */
  pausedAt: number;
  reason: string;
  /** "cut": the thinking cut's own steps kept failing (thinkcut.ts CutHealth), not the provider as a whole */
  /** "serving": the mixed arm's pods stopped serving the pinned build, or stayed not ready past MIXED_HEALTH_GRACE_S */
  kind?: "provider" | "cut" | "replies" | "serving";
  /** cut: the first failed cut call of the alarm window (turns were lost from there until the pause) */
  failingSince?: number;
  /** cut: lives alive in [failingSince, pausedAt] were flagged invalid (the stretch lasted >= LLM_OUTAGE_PAUSE_S) */
  flagged?: boolean;
  /** cut: recovery probes so far, the next one's time, and whether probing gave up (then only POST /api/resume re-arms it) */
  probes?: number;
  nextProbeAt?: number;
  gaveUp?: boolean;
  /** control arm with CONTROL_ADAPTER, or the mixed arm with a pinned identity: the pods were seen to serve the pinned build again (resuming is allowed) */
  servedOk?: boolean;
  /** ... or they serve another build (or it couldn't be read): the run stays paused; POST /api/resume checks again */
  servedRefused?: string;
  /** not ready yet (soft problems only): since when, and when to look again (every MIXED_RECHECK_MS, up to MIXED_RESUME_WAIT_S) */
  servedSoftSince?: number;
  servedNextAt?: number;
  /** lives flagged outage / validForStudy false by this pause so far */
  affected?: number;
  /** lives that lived through the pause (recorded per life as a pause, interruptions.pauses) */
  lives?: number;
  /** the last reminder alert (PAUSE_REMIND_MS) */
  remindedAt?: number;
}

/** An owner pause (see checkOwnerPause): set by the flag file LOG_DIR/research/pause.flag. */
export interface OwnerPause {
  pausedAt: number;
  reason: string;
  /** the flag is gone but the pods' identity is being checked (resumeIdentity), or was confirmed, or differs */
  checking?: boolean;
  servedOk?: boolean;
  servedRefused?: string;
  servedSoftSince?: number;
  servedNextAt?: number;
}

/** how often a resume re-checks pods that are only not ready yet */
export const MIXED_RECHECK_MS = 30_000;

/** the owner's pause switch: while this file exists the run is paused (docs/monitor.md) */
export function pauseFlagPath(logDir: string): string {
  return path.join(logDir, "research", "pause.flag");
}

/** agent slot ids: a01, a02, ... (login emails derive from them) */
/** Known cells ("x,y" -> biome), one sample per block x block tiles, block chosen so there are at most ~maxBlocks. */
export function coarseMap(cells: Map<string, { biome: number }>, maxBlocks: number): MinimapResponse {
  const block = Math.max(1, Math.ceil(Math.sqrt(cells.size / Math.max(1, maxBlocks))));
  const seen = new Map<string, MapCellTuple>();
  for (const [k, c] of cells) {
    if (!(c.biome >= 0)) continue;
    const [x, y] = k.split(",").map(Number);
    const bx = Math.floor(x / block) * block, by = Math.floor(y / block) * block;
    const key = `${bx},${by}`;
    if (!seen.has(key)) seen.set(key, [bx, by, c.biome, 0, 0]);
  }
  return { block, cells: [...seen.values()] };
}

/** a try that did nothing is relayed only from people this old or older (a baby's flailing is not news) */
export const TRIED_MIN_AGE = 3;

/**
 * A try by `from`'s character that changed nothing (Body.lastNoop): every other
 * living agent's World gets it (World.seeTried shows it if the actor is within
 * its view). Nothing from a baby under TRIED_MIN_AGE.
 */
export function relayTried(agents: readonly { status: string; world: World | null }[], from: { world: World | null }, t: TriedNothing) {
  const w = from.world, me = w?.self;
  if (!w || !me || w.dead || w.currentAge(me) < TRIED_MIN_AGE) return;
  for (const a of agents) {
    if (a === from || a.status !== "alive" || !a.world || a.world.selfId === me.id) continue;
    try {
      a.world.seeTried(me.id, t);
    } catch (e) {
      console.error("relayTried", e);
    }
  }
}

export const agentIdOf = (i: number) => `a${String(i + 1).padStart(2, "0")}`;

/** cells kept in the run's merged map (~100 bytes each) */
export const MAP_MAX_CELLS = 200_000;
const MAP_CACHE_MS = 2000;
/** the minimap overview: samples sent at most, and how long one is reused */
const MINIMAP_MAX_BLOCKS = 15_000;
const MINIMAP_CACHE_MS = 10_000;
/** how often the never-forgotten explored map is written to disk */
const EXPLORED_SAVE_MS = 60_000;

interface PendingSay {
  speaker: Agent | null;
  text: string;
  x: number;
  y: number;
  hearers: Set<string>;
  timer: NodeJS.Timeout;
}

export class Population implements SpeechSink {
  readonly agents: Agent[] = [];
  readonly llm: Llm;
  /** client for the narrator, story and director (same as `llm` unless OVERHEAD_BASE_URL/keys differ) */
  readonly overheadLlm: Llm;
  startedAt = Date.now();
  started = false;
  private merged = new Map<string, { biome: number; floor: number; obj: number; t: number }>();
  /** where our living characters were last seen (map centre while nobody is alive) */
  private lastCenters: { x: number; y: number }[] = [];
  private mapCache: { at: number; radius: number; body: MapResponse } | null = null;
  /** tester mode task lists, editable live (TESTER_GOALS_FILE) */
  private testerGoalsLive: LiveTesterGoals | null = null;
  private get testerGoals(): LiveTesterGoals {
    return (this.testerGoalsLive ??= new LiveTesterGoals(
      this.cfg.testerGoals ?? [],
      this.cfg.testerGoals?.length ? this.cfg.testerGoalsFile || path.join(this.cfg.logDir, "research", "tester-goals.json") : null,
    ));
  }
  private births = 0;
  /** copies the game server's gameplay randomness boots into the run dir (gameplayrandom.ts); null without the turn clock */
  private randomRecord: GameplayRandomRecorder | null = null;
  private deaths = 0;
  private pendingSays = new Map<string, PendingSay>();
  /** what each of our characters actually said lately (the server's echo), for speechScrambled */
  private recentSpoken = new Map<number, { t: number; text: string }[]>();
  halted = false;
  /** MAX_PEOPLE: new lives admitted by this process, and whether the cap was announced; `stopping`: stop() ran */
  private newLives = 0;
  private peopleCapSaid = false;
  private stopping = false;
  haltReason: string | null = null;
  private limitTimer: NodeJS.Timeout | null = null;
  private positionsTimer: NodeJS.Timeout | null = null;
  /** non-null while LLM calls are paused by the daily cap (for pause/resume events) */
  private pausedFor: string | null = null;
  /** BABY_CRY_WHEN_NURSED=0: nursed babies' cries not uttered */
  cryHeld = 0;
  /** the daily-spend pause (DAILY_COST_USD): when it began, for its resume note */
  private spendPausedAt: number | null = null;
  /** host-suspend detection (checkClock): the last wall and monotonic readings, and the suspends seen (newest last) */
  private clockLast: { wall: number; mono: number } | null = null;
  readonly suspends: { from: number; to: number; ms: number }[] = [];
  /** life summaries' persistent-failure alert: when sent (null = not failing as far as alerts go) */
  private summaryAlertAt: number | null = null;
  /** true while we've announced that the LLM provider is failing */
  private llmDownAnnounced = false;
  /** non-null while the run is paused by an LLM provider outage */
  outage: OutagePause | null = null;
  /** non-null while the owner has paused the run (pause.flag exists) */
  ownerPause: OwnerPause | null = null;
  private probing = false;
  /** a held stretch of the turn clock in progress (turns withheld because someone had no decision): see noteHold */
  /**
   * the held stretch in progress (turn clock): since when, turns, who is missing and why, whether it was written and alerted,
   * and the pause it became (a hold with no bound that lasted LLM_OUTAGE_PAUSE_S: run status "paused", pauseKind "held")
   */
  private hold: {
    since: number; turns: number; missing: Record<string, string>; recorded: boolean; alerted: boolean;
    paused?: { at: number; cause: string; reason: string };
  } | null = null;
  /** a restart found the last act window open when the old process died (turn-state.json): resumed lives missed it */
  private crashedInWindow = false;
  /** the last look for restored bodies that belong to no open life (admitRestoredOrphans) */
  private orphansCheckedAt = 0;
  /** the held-share alert's samples (TurnCoordinator held counters every 5 s) and when it last fired */
  private heldSamples: { t: number; heldMs: number; by: Record<string, Record<string, number>> }[] = [];
  private heldShareAlertAt: number | null = null;
  /** failed player saves the game server reported (checkPlayerSaves): the count seen, and when the last alert went out */
  private saveFails: { seen: number; alertAt: number | null } = { seen: 0, alertAt: null };
  /**
   * Nobody alive (checkEmptyWorld): since when, whether it is a dead end (no Eve allowed, so nobody can ever join), and
   * when the last alert of each kind went out (null = none yet in this stretch)
   */
  private emptyWorld: { since: number | null; deadEndAt: number | null; emptyAt: number | null } = { since: null, deadEndAt: null, emptyAt: null };
  /** "agentId|playerId" already counted as births (a reconnect after a pause re-announces the same body) */
  private bornPlayers = new Set<string>();
  readonly logins: LoginScheduler;
  /** TURN_CLOCK=1: paces every agent in lockstep turns (turnclock.ts) */
  turns: TurnCoordinator | null = null;
  /** thinking turns (THINK_TURN=1 with the turn clock): the world's thinkers and their counts (agent/thinkturn.ts) */
  thinkGate: ThinkGate | null = null;
  /** per-life model routing for the study arm (agent/router.ts); null without a life store */
  readonly router: LifeRouter | null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private genomeTimer: NodeJS.Timeout | null = null;
  /** genome problems already announced ("lifeId|problem") */
  private genomeAnnounced = new Set<string>();
  /** the lost-turns alert of ordinary replies (checkReplyQuality): when it last went out */
  private replyQualityAlertAt: number | null = null;
  /** the latest genome check's problems (in /api/state study) */
  genomeProblems: { lifeId: string; problem: string }[] = [];

  /**
   * No genome may be drawn silently: a life drawn without its mother's genotype, a playing life with no genome
   * long after birth, or two founders on one simplex vertex is announced (system event, stderr) once, and
   * listed in /api/state study.genomeProblems while it lasts.
   */
  checkGenomes() {
    const lives = this.extras.lives;
    if (typeof lives?.genomeProblems !== "function") return;
    this.genomeProblems = lives.genomeProblems(this.cfg.runId, (this.cfg.motherWaitMs ?? 30_000) + 60_000);
    for (const p of this.genomeProblems) {
      const k = `${p.lifeId}|${p.problem}`;
      if (this.genomeAnnounced.has(k)) continue;
      this.genomeAnnounced.add(k);
      const text = `GENOME CHECK: ${p.lifeId}: ${p.problem}`;
      console.error(text);
      this.log.emitEvent("system", { text, data: { genomeProblem: p } });
    }
  }

  constructor(private cfg: Config, private gd: GameData, private log: EventLog, private extras: PopulationExtras = {}) {
    this.llm = new Llm(cfg, extras.spend, extras.llmHealth);
    if (cfg.turnClock && cfg.clockDir) this.randomRecord = new GameplayRandomRecorder(cfg.clockDir, log.dir ?? null, (file, rec) => log.write(file, rec));
    // narrator, story, director: their own endpoint when it differs from the agents' (self-hosted agents, OpenRouter overhead)
    this.overheadLlm =
      cfg.overheadBaseUrl === cfg.llmBaseUrl && cfg.overheadApiKey === cfg.llmApiKey
        ? this.llm
        : new Llm({ ...cfg, llmBaseUrl: cfg.overheadBaseUrl, llmApiKey: cfg.overheadApiKey }, extras.spend);
    const lives = extras.lives;
    const fixed = this.fixedAdapter();
    this.router = lives
      ? new LifeRouter(
        {
          studyArm: cfg.studyArm ?? null, llmModel: cfg.llmModel, controlAdapter: fixed, mixedIdentity: cfg.studyArm === "mixed" ? cfg.mixedIdentity ?? null : null,
          pods: cfg.pods ?? { pods: [{ name: "default", llm: cfg.llmBaseUrl, mixer: null }], explicit: false },
          mixerApiKey: cfg.mixerApiKey ?? "", mixerSet: cfg.mixerSet ?? "cleaned", mixerTimeoutMs: cfg.mixerTimeoutMs ?? 120_000,
          mixerRetryMaxMs: cfg.mixerRetryMaxMs ?? 60_000, motherWaitMs: cfg.motherWaitMs ?? 30_000,
        },
        {
          lives,
          poleFile: cfg.logDir ? path.join(cfg.logDir, "research", `pole-sets-${cfg.runId}.json`) : null,
          // a pod-level mismatch found at a registration: pause the world (nobody played on it), not one failure per life
          podProblem: (pod, problem) => this.pauseServing(`${pod}: ${problem}`, Date.now(), false),
          write: (rec) => log.write("adapters.jsonl", rec),
          event: (text, data) => {
            log.emitEvent("system", { text, data });
            console.error(text);
          },
        },
      )
      : null;
    this.logins = new LoginScheduler(
      cfg,
      {
        paused: () => this.outage != null || this.ownerPause != null || (extras.holdLogins?.() ?? false),
        // a held world holds births and joins too (reconnects go on)
        held: () => this.hold != null && (!cfg.turnClock || this.agents.some(a => { const s = a.turnStatus(); return s.ready || s.away; })),
        familyRoom: () => this.familyRoom(), motherComing: () => this.motherComing(),
        requireFamilyRoom: () => this.noNewEves(),
        roomReportReady: gameSeconds => this.roomReportReady(gameSeconds),
        saveAdmission: () => {
          if (this.turns && !this.turns.stoppedNow) this.writeTurnState(this.turns.phase);
        },
        foundersGraceOver: () => this.foundersGraceOver(), ...extras.loginDeps,
      },
      extras.resume?.slots ?? [],
    );
    log.on("event", (e) => {
      // a reconnect to a still-open life (agent.ts): the slot is in the world, but nobody was born
      if (e.kind === "system" && e.data?.reconnect === true && e.agentId) return this.logins.onBorn(e.agentId, false, true);
      if (e.kind === "birth" && e.agentId) {
        if (cfg.turnClock) this.lastAdmittedPlayer = { id: Number(e.data?.playerId ?? e.playerId), gameS: this.turns?.gameTimeNow() ?? null };
        if (!cfg.turnClock && e.data?.eve === true && this.logins.phase !== "burst") this.lastEveAt = Date.now();
        // a founder: her vertex must differ from every other founder's (after the LifeStore has drawn it)
        if (e.data?.eve === true) queueMicrotask(() => this.checkGenomes());
        this.logins.onBorn(e.agentId, e.data?.eve === true);
      }
      if (e.kind === "death" && e.agentId) this.logins.onDied(e.agentId, e.t);
      if (e.kind === "death" && e.agentId) this.checkHungerAfterMissed(e.agentId, Number(e.data?.playerId ?? e.playerId), String(e.data?.reason ?? ""));
      const pid = Number(e.data?.playerId ?? e.playerId);
      if (e.kind === "birth" && Number.isFinite(pid)) {
        const key = `${e.agentId}|${pid}`;
        if (this.bornPlayers.has(key)) return;
        this.bornPlayers.add(key);
      }
      if (e.kind === "birth") {
        this.births++;
        const gen = Number(e.data?.generation ?? 0);
        // continuous mode: no generation / lives halts
        if (!cfg.continuous) {
          if (gen > cfg.maxGeneration) this.halt(`generation ${gen} was born (limit ${cfg.maxGeneration})`);
          else if (this.births >= cfg.maxLives) this.halt(`${this.births} lives (limit ${cfg.maxLives})`);
        }
      }
      if (e.kind === "death") this.deaths++;
    });
  }

  async start() {
    this.stopping = false;
    if (this.started || this.halted) return;
    this.started = true;
    this.startedAt = this.extras.resume?.startedAt ?? Date.now();
    const c = this.cfg;
    const admission = c.turnClock ? c.gameAdmissions ?? c : c;
    this.log.emitEvent("system", {
      text: `${this.extras.resume ? "run resumed after a restart" : "run started"}: ${c.agentCount} agents, model ${c.llmModelName}, memory ${c.memoryMode}, recipe hints ${c.recipeHints ? "on" : "off"}, ` +
        `decision cycle ${c.decisionCycleMs / 1000}s, ${c.initialEves} starting Eves, joins every ~${Math.round(admission.joinStaggerMs / 1000)} ${c.turnClock ? "game" : "wall"} seconds`,
      data: {
        agentCount: c.agentCount, model: c.llmModelName, decisionCycleMs: c.decisionCycleMs, babyDecisionIntervalMs: c.babyDecisionIntervalMs,
        initialEves: c.initialEves, joinStaggerMs: admission.joinStaggerMs, joinJitter: c.joinJitter,
        admissionClock: c.turnClock ? "game" : "wall", familyRoomMaxHoldMs: admission.familyRoomMaxHoldMs, eveMinGapMs: admission.eveMinGapMs,
        ...(c.turnClock ? { admissionSeed: c.genome?.seed ?? 0 } : {}),
        respawnDelayMs: [admission.respawnDelayMinMs, admission.respawnDelayMaxMs], llmOutagePauseMs: c.llmOutagePauseMs,
        llmMaxTokens: c.llmMaxTokens, llmReasoningEffort: c.llmReasoningEffort || null, llmProviderSort: c.llmProviderSort || null,
        llmProviderOrder: c.llmProviderOrder, llmStream: c.llmStream, llmPromptCache: c.llmPromptCache,
        timeScale: (c as Config & { timeScale?: number }).timeScale ?? null,
        turnClock: c.turnClock ? { turnGameS: c.turnGameS, decideTimeoutMs: c.turnDecideTimeoutMs, babyIdleTurns: c.babyIdleTurns } : null,
        personalities: c.personalities?.length ? c.personalities : null,
        memorySummary: c.memorySummary ? "notes" : c.memoryYears ? "years" : null, noNewEves: this.noNewEves(),
        studyArm: c.studyArm ?? null, genome: c.genome ?? null, traitSource: c.traitSource,
        pods: c.pods ? c.pods.pods.map((p) => ({ name: p.name, mixer: !!p.mixer })) : null, mixerSet: c.studyArm === "mixed" ? c.mixerSet : null,
        controlAdapter: c.studyArm === "control" ? c.controlAdapter ?? null : null,
        mixedIdentity: c.studyArm === "mixed" ? c.mixedIdentity ?? null : null,
      },
    });
    // a pause.flag left in place across a restart holds the first logins too
    this.checkOwnerPause();
    // the old process died with an act window open (no graceful stop): the lives it played missed (part of) that turn
    if (this.extras.resume && c.turnClock) this.crashedInWindow = readTurnState(c.logDir)?.phase === "act";
    this.limitTimer = setInterval(() => this.checkLimits(), 5000);
    if (c.turnClock) {
      this.turns = new TurnCoordinator(this.extras.clockPort ?? new FileClockPort(c.clockDir), () => this.agents, {
        turnGameS: c.turnGameS,
        timeScale: c.timeScale ?? 1,
        decideTimeoutMs: c.turnDecideTimeoutMs,
        babyIdleTurns: c.babyIdleTurns,
        paused: () => !this.playing,
        // the model failing for everyone: hold the world instead of letting it run unplayed
        // (starving reflexes alone don't count as playing)
        holdWhen: holdRule(() => this.llm.health.status().ok),
        onHold: (info) => this.noteHold(info),
        onMissed: (a, _n, why) => this.noteMissed((a as Agent).id, why),
        stuckHoldMs: c.turnStuckHoldMs,
        reholdMs: c.turnStuckReholdMs,
        awayHoldMs: c.turnAwayHoldMs,
        stuckRetryMs: c.turnStuckRetryMs,
        onStuck: (info) => this.noteStuck(info),
        onBack: (info) => this.noteBack(info),
        onLifeHeld: (a, ms) => this.noteLifeHeld((a as Agent).id, ms),
        slowAfter: c.turnSlowAfter,
        // the provider answered since t: the last success of any call (another agent's decision, a probe)
        serverAnswersSince: (t) => (this.llm.health.lastSuccessAt ?? 0) > t,
        onOwnCause: (a, on) => void ((a as Agent).ownCauseCalls = on),
        onPhase: (phase) => this.writeTurnState(phase),
        onAdmissionBoundary: async gameTime => {
          try { return await this.logins.admissionBoundary(gameTime); }
          finally { this.admissionReport = undefined; }
        },
        onActEnd: (n, gameTime) => {
          this.endHold();
          this.logPositions(n, gameTime);
        },
        warn: (text) => {
          this.log.emitEvent("system", { text });
          console.error(text);
        },
        ...this.extras.turnOptions,
      });
      // the run's held-time counters continue across restarts (research/turn-state.json)
      if (this.extras.resume) {
        const saved = readTurnState(c.logDir);
        this.turns.seedCounters(saved?.counters);
        this.restoreAdmissions(saved?.admissions?.runId === c.runId ? saved.admissions.state : null);
      }
    }
    // every slot starts now; the login scheduler decides when each one actually logs in
    this.graves.flowerOf = (pid: number) => this.extras.lives?.flowerLabel(pid) ?? null;
    const think = thinkHooks(c, !!this.turns, () => this.agents);
    this.thinkGate = think.thinkGate ?? null;
    const timedGoal = !this.extras.reviewGoal && c.goalAgeReminder && c.exclusiveActions && c.thinkTurn && !!this.turns;
    const hooks = {
      ...think,
      reviewGoal: timedGoal ? makeTimedGoalReminder(turnClock(c), row => this.log.write("reminders.jsonl", row)) : this.extras.reviewGoal,
      goalReviewHint: timedGoal ? GOAL_REMINDER_TEXT : this.extras.goalReviewHint,
      cryHeld: () => void this.cryHeld++,
      beforeLogin: async (a: Agent) => {
        // MAX_PEOPLE: no new life past the cap (a reconnect to a living character is not a new life)
        const cap = c.maxPeople ?? 0;
        if (cap > 0 && !a.reconnecting) {
          if (Math.max(this.births, this.newLives) >= cap) {
            if (!this.peopleCapSaid) console.log(`MAX_PEOPLE=${cap} reached: no more lives are started`);
            this.peopleCapSaid = true;
            while (!this.halted && !this.stopping) await new Promise((r) => setTimeout(r, 1000));
            return "stopped" as const;
          }
          this.newLives++;
        }
        return this.logins.beforeLogin(a.id, a.lifeIndex === 0, a.reconnecting);
      },
      ...(c.turnClock ? {
        loginFailed: (a: Agent) => this.logins.loginFinished(a.id),
        reconnectMissing: (a: Agent) => this.logins.onDied(a.id, Date.now()),
        rollbackCleanup: (a: Agent, running: boolean) => this.logins.rollbackCleanup(a.id, running),
      } : {}),
      flowerOf: (pid: number) => this.extras.lives?.flowerLabel(pid) ?? null,
      // TRACE_FORMAT: a baby's food as its own client has it, so the people near it can be told that it cries with hunger
      foodOf: (pid: number) => {
        const a = this.agents.find((x) => x.status === "alive" && x.world?.selfId === pid && !x.world.dead);
        return a?.world && a.world.foodCapacity > 0 ? { food: a.world.food, cap: a.world.foodCapacity } : null;
      },
      graves: this.graves,
      reconnect: (a: Agent, playerId: number, age: number, bornGame?: number | null) => {
        const lives = this.extras.lives;
        if (!lives) return undefined;
        const l = lives.book.reconnectOf(this.cfg.runId, a.id, playerId, Date.now(), age, bornGame ?? null);
        if (l) return { lifeIndex: l.lifeIndex };
        // the body of a life we saw die (a rollback): ended by the agent, the slot then goes on as after that death
        const dead = lives.book.deadBodyOf(this.cfg.runId, a.id, playerId, Date.now(), age, bornGame ?? null);
        return dead ? { ended: dead.lifeId } : null;
      },
      rollbackBody: (a: Agent, info: { playerId: number; lifeId: string; ended: boolean }) => this.noteRollbackBody(a, info),
      lastLifeIndex: (a: Agent) => this.extras.lives?.book.lastLifeIndex(this.cfg.runId, a.id) ?? 0,
      connectionLost: (a: Agent, playerId: number) => this.noteConnectionLost(a, playerId),
      resumed: (a: Agent, info: ResumeInfo) => this.noteResumed(a, info),
      notRestored: (a: Agent, playerId: number) => this.noteNotRestored(a, playerId),
      takenSurnames: () => this.extras.lives?.takenSurnames() ?? [],
      familyFirstNames: (playerId: number) => this.extras.lives?.familyFirstNames(this.cfg.runId, playerId) ?? [],
      speechScrambled: (speakerId: number, text: string) => this.speechScrambled(speakerId, text),
      // tester mode: each family's task list, by its founding position in this run (agent/tester.ts)
      ...(c.personalities?.length ? { personality: (playerId: number) => taskFor(c.personalities, this.extras.lives?.founderIndexOf(this.cfg.runId, playerId) ?? null) } : {}),
      ...(c.testerGoals?.length ? { testTask: (playerId: number) => taskFor(this.testerGoals.get(), this.extras.lives?.founderIndexOf(this.cfg.runId, playerId) ?? null) } : {}),
      // the study arm: each life's model (its personality adapter in the mixed arm) and pod; agent/router.ts
      openLife: (a: Agent, playerId: number) => {
        const lifeId = this.extras.lives?.agentFields(this.cfg.runId, a.id, playerId).lifeId;
        return lifeId && this.router ? this.router.open(lifeId) : null;
      },
      closeLife: (a: Agent, playerId: number, died: boolean) => {
        const lifeId = this.extras.lives?.agentFields(this.cfg.runId, a.id, playerId).lifeId;
        if (lifeId) this.router?.close(lifeId, died);
      },
      agentOf: (playerId: number) => this.agents.find((x) => x.status === "alive" && x.world?.selfId === playerId)?.id ?? null,
      lifeOf: (a: Agent, playerId: number) => {
        const f = this.extras.lives?.agentFields(this.cfg.runId, a.id, playerId);
        return { lifeId: f?.lifeId ?? null, lineageId: f?.lineageId ?? null };
      },
      turns: this.turns?.link(),
      // a try that did nothing: our other agents nearby see it (beyond human: no client learns of it)
      triedNothing: (from: Agent, t: TriedNothing) => relayTried(this.agents, from, t),
      // the receiver sees the item land at their feet: a notice in their next observation
      gave: (from: Agent, toPlayerId: number, item: string, at: [number, number]) => {
        const to = this.agents.find((x) => x.status === "alive" && x.world?.selfId === toPlayerId);
        const me = from.world?.self;
        if (!to || !me) return;
        // as the receiver knows the giver (a stranger by description)
        const who = to.personRef(me.id);
        to.noteSalient({ reason: givenNotice(who, item, at), urgent: false, t: Date.now() });
      },
    };
    // the civ mean of a newborn's genome: our living adults, ages from the game
    if (this.extras.lives) this.extras.lives.livingAdults = (runId) => (runId === this.cfg.runId ? this.livingAdultLives() : null);
    // genome checks: at the start, after each founder's birth (distinct simplex vertices) and every 5 minutes
    this.checkGenomes();
    this.genomeTimer = setInterval(() => this.checkGenomes(), 5 * 60_000);
    this.genomeTimer.unref();
    if (this.router && c.studyArm === "mixed") {
      this.reconcileTimer = setInterval(() => void this.router!.reconcile().catch((e) => console.error("router reconcile", e)), 60_000);
      this.reconcileTimer.unref();
    }
    // a resumed run: bodies the game server restored (player saves) for our slots' emails that are not the slot's open life
    // (a life our records saw die, rolled back by a kill -9 within the save interval): those slots log in at once, which
    // ends the body (agent.ts endRolledBack) instead of leaving it in the world unplayed, where it could become a mother
    if (this.extras.resume && c.turnClock) this.admitRestoredOrphans();
    for (let i = 0; i < c.agentCount && !this.halted; i++) {
      const a = new Agent(agentIdOf(i), c, this.gd, this.llm, this.log, this, hooks);
      this.agents.push(a);
      // a resumed run: the slot's open life counts as away (the world holds for it) until it is back in its body or the
      // server gives it another one (bounded: TURN_AWAY_HOLD_S)
      if (this.turns && this.extras.resume?.slots.includes(a.id)) {
        const pid = this.extras.lives?.book.current(c.runId, a.id)?.playerId;
        if (pid != null) a.expectBody(pid);
      }
      void a.run();
    }
    this.turns?.start();
    if (!this.turns) this.positionsTimer = setInterval(() => this.logPositions(null, null), POSITIONS_INTERVAL_MS);
  }

  /**
   * Slots whose email has a body in the game server's player saves that is not their open life (a life our records saw
   * die, rolled back by a kill -9 within the save interval) log in once, reconnect-only, which ends that body (agent.ts
   * endRolledBack) or, if the server holds no such body, creates nothing (LoginScheduler.admitNow). Only at the start of a
   * resumed run and after our characters come back from a game-server restart (at most every 10 s).
   */
  private admitRestoredOrphans() {
    this.orphansCheckedAt = Date.now();
    const saved = readPlayerSaves(this.cfg.clockDir);
    if (!saved.length) return;
    for (let i = 0; i < this.cfg.agentCount; i++) {
      const id = agentIdOf(i);
      const body = saved.find((p) => p.email === `${this.cfg.runId}-${id}@mts.local`);
      if (!body) continue;
      const cur = this.extras.lives?.book.current(this.cfg.runId, id) ?? null;
      const open = cur && cur.diedAt == null && cur.lostAt == null ? cur : null;
      if (open?.playerId === body.playerId) continue;
      const a = this.agents.find((x) => x.id === id);
      if (a && a.status !== "dead" && a.status !== "waiting" && a.world?.selfId === body.playerId) continue;
      this.logins.admitNow(id);
      this.log.write("outages.jsonl", { t: Date.now(), event: "restored-orphan", agentId: id, playerId: body.playerId, openLife: open?.lifeId ?? null });
    }
  }

  /** started, not halted, not paused (LLM outage, daily cap or owner pause): our characters are being played */
  get playing(): boolean {
    return this.started && !this.halted && !this.outage && !this.ownerPause && !this.llm.pausedReason;
  }

  /** slots with a character in the world or on their way in (a login past the gate) */
  inWorld(): number {
    return this.agents.filter((a) => a.status === "alive" || a.status === "connecting").length;
  }

  /**
   * Stop (SIGTERM, hot update). The turn clock freezes an open act window where it is and nothing new is written; each
   * agent saves its state only once the server reports the clock paused (and its last messages have landed), so the
   * body it saves is the body as the world froze it.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    const turns = this.turns;
    const frozen = turns?.stop();
    if (turns) this.writeTurnState("stopped");
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.genomeTimer) clearInterval(this.genomeTimer);
    this.genomeTimer = null;
    this.reconcileTimer = null;
    this.router?.stop();
    if (this.positionsTimer) clearInterval(this.positionsTimer);
    this.positionsTimer = null;
    if (turns) for (const a of this.agents) if (a.status !== "alive") a.stop();
    this.logins.close();
    if (frozen) {
      await frozen;
      await new Promise((r) => setTimeout(r, STOP_SETTLE_MS));
    }
    for (const a of this.agents) a.stop();
  }

  /** Run limits (every 5s). Continuous mode skips the runtime limit; the daily cap pauses instead of halting. */
  private checkLimits() {
    const mins = (Date.now() - this.startedAt) / 60000;
    if (!this.cfg.continuous && mins >= this.cfg.maxRuntimeMin) return this.halt(`ran ${Math.round(mins)} min (limit ${this.cfg.maxRuntimeMin})`);
    if (this.llm.overRunBudget) return this.halt(`spent $${this.llm.totalCost.toFixed(2)} (limit $${this.cfg.maxCostUsd})`);
    if ((this.cfg.maxWorldTurns ?? 0) > 0 && (this.turns?.n ?? 0) >= this.cfg.maxWorldTurns) return this.halt(`${this.turns!.n} turns played (limit ${this.cfg.maxWorldTurns})`);
    const paused = this.llm.pausedReason;
    this.checkClock();
    this.checkHeldShare();
    this.checkPlayerSaves();
    this.checkEmptyWorld();
    if (paused && !this.pausedFor) {
      this.log.emitEvent("system", { text: `paused: ${paused}` });
      this.spendPausedAt = Date.now();
      this.cutAlert("paused: the daily spend cap is reached", `${paused}. LLM calls are stopped until the rolling 24-hour spend has room again (DAILY_COST_USD).`, { last24hUsd: this.extras.spend?.last24hUsd() ?? null });
    } else if (!paused && this.pausedFor) {
      this.log.emitEvent("system", { text: "resumed: daily spend window has room again" });
      const ms = this.spendPausedAt != null ? Date.now() - this.spendPausedAt : null;
      this.cutAlert("resumed: the daily spend window has room again", `LLM calls resumed${ms != null ? ` after ${Math.round(ms / 60_000)} min` : ""}.`, null);
      this.spendPausedAt = null;
    }
    this.pausedFor = paused;
    this.checkSummaries();
    this.randomRecord?.sync();
    this.checkOwnerPause();
    this.checkOutage();
    this.checkServing();
    const h = this.llm.health.status();
    if (!h.ok && h.consecutiveFailures >= 2 && !this.llmDownAnnounced) {
      this.llmDownAnnounced = true;
      this.log.emitEvent("system", { text: `LLM provider failing (${h.lastError ?? "error"}); agents are idle until it recovers` });
      console.error(`LLM provider failing: ${h.lastError}`);
    } else if (h.ok && this.llmDownAnnounced) {
      this.llmDownAnnounced = false;
      this.log.emitEvent("system", { text: "LLM provider recovered" });
    }
    this.checkReplyQuality();
  }

  /**
   * Founders' grace (FOUNDER_GRACE_YEARS): true once every living founder (an Eve: no ancestors) has lived that
   * many game years since she appeared (her age now minus her age at birth, both from the game), or none is alive.
   */
  foundersGraceOver(): boolean {
    const years = this.cfg.founderGraceYears ?? 0;
    if (!(years > 0)) return true;
    for (const a of this.agents) {
      const me = a.status === "alive" ? a.world?.self : null;
      if (!me || !a.world || a.world.dead || me.ancestors.length !== 0) continue;
      const lifeId = this.extras.lives?.agentFields(this.cfg.runId, a.id, me.id).lifeId;
      const atBirth = (lifeId ? this.extras.lives?.get(lifeId)?.ageAtBirth : null) ?? 14;
      if (a.world.currentAge(me) - atBirth < years) return false;
    }
    return true;
  }

  /** lifeIds of our living characters of genome.adultAge or older, ages from the game (a newborn's civ mean) */
  livingAdultLives(): string[] {
    const adultAge = this.cfg.genome?.adultAge ?? 14;
    const out: string[] = [];
    for (const a of this.agents) {
      const me = a.status === "alive" ? a.world?.self : null;
      if (!me || !a.world || a.world.dead || a.world.currentAge(me) < adultAge) continue;
      const id = this.extras.lives?.agentFields(this.cfg.runId, a.id, me.id).lifeId;
      if (id) out.push(id);
    }
    return out;
  }

  /**
   * Would a login now be born to a mother rather than forced to be an Eve?
   * True when no fertile woman (14-40) is alive, or helpless babies (< 3)
   * are fewer than fertile women and fewer than everyone else (the server's
   * maxBabyMomRatio / maxBabyAdultRatio of 1.0; see logins.ts). Counts our
   * living characters, with ages from the game. When the server writes
   * mtsBirthReady.txt (wait-for-mothers.patch) and no woman can take a baby
   * now: false while one is only on cooldown (a login would be an Eve), true
   * when none is coming (then an Eve is what the server would make anyway).
   */
  familyRoom(): boolean {
    // a login just came out as an Eve: hold joins for a while (we can't see cooldowns; no Eve floods)
    if (this.cfg.turnClock ? !this.logins.eveGapOver((this.cfg.gameAdmissions ?? this.cfg).eveMinGapMs)
      : this.cfg.eveMinGapMs > 0 && Date.now() < this.lastEveAt + this.cfg.eveMinGapMs) return false;
    let babies = 0, moms = 0, total = 0;
    for (const a of this.agents) {
      const me = a.status === "alive" ? a.world?.self : null;
      if (!me || !a.world) continue;
      const age = a.world.currentAge(me);
      total++;
      if (age < 3) babies++;
      else if (me.female && age >= 14 && age <= 40 && !this.atBirthCap(me.id)) moms++;
    }
    // the server's readiness file (mtsNoCooldownBypass=1): it knows cooldowns. No woman ready but one coming
    // off cooldown: wait for her (a login now would be an Eve). No woman ready or coming: an Eve is right.
    const br = this.birthReady();
    const noEves = this.noNewEves();
    if (br && br.ready <= 0) return br.soonest <= 0 && !noEves;
    if (moms === 0) return !noEves;
    return babies < moms && babies < total - babies;
  }

  /** NO_NEW_EVES, or the live flag file LOG_DIR/research/no-new-eves: a login that would be an Eve keeps waiting */
  noNewEves(): boolean {
    return this.cfg.noNewEves || existsSync(path.join(this.cfg.logDir, "research", "no-new-eves"));
  }

  /** the server's readiness file says no woman can take a baby now, but one comes off cooldown later */
  motherComing(): boolean {
    const br = this.birthReady();
    return !!br && br.ready <= 0 && br.soonest > 0;
  }

  private birthReady(): BirthReady | null {
    if (this.admissionReport !== undefined) return this.admissionReport;
    return (this.extras.birthReady ?? (() => readBirthReady(this.cfg.clockDir)))();
  }

  private sawStampedBirthReport = false;
  private admissionReport: BirthReady | null | undefined;
  private lastAdmittedPlayer: { id: number; gameS: number | null } | null = null;

  /** Wait for the server's publication at this pause. Older two-field servers keep their existing readiness protocol. */
  private async roomReportReady(gameSeconds: number): Promise<boolean> {
    let r = this.birthReady();
    if (r?.sampledGameS == null) {
      if (this.sawStampedBirthReport || (!r && this.noNewEves())) return false;
      this.admissionReport = r;
      return true;
    }
    this.sawStampedBirthReport = true;
    const end = Date.now() + 3500;
    while (this.playing && !this.turns?.stoppedNow) {
      const born = this.lastAdmittedPlayer;
      const caughtBirth = born?.gameS !== gameSeconds || r?.highestPlayerId == null || r.highestPlayerId >= born.id;
      if (r?.sampledGameS != null && Math.abs(r.sampledGameS - gameSeconds) <= 0.001 && caughtBirth) {
        this.admissionReport = r;
        return true;
      }
      if (Date.now() >= end) return false;
      await new Promise(resolve => setTimeout(resolve, 25));
      r = this.birthReady();
    }
    return false;
  }

  /** the server's early birth cap: generation <= earlyMaxGenerations and earlyMaxBabies children already */
  private atBirthCap(playerId: number): boolean {
    if (!(this.cfg.earlyMaxBabies > 0)) return false;
    const lifeId = this.extras.lives?.playerFields(playerId).lifeId;
    const life = lifeId ? this.extras.lives?.get(lifeId) : null;
    if (!life || life.generation > this.cfg.earlyMaxGenerations) return false;
    return (life.childLifeIds?.length ?? 0) >= this.cfg.earlyMaxBabies;
  }
  private lastEveAt = -Infinity;

  /**
   * LLM outage pause (every 5 s, from checkLimits). When the provider has been
   * failing with outage-class errors (401/402/403, 5xx, timeouts) for longer
   * than LLM_OUTAGE_PAUSE_S:
   * - the run goes to status "paused" (pauseKind "llm-outage") with a reason;
   * - every agent is disconnected (their characters stay in the world,
   *   unplayed) and the login scheduler holds all logins, so nobody acts on
   *   reflexes alone and no new lives start;
   * - every life of this run alive at any point since the outage began is
   *   flagged outage / validForStudy: false (onOutage -> LifeStore.markOutage).
   * While paused, one tiny probe call goes out whenever the backoff allows.
   * When a call succeeds the pause ends and agents log back in with the same
   * emails (still-living characters are resumed, as after a restart).
   * Wall-clock only: nothing here assumes a game-year length.
   */
  checkOutage(now = Date.now()) {
    if (this.halted || !this.started) return;
    if (this.outage) this.remindPause(now);
    const health = this.llm.health;
    if (this.outage?.kind === "serving") return this.resumeIfServed(now);
    if (this.outage?.kind === "cut" || this.outage?.kind === "replies") {
      // ends only when a probe decision has worked (recover); probes back off and give up after a cap
      if (!this.alarmHealth(this.outage.kind).failing) return this.resumeIfServed(now);
      const o = this.outage;
      if (!o.gaveUp && !this.probing && now >= (o.nextProbeAt ?? 0)) void this.probeCut();
      return;
    }
    // the cut's alarm (thinkcut.ts CutHealth) and the ordinary replies' alarm (unreadable or cut-off replies,
    // LLM_REPLY_ALARM_*): the same pause, its own kind
    const kind = this.llm.cutHealth.failing ? "cut" : this.llm.replyHealth.failing ? "replies" : null;
    if (!this.outage && kind && this.cfg.llmOutagePauseMs > 0) {
      const cut = this.alarmHealth(kind);
      const f = cut.failing!;
      // the rule (docs/data-format.md "outages.jsonl"): while paused the turn clock holds and nobody plays, so no
      // turns are lost; they were lost only in the failing stretch before the pause. Lives alive in that stretch are
      // flagged invalid only if it lasted at least LLM_OUTAGE_PAUSE_S, the allowance a provider outage gets too
      const stretch = now - f.firstFailureAt;
      const flagged = stretch >= this.cfg.llmOutagePauseMs;
      const reason = `${kind === "cut" ? "thinking cut failing" : "ordinary replies failing"}: ${f.reason}; ${this.pauseHow()} until a probe decision works`;
      this.outage = { since: f.since, pausedAt: now, reason, kind, failingSince: f.firstFailureAt, flagged, probes: 0, nextProbeAt: now + CUT_PROBE_FIRST_MS };
      this.endHold(now);
      this.log.emitEvent("system", { text: `paused: ${reason}`, data: { pauseKind: kind, failingSince: f.firstFailureAt, flagged } });
      console.error(`run paused: ${reason}`);
      this.pauseAgents();
      if (flagged) this.flagLives(f.firstFailureAt, now);
      this.log.write("outages.jsonl", { t: now, event: "paused", kind, since: f.since, failingSince: f.firstFailureAt, pausedAt: now, stretchMs: stretch, flagged, reason, calls: f.calls, failures: f.failures });
      this.cutAlert(kind === "cut" ? `paused: the thinking cut is failing` : `paused: ordinary replies are failing (unreadable or cut off)`, `${reason}\n\nFailing stretch ${Math.round(stretch / 1000)} s; lives alive in it ${flagged ? "were" : "were not"} flagged invalid (threshold LLM_OUTAGE_PAUSE_S = ${Math.round(this.cfg.llmOutagePauseMs / 1000)} s). The run resumes when a probe decision works.`, cut.status());
      return;
    }
    if (this.outage) {
      if (health.status().ok) return this.resumeIfServed(now);
      // flag anyone who became alive since (e.g. a reconnect that raced the pause); with the turn clock the world is
      // frozen and nobody is flagged for the pause itself (the validity rule: noteHold, noteMissed, noteResumed)
      if (!this.turns) this.flagLives(this.outage.since, now);
      if (!health.unavailable && !this.probing) void this.probe();
      return;
    }
    const since = health.outageSince;
    if (since == null || this.cfg.llmOutagePauseMs <= 0 || now - since < this.cfg.llmOutagePauseMs) return;
    const err = health.status().lastError ?? "error";
    const reason = `LLM provider outage since ${new Date(since).toISOString().slice(11, 19)} UTC (${err}); ${this.pauseHow()} until it recovers`;
    this.outage = { since, pausedAt: now, reason, kind: "provider", probes: 0 };
    this.log.emitEvent("system", { text: `paused: ${reason}`, data: { pauseKind: "llm-outage", outageSince: since } });
    console.error(`run paused: ${reason}`);
    this.pauseAgents();
    this.endHold(now);
    if (!this.turns) this.flagLives(since, now);
    const suspended = this.suspendedNear(since, now);
    this.log.write("outages.jsonl", { t: now, event: "paused", kind: "provider", since, reason, affected: this.outage.affected ?? 0, ...(suspended ? { hostSuspendedMs: suspended } : {}) });
    this.cutAlert("paused: LLM provider outage",
      `${reason}\n\nThe provider has failed with outage-class errors since ${new Date(since).toISOString()} (longer than LLM_OUTAGE_PAUSE_S = ${Math.round(this.cfg.llmOutagePauseMs / 1000)} s). ${this.outage.affected ?? 0} life/lives alive since then were flagged outage (validForStudy false).${suspended ? ` The host was suspended (asleep) for about ${Math.round(suspended / 60_000)} min in that stretch.` : ""} A probe call goes out whenever the backoff allows; the run resumes by itself when one works. A reminder every ${PAUSE_REMIND_MS / 60_000} min while it lasts.`,
      { ...health.status(), hostSuspendedMs: suspended });
  }

  /** lives alive in [from, to] flagged outage (LifeStore.markOutage); the count is added to the pause's total */
  private flagLives(from: number, to: number, o: OutagePause | null = this.outage): number {
    const n = this.extras.onOutage?.(from, to);
    const k = typeof n === "number" ? n : 0;
    if (o) o.affected = (o.affected ?? 0) + k;
    return k;
  }

  /** what a pause of this kind is, in a few words */
  private pauseLabel(o: OutagePause): string {
    return o.kind === "cut" ? "the thinking cut failing" : o.kind === "replies" ? "ordinary replies failing" : o.kind === "serving" ? "the pods not serving the pinned adapters" : "LLM provider outage";
  }

  /** a pause that lasts: a reminder every PAUSE_REMIND_MS with how long, how many lives are flagged, the probes */
  private remindPause(now: number) {
    const o = this.outage!;
    if (now - (o.remindedAt ?? o.pausedAt) < PAUSE_REMIND_MS) return;
    o.remindedAt = now;
    const mins = Math.round((now - o.pausedAt) / 60_000);
    const suspended = this.suspendedNear(o.since, now);
    this.log.write("outages.jsonl", { t: now, event: "reminder", kind: o.kind ?? "provider", pausedAt: o.pausedAt, pausedMs: now - o.pausedAt, affected: o.affected ?? 0, probes: o.probes ?? 0, ...(suspended ? { hostSuspendedMs: suspended } : {}) });
    this.cutAlert(`still paused (${mins} min): ${this.pauseLabel(o)}`,
      `The run has been paused for ${mins} min (since ${new Date(o.pausedAt).toISOString()}): ${o.reason}\n\n${o.affected ?? 0} life/lives flagged outage so far; ${o.probes ?? 0} probe(s) so far${o.gaveUp ? " (probing gave up: POST /api/resume probes again)" : ""}${o.servedRefused ? `; resuming refused: ${o.servedRefused}` : ""}.${suspended ? ` The host was suspended (asleep) for about ${Math.round(suspended / 60_000)} min of it.` : ""}`,
      { kind: o.kind ?? "provider", pausedAt: o.pausedAt, affected: o.affected ?? 0, probes: o.probes ?? 0, lastError: this.llm.health.status().lastError, hostSuspendedMs: suspended });
  }

  /**
   * Host-suspend detection (every 5 s, from checkLimits): the wall clock running ahead of the monotonic clock (which stops
   * while the host sleeps) by HOST_SUSPEND_MIN_MS or more means the host was suspended, e.g. a laptop lid closed. Written to
   * outages.jsonl (event "host-suspended", from, to, suspendedMs) and as a system event; pause records and alerts report
   * the suspended time in their stretch (hostSuspendedMs), so such stretches are recognisable in the data.
   */
  checkClock(wall = Date.now(), mono = performance.now()) {
    const last = this.clockLast;
    this.clockLast = { wall, mono };
    if (!last) return;
    const ms = Math.round(wall - last.wall - (mono - last.mono));
    if (ms < HOST_SUSPEND_MIN_MS) return;
    const rec = { from: last.wall, to: wall, ms };
    this.suspends.push(rec);
    if (this.suspends.length > 100) this.suspends.shift();
    this.log.write("outages.jsonl", { t: wall, event: "host-suspended", from: rec.from, to: rec.to, suspendedMs: ms });
    this.log.emitEvent("system", { text: `the host was suspended for about ${Math.round(ms / 1000)} s (the wall clock jumped ahead of the monotonic clock)`, data: { hostSuspendedMs: ms } });
  }

  /**
   * suspended time in a pause's stretch [since, to], or in the SUSPEND_LOOKBACK_MS before it began: a host waking up
   * makes the calls in flight fail at once, so the outage starts right after the suspend
   */
  suspendedNear(since: number, to: number): number {
    let total = 0;
    for (const x of this.suspends) if (x.to >= since - SUSPEND_LOOKBACK_MS && x.from <= to) total += x.ms;
    return total;
  }

  /** suspended time detected within [from, to] (a suspend is attributed to the end of the gap it was found in) */
  suspendedIn(from: number, to: number): number {
    let total = 0;
    for (const s of this.suspends) {
      const overlap = Math.min(to, s.to) - Math.max(from, s.from);
      if (overlap > 0) total += Math.min(s.ms, overlap);
    }
    return total;
  }

  /**
   * Life summaries' own health (llm.ts SummaryHealth; they never touch the shared provider health): failing persistently
   * (SUMMARY_ALERT_FAILS in a row over SUMMARY_ALERT_MS) sends an alert, repeated every 6 h while it lasts, and a note
   * when they work again.
   */
  checkSummaries(now = Date.now()) {
    const h = this.llm.summaryHealth;
    if (h.failing(SUMMARY_ALERT_FAILS, SUMMARY_ALERT_MS)) {
      if (this.summaryAlertAt != null && now - this.summaryAlertAt < SUMMARY_ALERT_REPEAT_MS) return;
      this.summaryAlertAt = now;
      this.cutAlert(`life summaries failing: ${h.consecutiveFailures} in a row`, `The life summaries (year lines) have failed ${h.consecutiveFailures} times in a row since ${new Date(h.failingSince!).toISOString()} (last: ${h.lastError}). They don't pause the run or count toward the outage clock; agents keep playing without new year lines until they work again.`, h.status());
    } else if (this.summaryAlertAt != null && h.consecutiveFailures === 0) {
      this.summaryAlertAt = null;
      this.cutAlert("life summaries work again", `The life summaries (year lines) work again (last success ${h.lastOkAt ? new Date(h.lastOkAt).toISOString() : "?"}).`, h.status());
    }
  }

  /**
   * Owner pause (every 5 s, from checkLimits): while LOG_DIR/research/pause.flag
   * exists the run is paused the same way as an LLM outage: every agent is
   * disconnected (their characters stay in the world, unplayed; with the turn
   * clock the world's clock stops too), the login scheduler holds every login,
   * and the turn clock holds. Removing the file resumes: agents log back in
   * with the same emails, so living characters are resumed. Lives are not
   * marked invalid; the pause and the resume are written to the interventions
   * log (research/interventions.jsonl) and as system events. Manual only:
   * nothing in the code creates the file except POST /api/pause.
   */
  checkOwnerPause(now = Date.now()) {
    if (this.halted || !this.started) return;
    const file = pauseFlagPath(this.cfg.logDir);
    const on = existsSync(file);
    if (on && !this.ownerPause) {
      let reason = "";
      try {
        reason = readFileSync(file, "utf8").replace(/\s+/g, " ").trim().slice(0, 300);
      } catch {
        // unreadable: still a pause
      }
      this.ownerPause = { pausedAt: now, reason: reason || "paused by the owner" };
      this.endHold(now);
      const text = `paused by the owner: ${this.ownerPause.reason}; ${this.pauseHow()} until ${file} is removed`;
      this.log.emitEvent("system", { text, data: { pauseKind: "owner" } });
      console.error(`run ${text}`);
      this.pauseAgents();
      this.intervention({ kind: "pause", by: "owner", reason: this.ownerPause.reason, alive: this.agents.filter((a) => a.status === "alive").length });
    } else if (!on && this.ownerPause) {
      const p = this.ownerPause;
      // the same identity check as after an outage (control adapter build, or the mixed arm's pinned adapters): a pod
      // restarted with other files during the pause must not take over the run
      const check = this.resumeIdentity();
      if (check && !p.servedOk) {
        if (p.checking || p.servedRefused || (p.servedNextAt && now < p.servedNextAt)) return;
        p.checking = true;
        void check.run()
          .then(({ problem, soft }) => {
            if (this.ownerPause !== p) return;
            if (!problem) {
              p.servedOk = true;
              this.intervention({ kind: "resume-served-ok", by: "owner", ...check.record });
              return this.checkOwnerPause();
            }
            // not ready yet: look again every MIXED_RECHECK_MS, up to MIXED_RESUME_WAIT_S, before refusing
            const t = Date.now();
            if (soft && t - (p.servedSoftSince ??= t) < this.resumeWaitMs()) {
              p.servedNextAt = t + (this.cfg.mixedRecheckMs ?? MIXED_RECHECK_MS);
              this.intervention({ kind: "resume-wait", by: "owner", detail: problem, ...check.record });
              return;
            }
            if (soft) problem = `${problem} (still not ready after ${Math.round((t - p.servedSoftSince!) / 1000)} s)`;
            p.servedRefused = problem;
            this.intervention({ kind: "resume-refused", by: "owner", detail: problem, ...check.record });
            this.log.emitEvent("system", { text: `not resuming after the owner pause: the pods don't serve the run's ${check.label} (${problem}); the run stays paused until POST /api/resume`, data: { pauseKind: "owner", servedRefused: true } });
            this.cutAlert(`still paused: the served ${check.label} differ from the run's`, `The owner pause was lifted, but ${problem}. The run was started with ${check.describe}; it stays paused. Restore that build on the pods, then POST /api/resume.`, { ...check.record, detail: problem });
          })
          .catch((e) => (p.servedRefused = `identity check failed: ${(e as Error)?.message ?? e}`))
          .finally(() => (p.checking = false));
        return;
      }
      this.ownerPause = null;
      const lived = this.notePauseLived("owner", p.pausedAt, now);
      this.log.emitEvent("system", { text: `resumed: owner pause lifted after ${Math.round((now - p.pausedAt) / 1000)}s; ${this.turns ? "the world runs again" : "agents logging back in"}`, data: { pauseKind: "owner" } });
      this.intervention({ kind: "resume", by: "owner", pausedAt: p.pausedAt, reason: p.reason, lives: lived });
    }
  }

  /** a pause starts: with the turn clock the coordinator just stops (the world is frozen, connections stay open); without it agents disconnect */
  private pauseAgents() {
    if (this.turns) return;
    for (const a of this.agents) a.conn?.close();
  }

  /** how a pause holds the world, for its texts */
  private pauseHow(): string {
    return this.turns ? "the world is frozen" : "agents disconnected";
  }

  /** the life id of an agent's character with this player id (or its current one), or null */
  private lifeIdOf(agentId: string, playerId?: number | null): string | null {
    const a = this.agents.find((x) => x.id === agentId);
    const pid = playerId ?? a?.world?.selfId ?? null;
    if (pid == null || !Number.isFinite(pid)) return null;
    return this.extras.lives?.agentFields(this.cfg.runId, agentId, pid).lifeId ?? null;
  }

  /** lives in the world now (played, or out of reach and logging back in) */
  private livesInWorld(): string[] {
    const out: string[] = [];
    for (const a of this.agents) {
      // (test doubles may lack turnStatus)
      const s = typeof a.turnStatus === "function" ? a.turnStatus() : { ready: a.status === "alive", away: false };
      if (!s.ready && !s.away) continue;
      const id = this.lifeIdOf(a.id);
      if (id) out.push(id);
    }
    return out;
  }

  /** a pause (or a recorded held stretch) ended: each life in the world lived through it (interruptions.pauses); returns how many */
  private notePauseLived(kind: string, from: number, to: number): number {
    const lives = this.livesInWorld();
    for (const id of lives) {
      this.extras.lives?.interrupt(id, (i) => {
        i.pauses++;
        i.pausedMs += Math.max(0, to - from);
      });
    }
    return lives.length;
  }

  /**
   * A held turn (TurnClockOptions.onHold): the world waits for agents without a decision. A stretch of
   * HOLD_RECORD_MS or more is written to outages.jsonl ("held", then "unheld" with its length) and counts as a pause
   * for the lives in the world. One that lasts LLM_OUTAGE_PAUSE_S sends an alert naming who is missing and why; if what
   * holds it has no bound (a transport failure, the game server unreachable, or the safety net: every life left failing
   * for its own cause), it becomes a recorded pause: run status "paused" (pauseKind "held"), outages.jsonl "paused" /
   * "resumed" with kind "held". The coordinator keeps asking meanwhile, so the world resumes by itself once every agent
   * has a decision; the provider's outage pause may take over before that.
   */
  noteHold(info: HoldInfo, now = Date.now()) {
    const h = (this.hold ??= { since: now, turns: 0, missing: {}, recorded: false, alerted: false });
    h.turns++;
    for (const m of info.missing) h.missing[m.id] = m.why;
    if (info.rule && !info.missing.length) h.missing["*"] = "model failing";
    if (!h.recorded && now - h.since >= HOLD_RECORD_MS) {
      h.recorded = true;
      this.log.write("outages.jsonl", { t: now, event: "held", since: h.since, turns: h.turns, missing: h.missing, gameTime: this.turns?.info().gameTime ?? null });
    }
    const limit = this.cfg.llmOutagePauseMs;
    if (limit <= 0 || now - h.since < limit || this.outage || this.ownerPause) return;
    const secs = Math.round((now - h.since) / 1000);
    const who = info.missing.map((m) => `${m.id} (${m.why}${this.problemOf(m.id, m.why)})`).join(", ") || Object.entries(h.missing).map(([id, why]) => `${id} (${why})`).join(", ");
    const counts = `${info.failing} agent(s) failing, ${info.fine} fine`;
    if (info.cause !== "bounded") {
      if (h.paused) return;
      const what = info.cause === "systemic"
        ? `every agent left in the world is failing for its own life's cause (a refused request or its adapter), ${counts}: possibly a bad deploy or configuration`
        : info.rule && !info.missing.length ? "the model is failing and no agent got a reply" : `a transport failure or an unreachable game server (${counts}): the model server or the game server is misbehaving`;
      const reason = `world held for ${secs} s: ${what}; missing: ${who}`;
      h.paused = { at: now, cause: info.cause, reason };
      h.alerted = true;
      this.log.emitEvent("system", { text: `paused: ${reason}`, data: { pauseKind: "held", cause: info.cause, held: h.missing, failing: info.failing, fine: info.fine } });
      console.error(`run paused: ${reason}`);
      this.log.write("outages.jsonl", { t: now, event: "paused", kind: "held", cause: info.cause, since: h.since, pausedAt: now, turns: h.turns, missing: h.missing, failing: info.failing, fine: info.fine, reason });
      this.cutAlert(`paused: world held for ${secs} s (${info.cause === "systemic" ? "every life failing for its own cause" : "outage"})`,
        `The turn clock has withheld every act window since ${new Date(h.since).toISOString()} (${h.turns} turns): ${what}. Missing: ${who}. ` +
        `While it holds, the world is frozen: no game time passes and no life misses a turn. This has no bound, so the run now reports paused (pauseKind "held"); ` +
        `the agents without a decision are asked again meanwhile and the world resumes by itself once every agent has one${info.cause === "outage" ? " (the provider's outage pause may take over first)" : ""}. A human should look.`,
        { since: h.since, turns: h.turns, missing: h.missing, cause: info.cause, failing: info.failing, fine: info.fine });
      return;
    }
    if (h.alerted) return;
    h.alerted = true;
    this.log.emitEvent("system", { text: `the world has been held for ${secs} s: no act window until every agent has a decision; missing: ${who}`, data: { held: h.missing } });
    this.cutAlert(`world held for ${secs} s`,
      `The turn clock has withheld every act window since ${new Date(h.since).toISOString()} (${h.turns} turns): these agents have no decision: ${who} (${counts}). ` +
      `While it holds, the world is frozen: no game time passes and no life misses a turn. ` +
      `Each is failing for its own life's cause (a refused request, its adapter) or is out of reach while the game server answers, so this is bounded: the world goes on without each of them after TURN_STUCK_HOLD_S (${Math.round(this.cfg.turnStuckHoldMs / 1000)} s) the first time in a life, TURN_STUCK_REHOLD_S (${Math.round(this.cfg.turnStuckReholdMs / 1000)} s) every later time, TURN_AWAY_HOLD_S (${Math.round(this.cfg.turnAwayHoldMs / 1000)} s) for one out of reach, and from then on every act window is a missed turn for its life (another alert names each one).`,
      { since: h.since, turns: h.turns, missing: h.missing, cause: info.cause, failing: info.failing, fine: info.fine });
  }

  /** ": <its last error>" for an agent without a decision (not for one away) */
  private problemOf(id: string, why: string): string {
    if (why === "away") return "";
    const p = this.agents.find((x) => x.id === id)?.lastProblem?.();
    return p ? `: ${p}` : "";
  }

  /** an act window ran (or a pause began): a held stretch is over */
  private endHold(now = Date.now()) {
    const h = this.hold;
    this.hold = null;
    if (!h) return;
    if (h.paused) {
      const into = this.outage || this.ownerPause ? { into: "pause" } : {};
      this.log.write("outages.jsonl", { t: now, event: "resumed", kind: "held", cause: h.paused.cause, since: h.since, pausedAt: h.paused.at, resumedAt: now, heldMs: now - h.since, turns: h.turns, ...into });
      this.log.emitEvent("system", { text: `resumed: the held world ${this.outage || this.ownerPause ? "went into a pause" : "runs again"} after ${Math.round((now - h.since) / 1000)} s`, data: { pauseKind: "held" } });
      this.cutAlert(`resumed after a held world (${Math.round((now - h.since) / 60_000)} min)`, `${h.paused.reason}\n\n${this.outage || this.ownerPause ? "It went into a pause." : "Every agent has a decision again; the world runs."}`, { since: h.since, resumedAt: now, cause: h.paused.cause });
    }
    if (!h.recorded) return;
    const lives = this.notePauseLived("held", h.since, now);
    this.log.write("outages.jsonl", { t: now, event: "unheld", since: h.since, until: now, heldMs: now - h.since, turns: h.turns, missing: h.missing, lives, ...(this.outage || this.ownerPause ? { into: "pause" } : {}) });
  }

  /** the held stretch has become a recorded pause (no bound, LLM_OUTAGE_PAUSE_S): its reason, else null */
  get heldPauseReason(): string | null {
    return this.hold?.paused?.reason ?? null;
  }

  /**
   * The held-share alert (every 5 s, from checkLimits): the world held (no act window) for more than TURN_HELD_ALERT_SHARE
   * of the wall time over the last TURN_HELD_ALERT_WINDOW_S, e.g. one agent always slower than the decide timeout. Names
   * the agents that held it most in that window and why; at most one alert per window.
   */
  checkHeldShare(now = Date.now()) {
    const t = this.turns;
    if (!t || !this.started || this.halted) return;
    const win = this.cfg.turnHeldAlertWindowMs;
    const share = this.cfg.turnHeldAlertShare;
    if (!(share > 0) || !(win > 0)) return;
    const snap = { t: now, heldMs: t.heldMs, by: JSON.parse(JSON.stringify(t.heldMsByAgent)) as Record<string, Record<string, number>> };
    this.heldSamples.push(snap);
    while (this.heldSamples.length > 1 && this.heldSamples[1].t <= now - win) this.heldSamples.shift();
    const first = this.heldSamples[0];
    // a whole window observed; not while a pause already says the world is frozen
    if (now - first.t < win * 0.95 || this.outage || this.ownerPause || this.heldPauseReason) return;
    if (this.heldShareAlertAt != null && now - this.heldShareAlertAt < win) return;
    const held = snap.heldMs - first.heldMs;
    const frac = held / (now - first.t);
    if (frac <= share) return;
    this.heldShareAlertAt = now;
    const rows: { id: string; why: string; ms: number }[] = [];
    for (const [id, by] of Object.entries(snap.by)) for (const [why, ms] of Object.entries(by)) {
      const d = ms - (first.by[id]?.[why] ?? 0);
      if (d > 0) rows.push({ id, why, ms: d });
    }
    rows.sort((a, b) => b.ms - a.ms);
    const top = rows.slice(0, 5).map((r) => `${r.id} (${r.why}${this.problemOf(r.id, r.why)}): ${Math.round(r.ms / 1000)} s`).join(", ");
    const mins = Math.round((now - first.t) / 60_000);
    const text = `the world was held ${Math.round(frac * 100)}% of the last ${mins} min (alert above ${Math.round(share * 100)}%, TURN_HELD_ALERT_SHARE); most held by: ${top || "no agent (the model failing for everyone)"}`;
    this.log.emitEvent("system", { text, data: { heldShare: Math.round(frac * 1000) / 1000, windowMs: now - first.t, top: rows.slice(0, 5) } });
    this.log.write("outages.jsonl", { t: now, event: "held-share", windowMs: now - first.t, heldMs: Math.round(held), share: Math.round(frac * 1000) / 1000, top: rows.slice(0, 5).map((r) => ({ ...r, ms: Math.round(r.ms) })) });
    this.cutAlert(`world held ${Math.round(frac * 100)}% of the last ${mins} min`, `${text}. No game time passes while it is held, so no life is harmed, but every round takes that much longer in wall time. At most one such alert every ${Math.round(win / 60_000)} min.`, { share: frac, top: rows.slice(0, 5) });
  }

  /**
   * Failed player saves (every 5 s, from checkLimits): the game server reports how many saves it could not write since it
   * started with its clock (mtsClockNow.txt, zz-save-failures.patch; the server's log says why). A count that grew means
   * saves are failing now: a kill -9 would lose every round since the last good save. One alert, repeated at most every
   * PAUSE_REMIND_MS while the count keeps growing; outages.jsonl "player-save-failed" with each alert.
   */
  checkPlayerSaves(now = Date.now()) {
    const t = this.turns;
    if (!t || !this.started || this.halted) return;
    const n = t.saveFailures();
    const s = this.saveFails;
    // (a restarted game server counts from 0 again)
    if (n < s.seen) s.seen = 0;
    if (n <= s.seen) return;
    const fresh = n - s.seen;
    s.seen = n;
    if (s.alertAt != null && now - s.alertAt < PAUSE_REMIND_MS) return;
    s.alertAt = now;
    const text = `the game server failed to write its player saves (${n} failed since it started, ${fresh} new); a game-server crash now would lose every round since its last good save. Its log says why (a full disk, a read-only run dir)`;
    this.log.emitEvent("system", { text, data: { playerSaveFailures: n } });
    this.log.write("outages.jsonl", { t: now, event: "player-save-failed", failures: n, new: fresh });
    this.cutAlert("game server: player saves failing", `${text}. The world plays on. At most one such alert every ${Math.round(PAUSE_REMIND_MS / 60_000)} min while saves keep failing.`, { failures: n, new: fresh });
  }

  /** slots whose current life is open (not dead, not lost) in the life records: they may be in the world or coming back */
  private openLives(): number {
    const book = this.extras.lives?.book;
    if (!book || typeof book.current !== "function") return 0;
    let n = 0;
    for (const a of this.agents) {
      const cur = book.current(this.cfg.runId, a.id);
      if (cur && cur.diedAt == null && cur.lostAt == null) n++;
    }
    return n;
  }

  /** the run has had a life (its starting logins are not an empty world) */
  private everLived(): boolean {
    if (this.bornPlayers.size > 0 || this.births > 0) return true;
    const p = this.extras.lives && typeof this.extras.lives.runPopulation === "function" ? this.extras.lives.runPopulation(this.cfg.runId) : null;
    return (p?.total ?? 0) > 0;
  }

  /**
   * Nobody alive (every 5 s, from checkLimits): no slot in the world or on its way in, and no open life in the records (a
   * game-server restart or a pause keeps its lives open, so neither counts). Two cases, each one alert through the run's
   * alert chain, repeated every PAUSE_REMIND_MS while it lasts, with a record in outages.jsonl and events.jsonl:
   * - a dead end: no Eve is allowed (NO_NEW_EVES or research/no-new-eves), so with nobody alive no one can ever be born
   *   again and, with the turn clock, the clock rests for good. Alerted once it has held DEAD_END_CONFIRM_MS.
   * - an empty world: a join is still possible (an Eve may come in), but nobody has been alive for EMPTY_WORLD_ALERT_S.
   * Nothing ends the run: the owner decides (halt, or lift the rule). Someone alive again closes the record.
   */
  checkEmptyWorld(now = Date.now()) {
    if (!this.started || this.halted) return;
    const e = this.emptyWorld;
    const nobody = this.everLived() && this.inWorld() === 0 && this.openLives() === 0;
    if (!nobody) {
      if (e.since != null && (e.deadEndAt != null || e.emptyAt != null)) {
        const text = `somebody is alive again after ${Math.round((now - e.since) / 60_000)} min with nobody alive`;
        this.log.emitEvent("system", { text, data: { emptyWorld: "over", since: e.since } });
        this.log.write("outages.jsonl", { t: now, event: "empty-world-over", since: e.since, ms: now - e.since });
      }
      this.emptyWorld = { since: null, deadEndAt: null, emptyAt: null };
      return;
    }
    e.since ??= now;
    const mins = Math.round((now - e.since) / 60_000);
    const waiting = this.agents.filter((a) => a.status !== "alive" && a.status !== "connecting").length;
    if (this.noNewEves()) {
      if (now - e.since < DEAD_END_CONFIRM_MS) return;
      if (e.deadEndAt != null && now - e.deadEndAt < PAUSE_REMIND_MS) return;
      const first = e.deadEndAt == null;
      e.deadEndAt = now;
      const why = this.cfg.noNewEves ? "NO_NEW_EVES=1" : "the flag research/no-new-eves";
      const text = `dead end: nobody is alive and nobody can join (${why} allows no new Eve, and with nobody alive no one can be born)${this.turns ? "; the turn clock rests for good" : ""}`;
      if (first) {
        this.log.emitEvent("system", { text, data: { emptyWorld: "dead-end", since: e.since } });
        this.log.write("outages.jsonl", { t: now, event: "dead-end", since: e.since, noNewEves: why, waiting, gameTime: this.gameNow() });
      }
      this.cutAlert(`dead end: nobody alive, nobody can join${first ? "" : ` (${mins} min)`}`, `${text}. Nobody has been alive since ${new Date(e.since).toISOString()}. The run is not ended automatically: end it (POST /api/halt), or allow an Eve (remove ${why}). Repeated every ${Math.round(PAUSE_REMIND_MS / 60_000)} min while it lasts.`, { since: e.since, waiting });
      return;
    }
    const after = this.cfg.emptyWorldAlertMs ?? 600_000;
    if (!(after > 0) || now - e.since < after) return;
    if (e.emptyAt != null && now - e.emptyAt < PAUSE_REMIND_MS) return;
    const first = e.emptyAt == null;
    e.emptyAt = now;
    const text = `nobody has been alive for ${mins} min, though a join is pending (${waiting} slot${waiting === 1 ? "" : "s"} waiting to log in)`;
    if (first) {
      this.log.emitEvent("system", { text, data: { emptyWorld: "empty", since: e.since } });
      this.log.write("outages.jsonl", { t: now, event: "empty-world", since: e.since, waiting, gameTime: this.gameNow() });
    }
    this.cutAlert(`world empty for ${mins} min`, `${text}. Something keeps the next login from coming in (a held or paused world, a login refused, family room). The run goes on; nothing is ended automatically. Repeated every ${Math.round(PAUSE_REMIND_MS / 60_000)} min while it lasts (EMPTY_WORLD_ALERT_S = ${Math.round(after / 1000)} s).`, { since: e.since, waiting });
  }

  /** this agent's own failure held the world `ms` more (TurnClockOptions.onLifeHeld): counted on its life */
  private noteLifeHeld(agentId: string, ms: number) {
    const a = this.agents.find((x) => x.id === agentId);
    const st = a && typeof a.turnStatus === "function" ? a.turnStatus() : null;
    const id = this.lifeIdOf(agentId, st?.char ?? null);
    if (id) this.extras.lives?.interrupt(id, (i) => void (i.heldWorldMs = (i.heldWorldMs ?? 0) + ms));
  }

  /** the server's game time (s; continuous across restarts), or null without the turn clock or a report */
  private gameNow(): number | null {
    const g = this.turns?.gameTimeNow?.();
    return g != null && Number.isFinite(g) && g > 0 ? g : null;
  }

  /** an act window ran without this agent's decision (TurnClockOptions.onMissed: the world went on without it): a missed turn for its life */
  noteMissed(agentId: string, why: string = "failed") {
    const a = this.agents.find((x) => x.id === agentId);
    const st = a && typeof a.turnStatus === "function" ? a.turnStatus() : null;
    const id = this.lifeIdOf(agentId, st?.char ?? null);
    if (!id) return;
    const acts = this.turns?.acts ?? 0;
    const g = this.gameNow();
    this.extras.lives?.interrupt(id, (i) => {
      i.missedTurns++;
      if (g != null) i.lastMissedGameS = g;
      i.lastMissedAt = Date.now();
      checkMissedTurns(i);
    });
    this.log.write("outages.jsonl", { t: Date.now(), event: "missed-turn", agentId, lifeId: id, act: acts, why, ...(g != null ? { gameTime: g } : {}) });
  }

  /**
   * A hunger death within HUNGER_AFTER_TURNS turns of game time (HUNGER_AFTER_TURNS x TURN_GAME_S game seconds) of a
   * missed turn: the hunger may have built up while it couldn't act. Game time, not act counts: it continues across
   * restarts of either process.
   */
  private checkHungerAfterMissed(agentId: string, playerId: number, reason: string) {
    if (!/hunger/.test(reason) || !Number.isFinite(playerId)) return;
    const id = this.lifeIdOf(agentId, playerId);
    const rec = id ? this.extras.lives?.get(id) : null;
    const last = rec?.interruptions?.lastMissedGameS;
    const g = this.gameNow();
    if (!id || last == null || g == null || g - last > HUNGER_AFTER_TURNS * this.cfg.turnGameS + 1e-6) return;
    this.extras.lives?.interrupt(id, (i) => addReason(i, "hunger-after-missed-turns"));
  }

  /**
   * The world goes on without this agent (TurnClockOptions.onStuck): its own life's cause (or its absence) held the world
   * past its bound. outages.jsonl "without", a system event, and an alert naming the agent, its life and the error.
   */
  private noteStuck(info: StuckInfo, now = Date.now()) {
    const a = info.agent as Agent;
    const st = typeof a.turnStatus === "function" ? a.turnStatus() : null;
    const lifeId = this.lifeIdOf(a.id, st?.char ?? null);
    const problem = info.why === "away" ? "its character is in the world but it is not connected to it"
      : info.why === "slow" ? `its calls time out while the model server answers the others (${a.lastProblem?.() ?? "timed out"})`
      : a.lastProblem?.() ?? info.why;
    const bound = info.boundMs ?? (info.why === "away" ? this.cfg.turnAwayHoldMs : this.cfg.turnStuckHoldMs);
    const which = info.why === "away" ? "TURN_AWAY_HOLD_S, per absence" : bound === this.cfg.turnStuckHoldMs ? "TURN_STUCK_HOLD_S, its life's first hold" : "TURN_STUCK_REHOLD_S: its life had held the world before";
    this.log.write("outages.jsonl", { t: now, event: "without", agentId: a.id, lifeId, why: info.why, since: info.since, heldMs: info.heldMs, boundMs: bound, ...(info.lifeHeldMs != null ? { lifeHeldMs: info.lifeHeldMs } : {}), error: problem });
    const text = `the world goes on without ${a.id} (${lifeId ?? "no life"}): it held the world for ${Math.round(info.heldMs / 1000)} s (${info.why}: ${problem}); each act window from now on is a missed turn for that life until it has a decision again`;
    this.log.emitEvent("system", { agentId: a.id, text, data: { without: info.why, lifeId, error: problem } });
    console.error(text);
    this.cutAlert(`the world goes on without ${a.id}`,
      `${a.id} (life ${lifeId ?? "unknown"}) held the world for ${Math.round(info.heldMs / 1000)} s for its own cause (${info.why}: ${problem})${info.lifeHeldMs != null ? `; its life has held the world ${Math.round(info.lifeHeldMs / 1000)} s in all` : ""}. ` +
      `The world waited for it that long (the bound: ${Math.round(bound / 1000)} s, ${which}) and now goes on without it: every act window it misses is recorded as a missed turn for that life, and ${MISSED_TURNS_FLAG} or more flag the life invalid for the study (validForStudy false). ` +
      `It is asked again every ${Math.round(this.cfg.turnStuckRetryMs / 1000)} s${info.why === "away" ? " (it keeps logging back in)" : ""}; another note says when it is back.`,
      { agentId: a.id, lifeId, why: info.why, error: problem, heldMs: info.heldMs });
  }

  /** the agent the world went on without is back (a decision, its body again) or its life ended (TurnClockOptions.onBack) */
  private noteBack(info: StuckInfo, now = Date.now()) {
    const a = info.agent as Agent;
    const st = typeof a.turnStatus === "function" ? a.turnStatus() : null;
    const lifeId = this.lifeIdOf(a.id, st?.char ?? null);
    this.log.write("outages.jsonl", { t: now, event: "back", agentId: a.id, lifeId, why: info.why, since: info.since, missed: info.missed ?? 0, ended: info.ended ?? false });
    const text = info.ended
      ? `${a.id}: the life the world went on without ended (${info.missed ?? 0} missed turn(s))`
      : `${a.id} is back: the world waits for it again (${info.missed ?? 0} missed turn(s) meanwhile)`;
    this.log.emitEvent("system", { agentId: a.id, text, data: { back: info.why, missed: info.missed ?? 0, ended: info.ended ?? false } });
    this.cutAlert(info.ended ? `${a.id}: the life the world went on without ended` : `${a.id} is back`, `${text}. It was without a decision since ${new Date(info.since).toISOString()} (${info.why}).`, { agentId: a.id, lifeId, missed: info.missed ?? 0 });
  }

  /** a living character's connection dropped (agent.ts); with the turn clock the world holds until it is back */
  private noteConnectionLost(a: Agent, playerId: number) {
    const id = this.lifeIdOf(a.id, playerId);
    if (id) this.extras.lives?.interrupt(id, (i) => void i.disconnects++);
    this.log.write("outages.jsonl", { t: Date.now(), event: "connection-lost", agentId: a.id, playerId, lifeId: id });
  }

  /** a login gave an open life back (agent.ts): record what came back; a changed body or lost memory flags it */
  private noteResumed(a: Agent, info: ResumeInfo) {
    // our characters are coming back after the game server was down (a restart: a login attempt found nothing listening):
    // a body it restored for a slot whose life had died is ended now (a reconnect-only login, which creates nothing if the
    // body isn't there), not when that slot's respawn delay is over. A connection lost while the server ran is no restart:
    // its periodic save may still list a life that died in the last save interval, so the file is not read then
    if (info.sameProcess && info.serverDown && this.cfg.turnClock && Date.now() - this.orphansCheckedAt > 10_000) setTimeout(() => this.admitRestoredOrphans(), 500).unref();
    const id = this.lifeIdOf(a.id, info.playerId);
    const missed = !info.sameProcess && !info.clean && this.crashedInWindow;
    if (id) {
      const g = this.gameNow();
      this.extras.lives?.interrupt(id, (i) => {
        // an agents-service restart is a lost connection too (the old process's sockets closed with it)
        if (!info.sameProcess) i.disconnects++;
        i.restored++;
        i.stepsCut += info.stepsCut;
        if (info.changed.length) addReason(i, "restored-changed");
        if (info.memory === "lost") addReason(i, "memory-lost");
        if (missed) {
          i.missedTurns++;
          if (g != null) i.lastMissedGameS = g;
          i.lastMissedAt = Date.now();
          checkMissedTurns(i);
        }
      });
    }
    this.log.write("outages.jsonl", { t: Date.now(), event: "reconnected", agentId: a.id, playerId: info.playerId, lifeId: id, sameProcess: info.sameProcess, changed: info.changed, memory: info.memory, stepsCut: info.stepsCut, clean: info.clean, ...(missed ? { missedTurn: true } : {}) });
  }

  /**
   * A rolled-back body of a life that had died was ended (agent.ts endRolledBack): a rollback artefact, recorded in
   * outages.jsonl; the dead life's record is unchanged, and the slot's next login waits as after that death.
   */
  private noteRollbackBody(a: Agent, info: { playerId: number; lifeId: string; ended: boolean }) {
    const rec = this.extras.lives?.get(info.lifeId);
    this.log.write("outages.jsonl", { t: Date.now(), event: "rollback-body", agentId: a.id, playerId: info.playerId, lifeId: info.lifeId, ended: info.ended, diedAt: rec?.diedAt ?? null });
    this.logins.onDied(a.id, rec?.diedAt ?? Date.now());
    if (!info.ended) {
      this.cutAlert(`a rolled-back body could not be ended (${a.id})`,
        `The game server gave ${a.id} back the body of ${info.lifeId}, a life that had already died (a restore from a save taken before the death), and did not accept DIE for it: the game server was probably built without the current player-saves.patch. The body stays in the world unplayed (logged in to once, mtsPlayerSavesMaxWaitSeconds no longer ends it), and the slot is handed it again at each login after its respawn delay, until it starves; rebuild the server with the current patches.`,
        { agentId: a.id, lifeId: info.lifeId, playerId: info.playerId });
    }
  }

  /** the slot got another body while its character was out of reach: that life was not restored */
  private noteNotRestored(a: Agent, playerId: number) {
    const id = this.lifeIdOf(a.id, playerId);
    if (id) this.extras.lives?.interrupt(id, (i) => addReason(i, "not-restored"));
    this.log.write("outages.jsonl", { t: Date.now(), event: "not-restored", agentId: a.id, playerId, lifeId: id });
  }

  /** the coordinator's phase, on disk (research/turn-state.json): a restart can tell whether the old process died mid-window */
  private writeTurnState(phase: string) {
    const t = this.turns;
    writeTurnState(this.cfg.logDir, { phase, n: t?.n ?? 0, t: Date.now(), ...(t ? {
      counters: { totalActs: t.totalActs, heldMs: t.heldMs, heldMsBy: t.heldMsBy, missedTurns: t.missedTurns, lifeHolds: t.exportHolds?.() },
      admissions: { runId: this.cfg.runId, state: this.logins.snapshot() },
    } : {}) });
  }

  /** Reconcile any birth/death written after the last phase checkpoint. Old runs can reconstruct their completed lives. */
  private restoreAdmissions(saved: AdmissionState | null) {
    const state = saved ?? this.logins.snapshot();
    const latest = new Map<string, LifeCore>();
    const first = new Map<string, LifeCore>();
    for (const life of this.extras.lives?.book.lives?.values() ?? []) {
      if (life.runId !== this.cfg.runId) continue;
      if (!first.has(life.agentId) || first.get(life.agentId)!.bornAt > life.bornAt) first.set(life.agentId, life);
      if (!latest.has(life.agentId) || latest.get(life.agentId)!.bornAt < life.bornAt) latest.set(life.agentId, life);
    }
    const missedFirst = [...first.keys()].some(id => !(id in state.births));
    for (const [id, life] of latest) {
      const n = life.lifeIndex ?? 1;
      const newer = n > (state.births[id] ?? 0);
      state.births[id] = Math.max(state.births[id] ?? 0, n);
      if (life.diedAt != null || life.lostAt != null) {
        if (newer || !(id in state.respawns)) state.respawns[id] = null;
      } else delete state.respawns[id];
    }
    if ((!saved || missedFirst) && first.size) {
      const rows = [...first.values()].sort((a, b) => a.bornAt - b.bornAt);
      state.eves = 0;
      state.burstLogins = 0;
      for (const life of rows) {
        if (state.eves >= this.cfg.initialEves || state.burstLogins >= this.logins.maxBurst) break;
        state.burstLogins++;
        if (life.generation === 1) state.eves++;
      }
      state.phase = state.eves >= this.cfg.initialEves || state.burstLogins >= this.logins.maxBurst ? "join" : "burst";
      const last = rows.at(-1)!;
      if (last.bornGame != null && last.ageAtBirth != null) state.lastFirst = Math.round((last.bornGame + last.ageAtBirth * GAME_S_PER_YEAR) * 1000);
    }
    this.logins.restore(state);
  }

  /** Pause (write the flag file) or resume (remove it); applied at once. Returns the new state. */
  setOwnerPause(on: boolean, reason = ""): "paused" | "running" {
    const file = pauseFlagPath(this.cfg.logDir);
    if (on) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, (reason || "paused from the API").slice(0, 300) + "\n");
    } else {
      rmSync(file, { force: true });
      this.rearmCutProbe();
    }
    this.checkOwnerPause();
    return this.ownerPause ? "paused" : "running";
  }

  /** one line in LOG_DIR/research/interventions.jsonl (shared with the distress monitor; docs/data-format.md) */
  private intervention(rec: Record<string, unknown>) {
    try {
      const f = path.join(this.cfg.logDir, "research", "interventions.jsonl");
      mkdirSync(path.dirname(f), { recursive: true });
      appendFileSync(f, JSON.stringify({ t: Date.now(), runId: this.cfg.runId, ...rec }) + "\n");
    } catch (e) {
      console.error("interventions log write failed", e);
    }
  }

  private endOutage(now: number) {
    const o = this.outage!;
    this.outage = null;
    this.resumeNote(o, now);
    if (o.kind === "serving") {
      this.log.emitEvent("system", { text: `resumed: the mixed arm's pods serve the pinned adapters again after a ${Math.round((now - o.pausedAt) / 1000)}s pause; agents logging back in`, data: { pauseKind: "serving" } });
      this.log.write("outages.jsonl", { t: now, event: "resumed", kind: "serving", since: o.since, pausedAt: o.pausedAt, resumedAt: now, flagged: o.flagged ?? false, lives: o.lives ?? 0 });
      return;
    }
    if (o.kind === "cut" || o.kind === "replies") {
      // no flags here: the pause itself lost no turns (see checkOutage)
      this.log.emitEvent("system", { text: `resumed: ${o.kind === "cut" ? "the thinking cut works" : "ordinary replies work"} again (probe ${o.probes ?? 0}) after a ${Math.round((now - o.pausedAt) / 1000)}s pause; agents logging back in`, data: { pauseKind: o.kind } });
      this.log.write("outages.jsonl", { t: now, event: "resumed", kind: o.kind, since: o.since, failingSince: o.failingSince, pausedAt: o.pausedAt, resumedAt: now, probes: o.probes ?? 0, flagged: o.flagged ?? false, lives: o.lives ?? 0 });
      return;
    }
    this.log.emitEvent("system", { text: `resumed: LLM provider recovered after ${Math.round((now - o.since) / 1000)}s; ${this.turns ? "the world runs again" : "agents logging back in"}` });
    const suspended = this.suspendedNear(o.since, now);
    this.log.write("outages.jsonl", { t: now, event: "resumed", kind: "provider", since: o.since, pausedAt: o.pausedAt, resumedAt: now, probes: o.probes ?? 0, affected: o.affected ?? 0, lives: o.lives ?? 0, frozen: !!this.turns, ...(suspended ? { hostSuspendedMs: suspended } : {}) });
  }

  /** every pause's end: one note with the totals (how long, lives flagged, probes, suspended time) */
  private resumeNote(o: OutagePause, now: number) {
    // the provider's last stretch: anyone alive until the resume is flagged before the totals are counted (without the
    // turn clock: the world ran on while nobody played); with it, every life lived through a frozen pause: recorded only
    if ((o.kind ?? "provider") === "provider" && !this.turns) this.flagLives(o.since, now, o);
    o.lives = this.notePauseLived(o.kind ?? "provider", o.pausedAt, now);
    const suspended = this.suspendedNear(o.since, now);
    this.cutAlert(`resumed after ${Math.round((now - o.pausedAt) / 60_000)} min: ${this.pauseLabel(o)}`,
      `The run resumed at ${new Date(now).toISOString()} after a pause of ${Math.round((now - o.pausedAt) / 60_000)} min (failing since ${new Date(o.failingSince ?? o.since).toISOString()}): ${o.reason}\n\nTotals: ${o.affected ?? 0} life/lives flagged outage (validForStudy false); ${o.probes ?? 0} probe(s).${suspended ? ` The host was suspended (asleep) for about ${Math.round(suspended / 60_000)} min of it.` : ""}`,
      { kind: o.kind ?? "provider", since: o.since, pausedAt: o.pausedAt, resumedAt: now, affected: o.affected ?? 0, probes: o.probes ?? 0, hostSuspendedMs: suspended });
  }

  /**
   * While paused for the cut: one decision as the agents make them: the latest real decision prompt (cutHealth.sample),
   * the run's own limit, and in the mixed arm a currently registered adapter route (LifeRouter.registeredRoute), so an
   * adapter-only failure keeps the run paused instead of flapping. Works = the thought ended (by itself or at a
   * sentence end) and the answer is a valid action. Failed probes back off (15 s doubling to 5 min); after
   * LLM_THINK_CUT_PROBE_MAX of them probing stops, the run stays paused and an alert says so (POST /api/resume re-arms).
   */
  private async probeCut() {
    const o = this.outage!;
    this.probing = true;
    let ok = false, detail = "";
    try {
      const sample = this.llm.cutHealth.sample ?? this.llm.replyHealth.sample;
      const messages = sample ?? (this.cfg.exclusiveActions ? [
        { role: "system" as const, content: systemPromptFor(this.cfg) },
        { role: "user" as const, content: `You are hungry and a berry bush is two tiles away.\n\n${decisionQuestion(true)}` },
      ] : [
        { role: "system" as const, content: "You are a person in a game. Reply with JSON only, like {\"thought\":\"...\",\"action\":{\"type\":\"wait\"}}." },
        { role: "user" as const, content: "You are hungry and a berry bush is two tiles away. Think it through, then reply with JSON only." },
      ]);
      // a live life's route; in the control arm with CONTROL_ADAPTER the adapter's name even when no life is open
      const route = this.router?.registeredRoute() ?? this.controlRoute();
      if (this.cfg.studyArm === "mixed" && !route) throw new Error("no registered adapter to probe with");
      const deadline = Date.now() + (this.cfg.llmCallDeadlineMs || 120_000);
      // TRACE_FORMAT: the probe is a trace decision (the latest real conversation, or a small one), judged as one:
      // a reply with one valid tool call
      const trace = this.cfg.traceFormat ? traceProbeRequest(this.cfg, sample) : null;
      const r = trace
        ? await this.llm.chat(trace.messages, { ...trace.opts, deadline, ...(route ? { route } : {}) })
        : await decisionCall({ chat: (m, x = {}) => this.llm.chat(m, { ...x, deadline, ...(route ? { route } : {}) }) }, messages, this.cfg, undefined, undefined, this.llm.cutHealth);
      const p = this.cfg.exclusiveActions ? parseExclusiveReply(r.text) : parseReply(r.text);
      // A saved prompt may belong to a baby. Its action menu omits thinking even in a world with thinking enabled.
      const valid = trace ? trace.valid(r) : p.ok && !("error" in (this.cfg.exclusiveActions
        ? checkExclusiveAction(p.value, this.cfg.craftMacro, messages[0]?.content.includes('{"type":"think"}'), !!this.cfg.testerGoals?.length, !!this.cfg.personNames)
        : checkActions(p.value, this.cfg.craftMacro, this.cfg.actionListMax ?? 4, false, this.cfg.actionList === false, !!this.cfg.personNames)));
      const end = r.thinkCut?.end ?? null;
      // the replies' alarm: a valid action that wasn't cut off is enough (there may be no thought at all)
      ok = valid && (o.kind === "replies" ? r.finishReason !== "length" : end === "boundary" || end === "natural");
      detail = `${route?.model ?? "base"}: ${o.kind === "replies" ? `finish ${r.finishReason}` : `thought ended ${end}`}, ${valid ? "valid action" : "no valid action"}`;
    } catch (e) {
      detail = String((e as Error)?.message ?? e).slice(0, 200);
    } finally {
      this.probing = false;
    }
    if (this.outage !== o) return;
    o.probes = (o.probes ?? 0) + 1;
    this.log.write("outages.jsonl", { t: Date.now(), event: "probe", kind: o.kind, n: o.probes, ok, detail });
    if (ok) return this.alarmHealth(o.kind === "replies" ? "replies" : "cut").recover();
    const max = this.cfg.llmThinkCutProbeMax ?? 8;
    if (o.probes >= max) {
      o.gaveUp = true;
      const what = o.kind === "replies" ? "ordinary replies" : "the thinking cut";
      this.log.write("outages.jsonl", { t: Date.now(), event: "probe-gave-up", kind: o.kind, probes: o.probes, detail });
      this.log.emitEvent("system", { text: `${what} still fail after ${o.probes} probes (${detail}); the run stays paused until POST /api/resume`, data: { pauseKind: o.kind } });
      this.cutAlert(`still paused: ${what}' probes gave up`, `${o.probes} probe decisions failed (last: ${detail}). The run stays paused. Fix the pod${o.kind === "replies" ? "" : " (or switch LLM_THINK_CUT=hard and restart)"}, then POST /api/resume to probe again.`, this.alarmHealth(o.kind === "replies" ? "replies" : "cut").status());
    } else o.nextProbeAt = Date.now() + Math.min(CUT_PROBE_MAX_GAP_MS, CUT_PROBE_FIRST_MS * 2 ** o.probes);
  }

  /** POST /api/resume during a cut pause whose probes gave up: probe again now */
  private rearmCutProbe() {
    if (this.ownerPause?.servedRefused) {
      this.ownerPause.servedRefused = undefined;
      this.ownerPause.servedSoftSince = this.ownerPause.servedNextAt = undefined;
      this.intervention({ kind: "resume-recheck", by: "owner" });
    }
    if (this.outage?.servedRefused) {
      this.outage.servedRefused = undefined;
      this.outage.servedSoftSince = this.outage.servedNextAt = undefined;
      this.log.write("outages.jsonl", { t: Date.now(), event: "served-recheck", kind: this.outage.kind ?? "provider" });
    }
    if (this.outage?.kind !== "cut" && this.outage?.kind !== "replies") return;
    this.outage.gaveUp = false;
    this.outage.probes = 0;
    this.outage.nextProbeAt = 0;
    this.log.write("outages.jsonl", { t: Date.now(), event: "probe-rearmed", kind: this.outage.kind });
  }

  /** the alarm behind a pause of this kind */
  private alarmHealth(kind: "cut" | "replies") {
    return kind === "cut" ? this.llm.cutHealth : this.llm.replyHealth;
  }

  /** the control arm's fixed adapter (CONTROL_ADAPTER), or null */
  private fixedAdapter() {
    return this.cfg.studyArm === "control" ? this.cfg.controlAdapter ?? null : null;
  }

  /** a route on the control arm's fixed adapter (for probes when no life is open), or null */
  private controlRoute(): LifeRoute | null {
    const fixed = this.fixedAdapter();
    return fixed ? { model: fixed.name, baseUrl: null, pod: null, adapter: fixed } : null;
  }

  /**
   * What must be confirmed on the pods before a paused run resumes, or null (nothing pinned): the control arm's
   * CONTROL_ADAPTER build (GET /v1/models, agent/served-adapter.ts), or the mixed arm's pinned identity (every pod's mixer
   * /health against MIXED_*, agent/mixed-identity.ts; then LifeRouter.reverify: open lives the pod no longer lists are
   * registered again before their next call).
   */
  private resumeIdentity(): { label: string; describe: string; record: Record<string, unknown>; run: () => Promise<{ problem: string | null; soft: boolean }> } | null {
    const fixed = this.fixedAdapter();
    if (fixed) {
      const bases = [...new Set([this.cfg.llmBaseUrl, ...(this.cfg.pods?.pods ?? []).map((p) => p.llm)])];
      return {
        label: "control adapter", describe: `${fixed.name} = ${fixed.source}, B ${fixed.bSha256}, scale ${fixed.scale}`, record: { controlAdapter: fixed },
        run: async () => {
          const problem = await servedIdentityProblem(bases, this.cfg.llmApiKey, fixed, this.cfg.llmModel);
          // a pod that can't be read is not ready; one that serves another build is a mismatch
          return { problem, soft: !!problem && /can't be confirmed/.test(problem) };
        },
      };
    }
    const pin = this.cfg.studyArm === "mixed" ? this.cfg.mixedIdentity ?? null : null;
    if (pin) {
      const pods = this.cfg.pods?.pods ?? [];
      return {
        label: "mixed adapters", describe: `pole set ${pin.set}, A0 ${pin.a0Sha256}, B ${JSON.stringify(pin.poles)}, scaling spec ${pin.scalingVersion} (${pin.scalingSha256})`, record: { mixedIdentity: pin },
        run: async () => {
          const c = await mixedServedCheck(pods, pin);
          if (c.hard.length) return { problem: [...c.hard, ...c.soft].join("; "), soft: false };
          if (c.soft.length) return { problem: c.soft.join("; "), soft: true };
          const r = await this.router?.reverify();
          if (r?.problems.length) return { problem: `registrations could not be checked: ${r.problems.join("; ")}`, soft: true };
          return { problem: null, soft: false };
        },
      };
    }
    return null;
  }

  /**
   * The pause's cause is gone: resume, but in the control arm with CONTROL_ADAPTER, or the mixed arm with a pinned
   * identity, only once every pod is seen to serve the run's pinned build again (resumeIdentity). A pod restarted with
   * another build, or one whose build can't be read, keeps the run paused with an alert; POST /api/resume checks again.
   */
  private resumeIfServed(now: number) {
    const o = this.outage!;
    const check = this.resumeIdentity();
    if (!check || o.servedOk) return this.endOutage(now);
    if (o.servedRefused || this.probing || (o.servedNextAt && now < o.servedNextAt)) return;
    this.probing = true;
    void check.run()
      .then(({ problem, soft }) => {
        if (this.outage !== o) return;
        if (!problem) {
          o.servedOk = true;
          this.log.write("outages.jsonl", { t: Date.now(), event: "served-ok", kind: o.kind ?? "provider", ...check.record });
          return;
        }
        // only a mismatch refuses at once; pods not ready yet are looked at again every MIXED_RECHECK_MS, up to
        // MIXED_RESUME_WAIT_S (then refused with an alert)
        const t = Date.now();
        if (soft && t - (o.servedSoftSince ??= t) < this.resumeWaitMs()) {
          o.servedNextAt = t + (this.cfg.mixedRecheckMs ?? MIXED_RECHECK_MS);
          this.log.write("outages.jsonl", { t, event: "served-wait", kind: o.kind ?? "provider", detail: problem, since: o.servedSoftSince });
          return;
        }
        if (soft) problem = `${problem} (still not ready after ${Math.round((t - o.servedSoftSince!) / 1000)} s)`;
        o.servedRefused = problem;
        this.log.write("outages.jsonl", { t: Date.now(), event: "served-refused", kind: o.kind ?? "provider", ...check.record, detail: problem });
        this.log.emitEvent("system", { text: `not resuming: the pods don't serve the run's ${check.label} (${problem}); the run stays paused until POST /api/resume`, data: { pauseKind: o.kind ?? "provider", servedRefused: true } });
        this.cutAlert(`still paused: the served ${check.label === "control adapter" ? "control adapter differs" : `${check.label} differ`} from the run's`, `The pause's cause is gone, but ${problem}. The run was started with ${check.describe}; it stays paused. Restore that build on the pods, then POST /api/resume.`, { ...check.record, detail: problem });
      })
      .catch((e) => {
        if (this.outage === o) o.servedRefused = `identity check failed: ${(e as Error)?.message ?? e}`;
      })
      .finally(() => (this.probing = false));
  }

  /** the cut's alerts, written like the distress monitor's (an .eml in LOG_DIR/research/monitor-outbox) */
  /** how long a resume waits for pods that are only not ready (MIXED_RESUME_WAIT_S) */
  private resumeWaitMs(): number {
    return this.cfg.mixedResumeWaitMs ?? 600_000;
  }

  /** the serving watch's state (mixed arm with a pin): when to poll next, the current streak of failed polls, past pauses */
  private servingWatch: { nextAt: number; badSince: number | null; polling: boolean; fails: number; real: boolean; wrong: boolean; pauses: number[] } =
    { nextAt: 0, badSince: null, polling: false, fails: 0, real: false, wrong: false, pauses: [] };

  /** the grace before a pause on soft problems: MIXED_HEALTH_GRACE_S, doubled for each serving pause in the last 2 hours, up to MIXED_HEALTH_GRACE_MAX_S */
  servingGraceMs(now = Date.now()): number {
    const w = this.servingWatch;
    w.pauses = w.pauses.filter((t) => now - t < 2 * 3600_000);
    const base = this.cfg.mixedHealthGraceMs ?? 120_000;
    return Math.min(this.cfg.mixedHealthGraceMaxMs ?? 1_800_000, base * 2 ** w.pauses.length);
  }

  /**
   * During the run (mixed arm with a pinned identity): every MIXED_HEALTH_POLL_S each pod's mixer /health is checked
   * against the pin (canary, worker status and switches, hashes, spec, base adapters, the isolation audit). A mismatch
   * pauses the world at once. Soft problems pause it only after MIXED_HEALTH_FAILS consecutive failed polls (re-polled
   * every MIXED_RECHECK_S while failing), at least one of them a real not-ok from /health rather than only /health
   * unreachable, and after the grace (servingGraceMs: doubled after each recent serving pause, so a slow but healthy pod
   * can't make the world flap). Lives are flagged invalid only when the problem shows they could have played wrongly
   * (a pin mismatch, a failing canary or worker), not for vLLM down or /health unreachable. Outage style, kind "serving",
   * with an alert; it resumes through the same identity check as every pause.
   */
  checkServing(now = Date.now()) {
    const pin = this.cfg.studyArm === "mixed" ? this.cfg.mixedIdentity ?? null : null;
    const w = this.servingWatch;
    if (!pin || this.halted || !this.started || w.polling || now < w.nextAt) return;
    const reset = () => Object.assign(w, { badSince: null, fails: 0, real: false, wrong: false });
    if (this.outage || this.ownerPause) return void reset();
    w.polling = true;
    w.nextAt = now + (this.cfg.mixedHealthPollMs ?? 60_000);
    void mixedServedCheck(this.cfg.pods?.pods ?? [], pin)
      .then((c) => {
        const t = Date.now();
        if (!c.hard.length && !c.soft.length) return void reset();
        if (c.hard.length) return this.pauseServing([...c.hard, ...c.soft].join("; "), w.badSince ?? t, true);
        w.badSince ??= t;
        w.fails++;
        const real = c.soft.filter((x) => !c.unreachable.includes(x));
        w.real ||= real.length > 0;
        w.wrong ||= real.some((x) => /canary|worker/i.test(x));
        const grace = this.servingGraceMs(t), need = this.cfg.mixedHealthFails ?? 3;
        this.log.write("outages.jsonl", { t, event: "serving-not-ok", detail: c.soft.join("; "), since: w.badSince, fails: w.fails, unreachableOnly: !real.length, graceMs: grace });
        if (w.fails >= need && w.real && t - w.badSince >= grace) {
          const backoff = w.pauses.length ? ` (grace ${Math.round(grace / 1000)} s, doubled after ${w.pauses.length} serving pause(s) in the last 2 hours)` : "";
          this.pauseServing(`${c.soft.join("; ")} (${w.fails} failed checks over ${Math.round((t - w.badSince) / 1000)} s${backoff})`, w.badSince, w.wrong);
        } else w.nextAt = Math.min(w.nextAt, t + (this.cfg.mixedRecheckMs ?? MIXED_RECHECK_MS));
      })
      .catch((e) => console.error("serving check failed", e))
      .finally(() => (w.polling = false));
  }

  /**
   * Pause the world because the mixed arm's pods don't serve the pinned build (the serving watch, or a registration that
   * found a pod-level mismatch). playedSince: lives alive from then to the pause may have played on base or on other
   * files, so they are flagged invalid (a registration-time mismatch flags nobody: no life played on that pod's answer).
   */
  pauseServing(reason: string, since: number, flag: boolean) {
    if (this.halted || !this.started || this.outage?.kind === "serving") return;
    const now = Date.now();
    if (this.outage) return; // another pause is on; its resume checks the pods too
    const text = `paused: the mixed arm's pods don't serve the pinned adapters (${reason}); ${this.pauseHow()} until they do`;
    this.outage = { since, pausedAt: now, reason: text, kind: "serving", flagged: flag };
    this.endHold(now);
    this.log.emitEvent("system", { text, data: { pauseKind: "serving", adapterError: true } });
    console.error(`run ${text}`);
    this.pauseAgents();
    if (flag) this.flagLives(since, now);
    this.log.write("outages.jsonl", { t: now, event: "paused", kind: "serving", since, pausedAt: now, flagged: flag, reason });
    Object.assign(this.servingWatch, { badSince: null, fails: 0, real: false, wrong: false });
    this.servingWatch.pauses.push(now);
    this.cutAlert("paused: the mixed arm's pods don't serve the pinned adapters", `${reason}\n\nThe run is paused (lives alive since ${new Date(since).toISOString()} ${flag ? "were" : "were not"} flagged invalid: ${flag ? "the problem shows they could have played without their adapters" : "nothing shows they played wrongly"}). The next soft pause waits ${Math.round(this.servingGraceMs(now) / 1000)} s of failed checks (the grace doubles after each serving pause, up to MIXED_HEALTH_GRACE_MAX_S). It resumes once every pod reports the pinned identity again (re-checked every ${Math.round((this.cfg.mixedRecheckMs ?? MIXED_RECHECK_MS) / 1000)} s while the pods are only not ready); a mismatch needs the pods fixed and POST /api/resume.`, { mixedIdentity: this.cfg.mixedIdentity, reason });
  }

  /**
   * The run's own alerts (cut, replies, serving, identity refusals): sent like the distress monitor's, through the owner's
   * mail chain (MONITOR_EMAIL: an .eml in LOG_DIR/research/monitor-outbox always, plus smtp / github when configured),
   * and recorded in interventions.jsonl as kind "alert" (flag "run").
   */
  private cutAlert(subject: string, text: string, status: unknown) {
    if (this.extras.alert) return this.extras.alert(subject, text, status);
    void runAlert(this.cfg.logDir, this.cfg.runId, subject, text, status);
  }

  /**
   * Lost turns in ordinary replies (every 5 s, from checkLimits; EXCLUSIVE_ACTIONS=1 only): replies that were unreadable
   * or read but without a valid action (agent/replyquality.ts), at LLM_REPLY_ALARM_FAIL_SHARE or more of at least
   * LLM_REPLY_ALARM_MIN_CALLS replies in LLM_REPLY_ALARM_WINDOW_S, with at least one invalid action among them. An alert
   * (repeated at most every PAUSE_REMIND_MS) and outages.jsonl "replies-lost"; nothing pauses (the replies' alarm, which
   * counts only unreadable and cut-off replies, does that), and no reply is judged differently.
   */
  checkReplyQuality(now = Date.now()) {
    if (!this.cfg.exclusiveActions || !this.started || this.halted || this.outage) return;
    const q = this.llm.replyQuality;
    if (!q) return;
    const w = q.window();
    const minCalls = this.cfg.llmReplyAlarmMinCalls ?? 30;
    const share = this.cfg.llmReplyAlarmFailShare ?? 0.2;
    if (w.replies < minCalls || w.invalid === 0 || w.lostShare < share) return;
    if (this.replyQualityAlertAt != null && now - this.replyQualityAlertAt < PAUSE_REMIND_MS) return;
    this.replyQualityAlertAt = now;
    const top = Object.entries(q.byAgent).map(([id, c]) => ({ id, ...c })).filter((c) => c.invalid + c.unreadable > 0)
      .sort((a, b) => b.invalid + b.unreadable - (a.invalid + a.unreadable)).slice(0, 5);
    const text = `ordinary replies are losing turns: ${w.invalid} without a valid action and ${w.unreadable} unreadable of ${w.replies} in the last ${Math.round(q.windowMs / 60_000)} min (${Math.round(w.lostShare * 100)}%); most: ${top.map((c) => `${c.id} ${c.invalid} invalid, ${c.unreadable} unreadable of ${c.replies}`).join("; ")}`;
    this.log.emitEvent("system", { text, data: { repliesLost: w } });
    this.log.write("outages.jsonl", { t: now, event: "replies-lost", replies: w.replies, invalid: w.invalid, unreadable: w.unreadable, share: Math.round(w.lostShare * 1000) / 1000, top });
    this.cutAlert(`ordinary replies losing turns (${Math.round(w.lostShare * 100)}%)`, `${text}. The run goes on (the replies' alarm pauses only for unreadable or cut-off replies). At most one such alert every ${Math.round(PAUSE_REMIND_MS / 60_000)} min.`, q.status());
  }



  /** one minimal call to see whether the provider is back (the outcome updates the shared health); recorded in outages.jsonl */
  private async probe() {
    this.probing = true;
    const o = this.outage;
    let ok = false, detail = "";
    const t0 = performance.now();
    try {
      const route = this.controlRoute();
      const r = await this.llm.chat([{ role: "user", content: "Reply with OK." }], { maxTokens: 16, json: false, ...(route ? { route } : {}) });
      ok = true;
      detail = `${r.model}: ${r.latencyMs} ms`;
    } catch (e) {
      // still down; health keeps backing off
      detail = describeLlmError(e);
    } finally {
      this.probing = false;
    }
    if (o && this.outage === o) {
      o.probes = (o.probes ?? 0) + 1;
      const h = this.llm.health.status();
      this.log.write("outages.jsonl", { t: Date.now(), event: "probe", kind: "provider", n: o.probes, ok, detail, ms: Math.round(performance.now() - t0), ...(ok ? {} : { nextAt: h.retryAt }) });
    }
  }

  // Speech: the speaker's own echo and other agents' PS messages arrive within
  // a frame or two of each other. Collect hearers for 1.5s, then emit one
  // "say" event with heardBy.
  spoke(speaker: Agent, text: string, x: number, y: number) {
    const id = speaker.world?.selfId;
    if (id == null) return;
    const now = this.speechTimeMs();
    const said = (this.recentSpoken.get(id) ?? []).filter((s) => now - s.t < SPOKEN_KEEP_MS);
    said.push({ t: now, text });
    this.recentSpoken.set(id, said.slice(-10));
    const e = this.pending(id, text);
    e.speaker = speaker;
    e.x = x;
    e.y = y;
  }

  /**
   * Did the server scramble this line (family languages)? Only with
   * LANGUAGES_MIN_PLAYERS or more players on (all of them are our agents);
   * then the words differ from the speaker's own echo. null = we don't know
   * what the speaker said (not one of ours, or too long ago).
   */
  speechScrambled(speakerId: number, text: string): boolean | null {
    const alive = this.agents.filter((a) => a.status === "alive").length;
    if (alive < LANGUAGES_MIN_PLAYERS) return false;
    const now = this.speechTimeMs();
    const said = (this.recentSpoken.get(speakerId) ?? []).filter((s) => now - s.t < SPOKEN_KEEP_MS);
    if (!said.length) return null;
    return !said.some((s) => s.text === text);
  }

  /** Keep the speaker's echo for comparison with what a listener heard while the world advances. */
  private speechTimeMs() {
    return this.turns ? (this.turns.gameTimeNow() ?? 0) * 1000 : Date.now();
  }

  heard(hearer: Agent, speakerPlayerId: number, text: string) {
    this.pending(speakerPlayerId, text).hearers.add(hearer.id);
  }

  private pending(speakerPlayerId: number, text: string): PendingSay {
    const key = `${speakerPlayerId}|${text}`;
    let e = this.pendingSays.get(key);
    if (!e) {
      e = {
        speaker: null, text, x: 0, y: 0, hearers: new Set(),
        timer: setTimeout(() => {
          this.pendingSays.delete(key);
          // only lines spoken by our agents become events (no humans on this server)
          if (e!.speaker) e!.speaker.emit("say", text, { playerId: speakerPlayerId, x: e!.x, y: e!.y, heardBy: [...e!.hearers] });
        }, 1500),
      };
      this.pendingSays.set(key, e);
    }
    return e;
  }

  /** Ends the run: disconnects every agent and stops all LLM calls. */
  halt(reason: string) {
    if (this.halted) return;
    this.halted = true;
    this.haltReason = reason;
    this.outage = null;
    if (this.limitTimer) clearInterval(this.limitTimer);
    this.stop();
    this.log.emitEvent("system", { text: `run halted: ${reason}` });
    console.log(`run halted: ${reason}`);
    this.extras.onHalt?.(reason);
  }

  private mergeMaps() {
    for (const a of this.agents) {
      const w = a.world;
      if (!w) continue;
      for (const [k, c] of w.cells) {
        const m = this.merged.get(k);
        if (!m || m.t < c.t) this.merged.set(k, { biome: c.biome >= 0 ? c.biome : m?.biome ?? -1, floor: c.floor, obj: c.obj.id, t: c.t });
        // the biome never changes: take it from any view that knows it, even an older one (a newer
        // object-only update from another agent used to leave the cell "unexplored" for good)
        else if (m.biome < 0 && c.biome >= 0) m.biome = c.biome;
      }
    }
    // an always-on run explores forever: keep the most recently seen cells only
    if (this.merged.size > MAP_MAX_CELLS * 1.1) {
      const keep = [...this.merged].sort((a, b) => b[1].t - a[1].t).slice(0, MAP_MAX_CELLS);
      this.merged = new Map(keep);
    }
  }

  /**
   * Union of what our agents have seen near our living characters (or, while
   * nobody is alive, near where they were last). Cached briefly: every viewer
   * polls this, and merging walks every agent's cells.
   */
  /** the whole explored world, coarse (see MinimapResponse); at most ~MINIMAP_MAX_BLOCKS samples, cached */
  minimap(now = Date.now()): MinimapResponse {
    if (this.minimapCache && now - this.minimapCache.at < MINIMAP_CACHE_MS) return this.minimapCache.body;
    this.mergeMaps();
    // everything ever seen in this world, never evicted (the merged map keeps only recent cells and
    // starts over when the agents service restarts): biomes at 2-tile resolution, saved per run
    this.loadExplored();
    for (const [k, c] of this.merged) {
      if (!(c.biome >= 0)) continue;
      const [x, y] = k.split(",").map(Number);
      const key = `${Math.floor(x / 2) * 2},${Math.floor(y / 2) * 2}`;
      if (!this.explored.has(key)) {
        this.explored.set(key, { biome: c.biome });
        this.exploredDirty = true;
      }
    }
    if (this.exploredDirty && now - this.exploredSavedAt > EXPLORED_SAVE_MS) this.saveExplored(now);
    const body: MinimapResponse = { ...coarseMap(this.explored, MINIMAP_MAX_BLOCKS), runId: this.cfg.runId };
    if (body.block < 2) body.block = 2;
    this.minimapCache = { at: now, body };
    return body;
  }
  /** fresh graves and whose body each is, shared by our agents in this world and saved per run (world.ts GraveBook) */
  private gravesBook: GraveBook | null = null;
  get graves(): GraveBook {
    return (this.gravesBook ??= new GraveBook(path.join(this.cfg.logDir, "research", `graves-${this.cfg.runId}.json`)));
  }
  private explored = new Map<string, { biome: number }>();
  private exploredLoaded = false;
  private exploredDirty = false;
  private exploredSavedAt = 0;
  private get exploredFile() {
    return path.join(this.cfg.logDir, "research", `explored-${this.cfg.runId}.json`);
  }
  private loadExplored() {
    if (this.exploredLoaded) return;
    this.exploredLoaded = true;
    try {
      const arr = JSON.parse(readFileSync(this.exploredFile, "utf8")) as [string, number][];
      for (const [k, b] of arr) if (typeof k === "string" && Number.isFinite(b)) this.explored.set(k, { biome: b });
    } catch {
      // first time for this run (or unreadable): start empty
    }
  }
  private saveExplored(now: number) {
    try {
      mkdirSync(path.dirname(this.exploredFile), { recursive: true });
      const tmp = `${this.exploredFile}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.explored].map(([k, v]) => [k, v.biome])));
      renameSync(tmp, this.exploredFile);
      this.exploredDirty = false;
      this.exploredSavedAt = now;
    } catch (e) {
      console.error("explored map save failed", e);
    }
  }
  private minimapCache: { at: number; body: MinimapResponse } | null = null;

  map(radius = 60, now = Date.now()): MapResponse {
    if (this.mapCache && this.mapCache.radius === radius && now - this.mapCache.at < MAP_CACHE_MS) return this.mapCache.body;
    this.mergeMaps();
    let centers: { x: number; y: number }[] = this.agents
      .filter((a) => a.status === "alive")
      .map((a) => a.world?.self)
      .filter((s): s is NonNullable<typeof s> => !!s)
      .map((s) => ({ x: s.x, y: s.y }));
    if (centers.length) this.lastCenters = centers;
    else centers = this.lastCenters;
    const cells: MapCellTuple[] = [];
    const names: Record<number, string> = {};
    for (const [k, c] of this.merged) {
      const [x, y] = k.split(",").map(Number);
      if (centers.length && !centers.some((s) => Math.abs(s.x - x) <= radius && Math.abs(s.y - y) <= radius)) continue;
      cells.push([x, y, c.biome, c.floor, c.obj]);
      if (c.obj && !names[c.obj]) names[c.obj] = this.gd.name(c.obj);
      if (c.floor && !names[c.floor]) names[c.floor] = this.gd.name(c.floor);
    }
    const body: MapResponse = { cells, names, runId: this.cfg.runId };
    this.mapCache = { at: now, radius, body };
    return body;
  }

  /** GET /api/leadership: who follows whom among the living, merged across the living agents' views (leadership.ts) */
  leadership(now = Date.now()): LeadershipResponse {
    const views = this.agents.flatMap((a) => (a.status === "alive" && a.world ? [a.world] : []));
    const body = buildLeadership(this.cfg.runId, views, this.extras.lives, now);
    if (!this.cfg.personalities?.length) return body;
    const personalityOf = this.personalityCache();
    const lineageOf = (pid: number) => this.extras.lives?.playerFields(pid).lineageId ?? null;
    return { ...body, people: body.people.map((p) => ({ ...p, personality: personalityOf(lineageOf(p.id)) })) };
  }

  /**
   * Every player some living agent sees, merged across their views: per player id, the
   * freshest sighting (highest lastSeen) and the world that saw it. /api/state and positions.jsonl.
   */
  private mergedPlayers(): Map<number, { p: Player; w: World }> {
    const out = new Map<number, { p: Player; w: World }>();
    for (const a of this.agents) {
      const w = a.world;
      if (!w || a.status !== "alive") continue;
      for (const p of w.players.values()) {
        const prev = out.get(p.id);
        if (prev && prev.p.lastSeen >= p.lastSeen) continue;
        out.set(p.id, { p, w });
      }
    }
    return out;
  }

  /**
   * One compact line in positions.jsonl (docs/data-format.md): after each turn's act window, or
   * every POSITIONS_INTERVAL_MS without the turn clock.
   * {t, turn, gameTime, players: [[id, x, y, age, heldId, moving 0|1], ...]}
   */
  logPositions(turn: number | null, gameTime: number | null) {
    try {
      const players: [number, number, number, number, number, 0 | 1][] = [];
      for (const { p, w } of this.mergedPlayers().values()) {
        const [x, y] = w.posOf(p);
        players.push([p.id, x, y, Math.round(w.currentAge(p) * 10) / 10, p.held.id, w.isWalking(p) ? 1 : 0]);
      }
      if (!players.length) return;
      players.sort((a, b) => a[0] - b[0]);
      // with the turn clock: what each of our characters did this round (deciding, walking, waiting, thinking, ...)
      const states = this.turns
        ? Object.fromEntries(this.agents.flatMap((a) => {
            const st = a.roundState();
            const id = a.world?.selfId;
            return st && id != null ? [[String(id), st]] : [];
          }))
        : null;
      // returning thinkers' calls waited for before this turn's decide phase (wall ms; thinking turns)
      const returnWaitMs = this.turns?.returnWaitMs ?? 0;
      // the run's wall time held so far (the world waiting with no act window), so the analysis can compare arms per game time
      const held = this.turns ? { heldMs: Math.round(this.turns.heldMs) } : {};
      this.log.write("positions.jsonl", { t: Date.now(), turn, gameTime, players, ...(states ? { states } : {}), ...(returnWaitMs > 0 ? { returnWaitMs } : {}), ...held });
    } catch (e) {
      console.error("positions log failed", e);
    }
  }

  /**
   * The prompted personality (PERSONALITIES) of a family of this run, by lineage id: each Eve's
   * descriptor in founding order, inherited by her descendants. Null when the feature is off or
   * the family isn't one of this run's.
   */
  personalityOfLineage(lineageId: string | null): string | null {
    if (!this.cfg.personalities?.length || !lineageId) return null;
    return taskFor(this.cfg.personalities, this.extras.lives?.founderIndexOfLineage?.(this.cfg.runId, lineageId) ?? null);
  }

  /** personalityOfLineage, memoized for one response (founderIndex walks every life) */
  private personalityCache(): (lineageId: string | null) => string | null {
    const memo = new Map<string, string | null>();
    return (id) => {
      if (!id || !this.cfg.personalities?.length) return null;
      if (!memo.has(id)) memo.set(id, this.personalityOfLineage(id));
      return memo.get(id)!;
    };
  }

  state(): StateResponse {
    const personalityOf = this.personalityCache();
    const agentsByPlayer = new Map<number, string>();
    for (const a of this.agents) if (a.status === "alive" && a.world?.selfId != null) agentsByPlayer.set(a.world.selfId, a.id);

    const players = new Map<number, PlayerView>();
    for (const { p, w } of this.mergedPlayers().values()) {
      let held: string | null = null;
      if (p.held.id < 0) held = `baby #${-p.held.id}`;
      else if (p.held.id > 0) held = this.gd.describeStack(p.held);
      // a wound or sickness is held like an item (it takes the hands)
      const c = p.held.id > 0 ? this.gd.condition(p.held.id) : null;
      const condition = c && c.kind !== "mark" ? { kind: c.kind, name: this.gd.name(p.held.id) } : null;
      const pf = this.extras.lives?.playerFields(p.id) ?? { lifeId: null, lineageId: null, flower: null };
      players.set(p.id, {
        id: p.id, x: w.posOf(p)[0], y: w.posOf(p)[1], age: Math.round(w.currentAge(p) * 10) / 10, female: p.female,
        name: p.name ?? w.names.get(p.id) ?? null, held, agentId: agentsByPlayer.get(p.id) ?? null, dying: p.dying, dyingSick: !!p.dyingSick, condition,
        moving: w.isWalking(p), displayId: p.displayId,
        ...pf,
        personality: personalityOf(pf.lineageId),
      });
    }
    // homesick is known only to the character's own agent (the server's private +HOMESICK+ / +HOME+ cues)
    for (const a of this.agents) {
      const self = a.status === "alive" && a.world?.selfId != null ? players.get(a.world.selfId) : undefined;
      if (self && a.world?.homesick) self.homesick = true;
    }
    const lives = this.extras.lives;
    const views = this.agents.map((a) => {
      const v = a.view();
      const f = lives?.agentFields(this.cfg.runId, v.agentId, v.playerId) ?? { lifeId: null, lineageId: null, traits: null, flower: null };
      return { ...v, ...f, personality: personalityOf(f.lineageId) };
    });
    const alive = views.filter((v) => v.status === "alive");
    const dailyPause = this.halted ? null : this.llm.pausedReason;
    const outage = this.halted ? null : this.outage;
    const owner = this.halted ? null : this.ownerPause;
    const heldPause = this.halted ? null : this.heldPauseReason;
    const pauseReason = owner ? `paused by the owner: ${owner.reason}` : outage?.reason ?? dailyPause ?? heldPause;
    const pauseKind = !this.started ? null : owner ? "owner" : outage ? "llm-outage" : dailyPause ? "daily-cap" : heldPause ? "held" : null;
    return {
      run: {
        id: this.cfg.runId, label: this.cfg.runLabel ?? "", startedAt: this.startedAt, model: this.cfg.llmModelName, memoryMode: this.cfg.memoryMode,
        recipeHints: this.cfg.recipeHints, targetPopulation: this.cfg.agentCount,
        status: this.halted ? "halted" : !this.started ? "idle" : pauseReason ? "paused" : "running", haltReason: this.haltReason,
        limits: { maxGeneration: this.cfg.maxGeneration, maxLives: this.cfg.maxLives, maxRuntimeMin: this.cfg.maxRuntimeMin, maxCostUsd: this.cfg.maxCostUsd },
        continuous: this.cfg.continuous,
        pauseKind,
        pauseReason: this.started ? pauseReason : null,
        resumesAt: !this.started || !pauseKind || pauseKind === "owner" || pauseKind === "held" ? null : pauseKind === "llm-outage" ? this.llm.health.status().retryAt : this.extras.spend?.resumesAt() ?? null,
        dailySpend: { last24hUsd: Math.round((this.extras.spend?.last24hUsd() ?? 0) * 10000) / 10000, capUsd: this.cfg.dailyCostUsd },
        llmStatus: this.llm.health.status(),
        timeScale: this.cfg.timeScale ?? 1,
        ...(this.turns ? { turn: this.turns.info() } : {}),
        personalities: this.cfg.personalities?.length ? [...this.cfg.personalities] : null,
      },
      traitDims: this.cfg.traitDims,
      traitSource: this.cfg.traitSource,
      ...(this.router && this.cfg.studyArm ? { study: { ...this.router.summary(), genomeProblems: this.genomeProblems } } : {}),
      now: Date.now(),
      agents: views,
      players: [...players.values()],
      stats: {
        alive: alive.length,
        totalBirths: this.births,
        totalDeaths: this.deaths,
        maxGeneration: Math.max(0, ...alive.map((v) => v.generation ?? 0)),
        families: new Set(alive.map((v) => v.eveId).filter((x) => x != null)).size,
        llmCalls: this.llm.calls,
        llmCostUsd: Math.round(this.llm.totalCost * 10000) / 10000,
        llmDeadlineAborts: this.llm.deadlineAborts,
        llmAttemptTimeouts: this.llm.attemptTimeouts,
        llmStreamStalls: this.llm.streamStalls,
        llmStreamEndedEarly: this.llm.streamEndedEarly,
        thinkCut: this.cfg.llmThinkCut !== "hard" ? this.llm.cutHealth.status() : null,
        replies: { ...this.llm.replyHealth.status(), ...this.llm.replyQuality.status() },
        summaries: this.llm.summaryHealth.status(),
        ...(this.cfg.babyCryWhenNursed === false ? { cryHeld: this.cryHeld } : {}),
        ...(this.thinkGate ? { thinkTurns: { ...this.thinkGate.counts(), calls: this.llm.isolatedCalls, callFailures: this.llm.isolatedFailures } } : {}),
        // the off-site backup (BACKUP=hf): the uploader's own status file (backup/backup.ts), null before its first cycle
        ...(this.cfg.backup?.mode === "hf" ? { backup: readBackupStatus(this.cfg.logDir) } : {}),
      },
    };
  }
}

/**
 * The agents' thinking-turn hooks (agent/thinkturn.ts): the world's gate and who is thinking now (others see a thinker
 * "standing still, deep in thought", observe.ts THINKING_MARK). {} with THINK_TURN=0 or without the turn clock, so the
 * agents run exactly as without the feature.
 */
export function thinkHooks(c: Pick<Config, "thinkTurn" | "thinkMaxConcurrent">, turnClock: boolean, agents: () => readonly Agent[]): { thinkGate?: ThinkGate; thinkingNow?: (pid: number) => boolean } {
  if (!c.thinkTurn || !turnClock) return {};
  return {
    thinkGate: new ThinkGate(c.thinkMaxConcurrent),
    thinkingNow: (pid: number) => agents().some((x) => x.thinkingNow && x.world?.selfId === pid),
  };
}

/**
 * The turn clock's hold (TurnClockOptions.holdWhen): the model is failing and agents asked it this turn, but nobody got a
 * reply: the world waits instead of running on unplayed. A turn where nobody was asked (everyone thinking, walking or
 * waiting) is never held: those agents need act windows to come back, and a returning thinker's decision is the call
 * that can show the provider works again.
 */
export function holdRule(healthOk: () => boolean): (plans: unknown[], deciding: number) => boolean {
  return (plans, deciding) => deciding > 0 && !healthOk() && !plans.some((p) => (p as { kind?: string } | null)?.kind === "reply");
}

/** research/turn-state.json: the turn coordinator's last phase (written at each change; "stopped" by a graceful stop) */
export function turnStatePath(logDir: string): string {
  return path.join(logDir, "research", "turn-state.json");
}

/** the run's held-time counters (TurnCoordinator.seedCounters): wall ms held in all and per cause, missed turns */
export interface TurnCounters {
  totalActs?: number;
  heldMs?: number;
  heldMsBy?: Record<string, number>;
  missedTurns?: number;
  /** each life's hold allowance by "<agent id>|<character key>": its long hold spent, its held time, its timeouts its own */
  lifeHolds?: Record<string, { used: boolean; totalMs: number; slow?: boolean }>;
}

type SavedTurnState = { phase: string; n: number; t: number; counters?: TurnCounters; admissions?: { runId: string; state: AdmissionState } };

export function writeTurnState(logDir: string, st: SavedTurnState) {
  if (!logDir) return;
  try {
    const f = turnStatePath(logDir);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(`${f}.tmp`, JSON.stringify(st));
    renameSync(`${f}.tmp`, f);
  } catch {
    // best effort
  }
}

export function readTurnState(logDir: string): SavedTurnState | null {
  try {
    return JSON.parse(readFileSync(turnStatePath(logDir), "utf8"));
  } catch {
    return null;
  }
}

/** the receiver's notice of a give: "LIRA put a Stone down next to you at (3, 4)"; a baby already described (PERSON_NAMES:
 * "the baby girl with the red rose") takes no second article */
export function givenNotice(who: string, item: string, at: [number, number]): string {
  const thing = /^(a|an|the) /.test(item) ? item : `${/^[AEIOU]/i.test(item) ? "an" : "a"} ${item}`;
  return `${who} put ${thing} down next to you at (${at[0]}, ${at[1]})`;
}
