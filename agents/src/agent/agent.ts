// One agent slot. Each "life" = one TCP connection = one character from
// birth to death. The slot then logs in again and is born as someone new.

import { Connection } from "../protocol/connection.ts";
import { parseMessage } from "../protocol/messages.ts";
import { World, GraveBook, EMOTE_WORDS, homesickNotice, type Heard, type Player, type SeenEvent, type TriedNothing } from "../game/world.ts";
import { Body } from "../game/body.ts";
import type { GameData } from "../game/gameData.ts";
import { OBS_LEGACY, PEOPLE_RADIUS, type Config } from "../config.ts";
import { nurses, trackBabyCare } from "./babycare.ts";
import type { EventLog } from "../events.ts";
import type { AgentView } from "../api-types.ts";
import { contextLengthError, describeLlmError, lifeCauseError, requestOnlyError, Llm, LlmDeadlineError, LlmStreamError, llmLogFields, type ChatMessage, type ChatOptions, type LlmResult } from "./llm.ts";
import { ThinkCooldown, thinkCooldownPath, readThinkReply, thoughtExcerpt, THINK_PARTIAL_MIN_TOKENS, THINK_POINTER_CHARS, type ThinkGate, type ThinkOutcome } from "./thinkturn.ts";
import { isLostModelError, type LifeRoute, type LifeRouteHandle } from "./router.ts";
import { YearMemory, blocksShown, summaryMaxTokens, yearLinesPath, YEAR_LINE_REPLY_TOKENS, type YearLine } from "./memory.ts";
import { KEPT_MAX, KeptMemory, keptMemoryPath } from "./kept.ts";
import { compactContext, compactObservation } from "./compact.ts";
import { buildObservation, direction, peopleShown, locationSpeaker, seenText, thingName, THOUGHTS_KEPT, THOUGHTS_SHOWN } from "./observe.ts";
import { exileChanges, exileSnapshot, phraseKind, type PhraseKind, type PhraseRecord } from "./phrases.ts";
import { Acquaintances, PeopleView, knownByName, knownNamesPath, rememberedName, resolvePerson } from "./people.ts";
import { nudgeAssignment, NudgeSchedule, NUDGE_MIN_AGE, type NudgeAssignment } from "./thinknudge.ts";
import { stageLine, stepsCrossed } from "./lifestages.ts";
import { NUDGED_REPLY_FORMAT, REPEAT_TEXT } from "./thinknudge.ts";
import { isHungryBabyCry } from "./salience.ts";

/** BABY_CRY_WHEN_NURSED=0: the baby's history line for a cry it didn't utter (say "F" -> this) */
export const BABY_CRY_HELD_RESULT = "not said: you were being nursed";
import { nearDuplicate } from "./kept.ts";
import { trimObservation } from "./trims.ts";
import { decisionQuestion, foodBonusOf, REMEMBER_TEXT, systemPromptFor, thinkPromptOptions, thinkSuffix, THINK_TEXT } from "./prompt.ts";
import { firstNameKey, mergeSurnames, namingMissNote, namingSayAfterStep, reviewSpeech, surnameOf, type NamingContext } from "./naming.ts";
import { parseReply, parseExclusiveReply, parseRemember, parseForget, checkActions, checkExclusiveAction, sanitizeAction, ONE_ACTION_TEXT, type Action } from "./reply.ts";
import { parseIssue } from "./tester.ts";
import { cutDecision, type CutHealth } from "./thinkcut.ts";
import { stepFailed, stepLabel, seenSnapshot, staleness, type Seen } from "./steps.ts";
import { dangerKeysNear, snapshot, bodyEvents, speechEvent, deathEvent, birthEvent, dangerEvents, posseEvent, fightNoticeEvent, othersWoundEvents, type DangerAlerts, type Salient, type BodySnapshot } from "./salience.ts";
import { turnClock, realMs, turnsAgo } from "./turns.ts";
import { CraftPlanner, craftBudgetMs, runCraft } from "../game/craft.ts";
import { search, searchSection, searchSummary, type SearchResult } from "../game/search.ts";
import { cleanText } from "../safety.ts";
import type { TurnAgent, TurnLink, TurnStatus } from "../turnclock.ts";
import { sameBirth } from "../lives.ts";
import { TRACE_CALL_REMINDER, TRACE_NO_THOUGHT, TRACE_NOT_NAMED, THINK_AFTER_THINK, saidAgain, sayKey, thoughtJustNow, fitWindow, requestChars, TokenGauge, callText, commitTurn, cutWindow, emptyTrace, parseTraceReply, readTrace, traceAction, traceMessages, traceNativeMessages, traceNativeRequest, traceRequest, traceTools, TRACE_SYSTEM, TRACE_SYSTEM_THOUGHT_ARG, yearsText, type ToolDef, type TraceCall, type TraceSaved } from "./trace.ts";
import { alertText, babyHungry, babyLines, shownName, compass, kinTarget, childRef, namedText, kindsInView, shortRef, chooseThing, identityText, lookText, meanwhileText, nameMatch, nearbyNames, newInView, NOTICE, notePlaces, noticesDue, keptMarked, speechLetters, placeWhere, recallAll, recallTopic, refusal, rememberedPlace, resultText, snapText, statusLine, tellNotices, thingsAround, thingWhere, viewKeys, type Notice, type RecallCtx, type ResultCtx, type ViewCtx } from "./traceview.ts";
import { speechLooksScrambled } from "./observe.ts";
import { blocksShown as yearBlocksShown } from "./memory.ts";
import { loadResumeState, recordedScaleAt, restoreTimestamp, resumeStatePath, saveResumeState, shiftResumeTimes, type ResumeState } from "./resumestate.ts";

export { sanitizeAction, type Action };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** a failed step's result, short enough to quote in the "not done" line (the full result is on the line above) */
const shortResult = (r: string) => (r.length > 100 ? `${r.slice(0, 97).trimEnd()}...` : r);
/** how long to wait for the server's FW (who follows whom) after saying "I FOLLOW ..." */
const FOLLOW_WAIT_MS = 1500;
/** salient events kept for the next decision (JUST HAPPENED): the latest this many */
const PENDING_MAX = 12;
/**
 * TRACE_FORMAT: the most tiles one go walks before it reports back with how far is left. In the first runs a walk
 * covered 4 to 5 tiles a round (the act window, with the waits for the server between legs), so 20 tiles is about 4
 * rounds, the length of the longest wait; it is also a little more than one MOVE leg (15 tiles), so anything in view is
 * reached in one go even around an obstacle.
 */
export const GO_MAX_TILES = 20;
/** TRACE_FORMAT: the turns a life has taken before the scheduled thinking nudge (THINK_NUDGE) may be shown */
export const TRACE_NUDGE_MIN_TURNS = 10;
/** TRACE_FORMAT: rounds between two pointers to recall after a use that did nothing */
export const RECALL_POINTER_EVERY = 5;
/** steps whose try-that-did-nothing others nearby see (go, say, search, wait, remember and the craft macro are not) */
const RELAYED_TRIES = new Set(["use", "pick_up", "drop", "swap", "take_out", "give", "feed", "use_on_person"]);

/** Collects who heard each spoken line (see Population). */
export interface SpeechSink {
  spoke(speaker: Agent, text: string, x: number, y: number): void;
  heard(hearer: Agent, speakerPlayerId: number, text: string): void;
}

/** one planner per GameData (building it indexes every transition) */
const planners = new WeakMap<GameData, CraftPlanner>();
function plannerFor(gd: GameData): CraftPlanner {
  let p = planners.get(gd);
  if (!p) planners.set(gd, (p = new CraftPlanner(gd)));
  return p;
}

/** A new WHAT YOU SAW NEARBY line as it goes to the note-taker's transcript (an animal's every step does not: null). */
export function seenForNotes(world: World, gd: GameData, e: SeenEvent, pv?: PeopleView): string | null {
  return e.kind === "animal_move" ? null : seenText(world, gd, e, pv);
}

/**
 * The person a person-targeted action means by "x","y": whoever stands on that tile or nearest
 * to it within 1 tile (now, else where the model saw them when it looked). null = nobody there.
 */
export function personAt(w: World, x: number, y: number, seen?: Map<number, [number, number]> | null): number | null {
  const d = (a: [number, number]) => Math.max(Math.abs(a[0] - x), Math.abs(a[1] - y));
  const pick = (cands: { id: number; d: number }[]) => (cands.length ? cands.sort((a, b) => a.d - b.d || a.id - b.id)[0].id : null);
  const others = [...w.players.values()].filter((p) => p.id !== w.selfId);
  const now = pick(others.map((p) => ({ id: p.id, d: d(w.posOf(p)) })).filter((c) => c.d <= 1));
  if (now != null || !seen) return now;
  return pick(others.flatMap((p) => (seen.has(p.id) ? [{ id: p.id, d: d(seen.get(p.id)!) }] : [])).filter((c) => c.d <= 1));
}

/** Optional hooks from Population (see logins.ts). */
export interface AgentHooks {
  /** Optional wording for a suggestion from the goal reviewer. */
  goalReviewHint?: string;
  /** Optional experiment. Only a suggestion can be returned. All ordinary thinking gates still apply. */
  reviewGoal?(input: {
    agentId: string; playerId: number; lifeIndex: number; round: number; goal: string; goalSetAt: number; lastGoalReminderAt?: number | null; worldTime: number;
    /** Act windows opened before this decision; several logged rounds can retry that same frozen state. */
    committedWindows?: number;
    history: ReadonlyArray<{ t: number; n?: number; action: string; result: string }>;
    /** Exact timestamps and this person's names for the people involved. Accessed only when a check is due. */
    nearbyActivity?(): {
      seen: ReadonlyArray<SeenEvent>; heard: ReadonlyArray<Heard>;
      describeSeen(event: SeenEvent): string; speaker(id: number): string;
    };
    canNudge: boolean;
  }): Promise<boolean>;
  /** awaited before every login: starting setup, respawn delay, run paused */
  /** resolves when the slot may log in; "end-body" = log in reconnect-only (RLOGIN) to end a rolled-back body, then go on as before */
  beforeLogin?(agent: Agent): Promise<import("../logins.ts").LoginPermit>;
  loginFailed?(agent: Agent): void;
  reconnectMissing?(agent: Agent): void;
  rollbackCleanup?(agent: Agent, running: boolean): void;
  /** label of the flower a player wears ("blue daisy"), shown in observations */
  flowerOf?: (playerId: number) => string | null;
  /**
   * TRACE_FORMAT: the food of another character whose mind runs in this process, as its own client was told it (null:
   * not one of ours). Used only to tell people that a baby is hungry (traceview.ts babyHungry).
   */
  foodOf?: (playerId: number) => { food: number; cap: number } | null;
  /**
   * After login: is this body our still-open life again (the server resumed it
   * for our email, e.g. after an agents-service restart or an outage pause)?
   * Returns that life's lifeIndex, null = a new character, undefined = unknown
   * (then only a same-process reconnect to the same player id counts).
   */
  /**
   * A login landed in `playerId`: the slot's still-open life again ({lifeIndex}), a new life (null), or a body whose life
   * our records saw die ({ended: lifeId}: a game server rolled back to a save from before the death; the body is ended)
   */
  reconnect?(agent: Agent, playerId: number, age: number, bornGame?: number | null): { lifeIndex: number | null } | { ended: string } | null | undefined;
  /** a rolled-back body of a dead life was ended (or could not be): docs/data-format.md outages.jsonl "rollback-body" */
  rollbackBody?(agent: Agent, info: { playerId: number; lifeId: string; ended: boolean }): void;
  /** the highest lifeIndex this slot already had in the run (LifeStore), so a new process doesn't restart at 1 */
  lastLifeIndex?(agent: Agent): number;
  /** family surnames any of our lives ever carried, most recent first (LifeStore; naming rule 1, see naming.ts) */
  takenSurnames?(): string[];
  /** first names used in the family of our life with this player id (LifeStore; naming rule 2) */
  familyFirstNames?(playerId: number): string[];
  /** was this heard line scrambled by the server's family languages? null = unknown (see observe.ts) */
  speechScrambled?(speakerId: number, text: string): boolean | null;
  /**
   * Turn clock (TURN_CLOCK=1): the TurnCoordinator paces this agent (decideTurn /
   * actTurn) instead of its own loop; World runs on the coordinator's game-paced clock.
   */
  turns?: TurnLink;
  /** our world-acting step changed nothing (Body.lastNoop): others nearby see the try (World.seeTried) */
  triedNothing?(from: Agent, t: TriedNothing): void;
  /** we put an item down next to another player (give): tell them, if they're one of ours */
  gave?(from: Agent, toPlayerId: number, item: string, at: [number, number]): void;
  /** fresh graves and whose body each is, shared by the agents of this world (world.ts GraveBook) */
  graves?: GraveBook;
  /** tester mode (TESTER_GOALS): the task list of the family of our life with this player id (tester.ts), null = none */
  testTask?(playerId: number): string | null;
  /** prompted personalities (PERSONALITIES): the descriptor of the family of our life with this player id, null = none */
  personality?(playerId: number): string | null;
  /** the life and lineage ids of our life with this player id (LifeStore), for logs */
  lifeOf?(agent: Agent, playerId: number): { lifeId: string | null; lineageId: string | null };
  /** the agent slot playing this player now, if one of ours (the "phrase" event's targets) */
  agentOf?(playerId: number): string | null;
  /**
   * STUDY_ARM (router.ts): start routing our life with this player id, after its birth (or reconnect) is
   * recorded and before its first model call. null = no routing (calls go out as configured).
   */
  openLife?(agent: Agent, playerId: number): LifeRouteHandle | null;
  /** the life's play ended: died, or the connection dropped (the body may be played again) */
  closeLife?(agent: Agent, playerId: number, died: boolean): void;
  /** thinking turns (THINK_TURN=1): this world's limit on thinkers at once and their counts (thinkturn.ts) */
  thinkGate?: ThinkGate;
  /** BABY_CRY_WHEN_NURSED=0: a nursed baby's cry was not uttered (counted in /api/state stats.cryHeld) */
  cryHeld?: () => void;
  /** thinking turns: is the player with this id one of ours in a thinking turn now (others see it in PEOPLE) */
  thinkingNow?: (playerId: number) => boolean;
  /** our living character's connection dropped (not a death, not a stop): with the turn clock the world holds until it is back */
  connectionLost?(agent: Agent, playerId: number): void;
  /** a login gave an open life back: whether its body and memory came back as they were (docs/data-format.md, interruptions) */
  resumed?(agent: Agent, info: ResumeInfo): void;
  /** the slot logged in to another body while its previous character was out of reach: that life was not restored */
  notRestored?(agent: Agent, playerId: number): void;
}

/** What came back after a reconnect to an open life (AgentHooks.resumed). */
export interface ResumeInfo {
  playerId: number;
  /** the same process (a dropped connection) or a new one (an agents-service restart) */
  sameProcess: boolean;
  /** what differs from the character as last seen: "position", "food", "held" ([] = as it was) */
  changed: string[];
  /** the short-term memory: kept (same process), restored (from the saved state), lost (no saved state) */
  memory: "kept" | "restored" | "lost";
  /** steps of an action list that were cut short and not run */
  stepsCut: number;
  /** the state was saved by a graceful stop (the world was frozen at once) */
  clean: boolean;
  /** while out of reach a login attempt got no answer at all (connection refused): the game server was down, i.e. restarted */
  serverDown?: boolean;
}

/**
 * An agent's body as last seen, for comparing after a reconnect. `walk`: a walk was in flight (its start and destination;
 * x,y is then the destination, as the client tracks its own walk).
 */
/** when a body was age 0 (Agent.birthOf) and when it was last seen, in the same unit (s) */
type Birth = { t: number; perYear: number; game: boolean; seenAt: number };

/**
 * The same body again? Unknown on either side: yes (the player id decides, as before). With the turn clock the birth
 * instant is on the server's game clock and only a restore's rollback moves it (SAME_BIRTH_SLACK_YEARS); without it, a
 * restore that paused the downtime (mtsPlayerSavesPauseDowntime) moves it later by up to the time since it was last seen.
 */
export function sameBirthOf(prev: Birth | null, cur: Birth | null): boolean {
  if (!prev || !cur || prev.game !== cur.game) return true;
  return sameBirth(prev.t, cur.t, prev.perYear, prev.game ? 0 : cur.seenAt - prev.seenAt);
}

type BodyMark = { x: number; y: number; food: number; held: number; walk?: { from: [number, number]; to: [number, number]; path?: [number, number][] } | null };

/** the tiles a walk passes, in order: its start, then each point of its path (or, without one, its destination) */
function walkPoints(w: NonNullable<BodyMark["walk"]>): [number, number][] {
  return [w.from, ...(w.path?.length ? w.path : [w.to])];
}

/** (x, y) lies on the walk: within one tile (either axis) of a tile on the line through its points */
export function onWalkPath(w: NonNullable<BodyMark["walk"]>, x: number, y: number): boolean {
  const pts = walkPoints(w);
  if (pts.length === 1) return Math.max(Math.abs(x - pts[0][0]), Math.abs(y - pts[0][1])) <= 1;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const n = Math.max(1, Math.abs(bx - ax), Math.abs(by - ay));
    for (let k = 0; k <= n; k++) {
      const px = Math.round(ax + ((bx - ax) * k) / n);
      const py = Math.round(ay + ((by - ay) * k) / n);
      if (Math.max(Math.abs(x - px), Math.abs(y - py)) <= 1) return true;
    }
  }
  return false;
}

/**
 * What differs between two body marks. A walk in flight when the first mark was taken: a position anywhere along it
 * (within the box from its start to its destination, one tile of slack for a path's bends) is the same walk, not a
 * change (the server froze or saved it part way, or let it finish).
 */
export function bodyChanges(a: BodyMark | null, b: BodyMark | null): string[] {
  if (!a || !b) return [];
  const out: string[] = [];
  // a body saved mid-walk may come back anywhere along that walk's path (one tile of slack), not anywhere in its box
  if ((a.x !== b.x || a.y !== b.y) && !(a.walk && onWalkPath(a.walk, b.x, b.y))) out.push("position");
  if (a.food !== b.food) out.push("food");
  if (a.held !== b.held) out.push("held");
  return out;
}

/** A thinking turn in progress (thinkturn.ts): its background call and when the agent comes back. */
interface ThinkJob {
  life: number;
  playerId: number;
  /** the turn it started in (TurnCoordinator.n, as llm.jsonl `round`) */
  startRound: number;
  /** act windows opened when it started (its own is the first of THINK_TURNS it stands still through), and held turns */
  startActs: number;
  startHeld: number;
  observation: string;
  obsWorldT: number;
  route: LifeRoute | null;
  abort: AbortController;
  release: () => void;
  callStartedAt: number;
  /** ms epoch: the call's hard deadline (THINK_DEADLINE_S after it began); the return waits at most until then */
  deadline: number;
  promise: Promise<void>;
  result?: LlmResult;
  error?: unknown;
  /** the reasoning received so far (streamed) and its token count (0 when the server sends no running count) */
  partial: string;
  partialTokens: number;
  /** the call settled */
  done: boolean;
  /** recorded and released (kept, interrupted, dropped, ...) */
  ended: boolean;
  /** THINK_NUDGE=1: started on a decision that showed the nudge, or not */
  trigger?: "nudge" | "voluntary" | "repeat" | "goal";
  /** trigger "repeat" for a short cycle of different steps rather than one repeated step (cycleOf) */
  repeatCycle?: boolean;
}



/** A decision waiting for the act window (turn clock): the parsed reply, or the starving reflex. */
export type TurnPlan = { kind: "reflex" } | Decision;

/** What the model said, parsed (or why it couldn't be). */
type Decision =
  | { kind: "reply"; reply: Record<string, any>; obsBuiltAt: number; obsWorldT?: number; consumed?: Salient[]; trimmed?: boolean }
  | { kind: "unparseable"; reason: string; cut: boolean; consumed?: Salient[] };

/** Per-process memory of models that ignore the reasoning cap (see cappedDecision). */
export interface CapState {
  /** models that ran out of tokens under the reasoning cap; they get the full budget from then on */
  uncapped: Set<string>;
  /** times each model ran out of tokens under the cap */
  strikes: Map<string, number>;
}
const capState: CapState = { uncapped: new Set(), strikes: new Map() };

/**
 * The call ran out of tokens: finish_reason "length" (OpenAI/OpenRouter;
 * "max_tokens" from Anthropic-style APIs), or nothing visible came back after
 * using the whole budget (some providers don't report the reason).
 */
export function ranOutOfTokens(r: LlmResult, maxTokens: number): boolean {
  if (r.finishReason === "length" || r.finishReason === "max_tokens") return true;
  return !r.text.trim() && r.completionTokens >= maxTokens;
}

/** The reasoning-cap request options for a decision (null = uncapped). */
export function capOptions(
  cfg: Pick<Config, "llmModel" | "llmReasoningCap" | "llmReasoningMaxTokens" | "llmDecisionMaxTokens"> & Partial<Pick<Config, "llmReasoningStyle" | "llmReasoningEffort">>,
  state: CapState = capState,
): ChatOptions | null {
  if (!cfg.llmReasoningCap || state.uncapped.has(cfg.llmModel)) return null;
  // vLLM (self-hosted Qwen): thinking on, budget via thinking_token_budget; OpenRouter: reasoning.max_tokens
  const extra =
    cfg.llmReasoningStyle === "vllm"
      ? { chat_template_kwargs: { enable_thinking: true }, ...(cfg.llmReasoningMaxTokens > 0 ? { thinking_token_budget: cfg.llmReasoningMaxTokens } : {}) }
      : { reasoning: cfg.llmReasoningMaxTokens > 0 ? { max_tokens: cfg.llmReasoningMaxTokens } : { effort: cfg.llmReasoningEffort?.trim() || "low" } };
  return { maxTokens: cfg.llmDecisionMaxTokens, extra };
}

/**
 * One decision call. With LLM_REASONING_CAP=1 the model keeps some
 * reasoning, mildly capped: a reasoning budget of LLM_REASONING_MAX_TOKENS
 * (OpenRouter reasoning.max_tokens; 0 = LLM_REASONING_EFFORT, default "low") inside a total of
 * LLM_DECISION_MAX_TOKENS, leaving room for the visible JSON. Models that
 * ignore the cap can burn the whole budget on reasoning and return nothing
 * (an empty reply with finish_reason "length") or a cut-off reply: then the
 * call is retried once with the full budget, and after two such failures that
 * model stays uncapped. A cut-off reply that still parses is used as is.
 * vLLM style: the retry keeps thinking_token_budget (only the total grows), and
 * the model is never uncapped.
 */
export async function cappedDecision(
  llm: Pick<Llm, "chat">,
  messages: ChatMessage[],
  cfg: Pick<Config, "llmModel" | "llmReasoningCap" | "llmReasoningMaxTokens" | "llmDecisionMaxTokens"> & Partial<Pick<Config, "llmReasoningStyle" | "llmReasoningEffort">>,
  state: CapState = capState,
  onUncapped?: (model: string) => void,
): Promise<LlmResult> {
  const model = cfg.llmModel;
  const capped = capOptions(cfg, state);
  if (!capped) return llm.chat(messages);
  const extra = capped.extra!;
  const r = await llm.chat(messages, capped);
  if (!ranOutOfTokens(r, cfg.llmDecisionMaxTokens) || parseReply(r.text).ok) return r;
  if (cfg.llmReasoningStyle === "vllm") {
    // vLLM enforces thinking_token_budget, so the reply itself didn't fit: retry with the
    // same thinking budget and the full total. Never uncap: without the budget Qwen thinks
    // until LLM_MAX_TOKENS and returns nothing (r5: ~17 s empty replies for every agent,
    // turns slowed from ~8 to ~3 a minute).
    const r2 = await llm.chat(messages, { extra });
    return { ...r2, costUsd: r.costUsd + r2.costUsd, latencyMs: r.latencyMs + r2.latencyMs };
  }
  const strikes = (state.strikes.get(model) ?? 0) + 1;
  state.strikes.set(model, strikes);
  if (strikes >= 2 && !state.uncapped.has(model)) {
    state.uncapped.add(model);
    onUncapped?.(model);
  }
  const r2 = await llm.chat(messages);
  return { ...r2, costUsd: r.costUsd + r2.costUsd, latencyMs: r.latencyMs + r2.latencyMs };
}

/** Both writers use plain text. A year line with thinking off uses only its visible reply budget. */
export function summaryCallOptions(cfg: Parameters<typeof capOptions>[0] & Partial<Pick<Config, "memoryYearThinking">>, years: boolean): ChatOptions {
  if (years && cfg.memoryYearThinking === false) {
    const off = cfg.llmReasoningStyle === "vllm"
      ? { reasoning: null, extra: { chat_template_kwargs: { enable_thinking: false } } }
      : { reasoning: { enabled: false } };
    return { ...off, maxTokens: YEAR_LINE_REPLY_TOKENS, json: false, noFallback: true };
  }
  const cap = capOptions(cfg);
  const reply = years ? YEAR_LINE_REPLY_TOKENS : undefined;
  return { ...(cap ? { ...cap, maxTokens: summaryMaxTokens(cfg.llmDecisionMaxTokens, cfg.llmReasoningMaxTokens, reply) } : {}), json: false };
}

/**
 * The model of a call beside the ordinary decision (LLM_SIDE_MODEL, THINK_MODEL): null = the life's own model (its
 * route, or LLM_MODEL). The thinking call: THINK_MODEL when it names a model, else LLM_SIDE_MODEL; the year lines, year
 * blocks and notes summary: LLM_SIDE_MODEL.
 */
export function sideModel(cfg: Partial<Pick<Config, "thinkModel" | "llmSideModel">>, call: "think" | "summary"): string | null {
  if (call === "think" && cfg.thinkModel && cfg.thinkModel !== "route") return cfg.thinkModel;
  return cfg.llmSideModel || null;
}

/** the chat options that send a call to `model` (sideModel) on the life's own pod; {} for null with no route */
export function sideModelOptions(model: string | null, route: LifeRoute | null): Pick<ChatOptions, "route" | "model"> {
  if (route) return { route: model ? { model, baseUrl: route.baseUrl, pod: route.pod ?? null } : route };
  return model ? { model } : {};
}

/** Life summaries run in the background with their own deadline and attempt timeout. */
export const SUMMARY_DEADLINE_MS = 120_000;

/**
 * A thinking turn's request options (thinkturn.ts), less the deadline, abort signal and route: thinking on with budget
 * THINK_TOKENS, max_tokens THINK_TOKENS + THINK_ANSWER_TOKENS, streamed, no cut; a timed-out attempt is never re-sent (the
 * attempt timeout is the deadline), a 5xx or network error is retried within it; a 400 is a failure (noFallback: the
 * budget is never stripped); isolated: never touches the shared provider health.
 */
export function thinkRequestOptions(cfg: Pick<Config, "llmReasoningStyle" | "thinkTokens" | "thinkAnswerTokens" | "llmThinkCutIdleMs" | "thinkDeadlineMs">): ChatOptions {
  const extra = cfg.llmReasoningStyle === "vllm"
    ? { chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: cfg.thinkTokens }
    : { reasoning: { max_tokens: cfg.thinkTokens } };
  return { maxTokens: cfg.thinkTokens + cfg.thinkAnswerTokens, extra, stream: true, streamIdleMs: cfg.llmThinkCutIdleMs, attemptTimeoutMs: cfg.thinkDeadlineMs, isolated: true, noFallback: true };
}

/**
 * The request options of a trace decision (TRACE_FORMAT=1; docs/trace-format.md "Talking to the model"): thinking off, a
 * reply-sized budget, the tools, and the fields that guarantee one well-formed call (trace.ts traceRequest). A 400 is a
 * failure: the grammar is never dropped for a retry.
 */
export function traceCallOptions(cfg: Partial<Pick<Config, "llmReplyMaxTokens" | "llmReasoningStyle" | "traceToolChoice" | "traceThought">>, tools: ToolDef[]): ChatOptions {
  const req = traceRequest(tools, { toolChoice: cfg.traceToolChoice === "auto" ? "auto" : "none", thought: cfg.traceThought === "arg" ? "arg" : cfg.traceThought === "required" ? "required" : "text" });
  return { maxTokens: cfg.llmReplyMaxTokens ?? 400, json: false, noFallback: true, extra: { ...(cfg.llmReasoningStyle === "vllm" ? { chat_template_kwargs: { enable_thinking: false } } : {}), ...req } };
}

/**
 * TRACE_FORMAT: one trace decision for a check that the model's replies work (the replies pause's recovery probe):
 * `sample`, the latest real conversation in its canonical text, or a small one; sent as the agents send theirs, on
 * either wire; valid = one call to a tool of the trace format with arguments that fit.
 */
export function traceProbeRequest(cfg: Partial<Pick<Config, "llmReplyMaxTokens" | "llmReasoningStyle" | "traceToolChoice" | "traceThought" | "traceWire" | "thinkTurn" | "thinkTurns" | "turnClock">>, sample?: ChatMessage[] | null): { messages: ChatMessage[]; opts: ChatOptions; valid: (r: LlmResult) => boolean } {
  const think = cfg.thinkTurn && cfg.turnClock ? cfg.thinkTurns ?? 6 : null;
  // every tool a life is ever offered: a saved conversation may be a baby's or an adult's
  const adult = traceTools({ age: 23, thinkTurns: think, thoughtArg: cfg.traceThought === "arg" });
  const tools = [...adult, ...traceTools({ age: 1, thinkTurns: think, thoughtArg: cfg.traceThought === "arg" }).filter((t) => !adult.some((a) => a.function.name === t.function.name))];
  const messages: ChatMessage[] = sample?.length && sample[0].content.startsWith(TRACE_SYSTEM.slice(0, 40)) ? sample : [
    { role: "system", content: TRACE_SYSTEM },
    { role: "user", content: "You are a woman, 20.\nYou are at (0, 0) on grassland.\nPeople: nobody in view.\nClose by: Wild Gooseberry Bush 2 north.\nWater: none in view.\n\nHands: empty. Food: 6 of 20. Heat: comfortable." },
  ];
  const opts: ChatOptions = cfg.traceWire === "native" ? { maxTokens: cfg.llmReplyMaxTokens ?? 400, json: false, noFallback: true, extra: traceNativeRequest(tools) } : traceCallOptions(cfg, tools);
  const names = tools.map((t) => t.function.name);
  return { messages, opts, valid: (r) => {
    const p = parseTraceReply(r.text, r.toolCalls);
    return p.ok && "action" in traceAction(p.call, names) && (cfg.traceThought !== "required" || !!p.call.thought);
  } };
}

/** The request options of an ordinary decision with LLM_ORDINARY_THINKING=off. */
export function ordinaryNoThinkingOptions(cfg: Partial<Pick<Config, "llmReplyMaxTokens">>): ChatOptions {
  return { maxTokens: cfg.llmReplyMaxTokens ?? 400, extra: { chat_template_kwargs: { enable_thinking: false } }, noFallback: true };
}

/**
 * A decision call: the sentence / paragraph thinking cut (LLM_THINK_CUT, thinkcut.ts) when it is on and applies
 * (vLLM style, capped, a thinking budget), else cappedDecision exactly as before.
 */
export function decisionCall(
  llm: Pick<Llm, "chat">,
  messages: ChatMessage[],
  cfg: Parameters<typeof cappedDecision>[2] & Partial<Pick<Config, "llmThinkCut" | "llmThinkCutAllowanceTokens" | "llmThinkCutAnswerTokens" | "llmThinkCutIdleMs" | "llmOrdinaryThinking" | "llmReplyMaxTokens">>,
  state: CapState = capState,
  onUncapped?: (model: string) => void,
  cutHealth?: CutHealth,
): Promise<LlmResult> {
  // LLM_ORDINARY_THINKING=off: no thought at all (Qwen3's template gets enable_thinking false), a reply-sized max_tokens,
  // no budget, no cut, no retry with more; a 400 is a failure (never re-sent without the switch, which would think)
  if (cfg.llmOrdinaryThinking === "off") return llm.chat(messages, ordinaryNoThinkingOptions(cfg));
  const mode = cfg.llmThinkCut ?? "hard";
  if (mode !== "hard" && cfg.llmReasoningStyle === "vllm" && capOptions(cfg, state) && cfg.llmReasoningMaxTokens > 0) {
    return cutDecision(llm, messages, { ...cfg, llmThinkCut: mode }, cutHealth);
  }
  return cappedDecision(llm, messages, cfg, state, onUncapped);
}

const BABY_AGE = 3;
/** LOGIN went out but its result/body was lost. RLOGIN can query that same body without creating another. */
class UnconfirmedBirth extends Error {}
/** action results kept (the observation shows the last 15) */
const HISTORY_MAX = 40;
/** the context guard's shorter observation: history lines and memories shown */
const OBS_SHORT_HISTORY = 8;
const OBS_SHORT_MEMORY = 5;
/** Leave a small margin above the server's one-game-second speech interval. */
const SAY_GAP_S = 1.1;

export class Agent implements TurnAgent<TurnPlan> {
  status: AgentView["status"] = "waiting";
  lifeIndex = 0;
  world: World | null = null;
  conn: Connection | null = null;
  body: Body | null = null;
  goal: string | null = null;
  /** World.now() of the decision that last set or changed the goal */
  goalSetAt: number | null = null;
  private lastGoalReminderAt: number | null = null;
  lastThought: string | null = null;
  /** the last few thoughts of this life, newest last, with the World time they were had (shown dated, in full) */
  recentThoughts: { t: number; text: string }[] = [];
  lastAction: string | null = null;
  lastSaid: string | null = null;
  pastLifeNotes: string[] = [];
  history: { t: number; action: string; result: string; n?: number }[] = [];
  /** a running count of this life's history entries (the v2 window drops them ten at a time: observe.ts) */
  private historyN = 0;
  /** OBS_LAYOUT=v2: the world time of this life's turn 0 (turn = age x 25), fixed at its first observation */
  private lifeTurn0: number | null = null;
  /** LIFE_STAGES: the age at this life's last decision (steps passed since then are shown once); null = not yet seen */
  private stageAge: number | null = null;
  /** SUMMARY_AT_ACT: a year-line tick waiting for the next act window */
  private pendingTick: { now: number; age: number } | null = null;
  /** the latest hint search, shown in every observation until the next search (or "" clears it), like the client's hint panel */
  lastSearch: SearchResult | null = null;
  /** the note-taker's yearly summary (MEMORY_SUMMARY=1 only; see memory.ts) */
  readonly mem: YearMemory;
  /** what this character chose to remember (the reply's "remember"; kept.ts), saved per agent for the current life */
  readonly kept: KeptMemory;
  private wake: (() => void) | null = null;
  private lastReflexAt = 0;
  /** TURN_CLOCK: absolute server game seconds of this life's last starvation reflex. */
  private lastReflexGameS: number | null = null;
  /** turn clock: why the last decideTurn() returned null, and the problem's text (TurnAgent.whyNone / lastProblem) */
  private noneWhy: "failed" | "adapter" | "refused" = "failed";
  /** the decision being acted on was made on the context guard's shorter observation (action events say so) */
  private decisionTrimmed = false;
  /** the last decision call failed by timing out (its deadline, an attempt timeout, a stalled stream): TurnAgent.lastTimedOut */
  private timedOut = false;
  /** the turn clock counts this life's timeouts as its own cause (TurnClockOptions.onOwnCause): its calls stay off the shared health */
  ownCauseCalls = false;
  private problem: string | null = null;
  /** act windows the world went on without us since our last decision (TurnAgent.missedTurn): told at the next one */
  private missedSince = 0;
  /** a baby was born to us since our last decision (TurnStatus.stale: a decision kept through a hold is asked again) */
  private bornSinceDecision = false;
  /** ending a rolled-back body of a dead life (endRolledBack): its death is not a life's death */
  private endingBody = false;
  /** a step of the running action list started and its result is not recorded yet (listCut: "cut short") */
  private stepOpen = false;
  private stopped = false;
  /** player id of this slot's previous login in this process, and whether it died */
  private lastPlayerId: number | null = null;
  private lastDied = false;
  /**
   * when that body was age 0 (birthOf): a player id handed out again after a game-server restart without its saves is
   * another body, not the same one again
   */
  private lastBirth: Birth | null = null;
  /** our living character is out of reach (connection lost, logging back in): its player id, else null */
  private awayFrom: number | null = null;
  /** failed logins in a row while out of reach (reconnect backoff) */
  private reconnectTries = 0;
  /** out of reach, and the last login attempt got no answer from the game server (refused, timed out): it is down */
  private awayUnreachable = false;
  /** out of reach, and some login attempt since was refused at the TCP level (nothing listening): the server restarted */
  private serverDownSeen = false;
  /** the body when the connection dropped (compared after the reconnect) */
  private lossMark: BodyMark | null = null;
  /** steps of the running action list not yet run (saved with the resume state) */
  private stepsLeft: string[] = [];
  /** where this slot's short-term state is saved (resumestate.ts); null without a log dir */
  private readonly stateFile: string | null;
  /** salient events since the last decision (see salience.ts) */
  private pending: Salient[] = [];
  private lastSnap: BodySnapshot | null = null;
  private knownKids = new Set<number>();
  /** dangerous animals the agent was warned about this life (salience.ts dangerEvents) */
  private dangerAlerts: DangerAlerts = new Map();
  /** attackers who told us (PJ) and the round, and the wound last seen on each person nearby (salience.ts) */
  private posseSeen = new Map<number, number>();
  private woundsSeen = new Map<number, number>();
  /** when the current action started; urgent events after this interrupt walks/crafts */
  private actionStartedAt = Infinity;
  /** repeatable events (Salient.key) the agent knew of when the current action started: key -> distance then */
  private knownAtStart = new Map<string, number | null>();
  /** repeatable events seen this life: key -> the round and distance of the latest */
  /** the repeatable events (Salient.key) in the observation the current decision was made from: key -> distance then */
  private obsKeys = new Map<string, number | null>();
  /** that observation showed an urgent event (no thinking turn may start from it) */
  private obsUrgent = false;
  /** the round our own baby, not in our arms, last cried (no thinking turn for a few rounds after) */
  private babyCryRound: number | null = null;
  /** tiles and people as the model last saw them (built with the observation) */
  private seen: Seen | null = null;
  /** the thinking turn in progress (THINK_TURN=1), and when this life last started one (kept across restarts) */
  private thinkJob: ThinkJob | null = null;
  readonly thinkCooldown: ThinkCooldown;
  /** the round of this agent's last decision, and the step running now (positions log: roundState) */
  private decidedRound = -1;
  private stepNow: string | null = null;
  /** the "think" step just started a thinking turn (runSteps stops there; recorded when the turn ends) */
  private thinkStartedNow = false;
  /** the thinking nudge (THINK_NUDGE=1, thinknudge.ts): this life's group and schedule, and whether the latest decision showed it */
  private nudgeLife: { key: string; assignment: NudgeAssignment; schedule: NudgeSchedule | null } | null = null;
  private nudgeShown = false;
  private goalNudgeShown = false;
  /**
   * THINK_NUDGE_ON_REPEAT (N > 0): the run of identical first steps that changed nothing (failed, did nothing, or a wait;
   * from age 3, reset by a think and a new life), the round its nudge was last shown, and whether the latest decision
   * showed it
   */
  private repeatRun: { key: string; desc: string; n: number } | null = null;
  private repeatNudgeAt = -Infinity;
  private repeatShown: { desc: string; n: number; cycle?: boolean } | null = null;
  /** THINK_NUDGE_ON_REPEAT: the latest decisions' first steps and the state after each, for short cycles (noteCycle) */
  private cycleTrail: { key: string; desc: string; sig: string; food?: number }[] = [];
  /** salient events queued so far (noteSalient), for counting what happened during a wait (pending keeps only 12) */
  private salientCount = 0;
  /** counts lives (logins); the turn coordinator ignores work left over from an earlier one */
  private lifeSeq = 0;
  /** TRACE_FORMAT: this life's conversation and what the harness keeps beside it (trace.ts); saved with the life */
  trace: TraceSaved | null = null;
  /** TRACE_FORMAT: this is a new life whose first message is still to be answered (the birth or founder notice) */
  private traceNew = false;
  /** TRACE_FORMAT: heard lines and seen events already told in a message */
  private traceTold = new WeakSet<object>();
  /** TRACE_FORMAT: the step whose result is being recorded, and a result worded by the trace layer itself (look, recall) */
  private traceStep: ResultCtx | null = null;
  private traceNative: string | undefined;
  /** TRACE_FORMAT: what the go by name now running resolved to ("the Milkweed", "LENA II") */
  private traceReached: string | null = null;
  /** TRACE_FORMAT: the person a go by name walks to (checked at arrival: they may have walked on) */
  private traceReachedId: number | null = null;
  /** TRACE_FORMAT: who the naming phrase just said named, for its result */
  private traceNamed: number[] | null = null;
  /** TRACE_FORMAT: her babies whose present hungry spell has already pulled her out of a wait or a think (once per spell) */
  private cryAlerted = new Set<number>();
  /** TRACE_FORMAT: the round of the last pointer to recall after a use that did nothing, and that use's target */
  private recallPointerRound: number | null = null;
  private traceStep0Target: string | null = null;
  /** TRACE_FORMAT: the window was cut for the token budget since the last answered message (what she was told is new again) */
  private traceBudgetCut = false;
  /** TRACE_FORMAT: prompt tokens per character, learned from the server's own counts (trace.ts TokenGauge) */
  private traceGauge = new TokenGauge();
  /** TRACE_FORMAT: notices raised by an action's result, told with the next message */
  private traceNotices: Notice[] = [];
  /** TRACE_NATIVE_TOOL_CHOICE=required: the provider refused a required tool call once; this agent asks with auto since */
  private traceForcedRefused = false;
  /** whom this character knows by name (people.ts), saved per agent for the current life */
  readonly acq: Acquaintances;
  /** false while a login hasn't settled which life this is (nothing is learned into the wrong one) */
  private acqLive = false;
  /** graves when no shared book is given (tests, tools) */
  private ownGraves = new GraveBook();
  private get clock() {
    return turnClock(this.cfg);
  }
  /** this life's model routing (STUDY_ARM, router.ts); null = none */
  private route: LifeRouteHandle | null = null;
  /**
   * The agents' LLM for this life: every call carries the life's route (its adapter's model name and pod) and
   * the hard deadline (ms epoch) of the decision it belongs to, retries included (LLM_CALL_DEADLINE_S).
   */
  private lifeLlm(route: LifeRoute | null, deadline?: number): Pick<Llm, "chat"> {
    if (!route && deadline == null && !this.ownCauseCalls) return this.llm;
    return {
      chat: (m: ChatMessage[], o: ChatOptions = {}) => this.llm.chat(m, { ...o, ...(route ? { route } : {}), ...(deadline != null ? { deadline } : {}), ...(this.ownCauseCalls ? { ownCause: true } : {}) })
        .catch((e) => {
          this.noteLostRoute(e, route);
          throw e;
        }),
    };
  }

  /** a call on the life's adapter got 404 (the pod lost its registration): the router registers it again (agent/router.ts) */
  private noteLostRoute(e: unknown, route: LifeRoute | null) {
    if (route && isLostModelError(e)) this.route?.lost?.(route.model);
  }
  /** the hard deadline of a decision starting now (LLM_CALL_DEADLINE_S; at most the decide phase with the turn clock) */
  private callDeadline(): number | undefined {
    const ms = this.cfg.llmCallDeadlineMs;
    return ms && ms > 0 ? Date.now() + ms : undefined;
  }

  constructor(
    readonly id: string,
    private cfg: Config,
    private gd: GameData,
    private llm: Llm,
    private log: EventLog,
    private speech?: SpeechSink,
    private hooks: AgentHooks = {},
  ) {
    const clock = turnClock(cfg);
    this.acq = new Acquaintances(cfg.logDir && cfg.runId ? knownNamesPath(cfg.logDir, cfg.runId, id) : null);
    this.kept = new KeptMemory(cfg.logDir && cfg.runId ? keptMemoryPath(cfg.logDir, cfg.runId, id) : null, cfg.memoryMaxEntries ?? KEPT_MAX);
    // the notes' times are on this process's game-paced clock: each save records it against the server's game time, so a
    // restart can shift them as it shifts the rest of the saved state (resumestate.ts)
    this.kept.frame = () => ({ now: this.world?.now() ?? Date.now(), gameTime: this.hooks.turns?.gameTime?.() ?? null, timeScale: this.clock.timeScale });
    this.thinkCooldown = new ThinkCooldown(cfg.thinkTurn && cfg.logDir && cfg.runId ? thinkCooldownPath(cfg.logDir, cfg.runId, id) : null);
    this.stateFile = cfg.logDir && cfg.runId ? resumeStatePath(cfg.logDir, cfg.runId, id) : null;
    const years = !!cfg.memoryYears && !cfg.memorySummary;
    this.mem = new YearMemory({
      mode: years ? "years" : "notes",
      yearsFile: years && cfg.logDir && cfg.runId ? yearLinesPath(cfg.logDir, cfg.runId, id) : null,
      blockYears: years && cfg.memoryYearBlocks ? cfg.memoryBlockYears ?? 5 : 0,
      everyTurns: Math.max(1, Math.floor(cfg.memorySummaryTurns ?? 25)),
      lockstep: !!clock.lockstep,
      cycleMs: clock.cycleMs,
      call: (messages) => {
        // the life's own model (its adapter in the mixed arm); never another model while it isn't ready
        const route = this.route ? this.route.route() : null;
        if (this.route && !route) return Promise.reject(new Error("adapter not ready"));
        // a life summary runs beside play and keeps a deadline and attempt timeout of its own
        const ms = Math.max(this.cfg.llmCallDeadlineMs ?? 0, SUMMARY_DEADLINE_MS);
        // its own health accounting (llm.ts SummaryHealth): a slow or failed summary never counts toward the outage clock
        // or the decisions' shared backoff
        // LLM_SIDE_MODEL: the year lines and blocks go to that model on the life's pod, not to the life's own
        const side = sideModel(this.cfg, "summary");
        if (side) return this.lifeLlm(null, Date.now() + ms).chat(messages, { ...summaryCallOptions(this.cfg, years), attemptTimeoutMs: ms, accounting: "summary", ...sideModelOptions(side, route) });
        return this.lifeLlm(route, Date.now() + ms).chat(messages, { ...summaryCallOptions(this.cfg, years), attemptTimeoutMs: ms, accounting: "summary" });
      },
      onDone: (r) =>
        this.log.write("llm.jsonl", {
          t: Date.now(), kind: r.block ? "yearblock" : years ? "yearline" : "summary", agentId: this.id, playerId: this.world?.selfId ?? null, lifeIndex: this.lifeIndex, input: r.input,
          ...(r.ok ? { reply: r.result.text, memory: r.memory, ...llmLogFields(r.result, this.log.dir ?? null), finishReason: r.result.finishReason } : { error: r.error, ...this.callTags(this.route?.route() ?? null) }),
          ...(years ? { yearLineJsonRejects: this.mem.jsonRejects } : {}),
        }),
    });
  }

  /**
   * What an llm.jsonl line without a result (an error, a held turn) says about the model: the route's model name, pod
   * and, in the control arm, the fixed adapter (as llmLogFields does for a result)
   */
  private callTags(route: LifeRoute | null): Record<string, unknown> {
    if (route) return { requestedModel: route.model, pod: route.pod, ...(route.adapter ? { controlAdapter: route.adapter } : {}), ...(route.kind ? { routeKind: route.kind } : {}), ...(route.via ? { servedVia: route.via } : {}) };
    if (!this.cfg.studyArm) return {};
    const fixed = this.cfg.studyArm === "control" ? this.cfg.controlAdapter ?? null : null;
    return { requestedModel: fixed ? fixed.name : null, ...(fixed ? { controlAdapter: fixed } : {}) };
  }

  /** this life's memory lines as the model sees them ([] with MEMORY_SUMMARY=0) */
  get memory(): string[] {
    return this.cfg.memorySummary ? this.mem.memory : [];
  }

  /** year lines on (MEMORY_SUMMARY=years; MEMORY_SUMMARY=1, the notes, wins) */
  private get yearsOn(): boolean {
    return !!this.cfg.memoryYears && !this.cfg.memorySummary;
  }

  /** this life's year lines, oldest first ([] unless MEMORY_SUMMARY=years) */
  get yearLines(): YearLine[] {
    return this.yearsOn ? this.mem.years : [];
  }

  /** MEMORY_YEAR_BLOCKS=1: YOUR PAST YEARS shows blocks of several years */
  private get blocksOn(): boolean {
    return this.yearsOn && !!this.cfg.memoryYearBlocks;
  }

  /** what YOUR PAST YEARS shows, oldest first: this life's year lines, or the blocks made from them */
  private pastYears(shown: number): YearLine[] {
    return this.blocksOn ? blocksShown(this.mem.blocks, shown) : this.yearLines;
  }

  /** OBS_THOUGHTS */
  private get thoughtsShown(): number {
    return Math.max(0, Math.min(THOUGHTS_SHOWN, Math.floor(this.cfg.obsThoughts ?? THOUGHTS_SHOWN)));
  }

  get email() {
    return `${this.cfg.runId}-${this.id}@mts.local`;
  }

  /**
   * A resumed run: this slot's open life is the character `playerId`. Until it logs in to that body (or the server gives
   * it another), it counts as away: with the turn clock the world holds for it (bounded: TURN_AWAY_HOLD_S).
   */
  /** logging back in to a living character (connection lost, or not yet back after a restart) */
  get reconnecting(): boolean {
    return this.awayFrom != null;
  }

  expectBody(playerId: number) {
    if (this.status !== "alive") this.awayFrom = playerId;
  }

  stop() {
    // a graceful stop: the turn clock freezes the world at once, so the saved state is exact
    if (!this.stopped && this.status === "alive") this.saveState(true);
    this.stopped = true;
    this.awayFrom = null;
    this.status = "waiting";
    this.conn?.close();
  }

  /**
   * When our body was age 0: with the turn clock on the server's game clock (s; it stands still while the server is down
   * and continues across restarts of either process), else on this process's clock (s). null: no age rate reported.
   */
  private birthOf(world: World): Birth | null {
    const me = world.self;
    if (!me || !(me.ageRate > 0)) return null;
    // (uncapped: a ghost past 60 keeps its birth instant)
    const age = me.age + (world.now() - me.ageAt) / 1000 / me.ageRate;
    const g = this.hooks.turns?.gameTime?.();
    if (this.hooks.turns && g != null && g > 0) {
      const k = this.cfg.timeScale && this.cfg.timeScale > 0 ? this.cfg.timeScale : 1;
      // PU age_r is wall s per year assuming the clock runs: game s per year = age_r / k
      return { t: g - age * (me.ageRate / k), perYear: me.ageRate / k, game: true, seenAt: g };
    }
    const now = world.now() / 1000;
    return { t: now - age * me.ageRate, perYear: me.ageRate, game: false, seenAt: now };
  }

  /** the body as it is now, or null */
  private bodyMark(world: World | null = this.world): BodyMark | null {
    const me = world?.self;
    if (!world || !me) return null;
    const [x, y] = world.posOf(me);
    const walk = me.moving && me.move
      ? { from: [me.move.from[0], me.move.from[1]] as [number, number], to: [x, y] as [number, number], path: me.move.path.map((p) => [p[0], p[1]] as [number, number]) }
      : null;
    return { x, y, food: world.food, held: me.held?.id ?? 0, ...(walk ? { walk } : {}) };
  }

  /** save this life's short-term state (resumestate.ts): after each act phase, before an action list, at a stop */
  saveState(clean = false, bodyExact = clean) {
    const w = this.world;
    const me = w?.self;
    // after a stop nothing may overwrite the stop's own save (an action list still unwinding)
    if (!this.stateFile || !w || !me || w.dead || this.stopped) return;
    const st: ResumeState = {
      v: 1, playerId: me.id, savedAt: Date.now(), now: w.now(), gameTime: this.hooks.turns?.gameTime?.() ?? null, clean, bodyExact,
      ...(this.hooks.turns ? { timeScale: this.clock.timeScale } : {}),
      body: this.bodyMark(w), history: this.history, historyN: this.historyN, goal: this.goal, goalSetAt: this.goalSetAt, lastGoalReminderAt: this.lastGoalReminderAt,
      lastThought: this.lastThought, recentThoughts: this.recentThoughts, lastAction: this.lastAction, lastSaid: this.lastSaid,
      lastSearch: this.lastSearch, pastLifeNotes: this.pastLifeNotes, lifeTurn0: this.lifeTurn0, stageAge: this.stageAge,
      pending: this.pending, stepsLeft: this.stepsLeft,
      ...(this.lastReflexGameS != null ? { lastReflexGameS: this.lastReflexGameS } : {}),
      ...(this.cfg.traceFormat && this.trace ? { trace: this.trace } : {}),
    };
    saveResumeState(this.stateFile, st);
  }

  /**
   * A new process resumed this life: its short-term state comes back from the save (times shifted into this process's
   * game-paced clock). Steps that were cut short get one history line that says so. Returns what was restored.
   */
  private restoreState(world: World, playerId: number): { st: ResumeState | null; stepsCut: number } {
    let st = loadResumeState(this.stateFile, playerId);
    // LIFE_STAGES: the age at the last saved decision, so a step passed while the service was down is shown and applied
    // at the next decision (none saved: read from the age at the next decision; steps already passed are not shown)
    this.stageAge = st?.stageAge ?? null;
    const reflexAt = st?.lastReflexGameS;
    this.lastReflexGameS = typeof reflexAt === "number" && Number.isFinite(reflexAt) ? reflexAt : null;
    // TRACE_FORMAT: the conversation continues where it was saved (none saved: a new one opens with who she is and a look)
    if (this.cfg.traceFormat) {
      this.trace = readTrace(st?.trace) ?? emptyTrace();
      this.traceNew = false;
      this.traceNotices = [];
      // the token gauge goes on from what the server last reported (a fresh one would cut a full window once for nothing)
      if (this.trace.gauge) Object.assign(this.traceGauge, this.trace.gauge);
    }
    if (!st) return { st: null, stepsCut: 0 };
    if (st.gameTime != null && st.timeScale == null) st.timeScale = recordedScaleAt(this.cfg.logDir, this.cfg.runId, st.savedAt);
    st = shiftResumeTimes(st, world.now(), this.hooks.turns?.gameTime?.() ?? null, this.clock.timeScale);
    this.history = st.history.slice(-HISTORY_MAX);
    this.historyN = st.historyN;
    this.goal = st.goal;
    this.goalSetAt = st.goalSetAt;
    this.lastGoalReminderAt = st.lastGoalReminderAt ?? null;
    this.lastThought = st.lastThought;
    this.recentThoughts = st.recentThoughts;
    this.lastAction = st.lastAction;
    this.lastSaid = st.lastSaid;
    this.lastSearch = st.lastSearch;
    this.pastLifeNotes = st.pastLifeNotes;
    this.lifeTurn0 = st.lifeTurn0;
    this.pending = [...st.pending, ...this.pending].slice(-PENDING_MAX);
    const cut = st.stepsLeft.length;
    if (cut) {
      // ACTION_LIST=0: one action, so "this action" (never "steps")
      const one = this.cfg.actionList === false;
      this.record(`(not done: ${st.stepsLeft.join(", ")})`, st.clean
        ? `skipped: your play was interrupted before ${one ? "this action" : "these steps"} ran; nothing in the world moved meanwhile`
        : one
          ? "your play was interrupted during this action; it may not have run, and a moment may have passed without you acting: look again at where you are and what you hold"
          : "your play was interrupted during these steps; some may not have run, and a moment may have passed without you acting: look again at where you are and what you hold", false);
    }
    return { st, stepsCut: cut };
  }

  /** Restore notes in this process's clock. An old note frame's clock was anchored to wall time at session start. */
  private restoreKept(world: World, playerId: number) {
    this.kept.restore(playerId, (savedNow, savedGame, scale) => {
      const oldScale = scale ?? recordedScaleAt(this.cfg.logDir, this.cfg.runId, savedNow);
      return restoreTimestamp({ now: savedNow, gameTime: savedGame, timeScale: oldScale }, world.now(), this.hooks.turns?.gameTime?.() ?? null, this.clock.timeScale);
    });
  }

  /** Runs lives forever. */
  async run() {
    while (!this.stopped) {
      const permit = await this.hooks.beforeLogin?.(this);
      if (this.stopped || permit === "stopped") break;
      let failed = false;
      try {
        try {
          await this.live(permit);
        } catch (e) {
          if (!(e instanceof UnconfirmedBirth) || this.stopped) throw e;
          this.ev("system", "Birth login lost its confirmation. Checking whether the server created the body.", { checkingBirth: true });
          await this.live("check-birth");
        }
      } catch (e) {
        failed = true;
        this.hooks.loginFailed?.(this);
        if (this.stopped) break;
        // out of reach and the game server did not answer at all (connection refused, closed or timed out before any
        // login reply): the server is down, an outage for the turn clock (no bound); a login it answered is not
        if (this.awayFrom != null) {
          this.awayUnreachable = !/^(login (REJECTED|NO_RECONNECT_BODY|NO_LIFE_TOKENS|SERVER_FULL|SHUTDOWN)|no self PU after login)$/.test((e as Error)?.message ?? "");
          // nothing listening at all: the game server process was down (a restart), not one connection lost
          if ((e as { code?: string })?.code === "ECONNREFUSED") this.serverDownSeen = true;
        }
        this.log.emitEvent("system", { agentId: this.id, text: `life crashed: ${(e as Error).message}` });
        console.error(this.id, e);
      }
      this.status = "waiting";
      // out of reach (connection lost): log back in quickly, backing off while the server doesn't take us
      if (this.stopped) break;
      if (!failed && this.hooks.loginFailed && this.cfg.turnClock && this.lastDied) continue;
      await sleep(this.awayFrom != null ? Math.min(5000, 250 * 2 ** this.reconnectTries++) : 5000);
    }
  }

  private nameOf(): string | null {
    return this.world?.self?.name ?? null;
  }

  /** how this character sees people right now (its name rules; people.ts) */
  people(world: World | null = this.world): PeopleView | undefined {
    return world ? new PeopleView(world, this.gd, this.acq, this.hooks.flowerOf, this.cfg.obsTrims, !!this.cfg.personNames) : undefined;
  }

  /** someone as this character would mention them ("#7 AURORA", or a stranger's description) */
  personRef(playerId: number, fallback = "someone"): string {
    return this.people()?.ref(playerId, fallback) ?? fallback;
  }

  /** emit an event attributed to this agent's current character */
  emit(kind: Parameters<EventLog["emitEvent"]>[0], text: string, data?: Record<string, unknown>) {
    this.ev(kind, text, data);
  }

  private ev(kind: Parameters<EventLog["emitEvent"]>[0], text: string, data?: Record<string, unknown>) {
    this.log.emitEvent(kind, { agentId: this.id, playerId: this.world?.selfId ?? null, name: this.nameOf(), text, data });
  }

  /**
   * A heard line (World onHeard): our own speech echo (lastSaid, the say event), our own reading
   * aloud (the thing's words: neither), or someone else's line or a notice (memory transcript, salience).
   */
  private heardLine(world: World, h: Heard) {
    const gd = this.gd;
    if (h.speakerId === world.selfId && h.read) {
      // reading aloud from a written thing: the thing's words, not ours (not lastSaid, not a "say" event)
      this.mem.heard(`you read aloud${h.readFrom ? ` from the ${h.readFrom}` : ""}: "${h.text}"`);
    } else if (h.speakerId === world.selfId) {
      // server echo of our own speech = what was actually said (age-truncated)
      this.lastSaid = h.text;
      this.speech?.spoke(this, h.text, h.x, h.y);
    } else {
      if (h.speakerId != null) this.speech?.heard(this, h.speakerId, h.text);
      const sp0 = h.speakerId != null ? world.players.get(h.speakerId) : undefined;
      // a game notice is what the game says; speech and writing are claims (kept apart in the summary)
      if (h.notice) this.mem.notice(`"${h.text}"`);
      else {
        const pv = this.people(world)!;
        const sp = h.speakerId != null ? world.players.get(h.speakerId) : undefined;
        const who = h.speakerId != null ? (sp ? pv.label(sp) : pv.ref(h.speakerId)) : locationSpeaker(world, gd, h.x, h.y);
        this.mem.heard(`${who}${h.speakerId != null ? (h.read ? " read aloud" : " said") : ""}: ${pv.quotedSpeech(h)}`);
      }
      // TRACE_FORMAT: a food cry from a baby whose food is known and who is fed is only speech: no event, nothing urgent
      const fedCry = !!this.cfg.traceFormat && !!sp0 && world.currentAge(sp0) < 3 && babyHungry(this.viewCtx(world), sp0) === false;
      if (!fedCry) this.noteSalient(speechEvent(world, h, Date.now(), this.refIn(world), !!this.cfg.resultHints));
      this.noteSalient(fightNoticeEvent(world, h));
    }
  }

  /**
   * One login and the life it gives. endBody: reconnect-only (RLOGIN): the server hands back a body it holds for our
   * email or answers REJECTED (nothing is created); whatever body comes back that is no open life of ours is ended.
   */
  private async live(mode: "end-body" | "reconnect" | "check-birth" | void) {
    const endBody = mode === "end-body";
    const reconnectOnly = mode === "reconnect" || mode === "check-birth";
    this.status = "connecting";
    this.lifeSeq++;
    // a phrase whose life ended without its record (no playLife end ran): written as unresolved, never in the new life
    this.flushPhrase(true);
    const gd = this.gd;
    const turns = this.hooks.turns;
    const world = new World(gd, {
      onSelfDied: (reason, age) => {
        // a rolled-back body of a life that already died (endRolledBack): not a death of a life, recorded there
        if (this.endingBody) return this.poke();
        this.ev("death", `${this.nameOf() ?? this.id} died at age ${age.toFixed(1)} (${reason.replace("reason_", "")})`, { playerId: world.selfId, age, reason });
        this.poke();
      },
      onHeard: (h) => this.heardLine(world, h),
      onPlayerDied: (p) => this.noteSalient(deathEvent(world, p, Date.now(), this.refIn(world))),
      onCue: (word, wasHomesick) => this.felt(world, word, wasHomesick),
      onPosse: (killer, target) => this.noteSalient(posseEvent(world, gd, killer, target, this.posseSeen, this.round(), Date.now(), this.refIn(world))),
      // what was seen nearby goes to the note-taker's transcript (an animal's every step does not)
      onSeen: (e) => {
        const line = seenForNotes(world, gd, e, this.people(world));
        if (line) this.mem.saw(line);
      },
    }, turns ? () => turns.now() : undefined);
    world.graveBook = this.hooks.graves ?? this.ownGraves;
    this.acqLive = false;
    this.pending = [];
    this.lastSnap = null;
    this.knownKids = new Set();
    this.cryAlerted.clear();
    this.recallPointerRound = null;
    this.dangerAlerts = new Map();
    this.posseSeen = new Map();
    this.obsKeys = new Map();
    this.obsUrgent = false;
    this.babyCryRound = null;
    this.woundsSeen = new Map();
    const conn = new Connection({ host: this.cfg.oholHost, port: this.cfg.oholPort, email: this.email, reconnect: endBody, reconnectStatus: reconnectOnly });
    this.conn = conn;
    let birthLoginSent = false;
    if (this.hooks.loginFailed && !endBody && !reconnectOnly) conn.once("sent", () => { birthLoginSent = true; });
    const loginError = (e: Error) => birthLoginSent ? new UnconfirmedBirth(e.message, { cause: e }) : e;
    conn.on("message", (raw) => {
      try {
        world.handle(parseMessage(raw));
        askGraves(world, raw.type, (c) => conn.send(c));
        this.checkWorld(world);
      } catch (e) {
        console.error(this.id, "handle error", raw.type, e);
      }
    });
    conn.on("close", () => this.poke());
    conn.on("error", () => {});
    const res = await conn.connect().catch(e => { conn.close(); throw loginError(e); });
    if (this.stopped) { conn.close(); return; }
    if (res !== "ACCEPTED") {
      conn.close();
      if (mode === "reconnect" && res === "NO_RECONNECT_BODY") {
        if (this.awayFrom != null) this.hooks.notRestored?.(this, this.awayFrom);
        this.awayFrom = null;
        this.lastDied = true;
        this.hooks.reconnectMissing?.(this);
        return;
      }
      throw new Error(`login ${res}`);
    }
    this.world = world;
    this.conn = conn;
    this.body = new Body(conn, world, gd, this.hooks.turns);
    this.body.resultHints = !!this.cfg.resultHints;
    this.body.turnMs = this.clock.cycleMs;
    this.body.interrupt = () => this.urgentSinceActionStart();
    // results name people (and graves) as this character knows them
    this.body.who = (id, fallback) => this.cfg.traceFormat ? shortRef(this.viewCtx(world), id, fallback ?? "someone") : this.people(world)!.ref(id, fallback ?? (this.cfg.personNames ? "someone" : `#${id}`));
    // PERSON_NAMES: the game's pointer notices ("Your leader is ...", a new baby in the family) name people the same way
    if (this.cfg.personNames) world.personRef = (id) => this.cfg.traceFormat ? shortRef(this.viewCtx(world), id) : this.people(world)!.ref(id, "someone");
    this.body.tileName = (x, y) => thingName(world, gd, this.people(world)!, x, y);
    // where people walk (docs/data-format.md, positions.jsonl)
    this.body.onWalk = (from, to) => this.log.write("positions.jsonl", { t: Date.now(), kind: "walk", id: world.selfId, from, to });

    // wait for our first PU
    for (let i = 0; i < 50 && !world.self; i++) await sleep(100);
    const me = world.self;
    if (!me) { conn.close(); throw loginError(new Error("no self PU after login")); }
    await sleep(500); // let lineage/name messages land
    if (this.stopped || conn.closed) { conn.close(); throw loginError(new Error("connection closed before body was ready")); }

    const isEve = me.ancestors.length === 0;
    const age = world.currentAge(me);
    // the server resumed a still-living body for our email: a reconnect, not a birth. The player id alone is not enough:
    // a game server restarted without its saves hands out ids from the start again, so the body must also have been
    // age 0 at the same time
    const born = this.birthOf(world);
    const prevBody = this.lastPlayerId === me.id && !this.lastDied;
    const sameAsBefore = prevBody && sameBirthOf(this.lastBirth, born);
    // our living character's id, but another body: that character was not given back
    const otherBody = prevBody && !sameAsBefore;
    const awayFrom = this.awayFrom;
    const lossMark = this.lossMark;
    const serverDown = this.serverDownSeen;
    this.serverDownSeen = false;
    this.awayFrom = null;
    this.awayUnreachable = false;
    this.lossMark = null;
    this.reconnectTries = 0;
    // out of reach, and the server gave us another body: the character we lost touch with was not given back
    if (awayFrom != null && (awayFrom !== me.id || otherBody)) this.hooks.notRestored?.(this, awayFrom);
    const hinted = otherBody ? null : this.hooks.reconnect?.(this, me.id, age, born?.game ? born.t : null);
    if (hinted && "ended" in hinted) return this.endRolledBack(world, conn, me.id, hinted.ended);
    // a login only meant to end a body: a body that is no open life of ours is ended too, never played as a new life
    if (endBody && !hinted && !sameAsBefore) return this.endRolledBack(world, conn, me.id, "(unknown)");
    const resumed = hinted === undefined ? (sameAsBefore ? { lifeIndex: this.lifeIndex } : null) : hinted;
    this.lastPlayerId = me.id;
    this.lastDied = false;
    this.lastBirth = born;
    // whom this character knows: kept across a same-process reconnect, reloaded after a restart, empty for a new life
    if (!resumed) this.acq.reset(me.id);
    else if (!(sameAsBefore && this.acq.playerId === me.id)) this.acq.restore(me.id);
    this.acqLive = true;
    this.acq.sync(world);
    // what it chose to remember: kept across a same-process reconnect, reloaded after a restart (a new life resets it below)
    if (resumed && !(sameAsBefore && this.kept.playerId === me.id)) this.restoreKept(world, me.id);
    // when this life last thought at length: kept across a same-process reconnect, reloaded after a restart, none for a new life
    if (!resumed) {
      this.thinkCooldown.reset(me.id);
      this.lastSayGameS = -Infinity;
    }
    else if (!sameAsBefore) this.thinkCooldown.restore(me.id);
    // THINK_NUDGE_ON_REPEAT: the run of repeats and the nudge's gap belong to one life (kept across a same-process
    // reconnect)
    if (!sameAsBefore) {
      this.repeatRun = null;
      this.cycleTrail = [];
      this.repeatNudgeAt = -Infinity;
      this.repeatShown = null;
    }
    if (resumed) {
      this.lifeIndex = resumed.lifeIndex ?? Math.max(1, this.lifeIndex);
      this.status = "alive";
      let memory: ResumeInfo["memory"] = "kept", mark = lossMark, stepsCut = 0, clean = false;
      if (!sameAsBefore) {
        // a new process: the year lines are reloaded, and the short-term state from the last save (resumestate.ts)
        this.mem.reset();
        if (this.yearsOn) this.mem.restoreYears(me.id);
        this.history = [];
        this.lastSearch = null;
        this.goal = null;
        this.goalSetAt = null;
        this.lastGoalReminderAt = null;
        const r = this.restoreState(world, me.id);
        memory = r.st ? "restored" : "lost";
        // only a save from a graceful stop or from the moment the connection dropped is exact; after a crash the body may
        // have moved since the last save by its own actions (the game server kept running), so it is not compared
        mark = r.st?.clean || r.st?.bodyExact ? r.st.body : null;
        stepsCut = r.stepsCut;
        clean = r.st?.clean ?? false;
      }
      // (a same-process reconnect keeps stageAge as it was: a step passed during the reconnect is shown at the next
      // decision)
      this.lifeTurn0 = null;
      this.ev("system", `${this.id} reconnected to ${this.nameOf() ?? `#${me.id}`} (age ${age.toFixed(0)})`, {
        reconnect: true, playerId: me.id, motherId: me.ancestors[0] ?? null, eve: isEve, generation: me.ancestors.length + 1, lifeIndex: this.lifeIndex,
        x: me.x, y: me.y, age: Math.round(age * 100) / 100, female: me.female, displayId: me.displayId,
      });
      this.log.write("lives.jsonl", { t: Date.now(), agentId: this.id, lifeIndex: this.lifeIndex, playerId: me.id, reconnect: true, x: me.x, y: me.y });
      this.hooks.resumed?.(this, { playerId: me.id, sameProcess: sameAsBefore, changed: bodyChanges(mark, this.bodyMark(world)), memory, stepsCut, clean, ...(serverDown ? { serverDown: true } : {}) });
      this.route = this.hooks.openLife?.(this, me.id) ?? null;
      await this.playLife(world, conn);
      return;
    }

    this.lifeIndex = Math.max(this.lifeIndex, this.hooks.lastLifeIndex?.(this) ?? 0) + 1;
    this.status = "alive";
    // persistent memory carries the last life's memory over: what it chose to remember (and the yearly notes if on)
    const carried = [...this.memory, ...this.kept.texts];
    if (this.cfg.memoryMode === "persistent" && carried.length) {
      this.pastLifeNotes.push(...carried);
      this.pastLifeNotes = this.pastLifeNotes.slice(-30);
    }
    this.mem.reset(this.yearsOn ? me.id : undefined);
    this.kept.reset(me.id);
    this.history = [];
    this.historyN = 0;
    this.stageAge = null;
    this.lastReflexGameS = null;
    this.lifeTurn0 = null;
    this.pendingTick = null;
    this.lastSearch = null;
    this.goal = null;
    this.goalSetAt = null;
    this.lastGoalReminderAt = null;
    this.lastThought = this.lastAction = this.lastSaid = null;
    this.recentThoughts = [];
    this.trace = this.cfg.traceFormat ? emptyTrace() : null;
    this.traceNew = !!this.cfg.traceFormat;
    this.traceNotices = [];
    const nudge = this.nudgeRecord(me.id);
    this.ev("birth", isEve ? `${this.id} appeared as an Eve (age ${age.toFixed(0)})` : `${this.id} was born to mother #${me.ancestors[0]}`, {
      playerId: me.id, motherId: me.ancestors[0] ?? null, eve: isEve, generation: me.ancestors.length + 1, lifeIndex: this.lifeIndex, x: me.x, y: me.y,
      age: Math.round(age * 100) / 100, female: me.female, displayId: me.displayId, ...nudge,
      // turn clock: when this body was age 0 on the server's game clock (LifeBook tells a recycled player id apart by it)
      ...(born?.game ? { bornGame: Math.round(born.t * 1000) / 1000 } : {}),
    });
    this.log.write("lives.jsonl", { t: Date.now(), agentId: this.id, lifeIndex: this.lifeIndex, playerId: me.id, eve: isEve, motherId: me.ancestors[0] ?? null, eveId: me.eveId, x: me.x, y: me.y, ...nudge });
    // the birth is recorded (LifeStore, genome drawn): route the life before its first model call
    this.route = this.hooks.openLife?.(this, me.id) ?? null;
    await this.playLife(world, conn);
  }

  /**
   * The login landed in a body whose life our records saw die: the game server came back from a save taken before that
   * death (kill -9 within its save interval). That body is a rollback artefact: it is ended at once (DIE, which
   * player-saves.patch accepts from a player restored from a save, at any age), recorded, and the slot goes on as after a
   * death. Without the server's support (an older build) the body stays and the connection is closed (recorded too).
   */
  private async endRolledBack(world: World, conn: Connection, playerId: number, lifeId: string) {
    this.endingBody = true;
    try {
      if (this.hooks.rollbackCleanup) {
        this.hooks.rollbackCleanup(this, true);
        const turns = this.hooks.turns;
        if (turns) await (turns.mutationWindow?.() ?? turns.actWindow());
        if (this.stopped) return;
      }
      conn.send("DIE 0 0");
      for (let i = 0; i < 50 && !world.dead && !conn.closed; i++) await sleep(100);
      const ended = world.dead;
      this.ev("system", `${this.id}: the game server gave back the body of ${lifeId}, a life that had already died (a rollback); ${ended ? "it was ended" : "it could not be ended"}`, { rollbackBody: true, playerId, lifeId, ended });
      this.hooks.rollbackBody?.(this, { playerId, lifeId, ended });
    } finally {
      this.hooks.rollbackCleanup?.(this, false);
      this.endingBody = false;
      this.lastPlayerId = playerId;
      this.lastDied = true;
      this.route = null;
      conn.close();
      this.status = "dead";
    }
  }

  /** decide/act until the character dies or the connection drops */
  private async playLife(world: World, conn: Connection) {
    if (this.hooks.turns) {
      // turn clock: the coordinator calls decideTurn / actTurn; death or a dropped connection pokes us
      while (!this.stopped && !world.dead && !conn.closed) await this.sleepInterruptible(1000);
    }
    while (!this.stopped && !world.dead && !conn.closed) {
      const t0 = Date.now();
      await this.turn();
      await this.betweenTurns(t0);
    }
    this.lastDied = world.dead;
    // a phrase said on the life's last turn: its record now, from this life's world, with this life's id and name
    if (this.pendingPhrase?.world === world) this.flushPhrase();
    // (without the turn clock a restore shifts the birth instant by the time since: sameBirthOf)
    if (this.lastBirth) this.lastBirth.seenAt = this.lastBirth.game ? this.lastBirth.seenAt : world.now() / 1000;
    this.dropThinking();
    const lost = !world.dead && !this.stopped && world.selfId != null;
    if (lost) {
      // out of reach until we log back in: with the turn clock the world holds meanwhile (TurnStatus.away)
      this.awayFrom = world.selfId;
      this.lossMark = this.bodyMark(world);
      // the action list running now ends here (it never continues on the next connection): told once, truthfully
      this.listCut();
      // the body as the world had it when the connection dropped (the world holds meanwhile, or the server died):
      // compared with what comes back even if this process restarts before the reconnect
      this.saveState(false, true);
      this.ev("system", `${this.id} lost connection`, { playerId: world.selfId, lostConnection: true });
      this.hooks.connectionLost?.(this, world.selfId!);
    }
    if (world.selfId != null) this.hooks.closeLife?.(this, world.selfId, world.dead);
    this.route = null;
    conn.close();
    this.status = "dead";
    if (!lost && !(this.hooks.loginFailed && this.cfg.turnClock)) await sleep(3000);
  }

  private poke() {
    this.wake?.();
  }

  /**
   * The connection dropped with an action list running: one history line says which steps did not run, and the step in
   * flight, if any, that it was cut short (its result unknown). The list itself stops at its next check (runSteps).
   */
  private listCut() {
    const left = this.stepsLeft;
    if (!left.length) return;
    const inFlight = this.stepOpen;
    const [first, ...rest] = left;
    // ACTION_LIST=0: one action, so "this action" (never "steps")
    const one = this.cfg.actionList === false;
    if (inFlight) {
      this.record(first, `cut short: you lost touch with the world during this ${one ? "action" : "step"}; look again at what you hold and where you are`, false);
      if (rest.length) this.record(`(not done: ${rest.join(", ")})`, "skipped: you lost touch with the world before these steps ran", false);
    } else this.record(`(not done: ${left.join(", ")})`, `skipped: you lost touch with the world before ${one ? "this action" : "these steps"} ran`, false);
    this.stepsLeft = [];
    this.stepOpen = false;
  }

  private get alive() {
    return !this.stopped && !!this.world && !this.world.dead && !this.conn?.closed;
  }

  /**
   * Still the connection this work started on: alive, and no reconnect since (live() counts every login in lifeSeq). Work
   * begun before a dropped connection (an action list, a wait, a craft, a walk) stops when this turns false, so two action
   * lists never run on one body after a reconnect.
   */
  private sameConn(gen: number): boolean {
    return this.alive && this.lifeSeq === gen;
  }

  /**
   * Pause between decisions. Always at least the minimum interval
   * (decisionIntervalMs; babyDecisionIntervalMs under age 2). A baby with
   * nothing new happening then idles until a salient event or babyIdleMaxMs,
   * so babies don't poll the model for nothing.
   */
  private async betweenTurns(t0: number) {
    const w = this.world!;
    const self = w.self;
    const age = self ? w.currentAge(self) : 0;
    const minMs = age < 2 ? this.cfg.babyDecisionIntervalMs : this.cfg.decisionIntervalMs;
    while (this.alive && Date.now() - t0 < minMs) await sleep(Math.min(250, minMs - (Date.now() - t0)));
    if (age < BABY_AGE && !this.pending.length && this.alive) {
      const rest = this.cfg.babyIdleMaxMs - (Date.now() - t0);
      if (rest > 0) await this.sleepInterruptible(rest);
    }
  }

  /**
   * The server's private cue over our head (World onCue): the stream shows it as an
   * emote (a "+WORD+" say); for the agent it is a feeling, never something it said
   * (not in HEARD, not lastSaid). Homesick: told once, and why; not what it means for births.
   */
  private felt(world: World, word: string, wasHomesick: boolean) {
    const me = world.self;
    const [x, y] = me ? world.posOf(me) : [0, 0];
    this.speech?.spoke(this, `+${word}+`, x, y);
    let text: string | null = null;
    if (word === "HOMESICK") text = homesickNotice(world.homesick);
    else if (word === "HOME" && wasHomesick) text = "You no longer feel homesick: you are back in your family's homeland.";
    if (!text) return;
    this.record("(feeling)", text, false);
    this.mem.notice(text);
    if (word === "HOMESICK") this.noteSalient({ reason: text, urgent: false, t: Date.now() });
  }

  /** Queue a salient event; it wakes an idle agent (the minimum interval still applies). */
  noteSalient(s: Salient | null | undefined) {
    if (!s) return;
    // TRACE_FORMAT: her own baby's hungry crying is urgent once per hungry spell (cryCheck); a further cry in the same
    // spell is still told, but does not end a wait, stop a thinking turn or keep her from thinking
    const cryId = this.cfg.traceFormat && s.urgent && !s.notWhileThinking ? /^cry:(\d+)$/.exec(s.key ?? "") : null;
    if (cryId) {
      if (this.cryAlerted.has(Number(cryId[1]))) s = { ...s, urgent: false, key: undefined };
      else this.cryAlerted.add(Number(cryId[1]));
    }
    if (s.key?.startsWith("cry:") && !s.notWhileThinking) this.babyCryRound = this.round();
    this.pending.push(s);
    this.salientCount++;
    if (this.pending.length > PENDING_MAX) this.pending.shift();
    // an urgent event pulls the agent out of a thinking turn at once (it stays in pending: JUST HAPPENED on return), except
    // its own baby crying in its arms (holding nurses it). No repeat exemption: a think can't start while an urgent event,
    // a dangerous animal close by or an unheld crying baby is around (thinkBlock), so anything urgent now is news
    if (s.urgent && !s.notWhileThinking && this.thinkJob && !this.thinkJob.ended) this.interruptThinking(this.thinkJob, s.reason);
    this.poke();
  }

  /** After each server message: food thresholds, being picked up / put down, our newborns. */
  private checkWorld(w: World) {
    const me = w.self;
    if (!me) return;
    if (this.acqLive) this.acq.sync(w);
    const snap = snapshot(w);
    for (const e of bodyEvents(this.lastSnap, snap, w, Date.now(), this.refIn(w), this.gd)) this.noteSalient(e);
    this.lastSnap = snap;
    for (const p of w.players.values()) {
      if (p.ancestors[0] !== me.id || this.knownKids.has(p.id)) continue;
      this.knownKids.add(p.id);
      this.bornSinceDecision = true;
      // PERSON_NAMES: the baby as the mother names it; off, "#id" exactly as before (a reconnect sees a named baby too)
      this.noteSalient(birthEvent(w, p, Date.now(), this.cfg.personNames ? this.refIn(w) : undefined));
    }
    if (w.dead) {
      this.dropThinking();
      return this.poke();
    }
    if (this.cfg.traceFormat) this.cryCheck(w, me);
    const radius = this.cfg.dangerAlertTiles ?? 5;
    if (radius > 0) {
      for (const e of dangerEvents(w, this.gd, this.dangerAlerts, this.round(), { radius, cooldownRounds: this.cfg.dangerAlertCooldownRounds ?? 5, thinking: this.thinkingNow, ...(this.cfg.traceFormat ? { from: this.body?.walkingAt() ?? null } : {}) })) this.noteSalient(e);
    }
    for (const e of othersWoundEvents(w, this.gd, this.woundsSeen, PEOPLE_RADIUS, Date.now(), this.refIn(w))) this.noteSalient(e);
  }

  /**
   * TRACE_FORMAT: her own baby (under 3, out of her arms) has become hungry: an urgent event, as "your baby crying" is on
   * the page, so it ends her wait early and pulls her out of a thinking turn. Once per hungry spell: the spell ends when
   * the baby is known not to be hungry or is in the arms of a woman who can nurse.
   */
  private cryCheck(w: World, me: Player) {
    const c = this.viewCtx(w);
    for (const id of this.cryAlerted) {
      const p = w.players.get(id);
      if (!p || w.currentAge(p) >= 3 || nurses(w, w.carrierOf(p)) || babyHungry(c, p) === false) this.cryAlerted.delete(id);
    }
    for (const p of w.players.values()) {
      if (p.ancestors[0] !== me.id || w.currentAge(p) >= 3 || this.cryAlerted.has(p.id) || me.held.id === -p.id) continue;
      if (babyHungry(c, p) !== true) continue;
      const who = shortRef(c, p.id);
      this.noteSalient({ reason: `${who === "your baby" ? who : `your baby ${who}`} is crying with hunger`, urgent: true, t: Date.now(), key: `cry:${p.id}` });
    }
  }

  /** Game progress for event cooldowns and repeat nudges. */
  private round(): number {
    const t = this.hooks.turns;
    if (t) return t.acts?.() ?? Math.floor(t.now() / this.clock.cycleMs);
    return Math.floor(Date.now() / Math.max(1, this.cfg.decisionCycleMs || 8000));
  }

  /**
   * Mark the start of an action: the repeatable events (Salient.key) in the observation its decision was made from (under
   * JUST HAPPENED, or a dangerous animal within DANGER_ALERT_TILES then) are "known" for it. A repeat of one of them
   * stops the action only if it came closer than it was then; anything else always does.
   */
  private startAction(): number {
    this.knownAtStart = new Map(this.obsKeys);
    return (this.actionStartedAt = Date.now());
  }

  /**
   * Does this event stop the current action (a walk, the rest of an action list)? Any event without a key does; a
   * repeat of something known at the action's start (a chasing animal re-alerted every round, a baby crying again, the
   * same attacker) does only when it is closer than it was then. A repeat is still shown under JUST HAPPENED.
   */
  private interrupts(p: Salient): boolean {
    if (!p.key || !this.knownAtStart.has(p.key)) return true;
    const was = this.knownAtStart.get(p.key);
    return p.d != null && was != null && p.d < was;
  }

  private urgentSinceActionStart(): string | null {
    const u = this.pending.find((p) => p.urgent && p.t >= this.actionStartedAt && this.interrupts(p));
    return u ? u.reason : null;
  }

  private sleepInterruptible(ms: number) {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wake = () => {
        this.wake = null;
        done();
      };
    });
  }

  /** One observe -> decide -> act cycle (own pacing; with the turn clock see decideTurn / actTurn). */
  private async turn() {
    this.body!.syncForce();
    if (this.reflexDue() && (await this.reflex())) return;

    if (this.llm.overBudget) {
      await this.sleepInterruptible(10000);
      return;
    }
    const d = await this.think();
    if (!d) {
      // infrastructure failures (HTTP errors, outages, backoff) are logged only: they are not
      // the character's experience and must never reach the model's observation
      await this.sleepInterruptible(3000);
      return;
    }
    await this.apply(d);
  }

  // --- turn clock (TurnAgent): the coordinator decides when we think and act

  turnStatus(): TurnStatus {
    const w = this.world;
    const me = w?.self;
    const ready = this.alive && this.status === "alive" && !!me && !!this.body;
    // away also in the moment between the connection closing and playLife noticing it (awayFrom is set there): the world
    // must not open a window for a character it can no longer reach
    const dropped = !ready && this.status === "alive" && !!w && !w.dead && w.selfId != null && !!this.conn?.closed;
    const away = !ready && !this.stopped && (this.awayFrom != null || dropped);
    return {
      ready, life: this.lifeSeq, baby: ready && w!.currentAge(me!) < BABY_AGE, news: this.pending.length > 0, away,
      char: away ? this.awayFrom ?? w?.selfId ?? null : ready ? me!.id : null, stale: this.bornSinceDecision,
      ...(away && this.awayUnreachable ? { unreachable: true } : {}),
    };
  }

  /** Decide phase (world frozen): the starving reflex or one model call. null = nothing to do this turn. */
  async decideTurn(): Promise<TurnPlan | null> {
    if (!this.alive || !this.body || !this.world?.self) return null;
    // back from a thinking turn: its reply (waited for until its deadline) is applied before this turn's observation
    if (this.thinkJob) await this.returnFromThinking(this.thinkJob);
    if (!this.alive || !this.body || !this.world?.self) return null;
    this.decidedRound = this.hooks.turns?.n?.() ?? -1;
    this.bornSinceDecision = false;
    this.noneWhy = "failed";
    this.timedOut = false;
    // the world went on without us for some turns (we could not act): said once, truthfully, before this observation
    if (this.missedSince > 0) {
      const n = this.missedSince;
      this.missedSince = 0;
      this.record("(could not act)", `the world went on for ${n} turn${n === 1 ? "" : "s"} without you: you could not act meanwhile; look again at where you are and what you hold`, false);
    }
    this.body.syncForce();
    if (this.reflexDue()) return { kind: "reflex" };
    // no call possible now: the run's spend cap or the daily cap (the run pauses for it), or the shared backoff after
    // provider failures (an outage: the world holds)
    if (this.llm.overBudget) {
      const stopped = this.llm.overRunBudget ? "the run's spend cap (MAX_COST_USD) stopped model calls" : this.llm.pausedReason ? `model calls are paused: ${this.llm.pausedReason}` : null;
      this.problem = stopped ?? `the model is backing off after provider errors (last: ${this.llm.health?.status().lastError ?? "unknown"})`;
      return null;
    }
    return this.think();
  }

  /** TurnAgent.whyNone: why the last decideTurn() returned null ("refused" / "adapter": this life's own cause; "failed": transport) */
  whyNone(): "failed" | "adapter" | "refused" {
    return this.noneWhy;
  }

  /** TurnAgent.lastTimedOut: the last decision call failed by timing out */
  lastTimedOut(): boolean {
    return this.timedOut;
  }

  /** TurnAgent.lastProblem: the last error behind a missing decision */
  lastProblem(): string | null {
    return this.problem;
  }

  /** TurnAgent.missedTurn: an act window ran without our decision (the world went on without us) */
  missedTurn() {
    this.missedSince++;
  }

  /** TurnAgent.discard: a decision kept through a hold is dropped unused; what its observation showed is shown again */
  discard(plan: TurnPlan) {
    // TRACE_FORMAT: the call is in the conversation, so its result must say it did not run
    if (plan.kind === "reply" && this.cfg.traceFormat && this.trace) this.trace.results.push("Nothing happened: play was interrupted before your action ran.");
    if (plan.kind === "reflex" || !plan.consumed?.length) return;
    this.pending = [...plan.consumed, ...this.pending].slice(-PENDING_MAX);
  }

  /** Act phase: run the decision (its steps wait for act windows; a long walk spans several). */
  async actTurn(plan: TurnPlan): Promise<void> {
    const gen = this.lifeSeq;
    if (!this.alive) return;
    await this.hooks.turns?.actWindow();
    if (!this.sameConn(gen)) return;
    if (this.pendingTick) {
      const p = this.pendingTick;
      this.pendingTick = null;
      if (!this.llm.overBudget) this.mem.tick(p.now, p.age);
    }
    this.body!.syncForce();
    if (plan.kind === "reflex") await this.reflex();
    else await this.apply(plan);
    if (this.sameConn(gen)) this.saveState();
  }

  /**
   * Reflex: about to starve -> grab the nearest hand-pickable food and eat (puts
   * a carried baby down and picks it back up). Logged as a reflex so analysis can
   * separate it from LLM decisions. The turn clock measures its cooldown in server game seconds.
   */
  private reflexDue(): boolean {
    const world = this.world!;
    const me = world.self!;
    if (!(world.food <= 2 && world.food < world.foodCapacity && world.currentAge(me) >= 3)) return false;
    if (!this.hooks.turns) return world.now() - this.lastReflexAt > 20_000;
    const now = this.gameTimeNow();
    // A server restored to before the action has not spent that cooldown.
    return this.lastReflexGameS == null || now < this.lastReflexGameS || now - this.lastReflexGameS >= 20;
  }

  /** Runs the reflex; false = no food in reach (then the model decides, e.g. to travel). */
  private async reflex(): Promise<boolean> {
    this.decisionTrimmed = false;
    if (this.hooks.turns) {
      this.lastReflexGameS = this.gameTimeNow();
      this.saveState(); // a process restart during a multi-window forage keeps the cooldown
    } else this.lastReflexAt = this.world!.now();
    const before = this.actionContext();
    const r = await this.body!.forage();
    if (this.cfg.traceFormat) {
      const me = this.world?.self;
      this.traceStep = { from: before.from, to: me ? this.world!.posOf(me) : null, heldBefore: before.heldBefore };
    }
    this.record("forage (reflex: starving)", r);
    this.ev("action", `reflex forage -> ${r}`, { reflex: true, ...this.actionData(before) });
    return !r.startsWith("no food");
  }

  /** Observe and call the model. null = the call failed or was held (logged only). */
  private async think(): Promise<Decision | null> {
    // a special phrase said last turn without waiting: its record, now that the server's answers are in
    this.flushPhrase();
    // THINK_NUDGE_ON_REPEAT: shown on this decision or not at all (set again only by repeatNudgeLine below); a value left
    // from an earlier decision would log this one as a repeat nudge and let its think in under the cooldown
    this.repeatShown = null;
    // the decision's hard deadline counts from here, the start of the decide phase (adapter wait included)
    const deadline = this.callDeadline();
    // the life's model (STUDY_ARM): wait a little for its adapter; if it isn't ready, hold this turn: no
    // call, nothing consumed or shown to the agent (never the base model in its place)
    let route: LifeRoute | null = null;
    if (this.route) {
      route = await this.route.wait(this.cfg.adapterWaitMs ?? 15_000);
      if (!route) {
        this.noneWhy = "adapter";
        this.problem = this.route?.problem?.() ?? "adapter not ready";
        this.route?.held();
        this.log.write("llm.jsonl", { t: Date.now(), agentId: this.id, playerId: this.world?.selfId ?? null, lifeIndex: this.lifeIndex, held: "adapter not ready", ...this.thinkingField(), ...this.callTags(null) });
        return null;
      }
      if (!this.alive || !this.body || !this.world?.self) return null;
    }
    const world = this.world!;
    const me = world.self!;
    // LIFE_STAGES: a step of life passed since the last decision (shown under JUST HAPPENED with this observation)
    if (this.cfg.lifeStages) this.checkLifeStage(world, me);
    // what woke us / happened since the last decision
    const consumed = this.pending.splice(0);
    const alerts = consumed.map((s) => s.reason);
    this.observed(world, consumed);
    // a year's summary in the background (fire and forget: never awaited here)
    // SUMMARY_AT_ACT (turn clock): the year line's call starts at the next act window, not inside this decide phase
    if ((this.cfg.memorySummary || this.yearsOn) && !this.llm.overBudget) {
      if (this.cfg.summaryAtAct && this.hooks.turns) this.pendingTick = { now: world.now(), age: world.currentAge(me) };
      else this.mem.tick(world.now(), world.currentAge(me));
    }
    const obsWorldT = world.now();
    // THINK_NUDGE=1: on a nudge's decision its line takes the hint line's place. Decided before the observation is built:
    // a repeat nudge may be shown inside the thinking cooldown, and then the observation leaves out the cooldown's "not
    // now" line (the think it suggests is accepted inside the cooldown: startThinking)
    const nudge = this.nudgeLine() ?? this.repeatNudgeLine();
    // TRACE_FORMAT: the decision is the next message of this life's conversation (docs/trace-format.md)
    if (this.cfg.traceFormat) return this.traceDecision(world, consumed, nudge, route, deadline, obsWorldT);
    // Hide availability notices in the pilot without altering the checks used to schedule nudges or start a call.
    const cooldownNote = !this.cfg.exclusiveActions && !this.repeatShown;
    let obs = this.observation(world, alerts, cooldownNote);
    const obsBuiltAt = Date.now(); // turn timing for calibration: observation built -> action dispatched
    // what the model is about to see; checked again when its action runs (staleness)
    this.seen = seenSnapshot(world, world.now());
    const child = world.currentAge(me) < BABY_AGE;
    this.goalNudgeShown = false;
    if (this.hooks.reviewGoal && this.cfg.exclusiveActions && this.thinkOn && !child && this.goal && this.goalSetAt != null) {
      const goal = this.goal, goalSetAt = this.goalSetAt;
      const canNudge = !nudge && this.thinkAvailable();
      const suggest = await this.hooks.reviewGoal({
        agentId: this.id, playerId: me.id, lifeIndex: this.lifeIndex, round: this.roundField().round ?? this.historyN,
        committedWindows: this.hooks.turns?.acts?.(),
        goal, goalSetAt, lastGoalReminderAt: this.lastGoalReminderAt, worldTime: obsWorldT, history: this.history, canNudge,
        nearbyActivity: () => {
          const people = this.people(world)!;
          return {
            seen: world.seen, heard: world.heard,
            describeSeen: (event) => seenText(world, this.gd, event, people),
            speaker: (id) => people.ref(id),
          };
        },
      });
      this.goalNudgeShown = suggest && canNudge && this.world === world && this.goal === goal && this.goalSetAt === goalSetAt && this.thinkAvailable();
      if (this.goalNudgeShown) this.lastGoalReminderAt = obsWorldT;
    }
    const goalHint = this.hooks.goalReviewHint ?? 'You can choose "think" to review your goals and decide what to work on next.';
    const hint = nudge ?? (this.goalNudgeShown ? goalHint : this.thinkHintLine());
    // Log the choice context at prompt time, before the game can change. Never send it to the model.
    // Exclude babies and turns with thinking disabled. Repeat nudges can override the normal cooldown.
    const thinkContext = this.cfg.exclusiveActions && this.thinkOn && !child
      ? this.nudgeShown ? "scheduled" : this.repeatShown ? "repeat" : this.goalNudgeShown ? "goal" : hint ? "hint" : this.thinkAvailable() ? "open" : "blocked"
      : undefined;
    const ending = hint && this.cfg.exclusiveActions
      ? `\n\n${hint} ${NUDGED_REPLY_FORMAT}`
      : (hint ? `\n\n${hint}` : "") + "\n\n" + decisionQuestion(this.cfg.exclusiveActions);
    const messages: ChatMessage[] = [
      { role: "system", content: systemPromptFor(this.cfg, this.hooks.personality?.(me.id) ?? null, { child, assignedFounderSurnames: this.founderNamingMode(world) }) },
      { role: "user", content: obs + ending },
    ];
    let llmRes: LlmResult | undefined;
    /** the context guard: the provider refused the observation as too long; this is its error, and a shorter one was sent */
    let trimmedFor: string | null = null;
    try {
      try {
        llmRes = await this.decide(messages, route, deadline);
      } catch (e0) {
        if (!contextLengthError(e0)) throw e0;
        // the prompt plus the reply's budget is over the model's context: the same decision once more, at once and within
        // the same deadline, on a shorter observation (fewer history lines and memories); recorded, never a held turn
        trimmedFor = describeLlmError(e0);
        obs = this.observation(world, alerts, cooldownNote, true);
        messages[1] = { role: "user", content: obs + ending };
        llmRes = await this.decide(messages, route, deadline);
      }
    } catch (e) {
      // a passed deadline (the reply never came) is a failed call like any other: nothing reaches the agent; with the
      // turn clock the turn is held and it is asked again (docs/turn-clock.md "Failures": the cause decides the bound)
      this.log.write("llm.jsonl", { t: Date.now(), agentId: this.id, playerId: world.selfId, lifeIndex: this.lifeIndex, ...this.roundField(), ...this.thinkingField(), ...this.nudgeField(), error: String(e), ...(e instanceof LlmDeadlineError ? { deadline: true } : {}), ...(trimmedFor ? { contextTrimmed: trimmedFor } : {}), ...this.callTags(route) });
      // the model never answered this observation: what happened since the last decision is shown again next time
      this.pending = [...consumed, ...this.pending].slice(-PENDING_MAX);
      this.problem = describeLlmError(e);
      // the provider refused this request for what it is (a 4xx: an over-long prompt, invalid weights): this life's own
      // cause, bounded by the turn clock; anything else is transport (an outage, no bound)
      this.noneWhy = lifeCauseError(e) ? "refused" : "failed";
      this.timedOut = e instanceof LlmDeadlineError || (e instanceof LlmStreamError && e.kind === "stalled") || describeLlmError(e) === "timed out";
      return null;
    }
    const parsed = this.cfg.exclusiveActions ? parseExclusiveReply(llmRes.text) : parseReply(llmRes.text);
    // Keep the original answer. Earlier pilot builds rejected a bare option, so mark these for replay.
    const bare = this.cfg.exclusiveActions && parsed.ok && typeof parsed.value.type === "string" && !("action" in parsed.value);
    this.log.write("llm.jsonl", {
      t: Date.now(), agentId: this.id, playerId: world.selfId, lifeIndex: this.lifeIndex, ...this.roundField(),
      ...this.thinkingField(), ...this.nudgeField(), ...(thinkContext ? { thinkContext } : {}), ...(bare ? { bareAction: true } : {}),
      observation: obs, reply: llmRes.text, ...llmLogFields(llmRes, this.log.dir ?? null), finishReason: llmRes.finishReason,
      ...(trimmedFor ? { contextTrimmed: trimmedFor } : {}),
    });
    // the ordinary replies' alarm: unreadable or cut off counts as failed (a parser or grammar fault can't run unnoticed)
    const cutOff = llmRes.finishReason === "length" || llmRes.finishReason === "max_tokens";
    this.llm.replyHealth?.record("single", parsed.ok && !cutOff, parsed.ok ? "reply cut off (finish reason length)" : parsed.reason);
    this.llm.replyQuality?.reply(this.id, !parsed.ok, cutOff);
    if (this.llm.replyHealth) this.llm.replyHealth.sample = messages;
    if (!parsed.ok) return { kind: "unparseable", reason: parsed.reason, cut: llmRes.finishReason === "length", consumed };
    return { kind: "reply", reply: parsed.value as Record<string, any>, obsBuiltAt, obsWorldT, consumed, ...(trimmedFor ? { trimmed: true } : {}) };
  }

  /** THINK_NUDGE=1: decision lines say whether the nudge was shown on that decision */
  private nudgeField(): { nudge?: boolean; repeatNudge?: boolean } {
    return { ...(this.cfg.thinkNudge ? { nudge: this.nudgeShown } : {}), ...((this.cfg.thinkNudgeOnRepeat ?? 0) > 0 ? { repeatNudge: !!this.repeatShown, ...(this.repeatShown?.cycle ? { repeatCycle: true } : {}) } : {}) };
  }

  /** decision lines (replies, errors, held turns) made with LLM_ORDINARY_THINKING=off say so */
  private thinkingField(): { thinking?: "off"; exclusiveActions?: true } {
    return { ...(this.cfg.llmOrdinaryThinking === "off" ? { thinking: "off" as const } : {}), ...(this.cfg.exclusiveActions ? { exclusiveActions: true as const } : {}) };
  }

  /**
   * What the observation a decision is made from shows: its repeatable events (known for the decision's actions:
   * startAction) and whether any of its events is urgent (no thinking turn starts from it).
   */
  private observed(world: World, consumed: Salient[]) {
    this.obsKeys = new Map<string, number | null>([...dangerKeysNear(world, this.gd, this.cfg.dangerAlertTiles ?? 5), ...consumed.filter((c) => c.key).map((c) => [c.key!, c.d ?? null] as [string, number | null])]);
    this.obsUrgent = consumed.some((c) => c.urgent && !c.notWhileThinking);
  }

  /** the turn clock's round now, for llm.jsonl lines ({} without the turn clock) */
  private roundField(): { round?: number } {
    const n = this.hooks.turns?.n?.();
    return n != null ? { round: n } : {};
  }

  /**
   * The observation as the model sees it (no side effects: nothing consumed, no memory tick): the world, then (thinking
   * turns on, `cooldownNote`) when it can next think at length, then the given alerts under JUST HAPPENED.
   */
  private observation(world: World, alerts: string[], cooldownNote: boolean, short = false): string {
    const body = this.body!;
    const me = world.self!;
    const food = body.foodSources();
    // the food the observation names (its three nearest): what a later "no food here" hint may point back to
    for (const f of food.slice(0, 3)) world.foodShown.set(`${f.x},${f.y}`, { x: f.x, y: f.y, id: f.id });
    let obs = buildObservation(world, this.gd, {
      recipeHints: this.cfg.recipeHints,
      obsTrims: this.cfg.obsTrims,
      // short: the context guard's retry after the provider refused the prompt as too long: the latest few history lines,
      // memories and thoughts only (OBS_SHORT_*); the world itself is shown in full
      history: short ? this.history.slice(-OBS_SHORT_HISTORY) : this.history,
      search: short ? null : searchSection(this.lastSearch),
      pastLifeNotes: short ? [] : this.pastLifeNotes,
      memory: short ? this.memory.slice(-OBS_SHORT_MEMORY) : this.memory,
      kept: short ? this.kept.entries.slice(-OBS_SHORT_MEMORY) : this.kept.entries,
      years: this.pastYears(short ? 1 : Math.max(1, Math.floor(this.cfg.memoryYearLines ?? 2))),
      yearLinesShown: this.yearsOn ? (short ? 1 : Math.max(1, Math.floor(this.cfg.memoryYearLines ?? 2))) : 0,
      ...(this.blocksOn ? { yearBlocks: true } : {}),
      ...(this.thoughtsShown !== THOUGHTS_SHOWN ? { thoughtsShown: this.thoughtsShown } : {}),
      goal: this.goal,
      goalSetAt: this.goalSetAt,
      // OBS_THOUGHTS=0: no thoughts on the page at all
      lastThought: this.thoughtsShown > 0 ? this.lastThought : null,
      // OBS_COMPACT picks OBS_THOUGHTS different thoughts out of all that are kept (compact.ts); else the latest ones
      recentThoughts: this.thoughtsShown <= 0 ? [] : short ? this.recentThoughts.slice(-1) : this.cfg.obsCompact ? this.recentThoughts : this.recentThoughts.slice(-this.thoughtsShown),
      foodSources: food,
      clock: this.clock,
      now: world.now(),
      foodBonusS: foodBonusOf(this.cfg),
      flowerOf: this.hooks.flowerOf,
      speechScrambled: this.hooks.speechScrambled,
      takenSurnames: me.ancestors.length === 0 && !me.name && !world.founderSurnames.has(me.id) ? this.takenSurnames() : undefined,
      people: this.acq,
      testTask: this.hooks.testTask?.(me.id) ?? null,
      ...(this.hooks.thinkingNow ? { thinking: this.hooks.thinkingNow } : {}),
      ...(this.cfg.obsLayout === "v2" ? { layout: "v2" as const, lifeTurn0: this.lifeTurn0Of(world) } : {}),
      ...(short ? { actionsShown: OBS_SHORT_HISTORY } : (this.cfg.obsActions ?? 30) !== 30 ? { actionsShown: this.cfg.obsActions } : {}),
      ...(this.cfg.obsYouCould === false ? { youCould: false } : {}),
      ...(this.cfg.resultHints ? { resultHints: true } : {}),
      ...(this.cfg.personNames ? { personNames: true } : {}),
    });
    const note = cooldownNote ? this.thinkCooldownNote() : null;
    if (note) obs += `\n\n${note}`;
    if (alerts.length) obs += `\n\n== JUST HAPPENED ==\n${[...new Set(alerts)].map((a) => `- ${a}`).join("\n")}`;
    // OBS_TRIMS: shorter wordings of repeated fixed text (agent/trims.ts); the recorded history is unchanged
    if (this.cfg.obsTrims) obs = trimObservation(obs);
    // OBS_COMPACT: a shorter, plainer page (agent/compact.ts), also a pass over the text
    return this.cfg.obsCompact ? compactObservation(obs, { ...compactContext(this.clock, this.gd), age: world.currentAge(world.self!), thoughtsShown: short ? Math.min(1, this.thoughtsShown) : this.thoughtsShown }) : obs;
  }

  // --- the trace format (TRACE_FORMAT=1; trace.ts, traceview.ts, docs/trace-format.md)

  /** the character's world as the trace layer's view functions take it */
  private viewCtx(world: World): ViewCtx {
    return { w: world, gd: this.gd, pv: this.people(world)!, clock: this.clock, flowerOf: this.hooks.flowerOf, thinking: this.hooks.thinkingNow, resultHints: !!this.cfg.resultHints, foodOf: this.hooks.foodOf };
  }

  /** "Your earlier years:" for the opening (the blocks the page would show) or for recall (all of them) */
  private traceYears(all = false): string {
    const shown = Math.max(1, Math.floor(this.cfg.memoryYearLines ?? 2));
    if (this.blocksOn) return yearsText(yearBlocksShown(this.mem.blocks, all ? Math.max(1, this.mem.blocks.length) : shown));
    return yearsText(all ? this.yearLines : this.yearLines.slice(-shown));
  }

  /** the baby in her arms, if any */
  private heldBaby(): Player | null {
    const me = this.world?.self;
    return me && me.held.id < 0 ? this.world!.players.get(-me.held.id) ?? null : null;
  }

  /** a line heard in a language she does not understand (as the page's "their language differs" tag decides it) */
  private foreignSpeech(world: World, h: Heard): boolean {
    const me = world.self;
    const sp = h.speakerId != null ? world.players.get(h.speakerId) : undefined;
    if (!me || !sp || !me.eveId || !sp.eveId || sp.eveId === me.eveId) return false;
    return speechLooksScrambled(world, sp.id, h.spoken ?? h.text, this.hooks.speechScrambled);
  }

  /**
   * The world message this decision answers: what her last action did, the notices due, what is new in view, what
   * happened meanwhile, a nudge if one is due, and the closing line of hands, food and heat. The first message of a
   * conversation opens with her earlier years, who she is and one look. Nothing is marked as told or seen here: that
   * happens once the model has answered (traceCommit), so a failed call is asked again with the same content.
   */
  private traceDraft(world: World, consumed: Salient[], hint: string | null) {
    const tr = this.trace!;
    const c = this.viewCtx(world);
    const me = world.self!;
    const mem = tr.mem;
    notePlaces(c, mem.places, mem.people);
    // what she knows of her babies' food: kept current here (on the page the observation does it)
    if (this.cfg.resultHints) trackBabyCare(world);
    if (me.held.id > 0 && !this.gd.condition(me.held.id)) {
      const n = this.gd.name(me.held.id);
      if (!mem.held.includes(n)) mem.held.push(n);
      if (mem.held.length > 300) mem.held.shift();
    }
    const heard = world.heard.filter((h) => !this.traceTold.has(h));
    const seen = world.seen.filter((e) => !this.traceTold.has(e));
    const alerts = consumed.map((s) => s.reason);
    const first = tr.opening == null;
    const due = noticesDue(c, mem, { newLife: this.traceNew, alerts, heard, assignedSurnames: this.founderNamingMode(world), foreign: (h) => this.foreignSpeech(world, h) });
    const notices = [...this.traceNotices, ...due.notices];
    const L: string[] = [];
    const goalLine = this.traceGoalLine(world);
    if (first) {
      const years = this.traceYears();
      if (years) L.push(years, "");
      L.push(identityText(c), ...(goalLine ? [goalLine] : []), lookText(c));
    }
    // a line the harness keeps for her recall says so ("You will remember this.")
    L.push(...keptMarked(tr.results, notices, mem.speech));
    const letters = speechLetters(tr.results);
    const nv = first ? { text: null, kinds: kindsInView(c) } : newInView(c, mem.view, mem.kinds);
    if (nv.text) L.push(nv.text);
    const babies = babyLines(c, mem, { heard, seen, round: this.round() });
    const mw = meanwhileText(c, { heard, seen: first ? [] : seen, alerts, othersActions: !!this.cfg.traceOthersActions, skip: due.skip, babies, told: tr.results.join("\n") });
    if (mw) L.push(mw);
    if (hint) L.push(hint);
    const body = L.join("\n");
    return { text: `${body}${body ? "\n\n" : ""}${statusLine(c)}`, snap: snapText(c, goalLine), keys: viewKeys(c), kinds: nv.kinds, notices, due, heard, seen, babies, letters };
  }

  /** "Your goal, set at 22: ..." for an opening message (the goal is not shown each turn); null without a goal */
  private traceGoalLine(world: World): string | null {
    const me = world.self;
    if (!this.goal || !me) return null;
    const years = this.goalSetAt != null ? Math.max(0, (world.now() - this.goalSetAt) / (this.clock.cycleMs * 25)) : 0;
    const then = Math.floor(world.currentAge(me) - years + 1e-9);
    return `Your goal, set at ${Math.max(0, then)}: ${this.goal}`;
  }

  /** The model answered the draft with a call: both join the conversation, and what the draft told is now told. */
  private traceCommit(d: ReturnType<Agent["traceDraft"]>, call: TraceCall): number {
    const tr = this.trace!;
    const cut = commitTurn(tr, d.text, d.snap, call, { max: this.cfg.traceTurnsMax ?? 75, keep: this.cfg.traceTurnsKeep ?? 50, years: this.traceYears() });
    tr.results = [];
    if (d.letters != null) tr.mem.speech = d.letters;
    tellNotices(tr.mem, d.notices);
    // the year-line writer's transcript has what she was told
    for (const n of d.notices) this.mem.notice(n.text);
    this.traceNotices = [];
    Object.assign(tr.mem, { view: d.keys, age: d.due.age, cap: d.due.cap, heat: d.due.heat, births: d.due.births, kids: d.due.kids, food: d.due.food, cry: d.babies.cry, ground: d.babies.ground });
    // the kinds of thing she has now been told of; after a cut (for the turn cap or for the token budget) the window
    // starts again from its opening's look
    tr.mem.kinds = cut || this.traceBudgetCut ? d.kinds : [...new Set([...tr.mem.kinds, ...d.kinds])].slice(-400);
    this.traceBudgetCut = false;
    tr.gauge = { ratio: this.traceGauge.ratio, margin: this.traceGauge.margin };
    for (const h of d.heard) this.traceTold.add(h);
    for (const e of d.seen) this.traceTold.add(e);
    this.traceNew = false;
    return cut;
  }

  private traceCallOptions(tools: ToolDef[]): ChatOptions {
    return traceCallOptions(this.cfg, tools);
  }

  /** the tools offered now, the system prompt, and how the conversation goes on the wire */
  private traceSetup(world: World) {
    const thoughtArg = this.cfg.traceThought === "arg";
    const t = this.thinkOn ? thinkPromptOptions(this.cfg) : null;
    const tools = traceTools({ age: world.currentAge(world.self!), thinkTurns: t ? t.turns : null, thoughtArg });
    return { tools, system: thoughtArg ? TRACE_SYSTEM_THOUGHT_ARG : TRACE_SYSTEM, wire: { toolResponse: this.cfg.traceToolResponse !== false, thoughtArg } };
  }

  /**
   * One decision in the trace format: the conversation so far plus the new world message go to the model, which answers
   * with a short thought and one tool call. A reply that cannot be read does not join the conversation: the turn is
   * lost, and the next message says so. null = the call failed or was held (logged only), as on the page.
   */
  private async traceDecision(world: World, consumed: Salient[], nudge: string | null, route: LifeRoute | null, deadline: number | undefined, obsWorldT: number): Promise<Decision | null> {
    const me = world.self!;
    const tr = (this.trace ??= emptyTrace());
    const child = world.currentAge(me) < BABY_AGE;
    this.goalNudgeShown = false;
    const hint = nudge ?? this.thinkHintLine();
    const thinkContext = this.thinkOn && !child ? (this.nudgeShown ? "scheduled" : this.repeatShown ? "repeat" : hint ? "hint" : this.thinkAvailable() ? "open" : "blocked") : undefined;
    const draft = this.traceDraft(world, consumed, hint);
    const obsBuiltAt = Date.now();
    this.seen = seenSnapshot(world, world.now());
    const { tools, system, wire } = this.traceSetup(world);
    // TRACE_WIRE=native: the same conversation as native tool messages (trace.ts traceNativeMessages); `messages` stays
    // the canonical text form, which is what is kept and logged
    const native = this.cfg.traceWire === "native";
    const cache = this.cfg.llmPromptCache ?? true;
    // TRACE_NATIVE_TOOL_CHOICE=required: the request requires a tool call, until the provider has refused that once
    const forced = native && this.cfg.traceNativeToolChoice === "required" && !this.traceForcedRefused;
    let base: ChatOptions = native ? { maxTokens: this.cfg.llmReplyMaxTokens ?? 400, json: false, noFallback: true, extra: traceNativeRequest(tools, forced ? "required" : "auto") } : this.traceCallOptions(tools);
    const withWire = (): ChatOptions => (native ? { ...base, wire: traceNativeMessages(system, tr, draft.text, { cache }) } : base);
    // the token budget: the window is cut ahead of time whenever this request plus its reply would not fit the model's
    // context (LLM_MAX_MODEL_LEN), so the server never has to refuse it or cut the reply short
    if (fitWindow(tr, { limit: this.cfg.llmMaxModelLen ?? 0, budget: this.cfg.llmReplyMaxTokens ?? 400, years: this.traceYears(), estimate: () => this.traceGauge.estimate(requestChars(traceMessages(system, tr, draft.text, wire), tools)) })) this.traceBudgetCut = true;
    let opts = withWire();
    let messages = traceMessages(system, tr, draft.text, wire);
    let res: LlmResult;
    let trimmedFor: string | null = null;
    let forcedRefused: string | null = null;
    try {
      try {
        try {
          res = await this.lifeLlm(route, deadline).chat(messages, opts);
        } catch (eF) {
          // the provider refused the required call (Anthropic: "tool_choice: type tool and any are not supported for
          // this model"): the same request goes out with tool_choice auto, within the same deadline, and this life
          // asks with auto from now on. A reply without a call is then asked once more, as before
          if (!forced || !requestOnlyError(eF) || contextLengthError(eF)) throw eF;
          forcedRefused = describeLlmError(eF);
          this.traceForcedRefused = true;
          base = { ...base, extra: traceNativeRequest(tools, "auto") };
          opts = withWire();
          res = await this.lifeLlm(route, deadline).chat(messages, opts);
        }
      } catch (e0) {
        if (!contextLengthError(e0)) throw e0;
        // the conversation plus the reply's budget is over the model's context after all (the token budget above should
        // prevent it): the window is cut to half at once and the same message asked again, within the same deadline
        trimmedFor = describeLlmError(e0);
        const done = tr.turns.filter((x) => x.world != null).length;
        const keep = Math.floor(done / 2);
        if (cutWindow(tr, { max: keep, keep, years: this.traceYears() })) this.traceBudgetCut = true;
        // the estimate was too low: a wider margin from now on (kept when the next reply reports its tokens)
        this.traceGauge.refused();
        messages = traceMessages(system, tr, draft.text, wire);
        opts = withWire();
        res = await this.lifeLlm(route, deadline).chat(messages, opts);
      }
    } catch (e) {
      this.log.write("llm.jsonl", { t: Date.now(), agentId: this.id, playerId: world.selfId, lifeIndex: this.lifeIndex, ...this.roundField(), ...this.thinkingField(), ...this.nudgeField(), trace: this.traceField(), error: String(e), ...(e instanceof LlmDeadlineError ? { deadline: true } : {}), ...(trimmedFor ? { contextTrimmed: trimmedFor } : {}), ...this.callTags(route) });
      this.pending = [...consumed, ...this.pending].slice(-PENDING_MAX);
      this.problem = describeLlmError(e);
      this.noneWhy = lifeCauseError(e) ? "refused" : "failed";
      this.timedOut = e instanceof LlmDeadlineError || (e instanceof LlmStreamError && e.kind === "stalled") || describeLlmError(e) === "timed out";
      return null;
    }
    this.traceGauge.observe(requestChars(messages, tools), res.promptTokens);
    let parsed = parseTraceReply(res.text, res.toolCalls);
    // TRACE_WIRE=native: the call cannot be forced (Claude Sonnet 5.5 refuses a forced tool choice), and the model
    // sometimes answers with words alone, as if reporting to someone. It is asked once more within the same decision, with
    // its words and one line saying that only a tool call acts. Neither is kept: the conversation gets the call alone.
    let firstReply: string | null = null;
    if (native && !parsed.ok && res.text.trim() && res.finishReason !== "length") {
      firstReply = res.text;
      try {
        const again = await this.lifeLlm(route, deadline).chat(messages, { ...base, wire: [...traceNativeMessages(system, tr, draft.text, { cache }), { role: "assistant", content: res.text }, { role: "user", content: TRACE_CALL_REMINDER }] });
        res = { ...again, costUsd: res.costUsd + again.costUsd, latencyMs: res.latencyMs + again.latencyMs, promptTokens: res.promptTokens + again.promptTokens, completionTokens: res.completionTokens + again.completionTokens, cachedTokens: (res.cachedTokens ?? 0) + (again.cachedTokens ?? 0), cacheWriteTokens: (res.cacheWriteTokens ?? 0) + (again.cacheWriteTokens ?? 0) };
        parsed = parseTraceReply(res.text, res.toolCalls);
      } catch {
        // the second ask failed: the first reply stands, and the turn is lost as before
      }
    }
    // TRACE_THOUGHT=required: the grammar makes a call without a thought impossible on our server. A reply that has none
    // all the same (a server that ignored the grammar) is not used and does not join the conversation: a turn kept
    // without its thought is what the following turns copy
    if (parsed.ok && this.cfg.traceThought === "required" && !parsed.call.thought) parsed = { ok: false, reason: TRACE_NO_THOUGHT };
    const acted = parsed.ok ? traceAction(parsed.call, tools.map((x) => x.function.name)) : null;
    // the messages as sent are in the replay fields (llmLogFields); `observation` is the new world message alone, and
    // `reply` the raw reply, as on the page, so readers of either format find them in the same place
    this.log.write("llm.jsonl", {
      t: Date.now(), agentId: this.id, playerId: world.selfId, lifeIndex: this.lifeIndex, ...this.roundField(),
      ...this.thinkingField(), ...this.nudgeField(), ...(thinkContext ? { thinkContext } : {}), trace: this.traceField(),
      observation: draft.text, reply: res.text, ...(res.toolCalls ? { toolCalls: res.toolCalls } : {}), ...(firstReply != null ? { noCallRetry: true, firstReply } : {}), ...llmLogFields(res, this.log.dir ?? null), finishReason: res.finishReason,
      // without a wire record (a test's model) the messages are logged here, so the line always has the full list
      ...(res.sentMessages ? {} : { messages }),
      // TRACE_WIRE=native: `messages` above is the native wire form; these are the same request and reply in the
      // canonical text the vLLM route sends and keeps (the system prompt is in prompts/ by the line's systemSha)
      ...(native ? { canonical: messages.slice(1), ...(parsed.ok ? { canonicalReply: callText(parsed.call) } : {}) } : {}),
      ...(trimmedFor ? { contextTrimmed: trimmedFor } : {}),
      ...(forcedRefused ? { toolChoiceRefused: forcedRefused } : {}),
    });
    const cutOff = res.finishReason === "length" || res.finishReason === "max_tokens";
    this.llm.replyHealth?.record("single", parsed.ok && !cutOff, parsed.ok ? "reply cut off (finish reason length)" : parsed.reason);
    this.llm.replyQuality?.reply(this.id, !parsed.ok, cutOff);
    if (this.llm.replyHealth) this.llm.replyHealth.sample = messages;
    if (!parsed.ok) {
      // nothing was answered: what this message told is told again with the next one
      this.pending = [...consumed, ...this.pending].slice(-PENDING_MAX);
      return { kind: "unparseable", reason: parsed.reason, cut: res.finishReason === "length" };
    }
    this.traceCommit(draft, parsed.call);
    const reply: Record<string, any> = { thought: parsed.call.thought, ...(acted && "action" in acted ? { action: acted.action } : { invalid: (acted as { error: string }).error }), ...(parsed.extra ? { extraCalls: parsed.extra } : {}) };
    return { kind: "reply", reply, obsBuiltAt, obsWorldT, consumed, ...(trimmedFor ? { trimmed: true } : {}) };
  }

  /** llm.jsonl: where the conversation stands (turns in the window, turns dropped so far, times it was cut) */
  private traceField(): { turns: number; dropped: number; cuts: number } {
    const tr = this.trace;
    return { turns: tr?.turns.length ?? 0, dropped: tr?.dropped ?? 0, cuts: tr?.cuts ?? 0 };
  }

  /** Apply a trace decision: the thought, then the one call (goal and memory calls need no body step). */
  private async applyTrace(d: Decision) {
    if (d.kind === "unparseable") {
      this.repeatRun = null;
      this.cycleTrail = [];
      const cut = d.cut ? "; it was cut off: keep it short" : "";
      this.record("(unreadable reply)", `wasted turn: ${d.reason}${cut}`);
      this.ev("system", `unparseable reply: ${d.reason}`, { parseError: true });
      return;
    }
    const reply = d.reply;
    this.decisionTrimmed = !!d.trimmed;
    const at = d.obsWorldT ?? this.world?.now() ?? Date.now();
    this.applyThought(cleanText(reply.thought, 400), at, true);
    if (typeof reply.invalid === "string") {
      this.repeatRun = null;
      this.cycleTrail = [];
      this.record("(no valid action)", reply.invalid);
      this.ev("system", `invalid action: ${reply.invalid}`, { invalidAction: true });
      this.llm.replyQuality?.invalid(this.id);
      return;
    }
    const a = reply.action as Action;
    if (a.type === "goal" || a.type === "remember") {
      this.repeatRun = null;
      this.cycleTrail = [];
      this.lastAction = describeAction(a);
      if (a.type === "goal") {
        const goalChanged = this.applyGoal(a.text!, at);
        const result = goalChanged ? "goal set" : "already your goal";
        this.record(this.lastAction, result, false);
        this.ev("action", `${this.lastAction} -> ${result}`, { action: a, goalChanged });
      } else this.applyRemember({ texts: [a.text!], unusable: false }, at);
    } else await this.runSteps([a], [], d.obsBuiltAt);
    if (reply.extraCalls) this.record("(one action)", "only the first call was done: one tool each turn", false, "Only your first call was done: one tool each turn.");
    const job = this.thinkJob;
    if (job && !job.ended && job.life === this.lifeSeq) await this.thinkOut(job);
  }

  /** what recall draws on */
  private recallCtx(c: ViewCtx): RecallCtx {
    const mem = this.trace!.mem;
    return { ...c, kept: this.kept.entries, learned: mem.learned.map((l) => l.text), goal: this.goal, years: this.traceYears(true), places: mem.places, people: mem.people, held: mem.held, lookups: mem.lookups };
  }

  /**
   * Resolve a named target to a tile (docs/trace-format.md "Names"): sets a.x, a.y and returns null, or returns why not,
   * as a result that did nothing. In order: the nearest thing in view with exactly that name; for go, a person in view
   * by the name she knows them by; the nearest thing whose name holds the words, if they fit things of one name only
   * (several names: none is chosen and they are listed); a place she has seen such a thing (go walks there); for go, a
   * person by any other words (a flower), then where she last saw someone she knows. Otherwise the result says what is
   * near instead. Nothing is guessed. A go that resolves notes what it reached (traceReached) for its result.
   */
  private traceTarget(a: Action, kind: "go" | "use" | "drop"): string | null {
    const w = this.world!, me = w.self!;
    const c = this.viewCtx(w);
    const pos = w.posOf(me);
    const q = a.target ?? "";
    if (!q) return `nothing happened (${kind} needs a target, or x and y)`;
    const set = (x: number, y: number) => {
      a.x = x;
      a.y = y;
      return null;
    };
    const things = thingsAround(c);
    const go = kind === "go";
    const reach = (what: string, personId: number | null = null) => {
      this.traceReached = go ? what : null;
      this.traceReachedId = go ? personId : null;
    };
    // 1. the nearest thing in view with exactly that name
    const exact = things.find((t) => nameMatch(q, t.name) === 2);
    if (exact) return reach(`the ${exact.name}`), set(exact.x, exact.y);
    // 2. go: a person in view by the name she knows them by (never by a flower word: a thing of that name comes first)
    if (go) {
      const key = (x: string) => x.trim().replace(/\s+/g, " ").toUpperCase();
      const pv = this.people(w)!;
      const named = peopleShown(w).filter((p) => {
        if (p.id === me.id) return false;
        const parts = key(pv.knownName(p) ?? "").split(" ");
        return parts.join(" ") === key(q) || (parts.length > 1 && parts.slice(0, -1).join(" ") === key(q));
      });
      if (named.length === 1) return reach(shortRef(c, named[0].id), named[0].id), set(...w.posOf(named[0]));
      // "my baby", "my daughter": her own child in view
      const kin = kinTarget(c, q, peopleShown(w).filter((p) => p.id !== me.id));
      if (kin.kind === "one") return reach(shortRef(c, kin.id), kin.id), set(...w.posOf(w.players.get(kin.id)!));
    }
    // 3. the nearest thing whose name holds the words, if they fit things of one name only
    const ch = chooseThing(q, things);
    if (ch.kind === "one") return reach(`the ${ch.thing.name}`), set(ch.thing.x, ch.thing.y);
    if (ch.kind === "several") return `nothing happened ("${q}" could be ${ch.things.slice(0, 4).map((t) => `${t.name} ${thingWhere(pos, [t.x, t.y])}`).join(" or ")}; use the full name)`;
    // 4. a thing she has seen: go walks there; use and drop say where it was
    const mem = this.trace!.mem;
    const place = rememberedPlace(q, mem.places, pos);
    if (place && go) return reach(`where you saw ${/^[aeiou]/i.test(place.name) ? "an" : "a"} ${place.name}`), set(place.at[0], place.at[1]);
    if (place) return `nothing happened (no ${place.name} is in view; you last saw one ${placeWhere(pos, place.at)}; walk there with go)`;
    if (go) {
      // 5. a person in view by any other words (a flower, a description), 6. the place she last saw someone she knows
      const who = this.targetPerson({ type: "go", who: q }, false, 0, 0);
      const p = typeof who === "number" ? w.players.get(who) : undefined;
      if (p) return reach(shortRef(c, p.id), p.id), set(...w.posOf(p));
      if (typeof who === "string" && / fits more than one person: /.test(who)) return who;
      const known = knownByName(this.people(w)!, q);
      const last = known ? mem.people[String(known.id)] ?? w.lastInView.get(known.id) : undefined;
      if (known && last) return reach(`where you last saw ${shortRef(c, known.id, known.name)}`), set(last.x, last.y);
      if (known) return `nothing happened (${known.name} is not in view, and you have not seen where they went)`;
    }
    const near = nearbyNames(pos, things);
    return `nothing happened (you see nothing called "${q}" here${kind === "go" ? " and remember none" : ""}${near ? `; close by: ${near}` : ""})`;
  }

  /**
   * The trace tools that are not one of the page's actions as it stands. null = run the page's action of the same name
   * (with the tile a name resolved to). look and recall word their own result (traceNative) and change nothing.
   */
  private async traceExecute(a: Action): Promise<string | null> {
    const b = this.body!, w = this.world!, me = w.self!;
    const tr = this.trace!;
    const c = this.viewCtx(w);
    const pos = w.posOf(me);
    const hasXY = () => Number.isFinite(a.x) && Number.isFinite(a.y);
    // a name and coordinates together: the name wins, unless a thing of that name is at the coordinates
    let xyDropped = false;
    if (a.target && hasXY() && (a.type === "go" || a.type === "use" || a.type === "drop")) {
      const x = Math.round(a.x!), y = Math.round(a.y!);
      const at = thingsAround(c, 24).find((t) => t.x === x && t.y === y);
      if (!(at && nameMatch(a.target, at.name) > 0)) {
        delete a.x;
        delete a.y;
        xyDropped = true;
      }
    }
    switch (a.type) {
      case "look":
        this.traceNative = lookText(c);
        // the look showed everything: nothing in view now is new at her next message
        tr.mem.view = viewKeys(c);
        tr.mem.kinds = [...new Set([...tr.mem.kinds, ...kindsInView(c)])].slice(-400);
        return "looked around";
      case "recall": {
        notePlaces(c, tr.mem.places, tr.mem.people);
        const rc = this.recallCtx(c);
        let text = a.what ? recallTopic(a.what, rc, w.currentAge(me)) : recallAll(rc);
        // her mother: the game's own answer (the client's /MOTHER), which points to her if she lives
        if (a.what && /^(my |your )?(mother|mom|mum|mama)$/i.test(a.what.trim()) && me.ancestors.length) {
          const said = await b.command("MOTHER");
          const m = /^\/MOTHER: (.+)$/.exec(said);
          if (m && !/no answer/.test(m[1])) text += `\n${m[1].replace(/\s+/g, " ").trim()}`;
        }
        this.traceNative = text;
        return a.what ? `recalled "${a.what}"` : "recalled everything";
      }
      case "go": {
        if (hasXY()) return null;
        const r = this.traceTarget(a, "go");
        // the name fitted nothing and the coordinates sent with it were not used: said, so she knows which of the two counted
        return r && xyDropped && /^nothing happened \(you see nothing called /.test(r) ? `${r.slice(0, -1)}; the x and y sent with the name were not used: to walk to a place, give x and y alone)` : r;
      }
      case "use": {
        if (!hasXY()) {
          const r = this.traceTarget(a, "use");
          if (r) return r;
        }
        const x = Math.round(a.x!), y = Math.round(a.y!);
        const st = w.objAt(x, y);
        const o = this.gd.get(st.id);
        // empty hands on a container with something in it: the top item comes out
        if (me.held.id === 0 && o && o.numSlots > 0 && st.contained.length > 0) return await b.takeOut(x, y);
        return null;
      }
      case "drop": {
        // the target names what she holds (the model often puts it there): a plain drop next to her
        // (or the ground beside her, in so many words)
        if (a.target && (this.namesHeld(a.target) || /^(on |onto |to )?(the )?(ground|floor|grass|here|down|beside (me|you)|next to (me|you)|near (me|you)|at my feet|my feet)$/i.test(a.target.trim()))) {
          delete a.target;
          delete a.x;
          delete a.y;
        }
        if (!hasXY() && a.target) {
          const r = this.traceTarget(a, "drop");
          if (r) return r;
        }
        if (hasXY() && me.held.id > 0) {
          const x = Math.round(a.x!), y = Math.round(a.y!);
          const o = this.gd.get(w.objAt(x, y).id);
          // a tile that already holds a small thing: the two swap
          if (o && !(o.numSlots > 0) && !o.permanent) return await b.swap(x, y);
        }
        return null;
      }
      case "eat": {
        if (!a.target) return await b.forage();
        const q = a.target;
        const held = me.held.id > 0 && this.gd.isFood(me.held.id) && nameMatch(q, this.gd.name(me.held.id)) > 0;
        if (held) return await b.forage();
        const food = b.foodSources();
        const fits = (level: number) => food.find((f) => nameMatch(q, this.gd.name(f.id)) === level || nameMatch(q, this.gd.name(f.gives)) === level);
        const f = fits(2) ?? fits(1);
        if (f) return await b.forage(f.x, f.y);
        // a thing of that name that is no food by hand: the body says so, and what food is near
        const ch = chooseThing(q, thingsAround(c));
        if (ch.kind === "one") return await b.forage(ch.thing.x, ch.thing.y);
        const names = [...new Set(food.map((x) => `${this.gd.name(x.id)} ${thingWhere(pos, [x.x, x.y])}`))].slice(0, 4);
        return `nothing happened (you see no food called "${q}" here${names.length ? `; food you can pick by hand: ${names.join(", ")}` : `; no food you can pick by hand is near. ${b.noFoodNext()}`})`;
      }
      case "pick_up_baby": {
        // a thing named where a baby belongs: said plainly, with the tool that picks things up
        const who = a.who ? this.targetPerson(a, false, 0, 0) : 0;
        if (typeof who !== "string" || !a.who) return null;
        const thing = thingsAround(c).find((t) => nameMatch(a.who!, t.name) > 0);
        const held = me.held.id > 0 && nameMatch(a.who, this.gd.name(me.held.id)) > 0 ? this.gd.name(me.held.id) : null;
        const name = held ?? thing?.name ?? null;
        return name ? `nothing happened (pick_up_baby is only for a baby or a small child. The ${name} is a thing${held ? ", and you already hold it" : ": use picks up a thing"})` : null;
      }
      case "give": {
        const who = this.targetPerson(a, false, 0, 0);
        if (typeof who === "string") return who;
        const o = w.players.get(who);
        // a starving baby is fed; anything else is set down beside them
        if (o && w.currentAge(o) < BABY_AGE && me.held.id > 0 && this.gd.isFood(me.held.id)) {
          const r = await b.useOnPerson(who);
          if (/^gave\/used /.test(r)) return r;
        }
        const g = await b.give(who);
        if (g.at && g.item) this.hooks.gave?.(this, who, g.item, g.at);
        return g.text;
      }
      default:
        return null;
    }
  }

  /**
   * TRACE_FORMAT, drop: does `target` name what she holds, not a place to put it? The thing in her hands by its name
   * (unless a container of exactly that name is in view to put it into), or the baby in her arms by name, by flower or
   * as "your baby".
   */
  private namesHeld(target: string): boolean {
    const w = this.world!, me = w.self!;
    const c = this.viewCtx(w);
    if (me.held.id > 0) {
      const level = nameMatch(target, this.gd.name(me.held.id));
      if (!level) return false;
      // a container of that name in view could be meant ("Basket" while holding a Basket): only a full name of the held thing wins then
      const box = thingsAround(c).some((t) => (this.gd.get(t.id)?.numSlots ?? 0) > 0 && nameMatch(target, t.name) > 0);
      return level === 2 || !box;
    }
    if (me.held.id < 0) {
      const baby = w.players.get(-me.held.id);
      if (!baby) return false;
      if (kinTarget(c, target, [baby]).kind === "one" || /^(the |my |your )?(baby|child|kid|her|him)$/i.test(target.trim())) return true;
      return "id" in resolvePerson(this.people(w)!, target, [baby]);
    }
    return false;
  }

  /** Apply a decision only after validating the whole choice in the exclusive pilot. */
  private async apply(d: Decision) {
    if (this.cfg.traceFormat) return this.applyTrace(d);
    if (d.kind === "unparseable") {
      if (this.cfg.exclusiveActions) {
        this.repeatRun = null;
        this.cycleTrail = [];
      }
      const cut = d.cut ? " (it was cut off: keep it short)" : "";
      // with thinking turns on, "think" is the thinking turn's label: an unreadable reply gets its own
      this.record(this.thinkOn ? "(unreadable reply)" : "think", `wasted turn: ${d.reason}${cut}. Reply with one JSON object like {"thought":"...","action":{"type":"go","x":3,"y":4}}`);
      this.ev("system", `unparseable reply: ${d.reason}`, { parseError: true });
      return;
    }
    // model output is untrusted: it reaches the public API, the stream and other prompts
    const reply = d.reply;
    // the context guard shortened this decision's observation: marked on its thought and its action events
    this.decisionTrimmed = !!d.trimmed;
    const at = d.obsWorldT ?? this.world?.now() ?? Date.now();
    const me = this.world?.self;
    const canThink = this.thinkOn && !!me && this.world!.currentAge(me) >= BABY_AGE;
    if (this.cfg.exclusiveActions) {
      const checked = checkExclusiveAction(reply, this.cfg.craftMacro, canThink, !!this.cfg.testerGoals?.length, !!this.cfg.personNames);
      if ("error" in checked) {
        this.repeatRun = null;
        this.cycleTrail = [];
        this.record("(no valid action)", checked.error);
        this.ev("system", `invalid action: ${checked.error}`, { invalidAction: true });
        this.llm.replyQuality?.invalid(this.id);
        return;
      }
      this.applyThought(cleanText(reply.thought, 400), at, true);
      if (this.cfg.testerGoals?.length) this.logIssue(parseIssue(reply));
      const a = checked.action;
      if (a.type === "goal" || a.type === "remember" || a.type === "forget") {
        // No body step runs. The choice still consumes this turn and breaks any run of failed attempts.
        this.repeatRun = null;
        this.cycleTrail = [];
        this.lastAction = describeAction(a);
        if (a.type === "goal") {
          const goalChanged = this.applyGoal(a.text!, at);
          const result = goalChanged ? "goal set" : "already your goal";
          this.record(this.lastAction, result, false);
          this.ev("action", `${this.lastAction} -> ${result}`, { action: a, goalChanged });
        } else if (a.type === "remember") this.applyRemember({ texts: [a.text!], unusable: false }, at);
        else this.applyForget(a.number!);
        return;
      }
      // Includes say (a single spoken step) and think (no other operations on entry).
      await this.runSteps([a], [], d.obsBuiltAt);
    } else {
      await this.applyLegacy(reply, at, d.obsBuiltAt, canThink);
    }
    // A thinking turn started (the list's last step): the body stands still until the return round.
    const job = this.thinkJob;
    if (job && !job.ended && job.life === this.lifeSeq) await this.thinkOut(job);
  }

  /** The original format permits all optional fields alongside a game action or list. */
  private async applyLegacy(reply: Record<string, unknown>, madeAt: number, obsBuiltAt: number, canThink: boolean) {
    this.applyThought(cleanText(reply.thought, 400), madeAt, true);
    this.applyGoal(cleanText(reply.goal, 200), madeAt);
    // tester mode: "issue" (the model reporting a problem with the game or its controls)
    if (this.cfg.testerGoals?.length) this.logIssue(parseIssue(reply));
    // "forget" first (so a full list can take a new entry without losing the oldest), then "remember"
    // several numbers: the highest first, so each still names the memory as it was listed
    const forgets = parseForget(reply).sort((x, y) => (typeof x === "number" && typeof y === "number" ? y - x : typeof x === "number" ? -1 : typeof y === "number" ? 1 : 0));
    for (const forget of forgets) this.applyForget(forget);
    this.applyRemember(parseRemember(reply), madeAt);
    const say = cleanText(reply.say, 200);
    const one = this.cfg.actionList === false;
    const checked = checkActions(reply, this.cfg.craftMacro, one ? 1 : this.cfg.actionListMax ?? 4, canThink, one, !!this.cfg.personNames);
    // "YOU ARE X" + pick_up_baby: spoken once the baby is in our arms (naming.ts)
    const sayAfter = say && !("error" in checked) ? namingSayAfterStep(say, checked.steps, (this.world?.self?.held.id ?? 0) < 0) : -1;
    this.spokeThisTurn = false;
    if (say && sayAfter < 0) {
      const said = await this.speakSpaced(say);
      this.spokeThisTurn = /^said "/.test(said);
      this.record(`say "${say}"`, said);
    }
    if ("error" in checked) {
      this.record("(no valid action)", checked.error);
      this.ev("system", `invalid action: ${checked.error}`, { invalidAction: true });
      this.llm.replyQuality?.invalid(this.id);
      return;
    }
    const deferred = say && sayAfter >= 0 ? { after: sayAfter, say } : undefined;
    await this.runSteps(checked.steps, checked.notes, obsBuiltAt, deferred);
  }

  private applyForget(forget: number | string) {
    const label = typeof forget === "number" ? `forget ${forget}` : `forget "${forget}"`;
    const r = this.kept.forget(forget);
    const result = r.ok ? `you let go of "${r.text}"` : r.error;
    this.record(label, result, false);
    this.ev("action", `${label} -> ${result}`, { forget: String(forget), ...(r.ok ? { forgotten: r.text } : {}) });
  }

  /** a reply's thought: the recent thoughts shown each turn, and a thought event */
  private applyThought(thought: string, at: number, decision = false) {
    const mark = decision && this.decisionTrimmed ? { contextTrimmed: true } : undefined;
    // (a decision on a shortened observation is counted on its life once: on its thought event, or without a thought on a
    // system event; lives.ts)
    if (!thought) {
      if (mark) this.ev("system", `${this.id} decided on a shortened observation (its prompt was over the model's context)`, mark);
      return;
    }
    this.lastThought = thought;
    this.recentThoughts.push({ t: at, text: thought });
    if (this.recentThoughts.length > THOUGHTS_KEPT) this.recentThoughts.shift();
    this.ev("thought", thought, mark);
  }

  /** a reply's goal: kept when new (true = it changed) */
  private applyGoal(goal: string, at: number): boolean {
    if (!goal || goal === this.goal) return false;
    // GOAL_KEEP_STAMP: a near-identical rewording keeps the goal's age ("set N turns ago"); the new words are shown
    const reworded = !!this.cfg.goalKeepStamp && this.goal != null && nearDuplicate(goal, this.goal) > 0;
    this.goal = goal;
    if (!reworded) {
      this.goalSetAt = at;
      this.lastGoalReminderAt = null;
    }
    if (this.yearsOn) this.mem.goal(goal);
    return true;
  }

  /** a reply's "remember": kept verbatim in THINGS YOU CHOSE TO REMEMBER (kept.ts), each with its own result line */
  private applyRemember(remembered: { texts: string[]; unusable: boolean }, madeAt: number) {
    if (remembered.unusable) {
      // never dropped silently: what wasn't text is reported like an empty entry
      this.record("remember", "not kept: no words to keep", false);
      this.ev("action", "remember -> not kept: no words to keep", { remember: "", notText: true });
    }
    for (const remember of remembered.texts) {
      const dedup = !!this.cfg.rememberDedup;
      const r = this.kept.remember(remember, madeAt, dedup);
      // REMEMBER_DEDUP=1: a near-duplicate replaces the note it is like, and a full list says only that the oldest went
      let result = r.kind === "already" ? REMEMBER_TEXT.already : r.kind === "empty" ? "not kept: no words to keep" : r.kind === "updated" ? REMEMBER_TEXT.updated
        : r.dropped != null ? (dedup ? REMEMBER_TEXT.droppedOldest : `kept; you forgot the oldest: "${r.dropped}"`) : "kept";
      // the old note-taker (MEMORY_SUMMARY=1) still gets it for its next notes
      if (this.cfg.memorySummary) this.mem.remember(remember);
      // a name stated for someone in view ("the woman with the red rose is LIRA"): this character's own name for them
      const pv = this.people();
      const named = pv ? rememberedName(remember, pv) : null;
      if (named && this.acq.learn(named.id, named.name, true)) result += `; you'll know ${named.who} as ${named.name}`;
      this.record(`remember "${remember}"`, result, false);
      this.ev("action", `remember "${remember}" -> ${result}`, { remember, ...(r.kind === "kept" && r.dropped != null ? { dropped: r.dropped } : {}), ...(r.kind === "updated" ? { replaced: r.old, note: r.index } : {}) });
    }
  }

  /**
   * Run the reply's steps back to back (one step = a plain single action).
   * Each step's result goes to history. The rest of the list is skipped when
   * a step fails or a salient event arrives (it is listed under JUST
   * HAPPENED next turn), and the skip is recorded with its reason.
   */
  private async runSteps(steps: Action[], notes: string[] = [], obsBuiltAt = Date.now(), deferredSay?: { after: number; say: string }) {
    const listStart = Date.now();
    const n = steps.length;
    // the connection this list runs on: a drop ends it (the drop is told to the agent once, in playLife: listCut), and
    // after a reconnect it never runs on the new connection
    const gen = this.lifeSeq;
    const live = () => this.sameConn(gen);
    let pendingSay = deferredSay;
    const sayDeferred = async () => {
      if (!pendingSay || !live()) return;
      const say = pendingSay.say;
      pendingSay = undefined;
      this.record(`say "${say}"`, await this.speakSpaced(say));
    };
    // lost the connection (or a reconnect since): the drop already told the agent what didn't run (listCut)
    const lost = () => !this.stopped && this.lifeSeq === gen ? !!this.conn?.closed : !this.stopped;
    this.stepsLeft = steps.map(describeAction);
    // a crash during the list leaves this save: the restart tells the agent the list was cut short
    this.saveState();
    for (let i = 0; i < n; i++) {
      this.stepsLeft = steps.slice(i).map(describeAction);
      // turn clock: a step starts only while the game clock runs (a long list spans act windows);
      // a search is a lookup, like the client's hint panel: it doesn't wait for one
      if (this.hooks.turns && steps[i].type !== "search") {
        await this.hooks.turns.actWindow();
        if (!live()) break;
      }
      const action = steps[i];
      const desc = describeAction(action);
      this.lastAction = desc;
      const before = this.actionContext();
      const babyBefore = this.heldBaby();
      const startedAt = this.startAction();
      this.stepNow = action.type;
      this.stepOpen = true;
      let result: string;
      try {
        const stale = this.seen ? staleness(this.world!, this.gd, this.seen, action, i === 0) : null;
        this.body?.takeNotes();
        if (this.body) this.body.lastNoop = null;
        result = stale?.skip ? stale.text : `${stale?.text ?? ""}${await this.execute(action)}`;
        const notes = this.body?.takeNotes() ?? [];
        if (notes.length) result += ` (${notes.join("; ")})`;
      } finally {
        this.actionStartedAt = Infinity;
        this.stepNow = null;
      }
      // the connection dropped during the step: the drop recorded it as cut short (listCut); nothing more from this list
      if (lost() || this.lifeSeq !== gen) break;
      this.stepOpen = false;
      this.stepsLeft = steps.slice(i + 1).map(describeAction);
      // a thinking turn started (always the last step): recorded when it ends
      if (this.thinkStartedNow) {
        this.thinkStartedNow = false;
        break;
      }
      // TRACE_FORMAT: a say with the words of her previous say, that did nothing but be heard: told as "again", and counted
      // as a step that changed nothing (noteRepeat)
      const sameSay = this.cfg.traceFormat && this.trace && action.type === "say" && /^said "/.test(result) && !/; this (named|exiled|redeemed) |; you now follow |; it was written on /.test(result) ? saidAgain(this.trace, action.text) : null;
      if (this.cfg.traceFormat) {
        const me = this.world?.self;
        const baby = babyBefore ?? this.heldBaby();
        const at = Number.isFinite(action.x) && Number.isFinite(action.y) ? this.world!.objAt(Math.round(action.x!), Math.round(action.y!)).id : 0;
        const carrier = me ? this.world!.carrierOf(me) : undefined;
        const vc = this.viewCtx(this.world!);
        // a go to a person: they may have walked on while she walked. Reached only if they are within a tile now
        let reached = this.traceReached, reachedNow: string | null = null;
        const rp = this.traceReachedId != null ? this.world!.players.get(this.traceReachedId) : undefined;
        if (reached && this.traceReachedId != null && me && result.startsWith("arrived")) {
          const here = this.world!.posOf(me);
          const there = rp ? this.world!.posOf(rp) : null;
          const d = there ? Math.max(Math.abs(there[0] - here[0]), Math.abs(there[1] - here[1])) : Infinity;
          if (d > 1) {
            const she = rp?.female == null ? "They are" : rp.female ? "She is" : "He is";
            reachedNow = there && d <= PEOPLE_RADIUS ? `${she} now ${d} tile${d === 1 ? "" : "s"} ${compass(here, there)}.` : `${she} out of view now.`;
            reached = `where ${reached} was`;
          }
        }
        this.traceStep0Target = action.type === "use" ? (at > 0 ? shownName(this.gd.name(at)) : action.target ?? null) : null;
        this.traceStep = {
          action, from: before.from, to: me ? this.world!.posOf(me) : null, heldBefore: before.heldBefore, pronoun: baby ? (baby.female === false ? "he" : "she") : null, targetName: at > 0 ? this.gd.name(at) : action.target ?? null,
          carriedBy: carrier ? shortRef(vc, carrier.id) : null, reached, reachedNow,
          goal: action.type === "go" && Number.isFinite(action.x) && Number.isFinite(action.y) ? [Math.round(action.x!), Math.round(action.y!)] : null,
          named: this.traceNamed ? namedText(vc, this.traceNamed) : null,
          saidAgain: !!sameSay?.again,
          alert: (reason: string) => alertText(vc, reason),
        };
        this.traceReached = null;
        this.traceReachedId = null;
        this.traceNamed = null;
      }
      const native = this.traceNative;
      this.traceNative = undefined;
      this.record(stepLabel(desc, i, n), result, true, native);
      // TRACE_FORMAT: a founder without a first name spoke and still has none: how to choose one, each time
      if (this.traceNotNamed) {
        this.traceNotNamed = false;
        if (this.cfg.traceFormat && this.trace && action.type === "say") this.trace.results.push(TRACE_NOT_NAMED);
      }
      // TRACE_FORMAT: a use that does nothing on its target: where to look up what does, at most once every 5 rounds
      if (this.cfg.traceFormat && this.trace && action.type === "use" && /\bdo(es)? nothing on /.test(result) && (this.recallPointerRound == null || this.round() - this.recallPointerRound >= RECALL_POINTER_EVERY)) {
        const about = this.traceStep0Target;
        if (about) {
          this.recallPointerRound = this.round();
          this.trace.results.push(`recall "${about}" shows how a thing is made.`);
        }
      }
      if (i === 0) this.noteRepeat(action, desc, result, sameSay?.again ? sameSay : null);
      const noop = this.body?.lastNoop;
      if (noop && RELAYED_TRIES.has(action.type)) this.hooks.triedNothing?.(this, noop);
      // turnMs (calibration): observation built -> the reply's first action dispatched
      const timing = i === 0 ? { turnMs: startedAt - obsBuiltAt } : {};
      if (action.type !== "wait") this.ev("action", `${desc} -> ${result}`, { action, step: n > 1 ? i + 1 : undefined, steps: n > 1 ? n : undefined, ...timing, ...this.actionData(before) });
      if (pendingSay && i >= pendingSay.after) await sayDeferred();
      if (i === n - 1) break;
      if (!live()) break;
      const rest = steps.slice(i + 1).map(describeAction).join(", ");
      const event = this.pending.find((p) => p.t >= listStart && this.interrupts(p));
      const failed = stepFailed(result) && action.type !== "search";
      const why = failed ? `step ${i + 1} (${desc}) didn't work: ${shortResult(result)}` : event ? `something happened: ${event.reason}` : null;
      if (why) {
        // one line: what was not done, why, and which steps ran (their own results are the lines above)
        this.record(`(not done: ${rest})`, `skipped because ${why}; ran ${i === 0 ? "step 1" : `steps 1-${i + 1}`} of ${n}`);
        break;
      }
    }
    if (this.lifeSeq !== gen || lost()) return;
    // the list stopped before the pickup: still say it
    await sayDeferred();
    for (const note of notes) this.record(this.cfg.actionList === false ? ONE_ACTION_TEXT.label : "(actions list)", note);
    if (!this.stopped) this.stepsLeft = [];
  }

  // --- life stages (LIFE_STAGES=1; lifestages.ts)

  /**
   * Steps of life passed since this life's last decision: one line each under JUST HAPPENED (a salient event, not urgent)
   * and in the year-line transcript as a game notice. At the step out of babyhood (3) the goal is cleared and the
   * thoughts from before stop being shown, and the notes from before are cleared (LIFE_STAGES_CLEAR_NOTES=0 keeps them);
   * the other steps (5 included) clear nothing. The first decision of a life only notes the age: steps already passed are
   * not shown. A resumed life keeps the age of its last decision (across a reconnect, and after a restart from its saved
   * state), so a step passed meanwhile is shown and applied once at its next decision.
   */
  private checkLifeStage(world: World, me: Player) {
    const age = world.currentAge(me);
    const from = this.stageAge;
    // the highest age seen (saved, restored or now): a body a crash rolled back to just under a step it had passed shows
    // and applies that step only once per life
    this.stageAge = from == null ? age : Math.max(from, age);
    if (from == null) return;
    for (const step of stepsCrossed(from, age)) {
      const line = stageLine(step, !!me.female);
      const cleared = { goal: false, notes: 0, thoughts: 0 };
      if (step.kind === "child") {
        cleared.goal = this.goal != null;
        this.goal = null;
        this.goalSetAt = null;
        this.lastGoalReminderAt = null;
        cleared.thoughts = this.recentThoughts.length;
        this.recentThoughts = [];
        this.lastThought = null;
        if (this.cfg.lifeStagesClearNotes !== false) cleared.notes = this.kept.clearBefore(world.now());
      }
      // TRACE_FORMAT: the birthday notices say it (traceview.ts NOTICE.birthday); the clearing at 3 is as before, and
      // she is told of it (on the page the notes and the goal simply stop being shown)
      if (this.cfg.traceFormat && (cleared.goal || cleared.notes)) this.traceNotices.push({ key: "", text: NOTICE.babyYearsFade });
      if (line && !this.cfg.traceFormat) {
        this.noteSalient({ reason: line, urgent: false, t: Date.now() });
        this.mem.notice(line);
      }
      this.ev("system", `${this.nameOf() ?? this.id} reached age ${step.age}${line ? `: ${line}` : ""}`, { lifeStage: { age: step.age, kind: step.kind, line, ...cleared } });
    }
  }

  // --- the repeat nudge (THINK_NUDGE_ON_REPEAT=N; off at 0)

  /**
   * After a decision's first step: count identical first steps (type and target) that changed nothing: a failed step
   * or one that did nothing (steps.ts stepFailed, Body.lastNoop), or a wait. One count per decision (a wait of several
   * turns counts once: the line says "times", not turns). Productive repeats (a forage or pick that worked, legs of one
   * walk) reset the count; so do a thinking turn and a new life. Nothing is counted under 3.
   * TRACE_FORMAT, `sameSay`: a say with the words of her previous say (case and closing punctuation aside) counts as a
   * step that changed nothing; when the two came in a row the first is counted with it, so N identical lines in a row
   * are N repeats.
   */
  private noteRepeat(action: Action, desc: string, result: string, sameSay: { adjacent: boolean } | null = null) {
    if (!((this.cfg.thinkNudgeOnRepeat ?? 0) > 0)) return;
    const w = this.world;
    const me = w?.self;
    if (!w || !me) return;
    // nothing is counted under 3 (no thinking turn then; a baby's waits would carry over into its childhood)
    if (w.currentAge(me) < BABY_AGE) {
      this.repeatRun = null;
      this.cycleTrail = [];
      return;
    }
    const key = action.type === "wait" ? "wait" : sameSay ? `say:${sayKey(action.text)}` : desc;
    // (TRACE_FORMAT: a go that walked its 20 tiles and has further to go did what it could: not a repeat that changed nothing)
    const counts = action.type === "wait" || (stepFailed(result) && !(this.cfg.traceFormat && /still on the way/.test(result))) || !!this.body?.lastNoop || !!sameSay;
    if (!counts) this.repeatRun = null;
    else if (this.repeatRun?.key === key) this.repeatRun.n++;
    else this.repeatRun = { key, desc: action.type === "wait" ? "waiting" : desc, n: sameSay?.adjacent ? 2 : 1 };
    // short cycles: every first step counts, whether it worked or not; the state after it decides (cycleOf)
    const at = action.type === "forage" && !(Number.isFinite(action.x) && Number.isFinite(action.y)) ? this.body?.lastForageAt : null;
    this.cycleTrail.push({ key, desc: action.type === "wait" ? "wait" : desc, sig: stateSig(w, action, at), food: w.food });
    if (this.cycleTrail.length > CYCLE_TRAIL) this.cycleTrail.shift();
  }

  /**
   * THINK_NUDGE_ON_REPEAT: after N such repeats, when thinking is available by every rule but the ordinary cooldown, and
   * at most once every THINK_NUDGE_REPEAT_GAP rounds, the hint line says so and suggests thinking (REPEAT_TEXT). Nothing
   * for children under 3 (they can't think; a waiting baby mostly has nothing else to do). Recorded like the nudge.
   */
  private repeatNudgeLine(): string | null {
    this.repeatShown = null;
    const N = this.cfg.thinkNudgeOnRepeat ?? 0;
    const w = this.world;
    const me = w?.self;
    if (!(N > 0) || !this.thinkOn || !w || !me || w.currentAge(me) < BABY_AGE) return null;
    const run = this.repeatRun && this.repeatRun.n >= N ? this.repeatRun : null;
    const cycle = run ? null : cycleOf(this.cycleTrail, N);
    if (!run && !cycle) return null;
    if (this.thinkBlock(this.obsUrgent, true)) return null;
    const round = this.round();
    if (round - this.repeatNudgeAt < (this.cfg.thinkNudgeRepeatGap ?? 15)) return null;
    this.repeatNudgeAt = round;
    const wording = this.cfg.thinkNudgeRepeatWording === "b" ? "b" : "a";
    if (cycle) {
      this.repeatShown = { desc: cycle.desc, n: cycle.n, cycle: true };
      this.hooks.thinkGate?.nudge("repeatShown");
      this.hooks.thinkGate?.nudge("cycleShown");
      return REPEAT_TEXT.cycleLine(wording, cycle.n, cycle.desc);
    }
    this.repeatShown = { desc: run!.desc, n: run!.n };
    this.hooks.thinkGate?.nudge("repeatShown");
    return REPEAT_TEXT.line(wording, run!.n, run!.desc);
  }

  /** OBS_LAYOUT=v2: the world time of this life's turn 0 (turn = age x 25), fixed at its first observation */
  private lifeTurn0Of(world: World): number {
    if (this.lifeTurn0 == null) {
      const me = world.self!;
      this.lifeTurn0 = world.now() - world.currentAge(me) * 25 * this.clock.cycleMs;
    }
    return this.lifeTurn0;
  }

  // --- thinking turns (THINK_TURN=1; thinkturn.ts)

  /** the "think" action is offered (THINK_TURN=1 with the turn clock) */
  private get thinkOn(): boolean {
    return !!this.hooks.turns && !!thinkPromptOptions(this.cfg);
  }

  private gameTimeNow(): number {
    const t = this.hooks.turns;
    if (!t) return 0;
    if (t.gameTime) return t.gameTime();
    if (t.acts && this.cfg.turnGameS > 0) return t.acts() * this.cfg.turnGameS;
    return t.now() / (1000 * this.clock.timeScale);
  }

  /** rounds until this life may think at length again (0 = now) */
  private thinkRoundsLeft(): number {
    return this.thinkCooldown.roundsLeft(this.gameTimeNow(), this.cfg.turnGameS, this.cfg.thinkCooldownTurns);
  }

  private tooHungryToThink(): boolean {
    const w = this.world!;
    return w.foodCapacity > 0 && w.food <= Math.floor(w.foodCapacity * 0.25);
  }

  /** wounded (a wound kills in 60 game s unless treated), sick, or dying: no thinking turn */
  private tooHurtToThink(): boolean {
    const me = this.world!.self!;
    const c = this.gd.condition(me.held.id)?.kind;
    return me.dying || c === "wound" || c === "sickness";
  }

  /**
   * Why a thinking turn can't start now (null = it can): wounded or sick, hungry, not safe (an urgent event in the
   * observation the decision is made from or since, or a dangerous animal within DANGER_ALERT_TILES), its own baby not in
   * its arms cried within the last 3 rounds, or the cooldown. `urgentNow`: the decision's observation showed an urgent
   * event.
   */
  private thinkBlock(urgentNow: boolean, ignoreCooldown = false): { note: string; refusal: string } | null {
    const w = this.world!;
    if (this.tooHurtToThink()) return { note: THINK_TEXT.notNowHurt, refusal: THINK_TEXT.refusedHurt };
    if (this.tooHungryToThink()) return { note: THINK_TEXT.notNowHungry, refusal: THINK_TEXT.refusedHungry };
    const unsafe = urgentNow || this.pending.some((p) => p.urgent && !p.notWhileThinking) || dangerKeysNear(w, this.gd, this.cfg.dangerAlertTiles ?? 5).size > 0;
    if (unsafe) return { note: THINK_TEXT.notNowUnsafe, refusal: THINK_TEXT.refusedUnsafe };
    if (this.babyCryRound != null && this.round() - this.babyCryRound <= 3) return { note: THINK_TEXT.notNowBaby, refusal: THINK_TEXT.refusedBaby };
    const left = ignoreCooldown ? 0 : this.thinkRoundsLeft();
    if (left > 0) return { note: THINK_TEXT.notNowCooldown(Math.max(1, this.cfg.thinkCooldownTurns - left), left), refusal: this.cfg.exclusiveActions ? "you couldn't settle into thought again so soon" : THINK_TEXT.refusedCooldown(left) };
    return null;
  }

  /** the observation's "not now" line when "think" is offered but not possible this turn (null: possible, or a child under 3) */
  private thinkCooldownNote(): string | null {
    const w = this.world;
    const me = w?.self;
    if (!this.thinkOn || !w || !me || w.currentAge(me) < BABY_AGE) return null;
    return this.thinkBlock(this.obsUrgent)?.note ?? null;
  }

  /** a thinking turn could start on this decision by every rule (offered, age 3 or more, no "not now" reason) */
  private thinkAvailable(): boolean {
    const w = this.world;
    const me = w?.self;
    return this.thinkOn && !!w && !!me && w.currentAge(me) >= BABY_AGE && !this.thinkCooldownNote();
  }

  /** THINK_HINT=1: the line saying thinking is possible this turn (null: off, not possible, a child under 3) */
  private thinkHintLine(): string | null {
    if (!this.cfg.thinkHint || !this.thinkAvailable()) return null;
    return this.cfg.thinkHintText || THINK_TEXT.hint;
  }

  /** THINK_NUDGE=1: this life's group and phase offset, for its birth records ({} when off) */
  private nudgeRecord(playerId: number): { thinkNudge?: { group: string; offset: number; every: number; share: number } } {
    const a = this.nudgeFor(playerId);
    return a ? { thinkNudge: { group: a.assignment.group, offset: a.assignment.offset, every: a.assignment.every, share: a.assignment.share } } : {};
  }

  /** this life's nudge state, made on first use (null: the nudge is off) */
  private nudgeFor(playerId: number) {
    if (!this.cfg.thinkNudge) return null;
    const key = `${this.lifeSeq}:${playerId}`;
    if (this.nudgeLife?.key !== key) {
      const assignment = nudgeAssignment(this.cfg, this.cfg.runId ?? "", playerId)!;
      const schedule = assignment.group === "nudged" ? new NudgeSchedule(assignment.every, assignment.offset, 60 / this.cfg.turnGameS) : null;
      this.nudgeLife = { key, assignment, schedule };
    }
    return this.nudgeLife;
  }

  /**
   * THINK_NUDGE=1, once per decision: checks this life's schedule (thinknudge.ts) and returns the nudge's line when one is
   * due and thinking is available now (it then takes the hint line's place), else null. Skipped nudges are recorded
   * (llm.jsonl kind "nudge") and counted.
   */
  private nudgeLine(): string | null {
    this.nudgeShown = false;
    const w = this.world;
    const me = w?.self;
    if (!this.cfg.thinkNudge || !this.thinkOn || !w || !me) return null;
    const n = this.nudgeFor(me.id);
    if (!n?.schedule) return null;
    const age = w.currentAge(me);
    const round = Math.round(this.gameTimeNow() / this.cfg.turnGameS);
    // TRACE_FORMAT: not on the decision straight after a thinking turn (a think called then is refused): the nudge waits
    const justThought = !!this.cfg.traceFormat && !!this.trace && thoughtJustNow(this.trace, false);
    // TRACE_FORMAT: nor before she has taken TRACE_NUDGE_MIN_TURNS turns in this life (in the pilot a founder read it on
    // her very first turn, beside the line on choosing her name): a nudge due then waits, as for any turn she cannot think
    const tooEarly = !!this.cfg.traceFormat && (this.trace ? this.trace.dropped + this.trace.turns.length : 0) < TRACE_NUDGE_MIN_TURNS;
    const r = n.schedule.check(round, age, age >= NUDGE_MIN_AGE && this.thinkAvailable() && !justThought && !tooEarly);
    for (const dueRound of r.skipped) {
      this.hooks.thinkGate?.nudge("skipped");
      this.log.write("llm.jsonl", { t: Date.now(), kind: "nudge", outcome: "skipped", agentId: this.id, playerId: me.id, lifeIndex: this.lifeIndex, ...this.roundField(), nudgeRound: round, dueRound, nudgeGroup: n.assignment.group });
    }
    if (!r.show) return null;
    this.nudgeShown = true;
    this.hooks.thinkGate?.nudge("shown");
    return this.cfg.thinkNudgeText;
  }

  /**
   * The "think" step (in an act window): refuse it (a result line), or start the background call, set thinkStartedNow
   * and return ""; apply() then keeps the body still through THINK_TURNS act windows (thinkOut), and the reply is
   * applied at the next decide phase (awaitReturn, before anyone's decision).
   */
  private async startThinking(): Promise<string> {
    const turns = this.hooks.turns;
    const t = thinkPromptOptions(this.cfg);
    if (!turns || !t) return `unknown action type "think"`;
    const w = this.world!;
    const me = w.self!;
    if (w.currentAge(me) < BABY_AGE) return THINK_TEXT.refusedYoung;
    // TRACE_FORMAT: no think straight after a thinking turn, whatever the cooldown (in the pilot one adult thought ten
    // times in a row, each a stand-still of THINK_TURNS rounds). Refused at once: no turns are spent
    if (this.cfg.traceFormat && this.trace && thoughtJustNow(this.trace, true)) return THINK_AFTER_THINK;
    // a repeat nudge may be taken inside the ordinary cooldown (its own gap is THINK_NUDGE_REPEAT_GAP)
    const repeat = this.repeatShown;
    const block = this.thinkBlock(this.obsUrgent, !!repeat);
    if (block) return block.refusal;
    // the life's own model, as its ordinary turns: wait a little for its adapter as a decision does (never another model)
    let route: LifeRoute | null = null;
    if (this.route) {
      route = await this.route.wait(this.cfg.adapterWaitMs ?? 15_000);
      if (!this.alive || !this.world?.self) return THINK_TEXT.refusedFull;
      if (!route) {
        this.hooks.thinkGate?.refusedAdapter();
        return THINK_TEXT.refusedFull;
      }
    }
    const slot = this.hooks.thinkGate ? this.hooks.thinkGate.tryAcquire() : { release: () => {} };
    if (!slot) return THINK_TEXT.refusedFull;
    this.thinkCooldown.started(this.gameTimeNow());
    // THINK_NUDGE_ON_REPEAT: a think ends the run of repeats and any cycle (counting starts again after it)
    this.repeatRun = null;
    this.cycleTrail = [];
    // a fresh observation: nothing consumed (pending alerts stay for the return), no memory tick
    const repeatLine = repeat ? `${repeat.cycle ? REPEAT_TEXT.cycleThinkSentence(repeat.desc, repeat.n) : REPEAT_TEXT.thinkSentence(repeat.desc, repeat.n)}\n\n` : "";
    let observation: string;
    let messages: ChatMessage[];
    let traceExtra: Record<string, unknown> = {};
    let traceRetry: (() => ChatMessage[] | null) | null = null;
    if (this.cfg.traceFormat && this.trace) {
      // TRACE_FORMAT: the thinking call continues the conversation. Its message is the think tool's result so far: all
      // she remembers, one look, and the question. It is not kept; the conclusion is (finishThinking)
      const c = this.viewCtx(w);
      const { tools, system, wire } = this.traceSetup(w);
      observation = `You are thinking. Your body stands still.\n\n${recallAll(this.recallCtx(c))}\n\n${lookText(c)}\n\n${statusLine(c)}\n\n${repeatLine}${thinkSuffix(t)}`;
      // the token budget: a thinking turn needs room for its whole thought and answer
      const tr = this.trace;
      if (fitWindow(tr, { limit: this.cfg.llmMaxModelLen ?? 0, budget: this.cfg.thinkTokens + this.cfg.thinkAnswerTokens, years: this.traceYears(), estimate: () => this.traceGauge.estimate(requestChars(traceMessages(system, tr, observation, wire), tools)) })) this.traceBudgetCut = true;
      messages = traceMessages(system, this.trace, observation, wire);
      // refused as too long after all: the window is cut to half and the thinking call made once more
      traceRetry = () => {
        const done = tr.turns.filter((x) => x.world != null).length;
        const keep = Math.floor(done / 2);
        if (!cutWindow(tr, { max: keep, keep, years: this.traceYears() })) return null;
        this.traceBudgetCut = true;
        this.traceGauge.refused();
        return traceMessages(system, tr, observation, wire);
      };
      // the tools stay in the system block (the same prefix as her ordinary turns); no call is parsed or wanted.
      // TRACE_WIRE=native: the conversation goes as plain text without tools: a model's extended thinking does not
      // mix with a history of native tool calls that carry no thinking of their own
      traceExtra = this.cfg.traceWire === "native" ? {} : { tools, tool_choice: "none" };
    } else {
      observation = this.observation(w, this.pending.map((p) => p.reason), false);
      messages = [
        { role: "system", content: systemPromptFor(this.cfg, this.hooks.personality?.(me.id) ?? null, { thinking: true, assignedFounderSurnames: this.founderNamingMode(w) }) },
        { role: "user", content: `${observation}\n\n${repeatLine}${thinkSuffix(t)}` },
      ];
    }
    const now = Date.now();
    const job: ThinkJob = {
      life: this.lifeSeq, playerId: me.id, startRound: turns.n?.() ?? 0, startActs: turns.acts?.() ?? 0, startHeld: turns.heldTurns?.() ?? 0,
      observation, obsWorldT: w.now(), route,
      abort: new AbortController(), release: slot.release, callStartedAt: now, deadline: now + this.cfg.thinkDeadlineMs,
      promise: Promise.resolve(), done: false, ended: false, partial: "", partialTokens: 0,
      ...(this.goalNudgeShown ? { trigger: "goal" as const } : this.cfg.thinkNudge || (this.cfg.thinkNudgeOnRepeat ?? 0) > 0 ? { trigger: repeat ? "repeat" as const : this.nudgeShown ? "nudge" as const : "voluntary" as const } : {}),
    };
    if (job.trigger === "nudge") this.hooks.thinkGate?.nudge("followed");
    if (job.trigger === "repeat") this.hooks.thinkGate?.nudge("repeatFollowed");
    if (job.trigger === "repeat" && repeat?.cycle) {
      job.repeatCycle = true;
      this.hooks.thinkGate?.nudge("cycleFollowed");
    }
    // THINK_MODEL names a model, or LLM_SIDE_MODEL does: the thinking call goes to it on the life's pod
    const model = sideModel(this.cfg, "think");
    const routeOpt = sideModelOptions(model, route);
    // one streamed request, no cut; a timed-out attempt is never re-sent (the attempt timeout is the deadline), a 5xx or
    // network error is retried within the deadline; a 400 is a failure (noFallback: the budget is never stripped);
    // isolated: never touches the shared provider health
    const thinkOpts: ChatOptions = {
        ...thinkRequestOptions(this.cfg), ...(this.cfg.traceFormat ? { extra: { ...thinkRequestOptions(this.cfg).extra, ...traceExtra } } : {}), deadline: job.deadline, signal: job.abort.signal, ...routeOpt,
        // kept in case an urgent event interrupts it (interruptThinking)
        onProgress: (r, toks) => {
          job.partial = r;
          job.partialTokens = toks;
        },
      };
    job.promise = this.llm
      .chat(messages, thinkOpts)
      .catch((e) => {
        // TRACE_FORMAT: refused as too long: once more on a shorter window (traceRetry), within the same deadline
        const shorter = contextLengthError(e) && traceRetry ? traceRetry() : null;
        if (!shorter) throw e;
        return this.llm.chat(shorter, thinkOpts);
      })
      .then((r) => void (job.result = r), (e) => {
        job.error = e;
        // (a named side model is not the life's adapter: its 404 is no lost registration)
        if (!model) this.noteLostRoute(e, route);
      })
      .finally(() => void (job.done = true));
    this.thinkJob = job;
    this.thinkStartedNow = true;
    return "";
  }

  /**
   * The body stands still through THINK_TURNS act windows (its own and the next THINK_TURNS - 1; turns whose window was
   * held don't count). An urgent event or death ends it early. Nothing is applied here, even if the reply is in: every
   * reply is applied at the next decide phase (awaitReturn), so the outcome doesn't depend on how fast the call was.
   */
  private async thinkOut(job: ThinkJob) {
    const turns = this.hooks.turns!;
    const t = thinkPromptOptions(this.cfg)!;
    const n = job.startActs + t.turns - 1 - (turns.acts?.() ?? job.startActs);
    if (n > 0) await turns.actWindows!(n, () => job.ended || !this.alive || job.life !== this.lifeSeq);
  }

  /** TurnAgent: back from a thinking turn, its reply still to be applied (the coordinator awaits it before the decide phase) */
  returning(): boolean {
    return !!this.thinkJob && !this.thinkJob.ended;
  }

  /** TurnAgent: wait for the thinking call (until its deadline) and apply it, before anyone's decision this turn */
  async awaitReturn(): Promise<void> {
    if (this.thinkJob) await this.returnFromThinking(this.thinkJob);
  }

  /** Wait for an unfinished call until its deadline, then apply it or drop it. An urgent event meanwhile still ends it. */
  private async returnFromThinking(job: ThinkJob) {
    if (job.ended) {
      if (this.thinkJob === job) this.thinkJob = null;
      return;
    }
    if (job.life !== this.lifeSeq || !this.alive) return this.dropThinking();
    let waited = 0;
    if (!job.done) {
      const t0 = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let tick: ReturnType<typeof setInterval> | undefined;
      await Promise.race([
        job.promise,
        new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, job.deadline - Date.now()) + 100))),
        // an interrupt (urgent event) or the life ending stops the wait too
        new Promise<void>((r) => (tick = setInterval(() => (job.ended || !this.alive || job.life !== this.lifeSeq) && r(), 20))),
      ]);
      clearTimeout(timer);
      clearInterval(tick);
      waited = Date.now() - t0;
    }
    if (job.ended) return;
    if (job.life !== this.lifeSeq || !this.alive) return this.dropThinking();
    if (!job.done) {
      job.abort.abort();
      this.record("think", THINK_TEXT.noCome);
      return this.endThinking(job, "deadline", THINK_TEXT.noCome, { returnWaitMs: waited });
    }
    this.finishThinking(job, waited);
  }

  /** act windows this thinking turn has stood through so far */
  private thinkActsOut(job: ThinkJob): number {
    return Math.max(0, (this.hooks.turns?.acts?.() ?? job.startActs) - job.startActs + 1);
  }

  /** The call is back (or failed): apply goal / remember / thought as on an ordinary turn, or say it didn't work. */
  private finishThinking(job: ThinkJob, returnWaitMs: number) {
    if (job.error || !job.result) {
      this.record("think", THINK_TEXT.noCome);
      return this.endThinking(job, job.error instanceof LlmDeadlineError ? "deadline" : "error", THINK_TEXT.noCome, { returnWaitMs, error: String(job.error) });
    }
    const r = readThinkReply(job.result.text, this.cfg.thinkRememberMax, this.cfg.exclusiveActions);
    if (!r.ok) {
      const text = THINK_TEXT.unreadable(r.reason);
      this.record("think", text);
      return this.endThinking(job, "unreadable", text, { returnWaitMs });
    }
    // In exclusive mode, date any accepted fields from the return.
    const returnedAt = this.world?.now() ?? Date.now();
    const keptAt = this.cfg.exclusiveActions ? returnedAt : job.obsWorldT;
    const goalSet = this.applyGoal(r.goal ?? "", returnedAt);
    const parts = [THINK_TEXT.kept(Math.min(thinkPromptOptions(this.cfg)!.turns, this.thinkActsOut(job)))];
    if (goalSet) parts.push(`goal set: "${this.goal}"`);
    if (r.remember.length) parts.push(`you chose to remember ${r.remember.length === 1 ? "1 thing" : `${r.remember.length} things`}`);
    if (r.rememberDropped) parts.push(THINK_TEXT.rememberCapped(this.cfg.thinkRememberMax, r.rememberDropped));
    if (r.notDone.length) parts.push(THINK_TEXT.notDone(r.notDone, this.cfg.actionList === false));
    const text = parts.join("; ");
    this.record("think", text, true, this.traceThinkText(Math.min(thinkPromptOptions(this.cfg)!.turns, this.thinkActsOut(job)), r.thought ?? "", goalSet, null));
    this.applyRemember({ texts: r.remember, unusable: r.rememberUnusable }, keptAt);
    this.applyThought(r.thought ?? "", keptAt);
    this.endThinking(job, "kept", text, { returnWaitMs, set: { thought: r.thought, goal: goalSet ? this.goal : null, remember: r.remember }, notDone: r.notDone });
  }

  /** TRACE_FORMAT: a thinking turn's result as the conversation keeps it: how long, the conclusion, and the goal */
  private traceThinkText(n: number, thought: string, goalSet: boolean, cutBy: string | null): string | undefined {
    if (!this.cfg.traceFormat) return undefined;
    const said = thought.trim() ? ` ${/[.!?]$/.test(thought.trim()) ? thought.trim() : `${thought.trim()}.`}` : "";
    const goal = goalSet ? ` Your goal is now: ${this.goal}` : this.goal ? " You kept your goal." : "";
    return `You thought for ${n} turn${n === 1 ? "" : "s"}${cutBy ? `, and were cut short: ${cutBy}` : ""}.${said}${goal}`;
  }

  /**
   * An urgent event while thinking: the call is aborted (its GPU work freed), no other call is made, and the agent is back
   * at the next decide phase. What it had thought is kept: a reply that had already come back is applied (goal,
   * remember, thought) and said to be cut short; otherwise the reasoning received so far is shown on its next turn, in the
   * think line and in its recent thoughts, as the last complete sentences up to about THINK_PARTIAL_CHARS (thoughtExcerpt),
   * with the reason it was interrupted. Under THINK_PARTIAL_MIN_TOKENS of thought only the interrupt is said. The kind
   * "think" record carries the partial thought in full (outcome "interrupted-kept").
   */
  private interruptThinking(job: ThinkJob, reason: string) {
    if (job.ended) return;
    job.abort.abort();
    const n = Math.max(1, Math.min(thinkPromptOptions(this.cfg)?.turns ?? 1, this.thinkActsOut(job)));
    const at = job.obsWorldT;
    // the call had already come back: apply its reply as on a normal return, cut short
    if (job.done && job.result) {
      const r = readThinkReply(job.result.text, this.cfg.thinkRememberMax, this.cfg.exclusiveActions);
      if (r.ok) {
        const returnedAt = this.world?.now() ?? Date.now();
        const keptAt = this.cfg.exclusiveActions ? returnedAt : at;
        const goalSet = this.applyGoal(r.goal ?? "", returnedAt);
        const parts = [THINK_TEXT.cutShort(n, reason)];
        if (goalSet) parts.push(`goal set: "${this.goal}"`);
        if (r.remember.length) parts.push(`you chose to remember ${r.remember.length === 1 ? "1 thing" : `${r.remember.length} things`}`);
        if (r.rememberDropped) parts.push(THINK_TEXT.rememberCapped(this.cfg.thinkRememberMax, r.rememberDropped));
        if (r.notDone.length) parts.push(THINK_TEXT.notDone(r.notDone, this.cfg.actionList === false));
        const text = parts.join("; ");
        this.record("think", text, true, this.traceThinkText(n, r.thought ?? "", goalSet, reason));
        this.applyRemember({ texts: r.remember, unusable: r.rememberUnusable }, keptAt);
        this.applyThought(r.thought ?? "", keptAt);
        return this.endThinking(job, "interrupted-kept", text, { interruptedBy: reason, replyBack: true, set: { thought: r.thought, goal: goalSet ? this.goal : null, remember: r.remember }, notDone: r.notDone });
      }
    }
    const partial = job.partial || job.result?.reasoningText || "";
    const tokens = job.partialTokens || Math.round(partial.trim().length / 4);
    // the same cleaning as an ordinary thought (control characters, whitespace), then the excerpt
    const excerpt = tokens >= THINK_PARTIAL_MIN_TOKENS ? thoughtExcerpt(cleanText(partial, partial.length + 1)) : "";
    if (!excerpt) {
      const text = THINK_TEXT.interrupted(n, reason);
      this.record("think", text);
      return this.endThinking(job, "interrupted", text, { interruptedBy: reason, ...(partial ? { partialThought: partial, partialTokens: tokens } : {}) });
    }
    const text = THINK_TEXT.interruptedPartial(n, reason, excerpt);
    this.record("think", text);
    // the recent-thoughts entry is a short pointer (its last 200 characters), not the same excerpt twice in one observation
    this.applyThought(THINK_TEXT.interruptedThought(reason, thoughtExcerpt(excerpt, THINK_POINTER_CHARS)), at);
    this.endThinking(job, "interrupted-kept", text, { interruptedBy: reason, partialThought: partial, partialTokens: tokens, excerpt });
  }

  /** The life ended (death, a dropped connection): the call is aborted; nothing reaches anyone. */
  private dropThinking() {
    const job = this.thinkJob;
    if (!job || job.ended) {
      this.thinkJob = null;
      return;
    }
    job.abort.abort();
    this.endThinking(job, "dropped", null, {});
  }

  /** The thinking turn's records: llm.jsonl kind "think", an action event, the world's counts; frees its slot. */
  private endThinking(job: ThinkJob, outcome: ThinkOutcome, text: string | null, extra: Record<string, unknown>) {
    job.ended = true;
    job.release();
    if (this.thinkJob === job) this.thinkJob = null;
    const returnWaitMs = typeof extra.returnWaitMs === "number" ? extra.returnWaitMs : 0;
    this.hooks.thinkGate?.ended(outcome, returnWaitMs);
    const res = job.result;
    const turns = this.hooks.turns;
    const roundsOut = outcome === "dropped" ? null : this.thinkActsOut(job);
    const endRound = turns?.n?.() ?? null;
    const heldRounds = (turns?.heldTurns?.() ?? job.startHeld) - job.startHeld;
    this.log.write("llm.jsonl", {
      t: Date.now(), kind: "think", agentId: this.id, playerId: job.playerId, lifeIndex: this.lifeIndex,
      round: job.startRound, startRound: job.startRound, endRound, roundsOut, heldRounds, outcome, returnWaitMs,
      callMs: (res ? res.latencyMs : Date.now() - job.callStartedAt), observation: job.observation,
      ...(job.trigger ? { trigger: job.trigger, nudgeGroup: this.nudgeLife?.assignment.group ?? null } : {}),
      ...(job.repeatCycle ? { repeatCycle: true } : {}),
      ...(res ? { reply: res.text, ...llmLogFields(res, this.log.dir ?? null), finishReason: res.finishReason } : this.callTags(job.route)),
      ...extra,
    });
    if (text) this.ev("action", `think -> ${text}`, { action: { type: "think" }, think: { outcome, startRound: job.startRound, endRound, roundsOut, heldRounds, returnWaitMs, ...(job.trigger ? { trigger: job.trigger } : {}) } });
  }

  /** in a thinking turn now (others see it in PEOPLE; it clears the moment the turn ends or is interrupted) */
  get thinkingNow(): boolean {
    return !!this.thinkJob && !this.thinkJob.ended;
  }

  /** what this agent did in the round just played, for the positions log (null = not in the world) */
  roundState(): "thinking" | "waiting" | "walking" | "acting" | "deciding" | "idle" | null {
    const w = this.world;
    const me = w?.self;
    if (this.status !== "alive" || !me) return null;
    if (this.thinkJob && !this.thinkJob.ended) return "thinking";
    if (this.stepNow === "wait") return "waiting";
    if (w!.isWalking(me)) return "walking";
    if (this.stepNow) return "acting";
    return this.decidedRound === (this.hooks.turns?.n?.() ?? -2) ? "deciding" : "idle";
  }

  /** One decision call, under the mild reasoning cap (see decisionCall). */
  private decide(messages: ChatMessage[], route: LifeRoute | null = null, deadline?: number): Promise<LlmResult> {
    if ((this.cfg.llmThinkCut ?? "hard") !== "hard" && this.cfg.llmOrdinaryThinking !== "off") this.llm.cutHealth.sample = messages;
    return decisionCall(
      this.lifeLlm(route, deadline), messages, this.cfg, capState,
      (model) => this.log.emitEvent("system", { agentId: this.id, text: `model ${model} keeps running out of tokens under the reasoning cap; using the full budget for it from now on` }),
      this.llm.cutHealth,
    );
  }

  /** Multiple lines by the same person use the server's running game clock. */
  private async speakSpaced(text: string): Promise<string> {
    const body = this.body!;
    const turns = this.hooks.turns;
    if (turns) {
      const gameNow = turns.gameTime ?? (() => turns.now() / (1000 * this.clock.timeScale));
      await body.actionWindow();
      let gap = this.lastSayGameS + SAY_GAP_S - gameNow();
      while (gap > 0) {
        await sleep(Math.max(1, Math.ceil(gap * 1000 * this.clock.timeScale)));
        await body.actionWindow();
        gap = this.lastSayGameS + SAY_GAP_S - gameNow();
      }
    }
    const me = this.world?.self;
    // BABY_CRY_WHEN_NURSED=0: a baby under 3 in the arms of a woman who nurses it (server isFertileAge: 14-40) doesn't
    // utter its bare hunger cry (the cry event's own test, salience.ts isHungryBabyCry): nobody hears it, no cry event
    if (me && this.cfg.babyCryWhenNursed === false && isHungryBabyCry(text) && this.world!.currentAge(me) < BABY_AGE) {
      const c = this.world!.carrierOf(me);
      const ca = c ? this.world!.currentAge(c) : 0;
      if (c && c.female && ca >= 14 && ca <= 40) {
        this.hooks.cryHeld?.();
        this.ev("system", `${this.id}: cry not uttered (nursed by #${c.id})`, { cryHeld: true, carrier: c.id, text });
        return BABY_CRY_HELD_RESULT;
      }
    }
    const leaderBefore = me ? this.world!.leaders.get(me.id) : undefined;
    const exBefore = exileSnapshot(this.world!.exiledBy);
    const orderSeq = this.world!.orderIssued?.seq ?? 0;
    const heardBefore = new Set(this.world!.heard);
    // TRACE_FORMAT: a founder who has yet to choose her first name (her family name is assigned)
    const pendingFounder = () => !!this.cfg.traceFormat && !!me && me.ancestors.length === 0 && this.world!.founderSurnames.has(me.id) && !(me.name ?? this.world!.names.get(me.id));
    const unnamedBefore = pendingFounder();
    this.traceNotNamed = false;
    const said = this.speak(text);
    if (turns && /^said "/.test(said)) this.lastSayGameS = turns.gameTime?.() ?? turns.now() / (1000 * this.clock.timeScale);
    const words = me ? /^said "([^"]*)"/.exec(said)?.[1] ?? null : null;
    let kind = words ? phraseKind(words) : null;
    // "I AM ..." / "I'M ..." names only someone without a name yet (an Eve naming herself); otherwise it is just talk
    if (kind === "self-naming" && (me?.name ?? this.world!.names.get(me?.id ?? -1))) kind = null;
    const own = this.saidOwn;
    this.saidOwn = null;
    let out = said;
    if (me && words && kind) out += await this.phraseOutcome(kind, words, me.id, { leaderBefore, exBefore, orderSeq, heardBefore });
    if (me && words && unnamedBefore) {
      // the naming form was sent: the game's answer (her name) decides. Without RESULT_HINTS nothing has waited for it yet
      if (kind && !this.cfg.resultHints && pendingFounder()) await this.body!.waitForReply(FOLLOW_WAIT_MS, () => !pendingFounder(), 50);
      const name = me.name ?? this.world?.names.get(me.id) ?? null;
      // an unnamed founder spoke and still has no first name: she is told so (runSteps adds the line)
      if (!name) this.traceNotNamed = true;
      // her own longer line named her: said plainly, since her words were not the naming form
      else if (own) out += `; this named you ${firstNameKey(name) ?? name}`;
    }
    // the exact form went to the game in her line's place: the result shows her words as she said them
    if (own && out.startsWith(`said "${own.sent}"`)) out = `said "${own.words}" (sent to the game as "${own.sent}", the form that names a founder)${out.slice(`said "${own.sent}"`.length)}`;
    return out;
  }

  /**
   * After a special phrase: who it applied to, from what the server sends every client (FW, EX, the order notice, the
   * naming mark), waited for briefly. Logged as a "phrase" event (docs/data-format.md); the speaker's result line says
   * whom (the follow line as before; with RESULT_HINTS also exile, redeem, order and naming, or that nobody was).
   */
  private async phraseOutcome(kind: PhraseKind, words: string, myId: number, b: PhraseBefore): Promise<string> {
    const w = this.world!;
    const body = this.body!;
    const hints = !!this.cfg.resultHints;
    this.flushPhrase();
    if (kind === "follow") {
      // as before, in every arm: wait for the FW and say whom
      let extra = await this.followedWhom(myId, b.leaderBefore);
      const done = this.phraseTargets(kind, myId, b);
      if (!done.targets.length && hints) extra = "; nobody new became your leader";
      this.emitPhrase(kind, words, done);
      return extra;
    }
    // the study arms (no RESULT_HINTS) never wait after these lines: the record is written from what has arrived by the
    // agent's next decision (flushPhrase)
    if (!hints) {
      this.pendingPhrase = { kind, words, myId, name: this.nameOf(), world: w, before: b };
      return "";
    }
    if (kind === "exile" || kind === "redeem") await body.waitForReply(FOLLOW_WAIT_MS, () => exileChanges(kind, myId, b.exBefore, w.exiledBy).length > 0, 50);
    else if (kind === "order") {
      if ([...w.leaders.values()].includes(myId)) await body.waitForReply(FOLLOW_WAIT_MS, () => (w.orderIssued?.seq ?? 0) > b.orderSeq, 50);
    } else if (!/nobody was named/.test(this.lastSpeakNote)) {
      // nobody it could name (the result already says so, namingMissNote): no wait
      await body.waitForReply(FOLLOW_WAIT_MS, () => this.phraseTargets(kind, myId, b).targets.length > 0, 50);
    }
    const done = this.phraseTargets(kind, myId, b);
    this.emitPhrase(kind, words, done);
    const refs = (ids: number[]) => ids.map((id) => this.personRef(id, "someone out of sight")).join(", ");
    if (kind === "exile" || kind === "redeem") {
      const verb = kind === "exile" ? "exiled" : "redeemed";
      return done.targets.length ? `; this ${verb} ${refs(done.targets)}` : `; nobody was ${verb} (no one it applies to was in reach)`;
    }
    if (kind === "order") return done.followers ? `; the order went to your ${done.followers === 1 ? "follower" : `${done.followers} followers`}` : "";
    if (kind === "naming" && done.targets.length && done.targets[0] !== myId) {
      if (this.cfg.traceFormat) this.traceNamed = [...done.targets];
      return `; this named ${refs(done.targets)}`;
    }
    return "";
  }

  /** who a phrase applied to, from what the world (by default the current one) has received since it was said */
  private phraseTargets(kind: PhraseKind, myId: number, b: PhraseBefore, w: World | null = this.world): { targets: number[]; followers?: number | null } {
    if (!w) return { targets: [] };
    if (kind === "follow") {
      const l = w.leaders.get(myId);
      return { targets: l != null && l !== b.leaderBefore ? [l] : [] };
    }
    if (kind === "exile" || kind === "redeem") return { targets: exileChanges(kind, myId, b.exBefore, w.exiledBy) };
    if (kind === "order") {
      const followers = (w.orderIssued?.seq ?? 0) > b.orderSeq ? w.orderIssued!.followers : null;
      return { targets: followers ? [...w.leaders].filter(([, l]) => l === myId).map(([f]) => f) : [], followers };
    }
    const h = w.heard.find((x) => !b.heardBefore.has(x) && x.speakerId === myId && x.named != null);
    return { targets: h ? [h.named!] : [] };
  }

  /**
   * The "phrase" event. `of`: the life that said it (its world, player id and name) when that is not the current one;
   * `unresolved`: nobody can tell any more whom it applied to (no targets, `unresolved: true`).
   */
  private emitPhrase(kind: PhraseKind, words: string, done: { targets: number[]; followers?: number | null }, of?: { world: World; playerId: number; name: string | null }, unresolved = false) {
    const w = of ? of.world : this.world;
    const record: PhraseRecord = {
      kind, said: words,
      targets: done.targets.map((id) => ({ playerId: id, agentId: this.hooks.agentOf?.(id) ?? null, name: w?.players.get(id)?.name ?? w?.names.get(id) ?? null })),
      none: done.targets.length === 0,
      ...(kind === "order" ? { followers: done.followers ?? null } : {}),
      ...(unresolved ? { unresolved: true as const } : {}),
    };
    const who = record.targets.map((t) => t.name ?? `player ${t.playerId}`).join(", ");
    const text = `"${words}" -> ${unresolved ? "unresolved (the life ended before the outcome was read)" : who || "nobody"}`;
    if (of) this.log.emitEvent("phrase", { agentId: this.id, playerId: of.playerId, name: of.name, text, data: { phrase: record } });
    else this.ev("phrase", text, { phrase: record });
  }

  /**
   * A phrase said without waiting (the study arms): its record, from what its life's world has received since, with that
   * life's player id and name; at the next decision, or when the life ends (death, a dropped connection). `unresolved`:
   * the outcome can no longer be read (a new life is starting): written with no targets and marked so.
   */
  private flushPhrase(unresolved = false) {
    const p = this.pendingPhrase;
    if (!p) return;
    this.pendingPhrase = null;
    const of = { world: p.world, playerId: p.myId, name: p.name };
    this.emitPhrase(p.kind, p.words, unresolved ? { targets: [] } : this.phraseTargets(p.kind, p.myId, p.before, p.world), of, unresolved);
  }

  /** After "I FOLLOW ...": whom the server's FW message says we now follow (nothing if none came). */
  private async followedWhom(myId: number, before: number | undefined): Promise<string> {
    const w = this.world!;
    await this.body!.waitForReply(FOLLOW_WAIT_MS, () => w.leaders.get(myId) !== before, 50);
    const l = w.leaders.get(myId);
    if (l == null || l === before) return "";
    // a stranger: as they look (no #id or name)
    if (!this.acq.knows(w, l)) return `; you now follow ${this.personRef(l)}`;
    const p = w.players.get(l);
    const lin = p ?? w.lineage.get(l);
    const me = w.self;
    const rel = !lin || !me ? "" : lin.ancestors[0] === myId ? (p && w.currentAge(p) < 3 ? ", your baby" : ", your child") : me.ancestors[0] === l ? ", your mother" : "";
    const age = p ? `, age ${Math.floor(w.currentAge(p))}` : "";
    return `; you now follow ${this.personRef(l)}${age || rel ? ` (${(age + rel).slice(2)})` : ""}`;
  }
  private lastSayGameS = -Infinity;
  /** a special phrase said without waiting for its outcome (no RESULT_HINTS): recorded at the next decision */
  private pendingPhrase: { kind: PhraseKind; words: string; myId: number; name: string | null; world: World; before: PhraseBefore } | null = null;
  /** the naming note of the latest line spoken (speak), e.g. "nobody was named: ..." */
  private lastSpeakNote = "";
  /** TRACE_FORMAT: the line just spoken went to the game as the exact naming form `sent`; `words` are her own, as said */
  private saidOwn: { sent: string; words: string } | null = null;
  /** TRACE_FORMAT: a founder without a first name spoke and still has none: her next message says how to choose one */
  private traceNotNamed = false;
  /** this reply's top-level "say" was spoken (a say-only reply records "spoke", not "did nothing") */
  private spokeThisTurn = false;

  /** Say something, after the naming rules (naming.ts): a refused family name isn't sent; a repeated baby name gets a numeral. */
  private speak(text: string): string {
    const r = reviewSpeech(text, this.namingContext());
    if (!r.ok) return r.reason;
    // her own words as the game would have shown them (upper case, no numbers), for the result
    this.saidOwn = r.founderForm ? { sent: r.say, words: text.toUpperCase().replace(/[^\x20\x21\x24-\x2A\x2C-\x7E]/g, " ").replace(/[0-9]/g, "").replace(/\s+/g, " ").trim() } : null;
    const said = this.body!.say(r.say);
    const w = this.world!, me = w.self!;
    const miss = namingMissNote(r.say, me.held.id < 0, w.posOf(me),
      [...w.players.values()].filter((p) => p.id !== me.id).map((p) => ({ pos: w.posOf(p), age: w.currentAge(p), named: !!(p.name ?? w.names.get(p.id)), founder: w.founderSurnames.has(p.id) || w.lineage.get(p.id)?.eveId === p.id })));
    const note = [r.note, miss].filter(Boolean).join("; ");
    this.lastSpeakNote = note;
    return note ? `${said}: ${note}` : said;
  }

  /** A founder restored from an older save may still need to choose her own surname. */
  private founderNamingMode(w: World): boolean {
    const me = w.self!;
    if (w.founderSurnames.has(me.id)) return true;
    if (!me.name && !me.ancestors.length) return false;
    return this.cfg.assignedFounderSurnames;
  }

  private namingContext(): NamingContext {
    const w = this.world!;
    const me = w.self!;
    const unnamedEve = me.ancestors.length === 0 && !me.name;
    const baby = me.held.id < 0 ? w.players.get(-me.held.id) : undefined;
    const unnamedBaby = baby && !baby.name ? { female: baby.female } : null;
    return {
      unnamedEve,
      unnamedBaby,
      assignedSurname: w.founderSurnames.get(me.id),
      takenSurnames: unnamedEve && !w.founderSurnames.has(me.id) ? this.takenSurnames() : [],
      familyFirstNames: unnamedBaby ? this.familyFirstNames() : new Set(),
      founderNameAnywhere: !!this.cfg.traceFormat,
    };
  }

  /** Family surnames used before: our lineage records (all runs) plus every name this character has seen. */
  private takenSurnames(): string[] {
    const w = this.world!;
    const seen = [...w.names.values(), ...w.deaths.map((d) => d.name)].map(surnameOf);
    return mergeSurnames(this.hooks.takenSurnames?.() ?? [], w.founderSurnames.values(), seen);
  }

  /** First names used in this character's family: lineage records plus family members this character has seen. */
  private familyFirstNames(): Set<string> {
    const w = this.world!;
    const me = w.self!;
    const out = new Set<string>(this.hooks.familyFirstNames?.(me.id) ?? []);
    const add = (name: string | null | undefined) => {
      const k = firstNameKey(name);
      if (k) out.add(k);
    };
    add(me.name);
    for (const p of w.players.values()) if (me.eveId != null && p.eveId === me.eveId) add(p.name ?? w.names.get(p.id));
    for (const d of w.deaths) if (me.eveId != null && d.eveId === me.eveId) add(d.name);
    // out of sight now, but named into our family
    const mySurname = w.familySurname(me);
    if (mySurname) for (const n of w.names.values()) if (surnameOf(n) === mySurname) add(n);
    return out;
  }

  private holdingClothing(): boolean {
    const id = this.world?.self?.held.id ?? 0;
    const c = id > 0 ? this.gd.get(id)?.clothing : undefined;
    return !!c && c !== "n";
  }

  // position and held item before/after an action, for the per-life activity tally (lives.ts)
  private actionContext(): { from: [number, number] | null; heldBefore: string | null } {
    const me = this.world?.self;
    return { from: me ? this.world!.posOf(me) : null, heldBefore: me ? this.body?.heldName(true) ?? null : null };
  }

  private actionData(before: { from: [number, number] | null; heldBefore: string | null }) {
    const me = this.world?.self;
    return { ...before, to: me ? this.world!.posOf(me) : null, heldAfter: me ? this.body?.heldName(true) ?? null : null, ...(this.decisionTrimmed ? { contextTrimmed: true } : {}) };
  }

  /** an action and its result for the history; also the note-taker's transcript unless transcript is false */
  private record(action: string, result: string, transcript = true, traceText?: string) {
    this.history.push({ t: this.world?.now() ?? Date.now(), action, result, n: ++this.historyN });
    if (this.history.length > HISTORY_MAX) this.history.shift();
    if (transcript) this.mem.add(`${action} -> ${result}`);
    // TRACE_FORMAT: the same result as a plain sentence, for the next message of the conversation
    if (this.cfg.traceFormat && this.trace) {
      const step = this.traceStep;
      this.traceStep = null;
      const told = this.trace.mem.told.includes("numbers") || this.traceNotices.some((n) => n.key === "numbers");
      const said = /^said "([^"]*)"/.exec(result);
      if (said && /numbers can't be spoken/.test(result) && !told) this.traceNotices.push({ key: "numbers", text: NOTICE.numbers(said[1]), learn: "numbers" });
      // her words were cut to the length the game allows at her age: the result says what was said and the limit, every
      // time; the limit is also kept for recall (one line, replaced as it grows)
      const cutAt = /cut off: at your age you can only say (\d+) letters/.exec(result);
      const me = this.world?.self;
      if (said && cutAt && me) tellNotices(this.trace.mem, [{ key: "", text: NOTICE.speech(this.world!.currentAge(me), Number(cutAt[1])), learn: "speech" }]);
      this.trace.results.push(traceText ?? resultText(action, result, { ...(step ?? {}), numbersTold: told }));
    }
  }

  private async execute(a: Action): Promise<string> {
    const b = this.body!;
    // TRACE_FORMAT: names become tiles, and the tools that differ from the page's actions run here (null: as below)
    if (this.cfg.traceFormat && this.trace) {
      try {
        const r = await this.traceExecute(a);
        if (r != null) return r;
      } catch (e) {
        return `error: ${(e as Error).message}`;
      }
    }
    const hasXY = Number.isFinite(a.x) && Number.isFinite(a.y);
    const x = Math.round(a.x as number), y = Math.round(a.y as number);
    try {
      switch (a.type) {
        case "go":
          if (!hasXY) return "need x,y";
          // TRACE_FORMAT: one go walks at most GO_MAX_TILES, then says how far is left
          return await b.go(x, y, this.cfg.traceFormat ? GO_MAX_TILES : undefined);
        case "use":
        case "pick_up":
          if (!hasXY) return "need x,y";
          return await b.use(x, y, a.item);
        case "drop":
          if (a.worn !== undefined) return await b.putInWorn(a.worn);
          return await b.drop(hasXY ? x : undefined, hasXY ? y : undefined);
        case "swap":
          if (!hasXY) return "need x,y";
          return await b.swap(x, y);
        case "take_out":
          if (a.worn !== undefined) return await b.takeOutWorn(a.worn, a.item);
          if (!hasXY) return "need x,y";
          return await b.takeOut(x, y, a.item);
        case "eat":
        case "wear":
        case "use_on_self": {
          const w = this.world!;
          // the real client puts clothing on when you "eat" it, full or not
          // "full" only applies to food: a Banana Peel in hand got "you're full", and agents waited to get hungry to "eat" it
          const held = w.self?.held.id ?? 0;
          if (a.type === "eat" && held > 0 && this.gd.isFood(held) && w.food >= w.foodCapacity) return "you're full, can't eat now";
          return await b.self();
        }
        case "forage":
          return hasXY ? await b.forage(x, y) : await b.forage();
        case "craft": {
          if (!this.cfg.craftMacro) return `unknown action type "craft"`;
          const planner = plannerFor(this.gd);
          const goal = planner.resolve(a.item ?? "");
          if ("error" in goal) return goal.error;
          return await runCraft(b, this.world!, this.gd, planner, goal.id, {
            maxMs: craftBudgetMs(this.clock.turnGameMs ?? this.clock.cycleMs, this.clock.timeScale),
            waitMs: (s) => realMs(s, this.clock),
          });
        }
        case "undress":
          return await b.undress(Number(a.slot ?? 1));
        case "pick_up_baby": {
          const who = this.targetPerson(a, hasXY, x, y);
          return typeof who === "string" ? who : await b.pickUpBaby(who);
        }
        case "give": {
          const who = this.targetPerson(a, hasXY, x, y);
          if (typeof who === "string") return who;
          const g = await b.give(who);
          if (g.at && g.item) this.hooks.gave?.(this, who, g.item, g.at);
          return g.text;
        }
        case "feed":
        case "use_on_person": {
          const who = this.targetPerson(a, hasXY, x, y);
          return typeof who === "string" ? who : await b.useOnPerson(who);
        }
        case "jump":
          await b.actionWindow();
          return b.jump();
        case "emote":
          return await b.emote(a.name ?? "");
        case "command":
          return await b.command(a.name ?? "");
        case "say":
          // accepted as an action too ({"type":"say","text":...}); speech is the whole turn.
          // Without text, the reply's top-level "say" carried the words (already spoken)
          if (!a.text) return this.spokeThisTurn ? "spoke; no other action this turn" : "nothing said; no other action this turn";
          return await this.speakSpaced(a.text);
        case "search": {
          // a lookup in the game data (the client's "/word" hint search); no game action
          const q = (a.what ?? "").trim();
          if (!q) {
            const had = this.lastSearch;
            this.lastSearch = null;
            return had ? "search cleared" : "no search to clear";
          }
          const r = search(this.gd, q, OBS_LEGACY ? "client" : "agent");
          this.lastSearch = r;
          // nothing is called that, but someone is: say so instead of "nothing is called ..."
          return (r.kind === "none" ? this.searchedPerson(q) : null) ?? searchSummary(this.gd, r);
        }
        case "think":
          return await this.startThinking();
        case "wait": {
          // no model calls while waiting; a salient event (noteSalient) ends the wait early
          const turns = Math.min(Math.max(Math.round(Number(a.turns ?? 1)), 1), 4);
          const t0 = Date.now();
          // WAIT_WAKE=urgent: only urgent events and speech addressed to the agent end a wait; the rest is collected
          // (it stays under JUST HAPPENED for the decision after the wait)
          const urgentOnly = this.cfg.waitWake === "urgent";
          const wakes = (p: Salient) => !urgentOnly || p.urgent || p.addressed === true;
          const first = () => this.pending.find(wakes);
          // counted, not measured on the queue: pending keeps only the latest 12
          const before = this.salientCount;
          if (first()) return `didn't wait: ${first()!.reason}`;
          let waited: number;
          if (this.hooks.turns) {
            // A held retry can wake the wait on news, but spends no waiting time.
            const gen = this.lifeSeq;
            waited = await this.hooks.turns.turns(turns, () => !!first() || !this.sameConn(gen));
          } else {
            await this.sleepInterruptible(turns * this.clock.cycleMs);
            waited = Math.max(0, Math.round((Date.now() - t0) / this.clock.cycleMs));
          }
          const woke = first();
          const s = (n: number) => `${n} turn${n === 1 ? "" : "s"}`;
          if (!woke && this.hooks.turns && waited < turns) return `waited ${waited} of ${s(turns)} before play was interrupted`;
          if (!urgentOnly) return woke ? `waited ${waited} of ${s(turns)}; woken: ${woke.reason}` : `waited ${s(turns)}`;
          const meanwhile = this.salientCount - before - (woke ? 1 : 0);
          // JUST HAPPENED lists only the latest 12 events: past that it says so
          const also = meanwhile > 0 ? ` (${meanwhile} other thing${meanwhile === 1 ? "" : "s"} happened meanwhile: ${meanwhile + (woke ? 1 : 0) > PENDING_MAX ? `the latest ${PENDING_MAX} are under` : "see"} JUST HAPPENED)` : "";
          return woke ? `waited ${waited} of ${s(turns)}; woken: ${woke.reason}${also}` : `waited ${s(turns)}${also}`;
        }
        default:
          return `unknown action type "${a.type}"`;
      }
    } catch (e) {
      return `error: ${(e as Error).message}`;
    }
  }

  /** Tester mode: an "issue" from the reply goes to the run's events (kind "issue") and issues.jsonl. */
  private logIssue(text: string) {
    if (!text) return;
    const w = this.world;
    const me = w?.self;
    const pid = me?.id ?? null;
    const [x, y] = me ? w!.posOf(me) : [null, null];
    const ids = pid != null ? this.hooks.lifeOf?.(this, pid) : undefined;
    const turn = this.hooks.turns?.n?.();
    const ev = this.log.emitEvent("issue", {
      agentId: this.id, playerId: pid, name: this.nameOf(), text,
      data: {
        lifeId: ids?.lifeId ?? null, lineageId: ids?.lineageId ?? null, ...(turn != null ? { turn } : {}),
        x, y, held: me && this.body ? this.body.heldName(true) : null, goal: this.goal,
      },
    });
    this.log.write("issues.jsonl", ev);
  }

  /** a person-targeted action's person: "person":ID (PERSON_NAMES: a name or flower), or whoever stands at (or within 1 of) "x","y"; a string = why not */
  private targetPerson(a: Action, hasXY: boolean, x: number, y: number): number | string {
    if (a.who && this.cfg.personNames) {
      const w = this.world!;
      const me = w.self;
      const pos = me ? w.posOf(me) : [0, 0];
      const d = (p: Player) => Math.max(Math.abs(w.posOf(p)[0] - pos[0]), Math.abs(w.posOf(p)[1] - pos[1]));
      // only the people the observation showed (not everyone the client was ever sent: they leave w.players only at death)
      const shown = this.seen?.shown ?? peopleShown(w).map((p) => p.id);
      const people = shown.map((id) => w.players.get(id)).filter((p): p is Player => !!p && p.id !== w.selfId).sort((p, q) => d(p) - d(q));
      // TRACE_FORMAT: a name given without the family name ("LENA III" for LENA III KRETZSCHMER) is that one person, also
      // when another's name begins the same way (LENA II KRETZSCHMER)
      if (this.cfg.traceFormat) {
        const key = (x: string) => x.trim().replace(/\s+/g, " ").toUpperCase();
        const pv = this.people(w)!;
        const given = people.filter((p) => {
          const parts = key(pv.knownName(p) ?? "").split(" ");
          return parts.length > 1 && parts.slice(0, -1).join(" ") === key(a.who!);
        });
        if (given.length === 1) return given[0].id;
        // "your baby", "my baby", "baby", "my daughter": her own child first; several fit: she is told which
        const vc = this.viewCtx(w);
        const kin = kinTarget(vc, a.who, people);
        if (kin.kind === "one") return kin.id;
        if (kin.kind === "several") return `"${a.who}" fits more than one person: ${kin.people.slice(0, 6).map((p) => (p.ancestors[0] === me?.id ? childRef(vc, p) : shortRef(vc, p.id))).join(", ")}; say which`;
      }
      const r = resolvePerson(this.people(w)!, a.who, people);
      if ("id" in r) return r.id;
      // someone known by name who is not in view: say that, and where they were last seen
      const away = /^nobody in view is /.test(r.error) ? knownByName(this.people(w)!, a.who, new Set(shown)) : null;
      return away ? `${away.name} is ${this.whereabouts(away.id)}` : r.error;
    }
    if (a.person) return Number(a.person);
    if (!hasXY) return `need "person":ID or "x","y" of where the person stands`;
    return personAt(this.world!, x, y, this.seen?.people) ?? `nobody at or next to (${x},${y})`;
  }

  /** "at (3, 4), 2 tiles N" for someone the observation shows, else "not in view" with where and when they left it, if they did */
  private whereabouts(id: number): string {
    const w = this.world!;
    const me = w.self;
    const p = w.players.get(id);
    const shown = this.seen?.shown ?? peopleShown(w).map((q) => q.id);
    if (p && me && shown.includes(id)) {
      const at = w.posOf(p);
      return `at (${at[0]}, ${at[1]}), ${direction(w.posOf(me), at)}`;
    }
    const last = w.lastInView.get(id);
    return last ? `not in view; last seen at (${last.x}, ${last.y}), ${turnsAgo(last.t, w.now(), this.clock)}` : "not in view";
  }

  /** PERSON_NAMES: a search for a person's name (search looks up things): who that is and where, or null */
  private searchedPerson(q: string): string | null {
    const pv = this.cfg.personNames ? this.people() : undefined;
    const w = this.world;
    if (!pv || !w) return null;
    const how = "search looks up how things are made";
    const mine = w.self?.name ?? (w.selfId != null ? w.names.get(w.selfId) : null) ?? null;
    const norm = (s: string) => s.trim().replace(/\s+/g, " ").toUpperCase();
    if (mine && (norm(q) === norm(mine) || norm(q) === norm(mine).split(" ")[0])) return `"${q}" is you; ${how}`;
    const k = knownByName(pv, q);
    return k ? `"${q}" is a person (${this.whereabouts(k.id)}); ${how}` : null;
  }

  /** the salience/notes mention of a person by this character's name rules */
  private refIn(world: World): (id: number) => string {
    // TRACE_FORMAT: as the messages name people (her own family by their own names, strangers in a few words)
    if (this.cfg.traceFormat) return (id) => shortRef(this.viewCtx(world), id);
    return (id) => this.people(world)!.ref(id);
  }

  /** life/lineage/trait fields are added by Population from the LifeStore */
  view(): Omit<AgentView, "lifeId" | "lineageId" | "traits"> {
    const w = this.world;
    const me = w?.self;
    const alive = this.status === "alive" && !!me;
    return {
      agentId: this.id,
      lifeIndex: this.lifeIndex,
      status: this.status,
      playerId: alive ? me!.id : null,
      name: alive ? me!.name : null,
      x: alive ? w!.posOf(me!)[0] : null,
      y: alive ? w!.posOf(me!)[1] : null,
      age: alive ? Math.round(w!.currentAge(me!) * 10) / 10 : null,
      female: alive ? me!.female : null,
      food: alive ? w!.food : null,
      foodCapacity: alive ? w!.foodCapacity : null,
      heat: alive ? Math.round(w!.heat * 100) / 100 : null,
      held: alive ? this.body!.heldName(true) : null,
      motherId: alive ? me!.ancestors[0] ?? null : null,
      eveId: alive ? me!.eveId : null,
      generation: alive ? me!.ancestors.length + 1 : null,
      goal: this.goal,
      lastThought: this.lastThought,
      lastAction: this.lastAction,
      lastSaid: this.lastSaid,
      // the stream's thinking mark and emotes (viewer only; agents see a thinker as "deep in thought" in PEOPLE, and
      // emotes through the game, as before)
      ...(alive && this.thinkingNow ? { thinking: true } : {}),
      ...(alive ? emoteView(w!, me!.id) : {}),
    };
  }
}

/** Graves and owned things in view: ask the server who lies there (GRAVE x y -> GO) and who owns it (OWNER x y -> OW), as the client does on hover. After map and position updates only. */
export function askGraves(world: World, msgType: string, send: (cmd: string) => void) {
  if (msgType !== "MC" && msgType !== "MX" && msgType !== "PU") return;
  for (const [x, y] of world.graveQueries()) send(`GRAVE ${x} ${y}`);
  // owned things too: who owns them (OWNER x y, answered with OW), as on hover
  for (const [x, y] of world.ownerQueries()) send(`OWNER ${x} ${y}`);
}

/** the stream's view of the latest emote on a character (AgentView.emote), when the game shows one */
export function emoteView(w: World, id: number): { emote?: { word: string; at: number } } {
  const e = w.lastEmote.get(id);
  const word = e && e.wall != null ? EMOTE_WORDS[e.emot] : null;
  return word ? { emote: { word, at: e!.wall! } } : {};
}

/** what the world looked like just before a special phrase (to tell what it changed) */
interface PhraseBefore {
  leaderBefore: number | undefined;
  exBefore: Map<number, Set<number>>;
  orderSeq: number;
  heardBefore: Set<Heard>;
}

/** first steps kept for the cycle check: enough for three rounds of a 3-step cycle */
const CYCLE_TRAIL = 9;

/**
 * What a step leaves behind, for the cycle check: what the agent holds, where it stands, and what lies on the tile the
 * step named. Two steps of a cycle that end in the same state made no net progress (a pick-up undone by a drop, a walk
 * there and back); a bush picked down, a bowl filled or a thing made changes it.
 */
export function stateSig(w: World, a: Action, at?: [number, number] | null): string {
  const me = w.self;
  if (!me) return "";
  const [x, y] = w.posOf(me);
  // the tile the step named, or the one it chose (forage without x,y goes for the nearest food: `at`)
  const t: [number, number] | null = Number.isFinite(a.x) && Number.isFinite(a.y) ? [a.x!, a.y!] : at ?? null;
  const tile = t ? `${t[0]},${t[1]}=${JSON.stringify(w.objAt(t[0], t[1]))}` : "";
  return `${JSON.stringify(me.held)}|${x},${y}|${tile}`;
}

/**
 * THINK_NUDGE_ON_REPEAT=N, short cycles: the last N+1 first steps go round a cycle of 2 or 3 different steps
 * (A B A B A B, or A B C A B C) and each step left the same state as the same step one cycle earlier, so the cycle
 * achieved nothing. N+1 (6 at the pilot's 5): three rounds of a 2-step cycle, two of a 3-step one; one step more than
 * the run of identical repeats, because one of its steps on its own may have worked. A run of one identical step is
 * the plain repeat rule's. Food that went up between the two is progress (eating), so no cycle. Returns the cycle's steps ("use (3, 4), then drop (3, 4)") and how many rounds, or null.
 */
export function cycleOf(trail: readonly { key: string; desc: string; sig: string; food?: number }[], n: number): { desc: string; n: number } | null {
  const len = n + 1;
  if (!(n > 0) || trail.length < len) return null;
  const last = trail.slice(-len);
  for (const p of [2, 3]) {
    if (len < 2 * p) continue;
    const one = last.slice(0, p);
    if (new Set(one.map((s) => s.key)).size < 2) continue;
    let ok = true;
    // the same state one cycle later, and no more food: eating is progress (food draining meanwhile is not a difference)
    for (let i = 0; i + p < len && ok; i++) ok = last[i].key === last[i + p].key && last[i].sig === last[i + p].sig && !((last[i + p].food ?? 0) > (last[i].food ?? 0));
    if (ok) {
      const steps = last.slice(-p).map((s) => s.desc);
      return { desc: steps.join(", then "), n: Math.floor(len / p) };
    }
  }
  return null;
}

export function describeAction(a: Action): string {
  const pos = Number.isFinite(a.x) ? ` (${a.x}, ${a.y})` : "";
  const who = a.who ? ` "${a.who}"` : a.person ? ` #${a.person}` : "";
  if (a.type === "wait") return `wait ${a.turns ?? 1} turn${(a.turns ?? 1) === 1 ? "" : "s"}`;
  if (a.type === "craft") return `craft ${a.item ?? "?"}`;
  if (a.type === "search") return `search "${a.what ?? ""}"`;
  if (a.type === "goal" || a.type === "remember") return `${a.type} "${a.text}"`;
  if (a.type === "forget") return `forget ${a.number}`;
  // the reply's top-level "say" carried the words (recorded on its own)
  if (a.type === "say") return a.text ? `say "${a.text}"` : "(no other action)";
  if (a.type === "emote" || a.type === "command") return `${a.type} ${a.name ?? "?"}`;
  if (a.type === "recall") return a.what ? `recall "${a.what}"` : "recall";
  const worn = a.worn !== undefined ? ` worn ${a.worn}` : "";
  const item = a.item ? ` "${a.item}"` : "";
  // TRACE_FORMAT: a thing or person named instead of a tile (the tile it resolved to is in the action event's data)
  const target = a.target ? ` "${a.target}"` : "";
  return `${a.type}${target || pos}${worn}${item}${who}`;
}
