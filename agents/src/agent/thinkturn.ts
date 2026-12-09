// Thinking turns (THINK_TURN=1, turn clock only; docs/turn-clock.md "Thinking turns").
//
// One of the agent's actions is to spend its turn thinking ("think"). Its body then stands still for THINK_TURNS
// rounds while the world goes on, and one long model call runs in the background (the life's own model, a fresh
// observation, a thinking budget of THINK_TOKENS). It comes back at the decide phase
// THINK_TURNS rounds after the round it started in, also when the call finished early, so every thinker loses the
// same number of rounds; an unfinished call is waited for there until THINK_DEADLINE_S after it began, then dropped.
// With EXCLUSIVE_ACTIONS and THINK_REMEMBER_MAX=0 the reply must set or reaffirm a goal. A thought is optional.
// An urgent salient event (salience.ts) ends it at once: the call is aborted (no other call is made) and what it had
// thought so far is shown on the next turn, as the last complete sentences of the streamed reasoning (thoughtExcerpt),
// or the reply, if it had already come back, is applied and said to be cut short (agent.ts interruptThinking).
//
// This file: the per-world limit on concurrent thinkers (ThinkGate, also the counts for /api/state), the per-agent
// cooldown kept across restarts (ThinkCooldown), the settings check (thinkTurnProblems) and reading the reply.
// The prompt text is in prompt.ts (thinkActionLine, thinkSuffix); the turn itself in agent.ts.
// No import of config.ts here (config.ts imports thinkTurnProblems).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanText } from "../safety.ts";
import { cleanGoal, parseExclusiveReply, parseForget, parseReply, parseRemember } from "./reply.ts";

/** How a thinking turn ended (llm.jsonl kind "think" outcome). */
/** interrupted-kept: an interrupt that kept something (the thought so far, or a reply that had already come back) */
export type ThinkOutcome = "kept" | "interrupted" | "interrupted-kept" | "deadline" | "unreadable" | "error" | "dropped";

export interface ThinkCounts {
  started: number;
  kept: number;
  interrupted: number;
  "interrupted-kept": number;
  deadline: number;
  unreadable: number;
  error: number;
  dropped: number;
  /** refused because THINK_MAX_CONCURRENT thinkers were running (no cooldown charged) */
  refusedFull: number;
  /** refused because the life's adapter was not ready within ADAPTER_WAIT_S (no cooldown charged) */
  refusedAdapter: number;
  /** thinking now (call running or finished and waiting for the return round) */
  running: number;
  /** returns where the decide phase waited for an unfinished call, and the total wait (ms) */
  returnWaits: number;
  returnWaitMs: number;
  /** the thinking nudge (THINK_NUDGE=1, thinknudge.ts): nudges shown, thinking turns started on a nudge's decision, nudges skipped */
  nudgesShown: number;
  nudgesFollowed: number;
  nudgesSkipped: number;
  /** THINK_NUDGE_ON_REPEAT: repeat nudges shown, and thinking turns started on them */
  repeatShown: number;
  repeatFollowed: number;
  /** of those, the ones for a short cycle of 2 or 3 different steps (agent.ts cycleOf) */
  cycleShown: number;
  cycleFollowed: number;
}

/**
 * The thinkers of one world and their counts for /api/state. With a cap (THINK_MAX_CONCURRENT > 0; the study runs
 * without one) a thinker past it is refused at once, never queued: a queue would keep agents standing longer than they
 * were told, depending on GPU load.
 */
/** an interrupted thought this short (in tokens; ~4 characters a token when the server sends no count) is not shown */
export const THINK_PARTIAL_MIN_TOKENS = 20;
/** the excerpt of an interrupted thought shown on the next turn: about this many characters */
export const THINK_PARTIAL_CHARS = 500;
/** THINK_DEADLINE_S at most this: the world waits up to it at a thinker's return round */
export const THINK_DEADLINE_MAX_MS = 300_000;
/** ... and in the recent thoughts, where it would otherwise appear twice: its last sentences up to about this many */
export const THINK_POINTER_CHARS = 200;

/**
 * The last complete sentences of a partial thought, up to about `max` characters, starting at a sentence boundary: the
 * unfinished last sentence is dropped (unless it is all there is), tags are stripped and whitespace collapsed. When even
 * the last sentence is longer than `max`, its end is kept from a word boundary, starting with "...".
 */
export function thoughtExcerpt(text: string, max = THINK_PARTIAL_CHARS): string {
  let t = text.replace(/<\/?think>/gi, " ").replace(/\s+/g, " ").trim();
  if (!t) return "";
  const ends = [...t.matchAll(/[.!?…]["')\]]?(?=\s|$)/g)].map((m) => m.index! + m[0].length);
  if (ends.length) t = t.slice(0, ends.at(-1)).trim();
  if (t.length <= max) return t;
  const tail = t.slice(t.length - max);
  const b = tail.search(/[.!?…]["')\]]?\s+\S/);
  if (b >= 0) {
    const start = tail.slice(b).search(/\s\S/) + b + 1;
    return tail.slice(start).trim();
  }
  const sp = tail.indexOf(" ");
  return `...${(sp >= 0 ? tail.slice(sp + 1) : tail).trim()}`;
}

export class ThinkGate {
  private holders = new Set<object>();
  private c: Omit<ThinkCounts, "running"> = { started: 0, kept: 0, interrupted: 0, "interrupted-kept": 0, deadline: 0, unreadable: 0, error: 0, dropped: 0, refusedFull: 0, refusedAdapter: 0, returnWaits: 0, returnWaitMs: 0, nudgesShown: 0, nudgesFollowed: 0, nudgesSkipped: 0, repeatShown: 0, repeatFollowed: 0, cycleShown: 0, cycleFollowed: 0 };

  /** max: thinkers at once; 0 = no cap */
  constructor(readonly max: number) {}

  /** a slot for a new thinker, or null when `max` are thinking (counted as refusedFull); release() frees it (once) */
  tryAcquire(): { release: () => void } | null {
    if (this.max > 0 && this.holders.size >= this.max) {
      this.c.refusedFull++;
      return null;
    }
    const token = {};
    this.holders.add(token);
    this.c.started++;
    return { release: () => void this.holders.delete(token) };
  }

  refusedAdapter() {
    this.c.refusedAdapter++;
  }

  /** the thinking nudge: one shown, followed (a thinking turn started on that decision) or skipped */
  nudge(what: "shown" | "followed" | "skipped" | "repeatShown" | "repeatFollowed" | "cycleShown" | "cycleFollowed", n = 1) {
    if (what === "shown") this.c.nudgesShown += n;
    else if (what === "followed") this.c.nudgesFollowed += n;
    else if (what === "skipped") this.c.nudgesSkipped += n;
    else this.c[what] += n;
  }

  ended(outcome: ThinkOutcome, returnWaitMs = 0) {
    this.c[outcome]++;
    if (returnWaitMs > 0) {
      this.c.returnWaits++;
      this.c.returnWaitMs += returnWaitMs;
    }
  }

  get running(): number {
    return this.holders.size;
  }

  counts(): ThinkCounts {
    return { ...this.c, running: this.holders.size };
  }
}

/**
 * When this agent's current life last started a thinking turn, as game time (seconds of the server's turn clock, which
 * is continuous across server and agents-service restarts), saved per agent so a restart doesn't make every agent
 * eligible at once. Rounds since = game seconds since / TURN_GAME_S.
 */
export class ThinkCooldown {
  /** game seconds when the current life last started one; null = never */
  at: number | null = null;
  private playerId: number | null = null;

  constructor(private file: string | null) {}

  /** a new life: nothing yet */
  reset(playerId: number) {
    this.playerId = playerId;
    this.at = null;
  }

  /** a resumed life: what was saved for it (nothing if the file is for another life) */
  restore(playerId: number) {
    this.reset(playerId);
    if (!this.file) return;
    try {
      const j = JSON.parse(readFileSync(this.file, "utf8"));
      if (j?.playerId === playerId && typeof j.gameTime === "number") this.at = j.gameTime;
    } catch {
      // no file yet
    }
  }

  started(gameTime: number) {
    this.at = gameTime;
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ playerId: this.playerId, gameTime }));
      renameSync(tmp, this.file);
    } catch (e) {
      console.error("think cooldown not saved", e);
    }
  }

  /** rounds still to wait (0 = it may think now) */
  roundsLeft(gameTimeNow: number, turnGameS: number, cooldownTurns: number): number {
    if (this.at == null || cooldownTurns <= 0) return 0;
    const since = Math.max(0, Math.round((gameTimeNow - this.at) / turnGameS));
    return Math.max(0, cooldownTurns - since);
  }
}

export function thinkCooldownPath(logDir: string, runId: string, agentId: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_");
  return path.join(logDir, "research", "think-cooldown", safe(runId), `${safe(agentId)}.json`);
}

/** The one-action pilot uses the end of a thinking turn to set or reaffirm a goal. */
export function requiresThinkingGoal(exclusiveActions: boolean | undefined, rememberMax: number): boolean {
  return !!exclusiveActions && rememberMax <= 0;
}

/** A thinking reply, read: a thought, a goal, what to remember (at most `rememberMax`), and what it held that isn't done. */
export type ThinkReply =
  | { ok: true; thought: string | null; goal: string | null; remember: string[]; rememberDropped: number; rememberUnusable: boolean; notDone: ("say" | "forget" | "actions")[] }
  | { ok: false; reason: string };

export function readThinkReply(text: string, rememberMax: number, exclusiveActions = false): ThinkReply {
  const p = exclusiveActions ? parseExclusiveReply(text) : parseReply(text);
  if (!p.ok) return { ok: false, reason: p.reason };
  const v = p.value;
  const limit = Math.max(0, rememberMax);
  if (exclusiveActions) {
    // Validate the whole reply before applying anything, including on an interruption.
    const fields = limit > 0 ? ["thought", "goal", "remember"] : ["thought", "goal"];
    for (const [key, value] of Object.entries(v)) {
      if (!fields.includes(key)) return { ok: false, reason: `a thinking turn accepts only ${fields.join(", ")}` };
      if (key === "remember" && Array.isArray(value) && value.every((s) => typeof s === "string")) continue;
      if (typeof value !== "string") return { ok: false, reason: `"${key}" needs text` };
    }
  }
  const thought = cleanText(v.thought, 400) || null;
  const goal = (exclusiveActions ? cleanGoal(v.goal) : cleanText(v.goal, 200)) || null;
  if (requiresThinkingGoal(exclusiveActions, limit) && !goal) return { ok: false, reason: 'a thinking turn requires a nonempty "goal"' };
  const rem = parseRemember(v);
  if (exclusiveActions && !thought && !goal && !rem.texts.length) return { ok: false, reason: "your thinking reply was empty" };
  return {
    ok: true,
    thought,
    goal,
    remember: rem.texts.slice(0, limit),
    rememberDropped: Math.max(0, rem.texts.length - limit),
    rememberUnusable: rem.unusable,
    notDone: [
      ...(typeof v.say === "string" && v.say.trim() ? ["say" as const] : []),
      ...(parseForget(v).length ? ["forget" as const] : []),
      ...(v.action != null || v.actions != null ? ["actions" as const] : []),
    ],
  };
}

type ThinkCfg = {
  thinkTurn?: boolean; turnClock?: boolean; thinkTurns?: number; turnGameS?: number; foodBonusS?: number; thinkDeadlineMs?: number;
  turnDecideTimeoutMs?: number; thinkModel?: string; thinkTokens?: number; thinkAnswerTokens?: number; thinkHint?: boolean;
};

/** Settings that don't fit together (empty = fine; only checked with THINK_TURN=1). Stops the start; study-diff reports them. */
export function thinkTurnProblems(c: ThinkCfg): string[] {
  if (!c.thinkTurn) return c.thinkHint ? ["THINK_HINT=1 with THINK_TURN=0: the hint would offer an action that doesn't exist"] : [];
  const out: string[] = [];
  if (!c.turnClock) out.push("THINK_TURN=1 needs TURN_CLOCK=1 (a thinking turn is counted in the coordinator's rounds)");
  const gameS = (c.thinkTurns ?? 3) * (c.turnGameS ?? 2.4);
  // the prompt says thinking costs less than one food pip: the fastest drain is 4 game s + the per-life bonus per pip
  const pip = 4 + (c.foodBonusS ?? 18);
  if (gameS >= pip) out.push(`THINK_TURNS x TURN_GAME_S (${gameS} game s) is not less than the fastest food drain per pip (${pip} game s): the prompt's food statement would be false`);
  // the return round's wait (before the decide phase, for an unfinished thinking call) is bounded by THINK_DEADLINE_S
  // itself, not by TURN_DECIDE_TIMEOUT_S (ordinary replies take seconds; a thought up to the deadline): at most 5 minutes
  if (c.turnClock && (c.thinkDeadlineMs ?? 0) > THINK_DEADLINE_MAX_MS)
    out.push(`THINK_DEADLINE_S (${(c.thinkDeadlineMs ?? 0) / 1000}) exceeds ${THINK_DEADLINE_MAX_MS / 1000}: the world would wait that long at a thinker's return round`);
  if (!c.thinkModel) out.push("THINK_MODEL is empty (use \"route\" for the life's own model)");
  return out;
}

/**
 * LLM_ORDINARY_THINKING (empty = fine): "on" or "off"; "off" sends enable_thinking false through vLLM's chat template, so
 * it needs the vllm style, and the settings that only apply to a thinking decision must not ask for anything: the cut
 * (LLM_THINK_CUT sentence/paragraph) and the prompt's thinking-budget line (PROMPT_THINKING_LIMIT=1) are refused rather
 * than silently ignored. LLM_REPLY_MAX_TOKENS must leave room for a reply.
 */
export function ordinaryThinkingProblems(c: { llmOrdinaryThinking?: string; llmReasoningStyle?: string; llmThinkCut?: string; llmThinkCutRaw?: string; promptThinkingLimit?: boolean; llmReplyMaxTokens?: number }): string[] {
  const v = c.llmOrdinaryThinking ?? "on";
  if (v !== "on" && v !== "off") return [`LLM_ORDINARY_THINKING must be "on" or "off"; got "${v}"`];
  if (v === "on") return [];
  const out: string[] = [];
  if (c.llmReasoningStyle !== "vllm") out.push("LLM_ORDINARY_THINKING=off needs LLM_REASONING_STYLE=vllm (thinking is switched off through vLLM's chat template)");
  const cut = c.llmThinkCutRaw ?? c.llmThinkCut;
  if (cut && cut !== "hard") out.push(`LLM_ORDINARY_THINKING=off with LLM_THINK_CUT=${cut}: there is no thought to cut; set LLM_THINK_CUT=hard`);
  if (c.promptThinkingLimit) out.push("LLM_ORDINARY_THINKING=off with PROMPT_THINKING_LIMIT=1: the prompt would state a thinking budget that no ordinary turn has");
  if (!(Number.isFinite(c.llmReplyMaxTokens) && (c.llmReplyMaxTokens ?? 0) >= 64)) out.push(`LLM_REPLY_MAX_TOKENS must be at least 64 (a reply alone); got ${c.llmReplyMaxTokens}`);
  return out;
}
