// HTTP API contract between the agents service and the viewer.
// The viewer keeps a copy of this file at viewer/src/api-types.ts.
//
// GET  /api/state            -> StateResponse         (poll every ~2s)
// GET  /api/map              -> MapResponse           (poll every ~5s; union of everything any agent has seen)
// GET  /api/events?since=N   -> { events: RunEvent[] } (events with seq > N, max 500)
// GET  /api/stream           -> SSE, each message `data: <RunEvent JSON>`
// GET  /api/objects          -> { names: Record<number, string> }  object id -> display name (all objects)
// GET  /api/story/history?limit=N -> StoryHistoryResponse (past "story so far" versions, newest first; default 20, max 200)
// GET  /api/flowers          -> FlowersResponse       (the per-person flower catalogue: shapes and colours)
// GET  /api/inventions?limit=N&run=<runId|all> -> InventionsResponse (first time each technology item was made; newest first; default 20, max 200; default run = the current one)
// GET  /api/fieldnotes?limit=N -> FieldNotesResponse (the current run's field notes, newest first; default 50, max 500)
// GET  /api/leadership       -> LeadershipResponse    (who follows whom among the living, merged across agents' views)
//
// Research endpoints (lives, lineages, traits; persisted across restarts and runs):
// GET  /api/lives?since=<ms>&limit=<n>        -> LivesResponse    lives with updatedAt > since, oldest update first
// GET  /api/lives/<lifeId>                    -> LifeRecord       (404 { error } if unknown)
// GET  /api/lives/<lifeId>/log?before=<seq>&limit=<n> -> LifeLogResponse  newest first
// GET  /api/lineages                          -> LineagesResponse
// GET  /api/deaths?limit=<n>                  -> DeathsResponse   newest first
// Errors are { error: string } with status 400 (bad query) or 404 (unknown id).
// lifeIds contain ":"; URL-encode them in paths (encodeURIComponent). Treat them as opaque: usually
// "<runId>:<playerId>", but "<runId>.<n>:<playerId>" when the game server restarted and reused the id.
//
// Coordinates are absolute OHOL world coords. y grows northward (up).

import type { Flower, FlowerColor, FlowerShape } from "./flowers.ts";
export type { Flower, FlowerColor, FlowerShape };

export interface RunInfo {
  id: string;
  /** RUN_LABEL: a short label for this run, shown on the stream and site; "" = none. Missing from older services */
  label?: string;
  startedAt: number; // ms epoch
  model: string;
  memoryMode: "per-life" | "persistent";
  recipeHints: boolean;
  targetPopulation: number;
  /**
   * idle = waiting for POST /api/start; halted = run over (see haltReason);
   * paused = running, but LLM calls are suspended (see pauseKind, pauseReason,
   * resumesAt): by the rolling 24h spend cap, or because the LLM provider has
   * been down longer than LLM_OUTAGE_PAUSE_S. Characters stay in the world
   * (and may die) while paused.
   */
  status: "idle" | "running" | "paused" | "halted";
  /**
   * why the run is paused (status "paused"), else null:
   * - "daily-cap": rolling 24h spend cap; LLM calls resume when the window has room.
   * - "llm-outage": provider failing (401/402/403, 5xx, timeouts) for longer than
   *   LLM_OUTAGE_PAUSE_S. With the turn clock the world is frozen (no act windows,
   *   connections kept) and no one logs in; lives are flagged only by the validity
   *   rule (docs/data-format.md). Without it every agent is disconnected and lives
   *   alive during the outage get outage: true / validForStudy: false. The run
   *   resumes by itself once a probe call succeeds (resumesAt = next probe).
   * - "owner": the owner paused the run (LOG_DIR/research/pause.flag, or POST
   *   /api/pause). Same as an outage pause (world frozen or agents disconnected, logins
   *   held) until the file is removed (POST /api/resume); lives stay
   *   valid; the pause is in research/interventions.jsonl. resumesAt is null.
   * - "held": turn clock only: the world has been held for LLM_OUTAGE_PAUSE_S by a cause with no bound (a transport
   *   failure, the game server unreachable, or every life left failing for its own cause: docs/turn-clock.md
   *   "Failures"). The world is frozen; the agents without a decision are asked again and the world resumes by itself
   *   once every agent has one. resumesAt is null.
   */
  pauseKind?: "daily-cap" | "llm-outage" | "owner" | "held" | null;
  haltReason: string | null;
  /** maxCostUsd 0 = no per-run cap. In continuous mode the generation/lives/runtime limits are ignored. */
  limits: { maxGeneration: number; maxLives: number; maxRuntimeMin: number; maxCostUsd: number };
  /** CONTINUOUS=1: always-on, no generation/lives/runtime halts */
  continuous?: boolean;
  /** why the run is paused (status "paused"), else null */
  pauseReason?: string | null;
  /** ms epoch when the 24h window will have room again (daily cap) or of the next provider probe (outage), else null */
  resumesAt?: number | null;
  /** LLM spend over the last 24h, across all runs and restarts; capUsd 0 = no daily cap */
  dailySpend?: { last24hUsd: number; capUsd: number };
  /** LLM provider health (see LlmStatus). Always sent by the agents service. */
  llmStatus?: LlmStatus;
  /**
   * Game clock slowdown k (TIME_SCALE): one game year = 60 s x timeScale of
   * wall time (stock OHOL: 1). Always sent by the agents service; treat missing as 1.
   */
  timeScale?: number;
  /** the turn clock's state (TURN_CLOCK=1, docs/turn-clock.md); absent when it is off */
  turn?: TurnInfo;
  /**
   * PERSONALITIES: the prompted personality descriptors, in founding order (the run's 1st Eve gets
   * [0], the 2nd [1], ... round robin; descendants inherit). null = feature off.
   */
  personalities?: string[] | null;
}

/** Turn clock state: the world is frozen in "decide" (everyone thinks) and runs for turnGameS game seconds in "act". */
export interface TurnInfo {
  /** turns started since the agents service started this run */
  n: number;
  /** "idle" = no turns (nobody to play, run paused, no clock report yet): the game clock stays paused */
  phase: "idle" | "decide" | "act";
  /** decide phase: replies in / agents asked this turn */
  decided: number;
  total: number;
  /** game clock (s) as last reported by the server (extrapolated in an act window); null = no report yet */
  gameTime: number | null;
  /** the game time the clock may run to; null = not written yet */
  target: number | null;
  /** agents still running an earlier action list (long walk, wait) */
  busy: number;
  turnGameS: number;
  /** turns whose act window was withheld (held turns), in this process */
  held?: number;
  /** act windows opened, in this process */
  acts?: number;
  /**
   * wall ms the world spent held (no act window) in this run (continued across restarts), in all and per cause
   * (failed, adapter, timeout, away, model; a held turn with several causes counts for each). Compare arms per game time:
   * docs/turn-clock.md "Failures"
   */
  heldMs?: number;
  heldMsBy?: Record<string, number>;
  /** act windows that ran without the decision of an agent in the world, in this run (each a missed turn for its life) */
  missedTurns?: number;
  /** agents the world is going on without now (held the world past the bound): why, since when, windows missed */
  without?: { id: string; why: string; since: number; missed: number }[];
}

/**
 * Health of the LLM provider, across runs. ok = the last call succeeded (or
 * none failed yet). While !ok, agents stop thinking (their characters idle),
 * the narrator and story pause and the director falls back to its heuristic;
 * one probe call goes out at retryAt, with exponential backoff (out of
 * credits / bad key: 1 min doubling to 30 min; rate limit: Retry-After;
 * 5xx / timeouts: 2 s doubling to 5 min).
 */
export interface LlmStatus {
  ok: boolean;
  /** short, viewer-safe description of the last failure, e.g. "HTTP 402: Insufficient credits"; kept after recovery */
  lastError: string | null;
  /** ms epoch when the current state (ok or failing) began; null = no failure yet */
  since: number | null;
  consecutiveFailures: number;
  /** ms epoch of the next probe call while failing, else null */
  retryAt: number | null;
  /**
   * ms epoch of the first outage-class failure (401/402/403, 5xx, timeout,
   * network error) in the current failing streak; null while ok or when only
   * rate-limited (429) / bad requests. Past LLM_OUTAGE_PAUSE_S the run pauses.
   */
  outageSince?: number | null;
}

export interface AgentView {
  agentId: string; // stable slot id, e.g. "a03"; survives across lives
  lifeIndex: number; // how many lives this slot has had (1-based)
  status: "connecting" | "alive" | "dead" | "waiting";
  playerId: number | null;
  name: string | null; // in-game name, null until named
  x: number | null;
  y: number | null;
  age: number | null; // in-game years
  female: boolean | null;
  food: number | null;
  foodCapacity: number | null;
  heat: number | null; // 0..1, 0.5 ideal
  held: string | null; // display name of held object, or "baby: <name>"
  motherId: number | null;
  eveId: number | null;
  generation: number | null; // 1 = Eve
  goal: string | null; // agent's own current goal text
  lastThought: string | null;
  lastAction: string | null;
  lastSaid: string | null;
  /** stream only, never shown to an agent: in a thinking turn now (THINK_TURN=1); absent when not */
  thinking?: boolean;
  /** stream only: the latest emote the game showed on this character (its own emote action or one the server put on it), its word and the server's wall ms; absent when none is shown */
  emote?: { word: string; at: number } | null;
  /** current life (see LifeRecord); null between lives. Always sent by the agents service. */
  lifeId?: string | null;
  lineageId?: string | null;
  /** MOCK traits of the current life (see StateResponse.traitSource); null between lives */
  traits?: Traits | null;
  /** the current life's flower (see LifeRecord.flower); null between lives */
  flower?: Flower | null;
  /** the family's prompted personality descriptor (PERSONALITIES, see RunInfo.personalities); null when off or unknown */
  personality?: string | null;
}

export interface PlayerView {
  id: number;
  x: number;
  y: number;
  age: number;
  female: boolean | null;
  name: string | null;
  held: string | null;
  agentId: string | null; // null if not one of ours (e.g. a human)
  dying: boolean;
  /** dying of a sickness (the server's DY isSick), not bleeding from a wound */
  dyingSick?: boolean;
  /** a wound or sickness this person carries (shown on their body in the game), e.g. { kind: "wound", name: "Bite Wound" }; null if none */
  condition?: { kind: "wound" | "sickness"; name: string } | null;
  /** outside their family's homeland (their own agent got the server's homesick cue) */
  homesick?: boolean;
  moving: boolean; // walking right now
  displayId: number; // game "person" object id (encodes skin tone / gender in the real game)
  /** set when this character is one of our agents' lives (this run or an earlier one), else null */
  lifeId?: string | null;
  lineageId?: string | null;
  /** that life's flower (see LifeRecord.flower); set when lifeId is known, else null */
  flower?: Flower | null;
  /** the family's prompted personality descriptor (this run's families only); null when off or unknown */
  personality?: string | null;
}

export interface Stats {
  alive: number;
  totalBirths: number;
  totalDeaths: number;
  maxGeneration: number;
  families: number; // distinct living eve lineages
  llmCalls: number;
  llmCostUsd: number;
  /** agent model calls aborted by their hard deadline (LLM_CALL_DEADLINE_S: the reply never came), this run */
  llmDeadlineAborts?: number;
  /** model call attempts that timed out (LLM_ATTEMPT_TIMEOUT_S), retried or not, this run */
  llmAttemptTimeouts?: number;
  /** streamed calls aborted because no data came (the thinking cut's LLM_THINK_CUT_IDLE_S) */
  llmStreamStalls?: number;
  /** streamed calls whose stream ended without a finish reason */
  llmStreamEndedEarly?: number;
  /**
   * the ordinary replies' alarm (LLM_REPLY_ALARM_*): replies counted, unreadable or cut off, the recent window, failing;
   * and, watched only (agent/replyquality.ts), replies read but without a valid action: the count and share, those in the
   * window, the window's share of lost turns (unreadable + invalid), and per agent
   */
  replies?: {
    step2Calls: number; step2Failures: number; streamFailures: number; singleCalls: number; recentCalls: number; recentFailures: number;
    failing: { since: number; firstFailureAt: number; reason: string; calls: number; failures: number } | null; lastError: string | null;
    invalidActions?: number; invalidShare?: number; recentInvalid?: number; recentLostShare?: number;
    byAgent?: Record<string, { replies: number; unreadable: number; cutOff: number; invalid: number; invalidShare: number }>;
  };
  /**
   * Thinking turns (THINK_TURN=1; agent/thinkturn.ts), this process: started, how they ended (kept, interrupted,
   * deadline, unreadable, error, dropped), refused for the cap, running now, returns that waited for an unfinished
   * call and the total wait, and the thinking calls that came back / failed (not in llmCalls). Absent when off.
   */
  thinkTurns?: {
    started: number; kept: number; interrupted: number; "interrupted-kept": number; deadline: number; unreadable: number; error: number; dropped: number;
    refusedFull: number; refusedAdapter: number; running: number; returnWaits: number; returnWaitMs: number; calls: number; callFailures: number;
    /** the thinking nudge (THINK_NUDGE=1): nudges shown, thinking turns started on a nudge's decision, nudges skipped */
    nudgesShown: number; nudgesFollowed: number; nudgesSkipped: number;
  };
  /**
   * The off-site backup (BACKUP=hf; docs/backup.md): the uploader's status (backup/backup.ts BackupStatus): last success,
   * files and bytes backed up, bytes not yet backed up, consecutive failures, the last verification. null before its first
   * cycle; absent with BACKUP=off.
   */
  backup?: {
    lastSuccessAt: number | null; lastAttemptAt: number | null; lastError: string | null; consecutiveFailures: number; filesBackedUp: number;
    bytesBackedUp: number; remoteBytes: number; unbackedBytes: number; unbackedFiles: number; lastVerify: { at: number; checked: number; missing: number } | null;
    lastWorldAt: number | null; repo: string; runId: string | null;
  } | null;
  /**
   * Life summaries (year lines), counted outside the shared provider health (agent/llm.ts SummaryHealth): calls,
   * failures, failures in a row, the last error, the last success, since when they fail
   */
  /** BABY_CRY_WHEN_NURSED=0: nursed babies' hunger cries not uttered (this process) */
  cryHeld?: number;
  summaries?: { calls: number; failures: number; consecutiveFailures: number; lastError: string | null; lastOkAt: number | null; failingSince: number | null };
  /** the thinking cut's own steps (sentence/paragraph modes; null in mode hard): totals, the recent window, failing */
  thinkCut?: {
    step2Calls: number; step2Failures: number; streamFailures: number; recentCalls: number; recentFailures: number;
    failing: { since: number; reason: string } | null; lastError: string | null;
  } | null;
}

export interface StateResponse {
  run: RunInfo;
  /** dashboard controls: open = no password needed; spend across all runs in this process */
  control?: { open: boolean; totalCostUsd: number; maxTotalCostUsd: number };
  /** trait dimension names, in order (config TRAIT_DIMS) */
  traitDims?: string[];
  /** "mock" = traits are recorded but do NOT affect behaviour or prompts; "adapter" = the mixed arm's personality adapters */
  traitSource?: TraitSource;
  /** STUDY_ARM routing (agent/router.ts): the arm, lives being routed, and lives still waiting for their adapter. Absent without an arm. */
  study?: {
    arm: "mixed" | "control" | null; open: number; pending: { lifeId: string; attempts: number; lastError: string | null }[];
    /** lives whose adapter failed permanently (400 / 422 / a pole set changed in the run): never played (the turn clock waits TURN_STUCK_HOLD_S, then goes on without them), will starve; alerted at once */
    failed: { lifeId: string; error: string | null }[];
    /** genome checks (population.ts checkGenomes) */
    genomeProblems: { lifeId: string; problem: string }[];
  };
  now: number;
  agents: AgentView[];
  players: PlayerView[];
  stats: Stats;
  /** stream camera: which living agent the single-character stream page should show (see Focus). Always set by /api/state. */
  focus?: Focus;
  /** rolling "story so far" of the whole world, across runs; null until the first summary. Always set by /api/state. */
  story?: StorySoFar | null;
}

/**
 * The director's pick for the stream camera. Changes are also sent as a
 * "focus" RunEvent. agentId is null when nobody is alive. When the focused
 * character dies the focus stays on them for ~8s, then moves on. Otherwise it
 * holds for at least DIRECTOR_MIN_DWELL_MS.
 */
export interface Focus {
  agentId: string | null;
  /** which life of that slot: "<agentId>:<lifeIndex>", e.g. "a03:2" */
  lifeId?: string | null;
  since: number; // ms epoch when this focus started
  /** @deprecated always null: the director no longer gives a reason (kept so older clients still parse) */
  reason: string | null;
  /**
   * A short cutaway in progress (DIRECTOR_CUTAWAY_MS, ~10s): the camera shows
   * `target` instead, then returns to agentId (still the main subject, so
   * clients that ignore this field keep showing the subject). Absent/null otherwise.
   */
  cutaway?: Cutaway | null;
}

/** What a cutaway shows: a character, a dangerous animal (its latest known tile; animals move) or a tile. */
export type CutawayTarget =
  | { type: "person"; id: string; lifeId: string | null; playerId: number | null; name: string | null }
  | { type: "animal"; objectId: number; x: number; y: number; name: string }
  | { type: "tile"; x: number; y: number };

export interface Cutaway {
  kind: "cutaway";
  target: CutawayTarget;
  /** short caption, e.g. "Grizzly Bear near LIRA TIDEWICK" (may contain character names) */
  label: string;
  /** why: which rule picked it ("animal", "birth", "handover", "starving", "speech") */
  reason: string;
  since: number; // ms epoch
  /** ms epoch when the camera returns to the subject */
  until: number;
  /** the main subject's agentId (= Focus.agentId) */
  returnTo: string | null;
}

/** Rolling summary of the world's history (<=150 words), refreshed every few minutes. */
export interface StorySoFar {
  text: string;
  updatedAt: number; // ms epoch
}

export interface StoryVersion extends StorySoFar {
  runId: string | null; // run that was current when this version was written
}

export interface StoryHistoryResponse {
  history: StoryVersion[]; // newest first
}

/**
 * The first time any character in a world (run) made a technology item: one per item per run,
 * persisted in LOG_DIR/inventions.jsonl across restarts. "Technology" is decided from game data:
 * made by a transition (crafted or transformed, incl. the craft macro), not food, not a natural
 * object or its states, not gathered by hand, not a pickup (rule: agents/src/inventions.ts).
 */
export interface Invention {
  /** display name of the item ("Sharp Stone") */
  item: string;
  /** OHOL object id (for its sprite); absent if unknown */
  objectId?: number;
  /** the maker's life (LifeRecord.lifeId), null if unknown */
  lifeId: string | null;
  /** the maker's name at the time, null if unnamed */
  name: string | null;
  t: number; // ms epoch
  runId: string;
}

export interface InventionsResponse {
  inventions: Invention[]; // newest first
}

/**
 * A researcher-style field note on the current run (fieldnotes.ts): every FIELD_NOTES_INTERVAL_MS
 * (20 min) one entry covering the time since the previous note; a run's first note covers the run
 * from its start. Plain text: paragraphs separated by a blank line, bullet lines start with "- ".
 */
export interface FieldNote {
  t: number; // ms epoch, when it was written
  runId: string;
  windowStart: number; // ms epoch
  windowEnd: number; // ms epoch
  text: string;
  model: string;
}

export interface FieldNotesResponse {
  notes: FieldNote[]; // the current run's, newest first
}

/** One "follows" link: `follower` follows `leader` (player ids; both alive). */
export interface LeadershipEdge {
  follower: number;
  leader: number;
}

/** A living person in GET /api/leadership. */
export interface LeadershipPerson {
  id: number; // player id
  name: string | null;
  age: number; // years, 1 decimal
  female: boolean | null;
  /** first of a family: generation 1, no ancestors */
  isEve: boolean;
  /** the surname (last word of the name); null while unnamed */
  family: string | null;
  alive: boolean; // always true: living people only
  lifeId?: string | null;
  flower?: Flower | null;
  /** the family's prompted personality descriptor; absent/null when off or unknown */
  personality?: string | null;
}

/**
 * GET /api/leadership: who follows whom right now (the server's FW messages, merged across every
 * living agent's view; the most recently received report wins). Living people only; edges between
 * living people only, never a cycle. `people` lists everyone alive, leaders and followers or not.
 */
export interface LeadershipResponse {
  runId: string;
  at: number; // ms epoch
  edges: LeadershipEdge[];
  people: LeadershipPerson[];
}

/** [x, y, biome, floorId, objectId] ; objectId/floorId 0 = empty */
export type MapCellTuple = [number, number, number, number, number];

/**
 * GET /api/minimap: every cell any agent has seen in this world, coarsened to
 * one sample per `block` x `block` tiles (biome only; floor and obj are 0), so
 * the stream's inset can show the whole explored world.
 */
export interface MinimapResponse {
  block: number;
  cells: MapCellTuple[];
  /** the run these cells belong to (a page drops cells from another run, e.g. around a regen) */
  runId?: string;
}

export interface MapResponse {
  cells: MapCellTuple[];
  /** names for every object id that appears in cells */
  names: Record<number, string>;
  /** the run these cells belong to (a page drops cells from another run, e.g. around a regen) */
  runId?: string;
}

export type RunEventKind =
  | "birth" // data: { playerId, motherId, eve: boolean }
  | "death" // data: { playerId, age, reason }
  | "say" // text = what was said; data: { playerId, x, y, heardBy: string[] (agentIds of other agents whose characters heard it) }
  | "action" // text = human readable action; data: { command }
  | "thought" // text = the agent's private reasoning summary / goal
  | "craft" // text = "made X from Y + Z"; data: { actor, target, newActor, newTarget }
  | "narration" // text = omniscient narrator's summary of recent plot (every ~30s); not seen by agents
  | "focus" // stream camera moved. agentId/playerId/name = new focus (all null if no one is alive); text = "camera follows <name>" (or "no one is alive"); data: { lifeId, previous: agentId | null, cause: "initial" | "switch" | "death" | "disconnect" | "empty" | "cutaway" | "cutaway-end", cutaway?: Cutaway (cause "cutaway"; agentId stays the main subject) }
  | "system" // run start/stop, errors
  | "phrase" // a special phrase and who it applied to (agent/phrases.ts): text = '"I EXILE YOU" -> NAME' (or "nobody"); data: { phrase: { kind: "follow" | "exile" | "redeem" | "order" | "naming" | "self-naming", said, targets: { playerId, agentId, name }[], none, followers? (ORDER: the count the server reported, null if none) } }
  | "issue"; // tester mode (TESTER_GOALS): text = a problem the model reported with the game or its controls (the reply's "issue"); data: { lifeId, lineageId, turn?, x, y, held, goal }. Also in issues.jsonl

export interface RunEvent {
  seq: number;
  t: number; // ms epoch
  kind: RunEventKind;
  agentId: string | null;
  playerId: number | null;
  name: string | null;
  text: string;
  data?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Research data: lives, lineages, traits.
//
// Every life gets a trait genome (traits.ts; study design §6.4-6.5): a genotype g, a per-life noise term
// e and a trait setting p = clip(g + e), drawn at birth and logged in LifeRecord.genome. LifeRecord.traits
// is p by trait name. Whether p reaches the model is LifeRecord.traitSource:
//   "adapter"  STUDY_ARM=mixed: the agent's model calls go to a personality adapter built from p
//   "mock"     anything else (STUDY_ARM=control, or no arm): p is recorded only; prompts and the model
//              are the same for every agent
// TRAIT_MODEL=legacy restores the older mock mechanism (an Eve ~ N(0, 1) per dimension, clipped to
// +-2.5; a child = mother + N(0, TRAIT_MUTATION_SD)).
// ---------------------------------------------------------------------------

export type TraitSource = "mock" | "adapter" | "steered";
/** dimension name -> value (the trait setting p). Names come from StateResponse.traitDims. */
export type Traits = Record<string, number>;

/** One life's genome (traits.ts drawGenome). Arrays follow `traits`. */
export interface LifeGenome {
  /** TRAIT_MODEL preset the settings came from ("study" | "legacy") */
  model: string;
  traits: string[];
  /** founder = an Eve of the run; child = born to one of our lives; no-mother = born to someone we don't know */
  kind: "founder" | "child" | "no-mother";
  g: number[];
  e: number[];
  p: number[];
  /** numpy.random.default_rng(seed) gives this life's draws: d standard normals (mutation), then d (noise) */
  seed: number[];
  /** founders: position in the run's founding order, and the simplex vertex / rotation block used */
  founderIndex: number | null;
  founderVertex: number | null;
  founderBlock: number | null;
  motherLifeId: string | null;
  /** the mother's genotype used (children) */
  motherG: number[] | null;
  /** the civ mean used (children): mean g of the run's living adults at the birth, who they were, and where ages came from */
  civ: { n: number; mean: number[]; lifeIds: string[]; source: "game" | "records" } | null;
  /** the settings of the draw */
  params: { founders: string; founderSd: number; wMother: number; wCiv: number; mutationSd: number; noiseSd: number; clip: number; clipGenotype: boolean; adultAge: number; runSeed: number };
  /** ms epoch */
  drawnAt: number;
  /** kind "no-mother" only: why ("mother-unknown": no record of her; "mother-without-genotype": her record has none). Announced as a system event */
  fallback?: "mother-unknown" | "mother-without-genotype" | null;
}

/** A life's personality adapter (STUDY_ARM; agent/router.ts). */
export interface LifeAdapter {
  arm: "mixed" | "control";
  /** pole coefficients sent to the mixer, exactly ({} = base model: control arm or an all-zero genome) */
  coefficients: Record<string, number>;
  /** the mixer's pole set ("cleaned" | "raw") */
  set: string;
  /** serving pod the life is pinned to (LLM_PODS name), null = the single LLM_BASE_URL */
  pod: string | null;
  /** model name every call of this life uses; null while not registered */
  model: string | null;
  /** base = no adapter (control, all-zero); pending = waiting for the mixer (retrying); ready = registered; failed = refused permanently (400 / 422: no retry, the life is held); released = deregistered */
  status: "base" | "pending" | "ready" | "failed" | "released";
  registeredAt: number | null;
  releasedAt: number | null;
  /** registration attempts so far, and the last error */
  attempts: number;
  lastError: string | null;
  /** model calls held back because the adapter was not ready */
  heldTurns: number;
  /** control arm with CONTROL_ADAPTER: the fixed adapter `model` names (served name, manifest key, source B sha256, baked scale) */
  controlAdapter?: { name: string; source: string; bSha256: string; scale: number };
  /**
   * which route the life's calls took: "mixer" (its own adapter, registered with its pod's mixer), "base-zero-genome" (an
   * exactly all-zero genome: the base model, the mixer not asked), "control" (the control arm). Absent in older records
   */
  routeKind?: "mixer" | "base-zero-genome" | "control";
  /** mixed arm: the weights the mixer applies to each pole's B (from its reply; {} for a zero genome) */
  weights?: Record<string, number>;
  /** mixed arm: the scaling spec that produced `weights` and what it did (null: no spec, or a zero genome) */
  scaling?: { version: string; sha256: string; capBound: boolean; scale: number; floorFallback?: boolean; floorScale?: number; totalCost: number; totalCostApplied: number; clipped: string[] } | null;
  /** mixed arm: the pole set, the A0 sha256 and the B sha256 of each pole used, as the mixer reported them */
  identity?: { set: string; a0Sha256: string | null; bSha256: Record<string, string> };
  /** registrations made again after the pod lost one (a 404 on a call, or missing after a pause) */
  reregistrations?: number;
}

/**
 * Per-life behaviour tally, counted from the life's events, for "roles by
 * trait" analysis. Groups:
 * - exploring:   moves, tilesWalked, maxDistFromBirth
 * - foraging:    forage, reflexForage, eat, pickUp
 * - crafting:    craft, drop, wear
 * - caregiving:  babyPickups, feeds
 * - socialising: says, saysHeard
 * - overall:     thoughts (about one per LLM decision), actions, failedActions
 */
/** What failures did to one life (LifeRecord.interruptions). */
export interface LifeInterruptions {
  /** pauses and held stretches (>= HOLD_RECORD_MS) lived through with the world frozen, and their total wall time */
  pauses: number;
  pausedMs: number;
  /** its connection dropped while alive (a dropped socket, a game-server restart; an agents-service restart counts as one) */
  disconnects: number;
  /** ... and the same body came back */
  restored: number;
  /** turns that ran (game time passed) without its decision, for a failure */
  missedTurns: number;
  /**
   * the server's game time (s, continuous across restarts of either process) and the wall time of its last missed turn
   * (records before 2026-12-06 have lastMissedAct, an act count that restarted at 0 with each agents process: ignored)
   */
  lastMissedGameS?: number;
  lastMissedAct?: number;
  lastMissedAt?: number;
  /** action-list steps dropped by a failure (told to the agent) */
  stepsCut: number;
  /** wall ms its own failures (a refused request, its adapter: life causes) held the world, over its life (the hold budget) */
  heldWorldMs?: number;
  /** why it is flagged outage / validForStudy false under the rule ([] = not flagged by it) */
  reasons: string[];
}

export interface LifeActivity {
  /** thought events, about one per LLM decision */
  thoughts: number;
  /** action events (waits excluded; reflex forages included) */
  actions: number;
  /** actions whose result was a failure or "nothing happened" */
  failedActions: number;
  /** "go" actions */
  moves: number;
  /** tiles moved, summed over actions (Chebyshev distance from position before to position after each action) */
  tilesWalked: number;
  /** furthest position reached from the birth tile (Chebyshev), sampled after each action */
  maxDistFromBirth: number;
  /** forage actions, chosen or reflex */
  forage: number;
  /** forage actions forced by the starvation reflex (not an LLM decision) */
  reflexForage: number;
  /** successful eats (via eat or forage) */
  eat: number;
  /** picked an object up into empty hands (use / pick_up) */
  pickUp: number;
  /** put a held object down */
  drop: number;
  /**
   * Used a held object on a tile or on itself and something changed (tool use,
   * combining items, fuelling a fire...), plus explicit "craft" events.
   * Heuristic; excludes picking up, eating, wearing and putting down.
   */
  craft: number;
  /** put on clothing */
  wear: number;
  /** picked up a baby (nursing = carrying) */
  babyPickups: number;
  /** fed / used a held item on another person, successfully */
  feeds: number;
  /** lines spoken */
  says: number;
  /** lines spoken that at least one other agent heard */
  saysHeard: number;
}

/**
 * One character's life, birth to death. Our agents' lives only (other players
 * aren't recorded). lifeId = `${runId}:${playerId}`. Every rebirth of an agent
 * slot is a new life with its own traits.
 */
export interface LifeRecord {
  lifeId: string;
  runId: string;
  /** agent slot that played this life, e.g. "a03" */
  agentId: string;
  /** that slot's life count within the run (1-based) */
  lifeIndex: number | null;
  /** decisions this life made on the context guard's shorter observation (its prompt was over the model's context); absent = none */
  contextTrimmed?: number;
  /** in-game player id (unique per game server process, not globally) */
  playerId: number;
  /** in-game name, updated when named; null if never named */
  name: string | null;
  female: boolean | null;
  /** game "person" object id */
  displayId: number | null;
  /** = the founder's lifeId (see LineageRecord) */
  lineageId: string;
  /** mother's lifeId if she was one of our agents' lives, else null */
  motherLifeId: string | null;
  /** mother's in-game player id (null for an Eve) */
  motherPlayerId: number | null;
  /** in-game generation (1 = Eve), as counted by the game */
  generation: number;
  /** the trait setting p by trait name (genome.p); null until the genome is drawn */
  traits: Traits | null;
  /** true = inherited from motherLifeId with mutation; false = a founder, or a child whose mother is not one of our lives */
  inherited: boolean;
  traitSource: TraitSource;
  /** the life's genome: how it was drawn, enough to recompute it (docs/data-format.md "Genomes"); null until drawn */
  genome?: LifeGenome | null;
  /** the personality adapter of this life (STUDY_ARM set); null/absent without an arm */
  adapter?: LifeAdapter | null;
  /**
   * THINK_NUDGE=1 (agent/thinknudge.ts): this life's nudge group ("nudged" | "control", by a hash of the run id and the
   * life's id at the share THINK_NUDGE_SHARE), its phase offset in rounds and the period; absent when the nudge is off
   */
  thinkNudge?: { group: "nudged" | "control"; offset: number; every: number; share: number };
  /** ms epoch */
  bornAt: number;
  /**
   * game clock slowdown k in force when this life was born (RunInfo.timeScale):
   * one game year of this life = 60 s x timeScale of wall time. Lives from
   * different runs can differ. Always sent by the agents service; older records = 1.
   */
  timeScale?: number;
  /** in-game age at birth (0 for babies, ~14 for Eves); null if unknown */
  ageAtBirth: number | null;
  /**
   * TURN_CLOCK=1: the server's game time (s) at which this body was age 0 (its game time at the birth record minus its
   * age): continuous across restarts of either process, so a recycled player id is told apart from the same body
   * (lives.ts sameBirth). Absent without the turn clock and in older records.
   */
  bornGame?: number;
  birthX: number | null;
  birthY: number | null;
  /** observed death; null while alive or lost */
  diedAt: number | null;
  ageAtDeath: number | null;
  /** server's death reason without "reason_", e.g. "hunger", "age", "killed_<objectId>" */
  deathReason: string | null;
  /**
   * We stopped controlling the character without seeing it die (run stopped,
   * service restarted, slot moved on). It may live on in the world, and can
   * still become a mother, until presumedEndAt.
   */
  lostAt: number | null;
  /** latest time a lost character can still be alive (birth + rest of a 60-year lifespan, in this life's timeScale); null if not lost */
  presumedEndAt: number | null;
  /** alive = being played; dead = observed death; lost = see lostAt */
  status: "alive" | "dead" | "lost";
  childLifeIds: string[];
  activity: LifeActivity;
  /**
   * true = a failure changed something for this life (turn clock: interruptions.reasons, docs/data-format.md
   * "Validity"; without it: alive while an LLM outage paused the run), so it isn't comparable. Always sent by the
   * agents service (false if not).
   */
  outage?: boolean;
  /**
   * false = exclude from study analyses (currently: outage). Always sent by the
   * agents service; older records without it are valid.
   */
  validForStudy?: boolean;
  /**
   * Failures this life lived through (docs/data-format.md "interruptions" and the validity rule). Absent = none
   * recorded (or a record from before 2026-12-06).
   */
  interruptions?: LifeInterruptions;
  /**
   * The flower this character wears in its hair (a declared intervention, to tell family members
   * apart). Always sent by the agents service: assigned at birth, unique among the living members
   * of the lineage, stable for life. null/absent only in old fixtures.
   */
  flower?: Flower | null;
  /** ms epoch of the last change to this record (cursor for ?since=) */
  updatedAt: number;
}

/**
 * A family tree of our agents' lives, identified by its founder: an Eve, or
 * (founderIsEve false) the first of our lives born to a mother who wasn't one
 * of our agents.
 */
export interface LineageRecord {
  lineageId: string;
  eveLifeId: string;
  eveName: string | null;
  founderIsEve: boolean;
  foundedAt: number;
  /**
   * when the last member died (or, if lost, was presumed dead); null while any
   * member may still be alive anywhere, including lost characters before presumedEndAt
   */
  extinctAt: number | null;
  /** members that may still be alive (status alive, or lost and before presumedEndAt) */
  living: number;
  livingLifeIds: string[];
  totalLives: number;
  maxGeneration: number;
  /** mean of each trait over all lives in the lineage (MOCK while traitSource is "mock") */
  meanTraits: Traits;
  /** the family's prompted personality descriptor (current run's families, PERSONALITIES on); absent/null otherwise */
  personality?: string | null;
}

export interface LivesResponse {
  now: number;
  traitDims: string[];
  traitSource: TraitSource;
  /** sorted by updatedAt ascending */
  lives: LifeRecord[];
  /**
   * true if more records match: request again with since = the last record's
   * updatedAt. For polling, pass since = the largest updatedAt seen and dedupe by lifeId.
   */
  more: boolean;
}

export interface LineagesResponse {
  now: number;
  traitDims: string[];
  traitSource: TraitSource;
  /** newest founded first */
  lineages: LineageRecord[];
}

export interface LifeLogResponse {
  lifeId: string;
  /** this life's birth/death/thought/say/action/craft events, newest first (seq is per run) */
  events: RunEvent[];
  /** pass as ?before= to get the next (older) page; null when there are no more */
  nextBefore: number | null;
}

export interface DeathRecord {
  lifeId: string;
  lineageId: string;
  agentId: string;
  name: string | null;
  female: boolean | null;
  generation: number;
  bornAt: number;
  diedAt: number;
  /** as LifeRecord.timeScale. Always sent by the agents service; missing = 1. */
  timeScale?: number;
  ageAtDeath: number | null;
  deathReason: string | null;
  traits: Traits | null;
  inherited: boolean;
  /** as LifeRecord.validForStudy (false = alive during an LLM outage). Always sent by the agents service. */
  validForStudy?: boolean;
}

/** GET /api/flowers: the catalogue LifeRecord.flower draws from (Flower.shape / Flower.color are ids here). */
export interface FlowersResponse {
  shapes: FlowerShape[];
  colors: FlowerColor[];
}

export interface DeathsResponse {
  now: number;
  traitSource: TraitSource;
  /** observed deaths only, newest first */
  deaths: DeathRecord[];
}

// ------------------------------------------------------------------ GET /api/agent-spec

/**
 * GET /api/agent-spec: what an agent is told and can do, rendered from the
 * agents service's own code and config (agents/src/agentspec.ts), plus one
 * real recent turn. Cached for about 60 s.
 */
export interface AgentSpecResponse {
  now: number;
  /** the current run (the example turn comes from its logs) */
  runId: string | null;
  /** the system prompt, exactly as sent on every decision (systemPromptFor(config)) */
  systemPrompt: string;
  /** appended after the observation in the one user message of every call */
  userSuffix: string;
  /** fields of the reply JSON object */
  replyFields: { name: string; meaning: string }[];
  /** the headings of the note-taker's yearly notes (YOUR NOTES), in order */
  noteHeadings: string[];
  /** every action, parsed from the prompt's own action list */
  actions: AgentSpecAction[];
  /** the action types the reply parser accepts (reply.ts) */
  validActionTypes: string[];
  settings: AgentSpecSettings;
  /** observation and hearing limits, in tiles / seconds / lines */
  limits: AgentSpecLimits;
  /** letters a person can say at an age (the client's getSayLimit) */
  sayLimits: { age: number; letters: number }[];
  /** declared interventions on top of the original game (README "Interventions") */
  interventions: AgentSpecIntervention[];
  /** the most recent completed decision by an adult in this run; null if none yet */
  example: AgentSpecExample | null;
}

export interface AgentSpecAction {
  /** "use", "go", ... */
  type: string;
  /** the template the model reads, e.g. {"type":"use","x":X,"y":Y} */
  template: string;
  /** argument names in the template ("x", "y", "person", ...) */
  fields: string[];
  /** the prompt's one-line meaning */
  meaning: string;
  /** how the harness carries it out, beyond the prompt's line (e.g. what search returns) */
  note?: string;
  /** a temporary intervention (the craft macro) */
  temporary?: boolean;
}

/** A game-server setting: OHOL_SETTING_<name> if set, else server/settings/<name>.ini as shipped. */
export interface ServerSetting {
  value: string | null;
  source: "env" | "settings file" | "unknown";
}

export interface AgentSpecSettings {
  /** the agents' model (every agent uses it) */
  model: string;
  /** the agents' model runs on our own server (not via OpenRouter) */
  selfHosted: boolean;
  /** models for the narrator / director / story / field notes (they never talk to agents); director null = heuristic, fieldNotes null = off */
  overheadModels: { narrator: string; director: string | null; story: string; fieldNotes: string | null };
  /** the stream director's shortest shot and its cutaway length (ms); null = off */
  directorMinDwellMs: number | null;
  directorCutawayMs: number | null;
  /** a field-notes write-up every this many ms; null = off */
  fieldNotesIntervalMs: number | null;
  /** the turn clock (TURN_CLOCK=1): the world is paused while agents think, then runs gameSecondsPerTurn per turn */
  turnClock: boolean;
  /** turn clock: replies later than this (ms) are dropped and the agent sits the turn out */
  turnDecideTimeoutMs: number;
  /** turn clock: a baby under 3 with nothing happening decides at most every this many turns */
  babyIdleTurns: number;
  /** one turn: ms from one decision's start to the next (turn clock: ms of the game-paced clock, not real time) */
  decisionCycleMs: number;
  /** without the turn clock: minimum ms between decisions under age 2 */
  babyDecisionIntervalMs: number;
  /** without the turn clock: a baby with nothing happening is asked at most this often (ms) */
  babyIdleMaxMs: number;
  /** game clock slowdown k (1 = stock) */
  timeScale: number;
  /** game seconds that pass in one turn */
  gameSecondsPerTurn: number;
  /** turns per year of life (a year is 60 game seconds) */
  turnsPerYear: number;
  reasoningCap: boolean;
  reasoningMaxTokens: number;
  /** LLM_ORDINARY_THINKING: "off" = ordinary turns answer directly, without reasoning (absent = "on") */
  ordinaryThinking?: "on" | "off";
  /** thinking turns (THINK_TURN=1): turns an agent stands still while thinking at length, and the reasoning budget; null = off */
  thinkTurns?: number | null;
  thinkTokens?: number | null;
  decisionMaxTokens: number;
  /** the full token budget (uncapped calls and retries) */
  maxTokens: number;
  reasoningEffort: string | null;
  actionListMax: number;
  /** PROMPT_BASELINE: "new" = a first-time player's facts, no recipes or strategy; "playbook" = game facts and a ranked playbook */
  promptBaseline: "new" | "playbook";
  craftMacro: boolean;
  recipeHints: boolean;
  memoryMode: "per-life" | "persistent";
  /** the old note-taker's yearly notes (off by default; MEMORY_SUMMARY=1), every memorySummaryTurns turns */
  memorySummary: boolean;
  memorySummaryTurns: number;
  /** year lines (MEMORY_SUMMARY=years): one line per completed year, the last memoryYearLines shown as YOUR PAST YEARS */
  memoryYears: boolean;
  memoryYearLines: number;
  traitSource: TraitSource;
  foodBonus: ServerSetting;
  foodBonusSecondsPerPip: ServerSetting;
  freeNames: ServerSetting;
  assignedFounderSurnames: ServerSetting;
  followLanguageFraction: ServerSetting;
  playerSaves: ServerSetting;
  /** early birth cap: at most earlyMaxBabies per woman in generations 1..earlyMaxGenerations (0 = off) */
  earlyMaxBabies: ServerSetting;
  earlyMaxGenerations: ServerSetting;
  /** 1 = a mother on her birth cooldown never gets a baby (stock bypasses it when every mother is on one) */
  noCooldownBypass: ServerSetting;
  /** family languages apply from this many players */
  languagesMinPlayers: ServerSetting;
  /** game seconds of living together to learn most of another family's language (0 = off, stock) */
  langLearnSeconds: ServerSetting;
}

export interface AgentSpecLimits {
  viewRadius: number;
  peopleRadius: number;
  resourceRadius: number;
  maxThingKinds: number;
  maxHints: number;
  maxPeople: number;
  historyShown: number;
  /** heard lines stay this long (wall s; with the turn clock see heardTurns) */
  heardWindowS: number;
  /** turns a heard line stays in HEARD */
  heardTurns: number;
  heardMax: number;
  /** WHAT YOU SAW NEARBY: events from the last seenTurns turns, at most seenMax lines, seenPerPersonPerTurn about one person a turn */
  seenTurns: number;
  seenMax: number;
  seenPerPersonPerTurn: number;
  /** the old note-taker's yearly notes (off by default): at most this many lines of this many chars */
  memoryLines: number;
  memoryLineChars: number;
  /** entries the agent can keep in THINGS YOU CHOSE TO REMEMBER, and one entry's max length */
  keptMax: number;
  rememberChars: number;
  /** steps shown in the SEARCH section */
  searchSteps: number;
  /** use / drop / swap / take_out refuse a tile farther than this */
  maxActDist: number;
  /** speech this close (tiles) wakes an agent before its turn */
  wakeSpeechRadius: number;
  /** the server delivers speech this far (tiles) */
  hearingRadius: number;
  /** the starvation reflex fires at this food or less */
  reflexFood: number;
}

/** "less-than-human": a deliberate restriction, something a human player gets that agents do not */
export type InterventionCategory = "human-ui" | "wiki" | "beyond-human" | "less-than-human" | "game-setting";

export interface AgentSpecIntervention {
  id: string;
  name: string;
  category: InterventionCategory;
  /** null = unknown (a game-server setting the agents service can't see) */
  on: boolean | null;
  detail: string;
}

/** One real decision, cleaned (no control characters) and size-capped. Render as text only. */
export interface AgentSpecExample {
  /** when the reply arrived */
  t: number;
  agentId: string;
  playerId: number | null;
  lifeIndex: number | null;
  model: string | null;
  age: number;
  /** the observation, as the model read it (multi-line) */
  observation: string;
  /** the model's reasoning text, when the provider returned it */
  reasoning: string | null;
  /** the reply as written */
  replyText: string;
  /** the reply as the harness read it: known fields only */
  reply: { thought?: string; goal?: string; say?: string; remember?: string; forget?: string; action?: Record<string, unknown>; actions?: Record<string, unknown>[] };
  /** each step's result, as the agent is told next turn */
  results: { action: string; result: string }[];
  /** what was actually said (cut to the age limit by the server) */
  said: string | null;
}
