// Runtime config from env vars. See /.env.example.

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { genomeParamsFromEnv } from "./traits.ts";
import { parseControlAdapter, parsePods, parseStudyArm } from "./agent/pods.ts";
import { parseMixedIdentity } from "./agent/mixed-identity.ts";
import { parseTesterGoals } from "./agent/tester.ts";
import { thinkCutProblems } from "./agent/thinkcut.ts";
import { ordinaryThinkingProblems, thinkTurnProblems } from "./agent/thinkturn.ts";
import { THINK_NUDGE_TEXT, thinkNudgeProblems } from "./agent/thinknudge.ts";
import { backupSettings } from "./backup/settings.ts";
import { loopSwitchProblems } from "./agent/layout.ts";

// load repo-root .env for local dev (Railway injects env directly)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// OHOL_NO_DOTENV=1: env only (tools/study-config.ts reads settings files and must not pick up a local .env)
for (const f of process.env.OHOL_NO_DOTENV === "1" ? [] : [path.join(root, ".env"), path.join(root, "agents/.env")]) {
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const env = process.env;
const num = (k: string, d: number) => (env[k] ? Number(env[k]) : d);
/** Lockstep admission uses server game milliseconds. Free-running timings keep their wall-clock settings. */
const gameAdmissions = {
  joinStaggerMs: num("JOIN_STAGGER_GAME_S", 90) * 1000,
  respawnDelayMinMs: num("RESPAWN_DELAY_MIN_GAME_S", 30) * 1000,
  respawnDelayMaxMs: num("RESPAWN_DELAY_MAX_GAME_S", 90) * 1000,
  familyRoomMaxHoldMs: num("FAMILY_ROOM_MAX_HOLD_GAME_S", 600) * 1000,
  eveMinGapMs: num("EVE_MIN_GAP_GAME_S", 300) * 1000,
};
if (env.TURN_CLOCK === "1" && (Object.values(gameAdmissions).some(n => !Number.isFinite(n) || n < 0) || gameAdmissions.respawnDelayMaxMs < gameAdmissions.respawnDelayMinMs)) {
  throw new Error("Lockstep admission durations must be finite, nonnegative game seconds and the minimum respawn delay must not exceed its maximum.");
}
/** CONTINUOUS=1: always-on; generation/lives/runtime limits are ignored */
const continuous = env.CONTINUOUS === "1";
const decisionCycleMs = num("DECISION_CYCLE_MS", num("DECISION_INTERVAL_MS", 8000));
const llmBaseUrl = env.LLM_BASE_URL ?? "https://openrouter.ai/api/v1";
const llmModel = env.LLM_MODEL ?? "google/gemini-3.8-flash";
/**
 * Default model for the narrator, director and story (overhead, not agents).
 * On OpenRouter a cheap fast model (verified in /api/v1/models on 2026-11-16);
 * on any other endpoint the agents' model, since ids differ per provider.
 */
const OPENROUTER = "https://openrouter.ai/api/v1";
const isOpenRouter = (u: string) => /openrouter\.ai/.test(u);
/** a secret from VAR, or from the file named by VAR_FILE (e.g. ~/.config/ohol/serving_api_key); never logged */
const secret = (k: string): string | undefined => {
  if (env[k]) return env[k];
  const f = env[`${k}_FILE`]?.replace(/^~(?=\/)/, env.HOME ?? "~");
  return f && existsSync(f) ? readFileSync(f, "utf8").trim() : undefined;
};
// OPENROUTER_API_KEY_FILE works too (the study's overhead key); the value is put back in env for the readers below
if (!env.OPENROUTER_API_KEY) {
  const k = secret("OPENROUTER_API_KEY");
  if (k) env.OPENROUTER_API_KEY = k;
}
const llmApiKey = secret("LLM_API_KEY") ?? env.OPENROUTER_API_KEY ?? "";
/**
 * Endpoint for the overhead calls (narrator, story, director; Jev always uses
 * OpenRouter). Default: OpenRouter when the agents use another endpoint (e.g.
 * a self-hosted vLLM) and OPENROUTER_API_KEY is set, else the agents' endpoint.
 */
const overheadBaseUrl = env.OVERHEAD_BASE_URL || (!isOpenRouter(llmBaseUrl) && env.OPENROUTER_API_KEY ? OPENROUTER : llmBaseUrl);
const overheadApiKey = env.OVERHEAD_API_KEY || (isOpenRouter(overheadBaseUrl) ? env.OPENROUTER_API_KEY || llmApiKey : llmApiKey);
const overheadModel = env.OVERHEAD_MODEL || (isOpenRouter(overheadBaseUrl) ? "google/gemini-3.1-flash-lite" : llmModel);
if (env.TRAIT_SOURCE) console.warn(`TRAIT_SOURCE=${env.TRAIT_SOURCE} is no longer read; STUDY_ARM decides whether traits reach the model`);
/** trait genomes (traits.ts): TRAIT_MODEL preset + TRAIT_* overrides */
const genome = genomeParamsFromEnv(env);
/** STUDY_ARM: "mixed" (personality adapters), "control" (base model), unset = no study arm (traits recorded only) */
const studyArm = parseStudyArm(env.STUDY_ARM);
// the mixer takes coefficients in [0, 1]: a mixed arm with a wider clip would send values it refuses
if (studyArm === "mixed" && genome.clip > 1) throw new Error(`STUDY_ARM=mixed needs TRAIT_CLIP <= 1 (adapter coefficients are in [0, 1]); got ${genome.clip}`);

/**
 * Model call deadlines, one rule: LLM_CALL_DEADLINE_S is the hard deadline of an agent's model call, retries
 * included (an abort signal on the request, so a reply lost in a proxy can't hang a turn); with the turn clock
 * it may not exceed TURN_DECIDE_TIMEOUT_S (default: equal to it; 120 s without the turn clock). Each attempt
 * is aborted after LLM_ATTEMPT_TIMEOUT_S (default min(45, deadline)); a timed-out attempt is re-sent at most
 * LLM_TIMEOUT_RETRIES times (default: as many as fit in the deadline, at most 2), and LLM_ATTEMPT_TIMEOUT_S x (1 + LLM_TIMEOUT_RETRIES) must fit in the
 * deadline. A violation stops the start with STUDY_ARM set, else it is a warning.
 */
export function llmCallLimitsFrom(e: Record<string, string | undefined>) {
  const n = (k: string) => (e[k] != null && e[k] !== "" && Number.isFinite(Number(e[k])) ? Number(e[k]) : null);
  const turnClock = e.TURN_CLOCK === "1";
  const decideS = Math.max(1, n("TURN_DECIDE_TIMEOUT_S") ?? 20);
  const deadlineS = n("LLM_CALL_DEADLINE_S") ?? (turnClock ? decideS : 120);
  const attemptS = n("LLM_ATTEMPT_TIMEOUT_S") ?? Math.min(45, deadlineS);
  // default: as many re-sends after a timeout as fit in the deadline, at most 2
  const retries = Math.max(0, Math.floor(n("LLM_TIMEOUT_RETRIES") ?? Math.min(2, Math.floor(deadlineS / attemptS) - 1)));
  const problems: string[] = [];
  if (turnClock && deadlineS > decideS) problems.push(`LLM_CALL_DEADLINE_S (${deadlineS}) exceeds TURN_DECIDE_TIMEOUT_S (${decideS})`);
  if (attemptS * (1 + retries) > deadlineS) problems.push(`LLM_ATTEMPT_TIMEOUT_S (${attemptS}) x (1 + LLM_TIMEOUT_RETRIES ${retries}) exceeds LLM_CALL_DEADLINE_S (${deadlineS})`);
  return { llmCallDeadlineMs: deadlineS * 1000, llmAttemptTimeoutMs: attemptS * 1000, llmTimeoutRetries: retries, llmCallLimitProblems: problems };
}
const llmCallLimits = llmCallLimitsFrom(env);
if (llmCallLimits.llmCallLimitProblems.length) {
  const msg = `model call limits don't fit together: ${llmCallLimits.llmCallLimitProblems.join("; ")}`;
  if (env.STUDY_ARM) throw new Error(msg);
  console.warn(msg);
}

/** CONTROL_TOKEN or the file CONTROL_TOKEN_FILE names; a named file that can't be read is said loudly (the endpoints then refuse) */
function controlToken(): string {
  const t = secret("CONTROL_TOKEN") ?? "";
  if (!t && env.CONTROL_TOKEN_FILE) console.warn(`CONTROL_TOKEN_FILE=${env.CONTROL_TOKEN_FILE} is missing or empty: /api/start, /api/halt, /api/pause and /api/resume refuse everyone`);
  return t;
}

/** LLM_THINK_CUT as given (unset = hard); an unknown value stops the start (checked with the rest below) */
const thinkCutMode = (env.LLM_THINK_CUT === "sentence" || env.LLM_THINK_CUT === "paragraph" ? env.LLM_THINK_CUT : "hard") as "hard" | "sentence" | "paragraph";

const int = (k: string, d: number) => {
  const v = env[k] ? Math.floor(Number(env[k])) : d;
  return Number.isFinite(v) && v >= 0 ? v : d;
};

/**
 * OBS_LEGACY=1: the observation (and system prompt) exactly as before the human-parity work
 * (branch integrate at 39c621d): things within 12, people within 16, 20 kinds, 10 people, and
 * none of the lines added since (yum, wearing, ground and floors, writing marks, grave labels
 * from GO, emotes and wiggles, reading shown as reading, cue and pointer notices, the writing
 * note on "say", the new prompt line and actions). For reproducing earlier baselines.
 * agents/src/agent/legacy.test.ts checks it against observations rendered by that commit.
 */
export const OBS_LEGACY = env.OBS_LEGACY === "1";

/**
 * What an agent sees, in tiles (Chebyshev distance from its own tile). Things
 * within VIEW_RADIUS (default 8: a 17x17 square) are listed under THINGS (also
 * what it sees others do); people within PEOPLE_RADIUS (default 12) under
 * PEOPLE (also comings and goings, births, deaths). The human screen is about
 * 10x5.6 tiles. Water, fire and food summaries use their own radius
 * (observe.ts RESOURCE_RADIUS, 20).
 */
export const VIEW_RADIUS = OBS_LEGACY ? 12 : int("VIEW_RADIUS", 8);
export const PEOPLE_RADIUS = OBS_LEGACY ? 16 : int("PEOPLE_RADIUS", 12);
/** listing caps, for prompt size only: past them a "...and N more" line (OBS_MAX_KINDS, OBS_MAX_PEOPLE) */
export const MAX_KINDS = OBS_LEGACY ? 20 : int("OBS_MAX_KINDS", 60);
export const MAX_PEOPLE = OBS_LEGACY ? 10 : int("OBS_MAX_PEOPLE", 30);
/** the DANGER line's radius (DANGER_RADIUS; default VIEW_RADIUS) */
export const DANGER_RADIUS = OBS_LEGACY ? 12 : int("DANGER_RADIUS", VIEW_RADIUS);
/**
 * Game seconds from a wound to death unless healed: the server's deathStaggerTime (OHOL_SETTING_deathStaggerTime, else
 * server/settings/deathStaggerTime.ini of this repo, else the stock settings file's 60; the code default is 20 but the
 * stock .ini sets 60). Another wound while dying halves the time left (server.cpp); the agent can't tell when that
 * happened, so the observation only says it.
 */
export const DEATH_STAGGER_S = (() => {
  const fromEnv = Number(env.OHOL_SETTING_deathStaggerTime);
  if (fromEnv > 0) return fromEnv;
  try {
    const f = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server/settings/deathStaggerTime.ini");
    const v = existsSync(f) ? Number(readFileSync(f, "utf8").trim()) : NaN;
    if (v > 0) return v;
  } catch {
    // unreadable: the stock value
  }
  return 60;
})();
/** Mirror the local server's switch, including an explicit environment override. */
function serverSettingText(setting: string): string {
  const e = env[`OHOL_SETTING_${setting}`];
  if (e != null && e !== "") return e.trim();
  try {
    const f = path.resolve(path.dirname(fileURLToPath(import.meta.url)), `../../server/settings/${setting}.ini`);
    return existsSync(f) ? readFileSync(f, "utf8").trim() : "0";
  } catch {
    return "0";
  }
}
function serverSwitch(setting: string): boolean {
  return serverSettingText(setting) === "1";
}
/** The game server keeps living players across restarts. */
export const PLAYER_SAVES_ON = serverSwitch("mtsPlayerSaves");
/** the radius of things the recipe hints (YOU COULD) look at (HINT_RADIUS; default VIEW_RADIUS) */
export const HINT_RADIUS = OBS_LEGACY ? 12 : int("HINT_RADIUS", VIEW_RADIUS);
/**
 * GRAVE_NAMES: "shown" (default, as the client's hover label): every grave shows the dead
 * person's name, kin or stranger, fresh or old. "as-heard": graves follow the living-people
 * name rules (people.ts): a stranger's grave is described, not named.
 */
export const GRAVE_NAMES: "shown" | "as-heard" = env.GRAVE_NAMES === "as-heard" ? "as-heard" : "shown";

export const config = {
  oholHost: env.OHOL_HOST ?? "127.0.0.1",
  oholPort: num("OHOL_PORT", 8005),
  agentCount: num("AGENT_COUNT", 4),
  /** stable prefix for login emails; same prefix = same bodies after a restart */
  runId: env.RUN_ID ?? "pilot1",
  memoryMode: (env.MEMORY_MODE === "persistent" ? "persistent" : "per-life") as "per-life" | "persistent",
  /**
   * 1 = the note-taker: a yearly summary of this life ("YOUR NOTES") rewritten in the background
   * every MEMORY_SUMMARY_TURNS turns by the agents' model (agent/memory.ts). Off by default (0):
   * agents keep their own memory instead (the reply's "remember", agent/kept.ts)
   */
  memorySummary: env.MEMORY_SUMMARY === "1",
  /**
   * MEMORY_SUMMARY=years: year lines instead of the notes. Each completed year (MEMORY_SUMMARY_TURNS
   * turns) becomes one line of facts from that year's transcript alone, written in the background by
   * the agents' model; YOUR PAST YEARS shows the last MEMORY_YEAR_LINES (default 2) of this life
   */
  // MEMORY_SUMMARY=years, or (no env change needed for a hot update) the file LOG_DIR/research/memory-years exists at start
  memoryYears: env.MEMORY_SUMMARY === "years" || existsSync(path.join(env.LOG_DIR ?? path.join(root, "agents/logs"), "research", "memory-years")),
  /** 0 = write annual memory lines without reasoning. Unset or 1 uses the original reasoning settings. */
  memoryYearThinking: env.MEMORY_YEAR_THINKING !== "0",
  memoryYearLines: Math.max(1, Math.floor(num("MEMORY_YEAR_LINES", 2))),
  /**
   * MEMORY_YEAR_BLOCKS=1 (with MEMORY_SUMMARY=years): YOUR PAST YEARS shows blocks of MEMORY_BLOCK_YEARS years (default
   * 5, 2 to 10) instead of single years, the last MEMORY_YEAR_LINES of them; a block is written again from its year
   * lines each time one lands, in the background (agent/memory.ts). Default 0: one line per year, as before
   */
  memoryYearBlocks: env.MEMORY_YEAR_BLOCKS === "1",
  memoryBlockYears: env.MEMORY_BLOCK_YEARS ? Math.floor(Number(env.MEMORY_BLOCK_YEARS)) : 5,
  /** entries an agent can keep in THINGS YOU CHOSE TO REMEMBER (the reply's "remember"; agent/kept.ts) */
  memoryMaxEntries: Math.max(1, Math.floor(num("MEMORY_MAX_ENTRIES", 25))),
  /** turns between memory summaries (turn clock: 25 turns of TURN_GAME_S=2.4 = one game year; else decisions) */
  memorySummaryTurns: Math.max(1, Math.floor(num("MEMORY_SUMMARY_TURNS", 25))),
  recipeHints: env.RECIPE_HINTS !== "0",
  llmBaseUrl,
  llmApiKey,
  overheadBaseUrl,
  overheadApiKey,
  /**
   * How the agents' reasoning cap is sent: "openrouter" (reasoning.max_tokens)
   * or "vllm" (chat_template_kwargs.enable_thinking + thinking_token_budget).
   * Default: openrouter on OpenRouter, else vllm.
   */
  llmReasoningStyle: (env.LLM_REASONING_STYLE === "vllm" || env.LLM_REASONING_STYLE === "openrouter"
    ? env.LLM_REASONING_STYLE
    : isOpenRouter(llmBaseUrl) ? "openrouter" : "vllm") as "openrouter" | "vllm",
  llmModel,
  /** the agents' model as shown on the site and in records, when LLM_MODEL is a short served id (vLLM "m") */
  llmModelName: env.LLM_MODEL_NAME || llmModel,
  llmMaxTokens: num("LLM_MAX_TOKENS", 2000),
  /** the serving pods' context (vLLM --max-model-len), pinned in the study (shared.env): the launch's mode-probe refuses a pod that differs; 0 = not pinned */
  llmMaxModelLen: Math.max(0, Math.floor(num("LLM_MAX_MODEL_LEN", 0))),
  /**
   * Game clock slowdown k (TIME_SCALE, default 1 = stock). The server runs its
   * whole game clock k x slower (server/patches/time-scale.patch; server/run.sh
   * reads the same TIME_SCALE). The server reports durations and speeds in wall
   * seconds already; this is for constants the client knows itself (60 s/year,
   * 3.75 tiles/s, ...) and for expressing waits in turns. Must match the server.
   */
  timeScale: num("TIME_SCALE", 1) > 0 ? num("TIME_SCALE", 1) : 1,
  /**
   * Game seconds the server adds to every food pip (FOOD_BONUS_S, default 18).
   * Must match the server: newPlayerFoodDecrementSecondsBonus with
   * mtsNewPlayerFoodBonus=1 (server/settings), or 0 when that's off. Used for
   * the food facts in the system prompt and the newborn window; the per-turn
   * food line uses the server's own drain time.
   */
  foodBonusS: Math.max(0, num("FOOD_BONUS_S", 18)),
  /**
   * Fixed decision cadence (comparability across models): at least this many ms
   * from the start of one decision to the start of the next, whatever the
   * provider latency. See cadence.ts. Default 8000.
   */
  decisionCycleMs,
  /** legacy name for the adult cycle; equals decisionCycleMs (DECISION_INTERVAL_MS is read only as a fallback for DECISION_CYCLE_MS) */
  decisionIntervalMs: decisionCycleMs,
  /** decisions while age < 2 (babies can do very little) */
  babyDecisionIntervalMs: num("BABY_DECISION_INTERVAL_MS", 15000),
  /**
   * hard spend cap for the run; the run halts past this. 0 = no cap.
   * Default 10, or 0 (no cap) with CONTINUOUS=1 unless set explicitly.
   */
  maxCostUsd: num("MAX_COST_USD", continuous ? 0 : 10),
  // --- run limits: the run halts (all agents disconnect, no more LLM calls)
  // when any of these is hit. Restart the process to start a new run.
  /** halt once a character of a later generation than this is born */
  maxGeneration: num("MAX_GENERATION", 3),
  /** halt after this many lives in total across all slots */
  maxLives: num("MAX_LIVES", 40),
  /**
   * MAX_PEOPLE (0 = off; also in continuous mode): at most this many lives are ever started in the run. Past it a slot
   * that would start a new life waits instead of logging in, so no more babies are born to our women (a baby is born
   * only when a slot logs in). MAX_WORLD_TURNS (0 = off; also in continuous mode): the run halts once the turn clock
   * has played this many turns. For small local runs.
   */
  maxPeople: Math.max(0, Math.floor(num("MAX_PEOPLE", 0))),
  maxWorldTurns: Math.max(0, Math.floor(num("MAX_WORLD_TURNS", 0))),
  /** halt after this many minutes */
  maxRuntimeMin: num("MAX_RUNTIME_MIN", 90),
  /** omniscient broadcast narrator; 0 disables */
  narratorIntervalMs: num("NARRATOR_INTERVAL_MS", 90000),
  /** model for the narrator; default OVERHEAD_MODEL (see above) */
  narratorModel: env.NARRATOR_MODEL || (isOpenRouter(overheadBaseUrl) ? "anthropic/claude-sonnet-5.5" : overheadModel),
  /** no narration in these local hours, "start-end" (wraps midnight; default "23-10"); "" = always on */
  narratorQuietHours: env.NARRATOR_QUIET_HOURS ?? "23-10",
  /** time zone for NARRATOR_QUIET_HOURS */
  narratorQuietTz: env.NARRATOR_QUIET_TZ || "America/Los_Angeles",
  // --- stream director (picks the one character the stream camera follows); see director.ts
  /** ms between director decisions; 0 disables the director (focus stays null) */
  directorIntervalMs: num("DIRECTOR_INTERVAL_MS", 10000),
  /**
   * how the director decides: "jev" (TypeSafe's Jev decision model on OpenRouter's
   * Decisions API), "llm" (DIRECTOR_MODEL chat model) or "heuristic" (no calls).
   * Default "jev" when the overhead endpoint is OpenRouter, else "llm".
   */
  directorEngine: (["jev", "llm", "heuristic"].includes(env.DIRECTOR_ENGINE ?? "")
    ? env.DIRECTOR_ENGINE
    : isOpenRouter(overheadBaseUrl) ? "jev" : "llm") as "jev" | "llm" | "heuristic",
  /** model for the "llm" engine; default OVERHEAD_MODEL */
  directorModel: env.DIRECTOR_MODEL || overheadModel,
  /** decision model for the "jev" engine */
  directorJevModel: env.DIRECTOR_JEV_MODEL || "typesafe/jev-1.13",
  /** jev: leave a valid focus only if P(switch) >= this ... */
  directorSwitchP: num("DIRECTOR_SWITCH_P", 0.7),
  /** ... and combined(new pick) - combined(current focus) >= this (a major development elsewhere skips this margin) */
  directorSwitchMargin: num("DIRECTOR_SWITCH_MARGIN", 0.15),
  /** jev: combined = w * P_jev + (1 - w) * normalised heuristic salience */
  directorJevWeight: num("DIRECTOR_JEV_WEIGHT", 0.5),
  /** min ms on one character before switching (not applied on death/disconnect) */
  directorMinDwellMs: num("DIRECTOR_MIN_DWELL_MS", 30000),
  /** jev: after this long on one person the camera rotates to another family (DIRECTOR_MAX_DWELL_MS; 0 = off) */
  directorMaxDwellMs: num("DIRECTOR_MAX_DWELL_MS", 240000),
  /** ms to stay on a character after they die, so viewers see it */
  directorDeathHoldMs: num("DIRECTOR_DEATH_HOLD_MS", 8000),
  /** length of a cutaway (a short look at something critical elsewhere, then back to the subject); 0 disables cutaways */
  directorCutawayMs: num("DIRECTOR_CUTAWAY_MS", 10000),
  /** safety floor: min ms from the end of one cutaway to the start of the next (frequency is otherwise the model's judgement) */
  directorCutawayMinGapMs: num("DIRECTOR_CUTAWAY_MIN_GAP_MS", 30000),
  /** min heuristic score of a cutaway candidate before jev/llm are asked about it */
  directorCutawayMinScore: num("DIRECTOR_CUTAWAY_MIN_SCORE", 7),
  /** heuristic engine (no model judgement): min score to take a cutaway on its own */
  directorCutawayHeuristicScore: num("DIRECTOR_CUTAWAY_HEURISTIC_SCORE", 9),
  /** jev: min P(cutaway) to take one (stricter than DIRECTOR_SWITCH_P) */
  directorCutawayP: num("DIRECTOR_CUTAWAY_P", 0.85),
  // --- "story so far" (rolling world summary, persisted in LOG_DIR/story.jsonl); see story.ts
  /** ms between story refreshes; 0 disables */
  storyIntervalMs: num("STORY_INTERVAL_MS", 900000),
  /** model for the story; default NARRATOR_MODEL, then OVERHEAD_MODEL */
  storyModel: env.STORY_MODEL || env.NARRATOR_MODEL || overheadModel,
  // --- field notes (a researcher's write-up every 20 min, per run; LOG_DIR/<run dir>/fieldnotes.jsonl); see fieldnotes.ts
  /** ms between field notes; 0 disables */
  fieldNotesIntervalMs: num("FIELD_NOTES_INTERVAL_MS", 1_200_000),
  /** no field notes in these local hours (NARRATOR_QUIET_TZ), "start-end"; default "23-10"; "" = always */
  fieldNotesQuietHours: env.FIELD_NOTES_QUIET_HOURS ?? "23-10",
  /** model for the field notes; default the story's model */
  fieldNotesModel: env.FIELD_NOTES_MODEL || (isOpenRouter(overheadBaseUrl) ? "anthropic/claude-sonnet-5.5" : env.STORY_MODEL || env.NARRATOR_MODEL || overheadModel),
  /** 0 = process starts idle; begin the run with POST /api/start?token=... */
  autostart: env.AUTOSTART !== "0",
  /** 1 = anyone can start/stop runs from the dashboard (no password) */
  openControl: env.OPEN_CONTROL === "1",
  /** spend cap across all runs since this process started; Start is refused past it. 0 = no cap */
  maxTotalCostUsd: num("MAX_TOTAL_COST_USD", 0),
  /**
   * The control token for POST /api/start, /api/halt, /api/pause, /api/resume: CONTROL_TOKEN, or the file named
   * by CONTROL_TOKEN_FILE (the study launch starts from an empty environment, so it uses the file). Empty = those
   * endpoints refuse everyone (unless OPEN_CONTROL=1).
   */
  controlToken: controlToken(),
  port: num("PORT", 8787),
  /** max concurrent SSE (/api/stream) clients; more get 503 */
  sseMaxClients: num("SSE_MAX_CLIENTS", 200),
  logDir: env.LOG_DIR ?? path.join(root, "agents/logs"),
  /** raw per-run log files (llm.jsonl, events.jsonl, ...) rotate past this many MB to a stable stamped name, llm.<YYYYMMDDTHHMMSSZ>.jsonl; 0 = never */
  logMaxFileMb: num("LOG_MAX_FILE_MB", 32),
  /**
   * last-resort cap on all run dirs under LOG_DIR together (MB). Everything is
   * kept and backed up off-site (deploy/backup-logs.sh); only past this cap are
   * the oldest rotated files deleted, never one younger than 24 h and never a
   * live file. A warning is logged when the volume passes 80%. /data
   * auto-extends to 10 GB (fly.toml). 0 = no cap
   */
  logMaxTotalMb: num("LOG_MAX_TOTAL_MB", 8192),
  // --- starting setup and rejoins (see logins.ts and README "Run setup")
  /** Eves to start the run with: logins go in one at a time until this many have appeared as Eves */
  initialEves: num("INITIAL_EVES", 2),
  gameAdmissions,
  /** after the Eves, the other first logins join one every JOIN_STAGGER_S (+- JOIN_JITTER of it), born as babies */
  joinStaggerMs: env.JOIN_STAGGER_S ? Number(env.JOIN_STAGGER_S) * 1000 : num("LOGIN_STAGGER_MS", 90_000),
  /** relative jitter on the join stagger, 0..1 (0.3 = +-30%) */
  joinJitter: num("JOIN_JITTER", 0.3),
  /** a slot whose character died logs in again after a uniform random delay in [min, max] s */
  respawnDelayMinMs: num("RESPAWN_DELAY_MIN_S", 30) * 1000,
  respawnDelayMaxMs: num("RESPAWN_DELAY_MAX_S", 90) * 1000,
  /**
   * a join or respawn waits for family room (a login would be born to a mother)
   * at most this long, then logs in anyway (and may become an Eve). 0 = no limit:
   * a new Eve appears only when no woman alive can have a baby. FAMILY_ROOM_MAX_HOLD_S, default 600.
   */
  familyRoomMaxHoldMs: num("FAMILY_ROOM_MAX_HOLD_S", 600) * 1000,
  /**
   * Early birth cap, mirrored from the server (mtsEarlyMaxBabies / mtsEarlyMaxGenerations): a woman of
   * generation <= EARLY_MAX_GENERATIONS with EARLY_MAX_BABIES children doesn't count as family room,
   * so free slots wait for a mother who can still have a baby. 0 = off.
   */
  earlyMaxBabies: num("EARLY_MAX_BABIES", 0),
  earlyMaxGenerations: num("EARLY_MAX_GENERATIONS", 5),
  /**
   * Founders' grace (FOUNDER_GRACE_YEARS, game years, default 3; 0 = off): after the starting Eves have appeared,
   * no login (no join, no respawn) until each living founder has lived this many game years since (logins.ts).
   * Pair it with the server's mtsEveBirthCooldownSeconds (= 60 x years) so the burst itself makes no baby.
   */
  founderGraceYears: Math.max(0, num("FOUNDER_GRACE_YEARS", 3)),
  /** after a login comes out as an Eve (outside the starting burst), hold joins this long: no Eve floods. 0 = off */
  eveMinGapMs: num("EVE_MIN_GAP_S", 300) * 1000,
  /**
   * No Eves after the starting ones: a free slot waits (indefinitely) for a woman who can have a baby instead of
   * logging in as an Eve. NO_NEW_EVES=1, or live: the file LOG_DIR/research/no-new-eves exists (checked each poll).
   */
  noNewEves: env.NO_NEW_EVES === "1",
  /**
   * Nobody alive for this long (wall time) while someone could still join: one alert, repeated every 30 min while it
   * lasts (Population.checkEmptyWorld). Nobody alive with no Eve allowed is alerted at once, whatever this says.
   * EMPTY_WORLD_ALERT_S, default 600; 0 = off.
   */
  emptyWorldAlertMs: Math.max(0, num("EMPTY_WORLD_ALERT_S", 600)) * 1000,
  // --- LLM provider outage handling and request options
  /** provider failing (401/402/403, 5xx, timeouts) for longer than this many s -> run paused, lives flagged; 0 = never pause */
  llmOutagePauseMs: num("LLM_OUTAGE_PAUSE_S", 60) * 1000,
  /** 1 = mark the static system prompt cacheable (cache_control) for models that need explicit breakpoints (Anthropic, Gemini) */
  llmPromptCache: env.LLM_PROMPT_CACHE !== "0",
  /** 1 = record the model's reasoning text when the provider returns it (never changes the request) */
  llmCaptureReasoning: env.LLM_CAPTURE_REASONING !== "0",
  // --- OpenRouter routing and reasoning (sent only when set; see agent/llm.ts requestOptions)
  /** provider.sort: "throughput" | "latency" | "price"; "" = OpenRouter's default routing */
  llmProviderSort: env.LLM_PROVIDER_SORT ?? "",
  /** provider.order: comma-separated provider slugs to try first, e.g. "groq,cerebras" */
  llmProviderOrder: (env.LLM_PROVIDER_ORDER ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  /** provider.allow_fallbacks (with an order): 0 = only the listed providers */
  llmProviderAllowFallbacks: env.LLM_PROVIDER_ALLOW_FALLBACKS !== "0",
  /** reasoning.effort: "off" (sent as "none") | "minimal" | "low" | "medium" | "high"; "" = the model's default */
  llmReasoningEffort: env.LLM_REASONING_EFFORT ?? "",
  /** 1 = stream replies (measures time-to-first-token); the parsed result is the same */
  llmStream: env.LLM_STREAM === "1",
  // --- always-on mode and research data (see README "Research data")
  continuous,
  /**
   * CONTINUOUS only: 1 = start a fresh run (new run id, new login emails) instead
   * of resuming the one in LOG_DIR/research/current-run.json. See runstate.ts.
   */
  newRun: env.NEW_RUN === "1",
  /** set by deploy/start.sh when it launches the game server; a different value = the server restarted */
  gameServerEpoch: env.GAME_SERVER_EPOCH ?? "",
  /**
   * 1 = resume the run after a game-server restart (machine restart, redeploy); 0 = a fresh run. Unset: on when the
   * server keeps living players across restarts (mtsPlayerSaves=1, player-saves.patch), so they are reconnected
   * instead of being orphaned under the old run's emails until they die
   */
  resumeAcrossServerRestart: env.RESUME_ACROSS_SERVER_RESTART ? env.RESUME_ACROSS_SERVER_RESTART === "1" : PLAYER_SAVES_ON,
  /** rolling-24h LLM spend cap across runs and restarts; past it LLM calls pause until the window has room. 0 = off */
  dailyCostUsd: num("DAILY_COST_USD", 0),
  // --- trait genomes and the study arm (README "Personality adapters"; docs/data-format.md "Genomes")
  /** genome settings: TRAIT_MODEL (study | legacy), TRAIT_DIMS, TRAIT_SEED, TRAIT_FOUNDERS, TRAIT_FOUNDER_SD, TRAIT_W_MOTHER, TRAIT_W_CIV, TRAIT_MUTATION_SD, TRAIT_NOISE_SD, TRAIT_CLIP, TRAIT_CLIP_GENOTYPE, TRAIT_ADULT_AGE */
  genome,
  /** trait names (genome.traits) */
  traitDims: genome.traits,
  /** "adapter" in the mixed arm (traits reach the model through adapters), else "mock" (recorded only) */
  traitSource: (studyArm === "mixed" ? "adapter" : "mock") as "mock" | "adapter" | "steered",
  /** STUDY_ARM: "mixed" | "control" | null */
  studyArm,
  /**
   * The control arm's fixed adapter (agent/pods.ts parseControlAdapter; CONTROL_ADAPTER* in shared.env, checked in both
   * arms): control lives request this model name instead of LLM_MODEL. null outside the control arm, so the mixed world
   * records none (the mixed arm has no concision adapter; its launch probe refuses base adapters on the mixer)
   */
  controlAdapter: ((c) => (studyArm === "control" ? c : null))(parseControlAdapter(env)),
  /**
   * The mixed arm's pinned adapter identity (agent/mixed-identity.ts; MIXER_SET, MIXED_POLES_B_SHA256, MIXED_A0_SHA256,
   * MIXED_SCALING_VERSION, MIXED_SCALING_SHA256 in shared.env, parsed in both arms so a malformed pin stops either
   * start): the launch probe, every registration and every resume check the pods against it. null outside the mixed arm
   */
  mixedIdentity: ((m) => (studyArm === "mixed" ? m : null))(parseMixedIdentity(env)),
  /** mixed arm with a pin: how often the run checks each pod's mixer /health during play (MIXED_HEALTH_POLL_S, 60) */
  /** 1 = a study start whose alerts reach only the outbox (MONITOR_EMAIL=file) is accepted (study-diff refuses it otherwise) */
  allowFileOnlyAlerts: env.ALLOW_FILE_ONLY_ALERTS === "1",
  /**
   * The off-site backup of the run's files (backup/settings.ts, docs/backup.md): BACKUP=off|hf, the Hub repo
   * (BACKUP_HF_OWNER + BACKUP_HF_REPO), cycle and world-snapshot intervals, alert thresholds, ALLOW_NO_BACKUP. The
   * uploader is its own process (tools/backup.ts, started by run-world.sh); here only for the record, study-diff and
   * the log retention (only backed-up files are ever deleted with BACKUP=hf)
   */
  backup: backupSettings(env),
  mixedHealthPollMs: Math.max(5, num("MIXED_HEALTH_POLL_S", 60)) * 1000,
  /** ... and how long pods may be not ok (vLLM down, canary failing, worker not attached) before the world pauses (MIXED_HEALTH_GRACE_S, 120); a mismatch pauses at once */
  mixedHealthGraceMs: Math.max(0, num("MIXED_HEALTH_GRACE_S", 120)) * 1000,
  /** ... doubled after each serving pause in the last 2 hours, up to MIXED_HEALTH_GRACE_MAX_S (1800) */
  mixedHealthGraceMaxMs: Math.max(0, num("MIXED_HEALTH_GRACE_MAX_S", 1800)) * 1000,
  /** consecutive failed health checks needed before a pause on soft problems, at least one a real not-ok (MIXED_HEALTH_FAILS, 3) */
  mixedHealthFails: Math.max(1, num("MIXED_HEALTH_FAILS", 3)),
  /** a resume re-checks pods that are only not ready every MIXED_RECHECK_S (30) up to MIXED_RESUME_WAIT_S (600), then refuses with an alert */
  mixedRecheckMs: Math.max(1, num("MIXED_RECHECK_S", 30)) * 1000,
  mixedResumeWaitMs: Math.max(0, num("MIXED_RESUME_WAIT_S", 600)) * 1000,
  /**
   * LLM_PODS: serving pods as JSON, [{"name": "p1", "llm": "<vLLM base url>/v1", "mixer": "<mixer url>"}, ...]; each life
   * is pinned to one for its whole life. Unset: one pod, LLM_BASE_URL with MIXER_URL (calls go out exactly as without pods)
   */
  pods: parsePods(env.LLM_PODS, llmBaseUrl, env.MIXER_URL),
  /** bearer key for the mixer service (MIXER_API_KEY, or the file MIXER_API_KEY_FILE; "" = none). LLM_API_KEY_FILE works the same for the pods' vLLM */
  mixerApiKey: secret("MIXER_API_KEY") ?? "",
  /** the mixer's pole set: "cleaned" (default) | "raw" */
  mixerSet: env.MIXER_SET || "cleaned",
  /** one mixer request's timeout (MIXER_TIMEOUT_S, default 120: building an adapter takes seconds, loading it into vLLM more) */
  mixerTimeoutMs: Math.max(1, num("MIXER_TIMEOUT_S", 120)) * 1000,
  /** registration retries back off from 1 s, doubling, up to MIXER_RETRY_MAX_S (default 60); they never stop while the life lasts */
  mixerRetryMaxMs: Math.max(1, num("MIXER_RETRY_MAX_S", 60)) * 1000,
  /** a model call waits at most ADAPTER_WAIT_S (default 15) for its life's adapter, then the turn is held (no call, nothing shown to the agent) */
  adapterWaitMs: Math.max(0, num("ADAPTER_WAIT_S", 15)) * 1000,
  /** a baby whose mother's record has not arrived waits this long (TRAIT_MOTHER_WAIT_S, default 30) before its genome is drawn without her */
  motherWaitMs: Math.max(0, num("TRAIT_MOTHER_WAIT_S", 30)) * 1000,
  // --- agent-side survival aids (see README "Interventions")
  /** 1 = the `craft <item>` macro (plans over the recipe graph and runs the steps). TEMPORARY intervention. */
  craftMacro: env.CRAFT_MACRO ? env.CRAFT_MACRO !== "0" : env.PROMPT_BASELINE === "playbook",
  /**
   * PROMPT_BASELINE: "new" (default) = a first-time player's knowledge (controls,
   * our naming/flower rules, no recipes or strategy); "playbook" = the earlier
   * game-facts + ranked playbook prompt. See agent/prompt.ts. The craft macro
   * defaults on only with "playbook".
   */
  promptBaseline: (env.PROMPT_BASELINE === "playbook" ? "playbook" : "new") as "new" | "playbook",
  assignedFounderSurnames: serverSwitch("mtsAssignFounderSurnames"),
  followLanguageFraction: Number(serverSettingText("mtsFollowLanguageFraction")),
  /** the founding families understand each other's languages from the start (server founder-languages.patch); the prompt says so */
  founderLanguagesShared: serverSwitch("mtsFounderLanguagesShared"),
  /**
   * 1 = mild reasoning cap on agent decisions: keep some reasoning, but at most
   * LLM_REASONING_MAX_TOKENS of it (0 = ask for effort "low" instead), within
   * LLM_DECISION_MAX_TOKENS in total so the visible JSON isn't truncated
   */
  llmReasoningCap: env.LLM_REASONING_CAP !== "0",
  /**
   * PROMPT_THINKING_LIMIT=1: the system prompt ends with one line telling the agent its thinking budget
   * (agent/prompt.ts thinkingLimitLine, built from LLM_REASONING_MAX_TOKENS). Default 0: no line.
   */
  promptThinkingLimit: env.PROMPT_THINKING_LIMIT === "1",
  /** reasoning-token budget per decision (OpenRouter reasoning.max_tokens); 0 = use effort "low" */
  llmReasoningMaxTokens: num("LLM_REASONING_MAX_TOKENS", 300),
  /** total max_tokens for an agent decision when LLM_REASONING_CAP=1 (reasoning + visible reply) */
  llmDecisionMaxTokens: num("LLM_DECISION_MAX_TOKENS", 800),
  /**
   * LLM_THINK_CUT: what happens when a decision's thinking reaches LLM_REASONING_MAX_TOKENS (vLLM style, with
   * LLM_REASONING_CAP=1; agent/thinkcut.ts). "hard" (default): vLLM's thinking_token_budget stops it there
   * (requests as before). "sentence" / "paragraph": the model finishes the sentence / paragraph it is in, then
   * answers; thinking never goes past the limit + LLM_THINK_CUT_ALLOWANCE_TOKENS, and the reply after it gets
   * LLM_THINK_CUT_ANSWER_TOKENS (no retry with more), so a reply is at most their sum. Any other value stops the
   * start, and so do settings that don't fit together (thinkCutProblems). Summaries that reason use the hard cut.
   */
  llmThinkCut: thinkCutMode,
  /**
   * LLM_ORDINARY_THINKING: "on" (default, unset = as before: the decision call thinks as the cut and budget settings say)
   * or "off": every ordinary decision call sends chat_template_kwargs {enable_thinking: false} (vLLM, Qwen3's template)
   * and max_tokens LLM_REPLY_MAX_TOKENS, with no thinking budget, no cut and no cut-alarm sampling. Thinking turns
   * (THINK_TURN=1) use their own budget. MEMORY_YEAR_THINKING controls annual memory lines independently. "off" needs
   * LLM_REASONING_STYLE=vllm, LLM_THINK_CUT=hard (or unset) and PROMPT_THINKING_LIMIT=0 (ordinaryThinkingProblems).
   */
  llmOrdinaryThinking: (env.LLM_ORDINARY_THINKING ?? "").trim() || "on",
  /**
   * The ordinary replies' alarm (agent/llm.ts replyHealth): when at least LLM_REPLY_ALARM_MIN_CALLS ordinary decisions in
   * LLM_REPLY_ALARM_WINDOW_S include a share > LLM_REPLY_ALARM_FAIL_SHARE that were unreadable or cut off, the run pauses
   * like the cut's alarm (outages.jsonl kind "replies", an alert in the monitor outbox) until a probe decision works
   */
  llmReplyAlarmWindowMs: num("LLM_REPLY_ALARM_WINDOW_S", 300) * 1000,
  llmReplyAlarmMinCalls: num("LLM_REPLY_ALARM_MIN_CALLS", 30),
  llmReplyAlarmFailShare: num("LLM_REPLY_ALARM_FAIL_SHARE", 0.2),
  /** max_tokens of an ordinary decision with LLM_ORDINARY_THINKING=off: a reply alone (measured replies: ~74 tokens median) */
  llmReplyMaxTokens: Math.floor(num("LLM_REPLY_MAX_TOKENS", 400)),
  /** thinking tokens past the limit at which a sentence/paragraph cut stops the thought anyway (no boundary came) */
  llmThinkCutAllowanceTokens: num("LLM_THINK_CUT_ALLOWANCE_TOKENS", 150),
  /** max_tokens of the visible reply after a cut thought (sentence/paragraph modes) */
  llmThinkCutAnswerTokens: num("LLM_THINK_CUT_ANSWER_TOKENS", 400),
  /**
   * the cut's failure alarm (thinkcut.ts CutHealth): when at least LLM_THINK_CUT_ALARM_MIN_CALLS second steps and
   * broken streams in LLM_THINK_CUT_ALARM_WINDOW_S include a share >= LLM_THINK_CUT_ALARM_FAIL_SHARE of failures,
   * the run pauses like an LLM outage and an alert is written (population.ts checkOutage)
   */
  llmThinkCutAlarmWindowMs: num("LLM_THINK_CUT_ALARM_WINDOW_S", 120) * 1000,
  llmThinkCutAlarmMinCalls: num("LLM_THINK_CUT_ALARM_MIN_CALLS", 10),
  llmThinkCutAlarmFailShare: num("LLM_THINK_CUT_ALARM_FAIL_SHARE", 0.3),
  /** recovery probes during a cut pause before probing stops and the run stays paused (POST /api/resume re-arms) */
  llmThinkCutProbeMax: num("LLM_THINK_CUT_PROBE_MAX", 8),
  llmThinkCutIdleMs: num("LLM_THINK_CUT_IDLE_S", 60) * 1000,
  /** a baby with nothing new happening is re-asked at most this often (ms); salient events wake it sooner */
  babyIdleMaxMs: num("BABY_IDLE_MAX_MS", 60000),
  /**
   * max steps in one reply's "actions" list, run back to back like quick
   * clicks; the list stops at the first failed step or salient event. 1 = one
   * action per turn. Human-UI equivalent (see README "Interventions").
   */
  actionListMax: env.ACTION_LIST === "0" ? 1 : Math.max(1, Math.floor(num("ACTION_LIST_MAX", 4))),
  /**
   * ACTION_LIST=0: one action per turn. The reply format offers a single "action" only (ACTION_LIST_MAX is taken as 1),
   * and no text the agent sees speaks of lists or steps: a reply that sends several actions anyway has only the first
   * done, and the result line says so plainly (reply.ts ONE_ACTION_TEXT). 1 (default) = as before.
   */
  actionList: env.ACTION_LIST !== "0",
  /** Ordinary turns make one choice. A completed think can also set a goal and save a memory. */
  exclusiveActions: env.EXCLUSIVE_ACTIONS === "1",
  /**
   * TRACE_FORMAT=1 (off by default; docs/trace-format.md, agent/trace.ts): the agent's life is one running conversation.
   * A short system prompt, a tool list, then alternating messages: the agent's tool call, then what it did and what else
   * happened, always ending with the line "Hands: ... Food: N of M. Heat: ...". Needs EXCLUSIVE_ACTIONS=1 and
   * PERSON_NAMES=1. The conversation is append-only; past TRACE_TURNS_MAX turns (a call and its result) the oldest are
   * dropped in one step so TRACE_TURNS_KEEP remain, and the opening message is rebuilt.
   * TRACE_OTHERS_ACTIONS=1: "Meanwhile" also says what each other person in view just did.
   * TRACE_TOOL_CHOICE: none (default; the server renders the tools and returns the call as text, no server flags
   * needed) | auto (the server's hermes parser returns tool_calls; needs --enable-auto-tool-choice --tool-call-parser
   * hermes). TRACE_TOOL_RESPONSE=0: results are sent as plain user messages instead of inside <tool_response> tags.
   * TRACE_THOUGHT: text (default; a short thought as plain text before the call) | arg (a "thought" argument on every
   * tool, with tool_choice "required": the fallback if free text before a guaranteed call does not work on a server) |
   * required (as text, but the grammar requires the line of thought before every call; a reply without one is not used.
   * Not with TRACE_WIRE=native, which sends no grammar)
   */
  traceFormat: env.TRACE_FORMAT === "1",
  traceTurnsMax: Math.max(2, Math.floor(num("TRACE_TURNS_MAX", 75))),
  traceTurnsKeep: Math.max(1, Math.floor(num("TRACE_TURNS_KEEP", 50))),
  traceOthersActions: env.TRACE_OTHERS_ACTIONS === "1",
  /**
   * TRACE_WIRE: qwen (default; our vLLM server: tools rendered by the chat template, the call as text under a
   * structural-tag grammar) | native (a model with tool calling of its own, such as Claude through OpenRouter: the same
   * system prompt, tools and conversation as native tool messages, with prompt-cache breakpoints). Either way the
   * conversation is kept, saved and logged in the same canonical text.
   */
  traceWire: (env.TRACE_WIRE ?? "").trim() || "qwen",
  /**
   * TRACE_NATIVE_TOOL_CHOICE (TRACE_WIRE=native only): auto (default; the model may answer with words and no call, and
   * is then asked once more) | required (the first request requires a tool call, OpenAI-style tool_choice "required";
   * a provider that refuses it is asked again with auto, and one that ignores it gets the second ask as before)
   */
  traceNativeToolChoice: (env.TRACE_NATIVE_TOOL_CHOICE ?? "").trim() || "auto",
  traceToolChoice: (env.TRACE_TOOL_CHOICE ?? "").trim() || "none",
  traceToolResponse: env.TRACE_TOOL_RESPONSE !== "0",
  traceThought: (env.TRACE_THOUGHT ?? "").trim() || "text",
  /**
   * A dangerous animal (agent/salience.ts dangerEvents: wolf, bear, boar, snake, mosquito swarm, ...) within
   * DANGER_ALERT_TILES (default 5; 0 = off) is an urgent event: it cuts a walk short and ends the rest of an action
   * list. Per kind it is repeated after DANGER_ALERT_COOLDOWN_ROUNDS rounds of the run (default 5; act windows of the turn clock, or
   * decision cycles), at once when that kind comes 2 tiles closer than when the agent was last warned, and every round
   * for an animal that chases people within its jump
   */
  dangerAlertTiles: Math.max(0, Math.floor(num("DANGER_ALERT_TILES", 5))),
  dangerAlertCooldownRounds: Math.max(0, Math.floor(num("DANGER_ALERT_COOLDOWN_ROUNDS", 5))),
  /**
   * Thinking turns (agent/thinkturn.ts, docs/turn-clock.md "Thinking turns"). THINK_TURN=1 adds the "think" action
   * (turn clock only): the agent stands still for THINK_TURNS rounds while one long call (thinking budget
   * THINK_TOKENS, max_tokens THINK_TOKENS + THINK_ANSWER_TOKENS, streamed, no cut) runs in the background; it comes back
   * at the decide phase THINK_TURNS rounds later, waiting there for an unfinished call until THINK_DEADLINE_S after the
   * call began. Its reply sets only goal / remember (at most THINK_REMEMBER_MAX entries) / a thought. THINK_MAX_CONCURRENT:
   * at most this many thinkers per world, more are refused (no cooldown charged); 0 = no cap (the default: each agent
   * either decides or thinks, so there are never more streams than agents). Once per THINK_COOLDOWN_TURNS rounds
   * per agent. THINK_MODEL: "route" = the life's own model and pod (as its ordinary turns), else that model name on the
   * life's pod. 0 = off: prompts and behaviour exactly as without the feature.
   */
  thinkTurn: env.THINK_TURN === "1",
  thinkTurns: Math.max(1, Math.floor(num("THINK_TURNS", 3))),
  thinkTokens: Math.max(1, Math.floor(num("THINK_TOKENS", 1800))),
  thinkAnswerTokens: Math.max(1, Math.floor(num("THINK_ANSWER_TOKENS", 500))),
  thinkCooldownTurns: Math.max(0, Math.floor(num("THINK_COOLDOWN_TURNS", 25))),
  thinkMaxConcurrent: Math.max(0, Math.floor(num("THINK_MAX_CONCURRENT", 0))),
  thinkDeadlineMs: Math.max(1, num("THINK_DEADLINE_S", 120)) * 1000,
  thinkModel: (env.THINK_MODEL ?? "").trim() || "route",
  /**
   * LLM_SIDE_MODEL (empty by default: unchanged): the model name, on the life's own pod, for the calls beside the
   * ordinary decision: the year lines and year blocks (and the notes summary of the older memory mode), and the thinking
   * turn's call when THINK_MODEL is "route". For a run whose LLM_MODEL is a fine-tuned adapter that was trained on
   * ordinary decisions only: LLM_SIDE_MODEL=base sends these calls, whose prompts it never saw, to the base model on the
   * same server. A THINK_MODEL other than "route" still decides the thinking call.
   */
  llmSideModel: (env.LLM_SIDE_MODEL ?? "").trim(),
  thinkRememberMax: Math.max(0, Math.floor(num("THINK_REMEMBER_MAX", 2))),
  /** THINK_HINT=1: when thinking is possible this turn, one line before "What do you do next?" says so (off by default) */
  thinkHint: env.THINK_HINT === "1",
  /**
   * REMEMBER_DEDUP=1 (off by default; a proposal for the owner, docs/round-time-notes.md): a new note that closely
   * matches a kept one replaces it in place ("you already had a note like this; it was updated"), and a full list says
   * only "kept; your oldest note was dropped". 0 = as before, byte for byte
   */
  rememberDedup: env.REMEMBER_DEDUP === "1",
  /** REMEMBER_WORDING: today (default) | examples: the "remember" field's words (prompt.ts REMEMBER_FIELD) */
  rememberWording: (env.REMEMBER_WORDING ?? "").trim() || "today",
  /** GOAL_WORDING: today (default) | owner: the "goal" field's words (prompt.ts GOAL_FIELD) */
  goalWording: (env.GOAL_WORDING ?? "").trim() || "today",
  /** GOAL_KEEP_STAMP=1: a goal nearly identical to the current one (kept.ts nearDuplicate) keeps its "set N turns ago" */
  goalKeepStamp: env.GOAL_KEEP_STAMP === "1",
  /**
   * Loop-breaking switches (docs/loops-work-notes.md), each off by default (behaviour unchanged until measured):
   * LIFE_STAGES=1: a one-time line at each age where the game changes what a character can do (agent/lifestages.ts);
   * at 3 the goal is cleared and earlier thoughts are no longer shown; LIFE_STAGES_CLEAR_NOTES=1 also clears the notes
   * written before it (age 5 gets its line and clears nothing). WAIT_WAKE=urgent: a wait ends early only for urgent
   * events and speech addressed to the agent (its name, its mother, child or carrier); other events are shown when it ends (default all).
   * OBS_YOU_COULD=0: no YOU COULD section. OBS_TRIMS=1: concise pilot observations with nearest food sources and fewer repeated facts
   * (agent/observe.ts, agent/trims.ts). SUMMARY_AT_ACT=1: year lines start at the next act window instead of inside the decide phase.
   * OBS_LAYOUT=v2: stable sections first, "turn N" stamps for history older than 3 turns, one NOW line, the action
   * window trimmed in tens (agent/layout.ts). OBS_ACTIONS: actions shown in YOUR LAST ACTIONS (30, 20 or 15).
   */
  lifeStages: env.LIFE_STAGES === "1",
  /**
   * RESULT_HINTS=1: result lines and texts that say what the game allows around carried babies (body.ts; observe.ts: a
   * carrier who can't nurse; salience.ts: a carried baby's cry), that picking up a loose thing is "use" (take_out on it),
   * and a next step when no hand-pickable food is in range (forage refusals and the food line: food seen farther off
   * earlier, or new ground; body.ts noFoodNextStep); a bare or malformed "ORDER" said, and /ORDER with nothing to repeat,
   * say how an order is given and who gets it (body.ts orderHowTo)
   */
  resultHints: env.RESULT_HINTS === "1",
  /**
   * PROMPT_FACTS=1: game facts in the instructions (prompt.ts PROMPT_FACT_LINES): after the arms-full line how things and
   * babies pass between people; after the fixed-things line that the world goes on past what you see, and "go" also
   * walks to places not seen yet; that only followers get orders, and that exile casts out and does not instruct
   */
  promptFacts: env.PROMPT_FACTS === "1",
  /** BABY_CRY_WHEN_NURSED=0: a baby's bare hunger cry is not uttered while a woman who can nurse it carries it (default 1: as before) */
  babyCryWhenNursed: env.BABY_CRY_WHEN_NURSED !== "0",
  /** with LIFE_STAGES: a child's notes from before 3 are cleared with its goal at 3 (the owner's decision; LIFE_STAGES_CLEAR_NOTES=0 keeps them) */
  lifeStagesClearNotes: env.LIFE_STAGES_CLEAR_NOTES !== "0",
  waitWake: (env.WAIT_WAKE ?? "").trim() || "all",
  obsYouCould: env.OBS_YOU_COULD !== "0",
  obsTrims: env.OBS_TRIMS === "1",
  /**
   * PERSON_NAMES=1: agents see and write no "#N" player numbers. A person is shown by the name this character knows,
   * or (unnamed, or a stranger) by sex, age and flower; person-targeted actions take "person":"<name or flower>" (or x,y).
   * Ids stay in logs and the API (agent/people.ts resolvePerson). Default 0: "#N" as before.
   */
  personNames: env.PERSON_NAMES === "1",
  /**
   * OBS_COMPACT=1: a shorter, plainer observation (agent/compact.ts): repeated history lines collapsed with a count, the
   * hands and food lines at the end, words for heat, food and ages, no plant timers, cravings or yum lines, no "said
   * your name" alert for words HEARD already shows. Default 0: as before.
   */
  obsCompact: env.OBS_COMPACT === "1",
  summaryAtAct: env.SUMMARY_AT_ACT === "1",
  obsLayout: (env.OBS_LAYOUT ?? "").trim() || "current",
  obsActions: env.OBS_ACTIONS ? Math.floor(Number(env.OBS_ACTIONS)) : 30,
  /**
   * OBS_THOUGHTS: thoughts shown in YOUR LAST ACTIONS (0 to 10, default 10; 0 = no thoughts block). With OBS_COMPACT=1 they are that many
   * different thoughts: a repeated one is shown once, at its latest time, with a count (agent/compact.ts)
   */
  obsThoughts: env.OBS_THOUGHTS ? Math.floor(Number(env.OBS_THOUGHTS)) : 10,
  /** THINK_HINT_TEXT: the hint's words (empty = the default in prompt.ts THINK_TEXT.hint) */
  thinkHintText: (env.THINK_HINT_TEXT ?? "").trim(),
  /**
   * The thinking nudge (agent/thinknudge.ts, docs/turn-clock.md "The thinking nudge"). THINK_NUDGE=1: about once every
   * THINK_NUDGE_EVERY_TURNS rounds (default 50, two game years), at a phase of its own, a life's hint line is replaced by
   * THINK_NUDGE_TEXT on a decision where thinking is available; one that finds no such decision within half the period is
   * skipped. THINK_NUDGE_SHARE (0..1, default 1): the share of lives nudged at all, by a hash of the run id and the life's
   * id. 0 = off: prompts and records exactly as without the feature.
   */
  thinkNudge: env.THINK_NUDGE === "1",
  goalAgeReminder: env.GOAL_AGE_REMINDER === "1",
  thinkNudgeEveryTurns: env.THINK_NUDGE_EVERY_TURNS ? Math.floor(Number(env.THINK_NUDGE_EVERY_TURNS)) : 50,
  thinkNudgeText: (env.THINK_NUDGE_TEXT ?? "").trim() || THINK_NUDGE_TEXT,
  thinkNudgeShare: env.THINK_NUDGE_SHARE ? Number(env.THINK_NUDGE_SHARE) : 1,
  /**
   * THINK_NUDGE_ON_REPEAT=N (0 = off): after N identical first steps in a row that changed nothing (failed, did nothing,
   * or a wait; counted per decision from age 3, reset by a think and a new life), the hint line says so and suggests
   * thinking (thinknudge.ts REPEAT_TEXT; wording THINK_NUDGE_REPEAT_WORDING a|b), at most once every
   * THINK_NUDGE_REPEAT_GAP rounds (15); it may be taken inside the ordinary cooldown (no cooldown line is shown with it)
   */
  thinkNudgeOnRepeat: env.THINK_NUDGE_ON_REPEAT ? Math.max(0, Math.floor(Number(env.THINK_NUDGE_ON_REPEAT))) : 0,
  thinkNudgeRepeatGap: env.THINK_NUDGE_REPEAT_GAP ? Math.max(1, Math.floor(Number(env.THINK_NUDGE_REPEAT_GAP))) : 15,
  thinkNudgeRepeatWording: (env.THINK_NUDGE_REPEAT_WORDING ?? "").trim() || "a",
  // --- turn-based clock (lockstep; docs/turn-clock.md). Needs the game server's mtsTurnClock=1.
  /** 1 = the game clock runs only in act windows the agents service opens (TurnCoordinator, turnclock.ts) */
  turnClock: env.TURN_CLOCK === "1",
  /** game seconds the clock runs per turn (60 game s = 1 year, so 2.4 = 25 turns a year) */
  turnGameS: num("TURN_GAME_S", 2.4) > 0 ? num("TURN_GAME_S", 2.4) : 2.4,
  /**
   * STUDY_GAME_START_S: the game second a fresh turn-clock world starts at (server/run.sh writes it to the new world's
   * mtsClockGame.txt; an existing world keeps its saved clock). Read here only to be recorded and compared (settings.json,
   * study-diff, the resume check). null = unset.
   */
  studyGameStartS: env.STUDY_GAME_START_S ? Number(env.STUDY_GAME_START_S) : null,
  /** decide phase timeout: replies later than this are dropped (TURN_DECIDE_TIMEOUT_S, default 20; healthy capped replies take 3-5 s) */
  turnDecideTimeoutMs: Math.max(1, num("TURN_DECIDE_TIMEOUT_S", 20)) * 1000,
  /**
   * The bound on a held world (docs/turn-clock.md "Failures"); the cause decides, not the number of agents missing. A
   * transport failure (network, timeout, 5xx, 429, the backoff) holds the world with no bound. A life's own failure (a 4xx
   * refusal of its request, its adapter not ready or failed for good) holds it at most TURN_STUCK_HOLD_S wall seconds the
   * first time in that life (120) and TURN_STUCK_REHOLD_S every later time (10); then the world goes on without it (each
   * act window a missed turn for its life, alerted) and it is asked again every TURN_STUCK_RETRY_S (30). One whose character
   * is out of reach while the game server answers: TURN_AWAY_HOLD_S per absence (300).
   */
  turnStuckHoldMs: Math.max(1, num("TURN_STUCK_HOLD_S", 120)) * 1000,
  turnStuckReholdMs: Math.max(0, num("TURN_STUCK_REHOLD_S", 10)) * 1000,
  turnAwayHoldMs: Math.max(1, num("TURN_AWAY_HOLD_S", 300)) * 1000,
  turnStuckRetryMs: Math.max(1, num("TURN_STUCK_RETRY_S", 30)) * 1000,
  /**
   * One life whose calls time out this many times in one held stretch while the provider answers the others: its own
   * cause from then on in that life (the bounds above apply); timeouts shared by several agents stay an outage
   */
  turnSlowAfter: Math.max(1, Math.floor(num("TURN_SLOW_AFTER", 3))),
  /**
   * The held-share alert: the world held (no act window) for more than TURN_HELD_ALERT_SHARE of the wall time over the last
   * TURN_HELD_ALERT_WINDOW_S names the agents that held it most and why (at most one alert per window)
   */
  turnHeldAlertShare: Math.min(1, Math.max(0, num("TURN_HELD_ALERT_SHARE", 0.5))),
  turnHeldAlertWindowMs: Math.max(60, num("TURN_HELD_ALERT_WINDOW_S", 600)) * 1000,
  // --- model call deadlines (llmCallLimits below; README "Model call deadlines")
  ...llmCallLimits,
  /** the game server's run dir, where mtsClockTarget.txt / mtsClockNow.txt live (deploy/start.sh exports it) */
  clockDir: env.MTS_CLOCK_DIR || env.WORLD_DIR || path.join(root, ".ohol-run"),
  /** turn clock: a baby with nothing salient happening decides at most every this many turns */
  babyIdleTurns: Math.max(1, Math.floor(num("BABY_IDLE_TURNS", 10))),
  // --- tester mode (agent/tester.ts)
  /**
   * TESTER_GOALS: JSON array of strings, one ordered task list per family; the run's
   * Eves take lists 0, 1, 2, ... in founding order (round-robin), descendants share
   * their family's. Shown in the observation; the reply format gains "issue" (logged
   * to issues.jsonl). Empty/unset = off.
   */
  testerGoals: parseTesterGoals(env.TESTER_GOALS),
  /**
   * Prompted personalities: "|"-separated descriptors ("sociable and sentimental|adventurous and creative").
   * Each Eve of the run gets one in founding order (round robin, LifeBook.founderIndex) and every descendant
   * inherits it: "You are <descriptor>." becomes the system prompt's second sentence. Empty = off.
   */
  personalities: (env.PERSONALITIES ?? "").split("|").map((x) => x.trim()).filter(Boolean),
  /** live override of the task lists (tester.ts LiveTesterGoals); default LOG_DIR/research/tester-goals.json */
  testerGoalsFile: env.TESTER_GOALS_FILE ?? "",
  /** RUN_LABEL: a short label for this run, shown on the stream and site (run.label); "" = none */
  runLabel: (env.RUN_LABEL ?? "").trim(),
};

export type Config = typeof config;

// thinking turns and ordinary turns without thinking: settings that don't fit together stop the start (agent/thinkturn.ts)
{
  const problems = [...thinkTurnProblems(config), ...thinkNudgeProblems(config), ...ordinaryThinkingProblems({ ...config, llmThinkCutRaw: env.LLM_THINK_CUT })];
  if (problems.length) throw new Error(`thinking turn settings: ${problems.join("; ")}`);
}

// the loop-breaking switches must have known values
{
  const problems = loopSwitchProblems({ ...config, actionListRaw: env.ACTION_LIST });
  if (env.EXCLUSIVE_ACTIONS && !["0", "1"].includes(env.EXCLUSIVE_ACTIONS)) problems.push("EXCLUSIVE_ACTIONS must be 0 or 1");
  if (config.exclusiveActions && config.actionList) problems.push("EXCLUSIVE_ACTIONS=1 requires ACTION_LIST=0");
  if (env.TRACE_FORMAT && !["0", "1"].includes(env.TRACE_FORMAT)) problems.push("TRACE_FORMAT must be 0 or 1");
  if (config.traceFormat) {
    if (!config.exclusiveActions) problems.push("TRACE_FORMAT=1 requires EXCLUSIVE_ACTIONS=1");
    if (env.PERSON_NAMES !== "1") problems.push("TRACE_FORMAT=1 requires PERSON_NAMES=1");
    if (config.traceTurnsKeep >= config.traceTurnsMax) problems.push("TRACE_TURNS_KEEP must be less than TRACE_TURNS_MAX");
    if (!["none", "auto"].includes(config.traceToolChoice)) problems.push("TRACE_TOOL_CHOICE must be none or auto");
    if (!["text", "arg", "required"].includes(config.traceThought)) problems.push("TRACE_THOUGHT must be text, arg or required");
    if (config.traceThought === "required" && config.traceWire === "native") problems.push("TRACE_THOUGHT=required needs TRACE_WIRE=qwen (the native wire sends no grammar)");
    if (!["qwen", "native"].includes(config.traceWire)) problems.push("TRACE_WIRE must be qwen or native");
    if (!["auto", "required"].includes(config.traceNativeToolChoice)) problems.push("TRACE_NATIVE_TOOL_CHOICE must be auto or required");
  }
  if (problems.length) throw new Error(`observation settings: ${problems.join("; ")}`);
}

// the thinking cut's settings must fit together; a mistyped LLM_THINK_CUT must not silently become "hard"
{
  const problems = thinkCutProblems({ ...config, llmThinkCutRaw: env.LLM_THINK_CUT });
  if (problems.length) throw new Error(`thinking cut settings: ${problems.join("; ")}`);
}
