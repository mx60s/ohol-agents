// The thinking nudge (THINK_NUDGE=1; docs/turn-clock.md "The thinking nudge").
//
// Agents may think when they want (the "think" action, thinkturn.ts). With the nudge on, a share of lives
// (THINK_NUDGE_SHARE) is also asked to now and then: about once every THINK_NUDGE_EVERY_TURNS rounds the observation's
// hint line is replaced by THINK_NUDGE_TEXT. The agent still decides; if it does something else nothing happens.
//
// Which lives are nudged is fixed once per life by a hash of the run id and the life's id, so it is reproducible and
// recorded (lives.jsonl, the life record). Each nudged life gets a phase offset from a hash of its id, so the nudges of
// a world are spread over the rounds instead of all falling on one. A nudge is due on the rounds r where
// (r + offset) mod EVERY == 0; r counts act windows, measured as the server's game time / TURN_GAME_S, so the count
// goes on across restarts. A due nudge is shown on the first decision at or after it where thinking is available by
// every existing rule (age 3 or more, food above a quarter, not wounded or sick, no unheld crying baby, nothing urgent,
// no dangerous animal near, not on cooldown). One that finds no such decision within EVERY / 2 rounds is skipped and
// recorded as skipped. A voluntary think changes nothing here (it only starts the ordinary cooldown). Nudges falling
// before the life is 3, and before its first decision in this process, are not counted at all.
//
// No import of config.ts here (config.ts imports thinkNudgeProblems).

import { createHash } from "node:crypto";

/** The nudge line's default words (THINK_NUDGE_TEXT). */
export const THINK_NUDGE_TEXT = `It may be time to reflect on your goals and what you have learned. Call "think" this round.`;

/** A pilot reminder replaces the usual decision question but still asks for the action in the expected format. */
export const NUDGED_REPLY_FORMAT = "Reply with your chosen action in one JSON object.";

/** the age from which a life can think at length, and so be nudged */
export const NUDGE_MIN_AGE = 3;

export type NudgeGroup = "nudged" | "control";

/** A life's place in the nudge design: its group and phase offset (recorded with the life). */
export interface NudgeAssignment {
  group: NudgeGroup;
  /** rounds added before the modulo (0 .. every-1) */
  offset: number;
  every: number;
  /** the hash value the group was drawn from (0 <= u < 1): nudged when u < share */
  u: number;
  share: number;
}

export type NudgeCfg = { thinkNudge?: boolean; thinkNudgeEveryTurns?: number; thinkNudgeShare?: number; thinkNudgeText?: string };

/** a number in [0, 1) from the first 6 bytes of sha256(text) */
export function unitHash(text: string): number {
  const h = createHash("sha256").update(text).digest();
  return h.readUIntBE(0, 6) / 2 ** 48;
}

/** The life's id as the life records name it (lives.ts lifeIdOf). */
export function nudgeLifeId(runId: string, playerId: number): string {
  return `${runId}:${playerId}`;
}

/** Group and offset of one life; null when the nudge is off. */
export function nudgeAssignment(cfg: NudgeCfg, runId: string, playerId: number): NudgeAssignment | null {
  if (!cfg.thinkNudge) return null;
  const every = Math.max(2, Math.floor(cfg.thinkNudgeEveryTurns ?? 50));
  const share = Math.min(1, Math.max(0, cfg.thinkNudgeShare ?? 1));
  const lifeId = nudgeLifeId(runId, playerId);
  const u = unitHash(`nudge-group|${runId}|${lifeId}`);
  const offset = Math.floor(unitHash(`nudge-offset|${lifeId}`) * every);
  return { group: u < share ? "nudged" : "control", offset, every, u, share };
}

/** What a decision's check of the schedule found. */
export interface NudgeCheck {
  /** show the nudge line on this decision */
  show: boolean;
  /** the round it was due at (when shown) */
  dueRound: number | null;
  /** due rounds given up on this check (no decision with thinking available within EVERY / 2 rounds) */
  skipped: number[];
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/**
 * One nudged life's schedule. check() is called once per decision with the round, the age and whether thinking is
 * available on this decision; it says whether to show the nudge and which due rounds were skipped.
 */
export class NudgeSchedule {
  /** the latest due round already dealt with (shown, skipped or not counted); null = not checked yet */
  private handled: number | null = null;

  /** roundsPerYear: rounds in one game year (60 / TURN_GAME_S) */
  constructor(readonly every: number, readonly offset: number, readonly roundsPerYear = 25) {}

  /** the latest due round at or before r */
  dueAt(r: number): number {
    return r - mod(r + this.offset, this.every);
  }

  get waitLimit(): number {
    return Math.floor(this.every / 2);
  }

  check(round: number, age: number, available: boolean): NudgeCheck {
    const latest = this.dueAt(round);
    const out: NudgeCheck = { show: false, dueRound: null, skipped: [] };
    // the first check of this life (in this process): nudges that fell due before it are not counted
    if (this.handled == null) this.handled = latest < round ? latest : latest - this.every;
    // more than a few periods since the last check (a long wait): only the last few are looked at
    if ((latest - this.handled) / this.every > 4) this.handled = latest - 4 * this.every;
    for (let d = this.handled + this.every; d <= latest; d += this.every) {
      // the life's age when this nudge fell due: under 3 it doesn't count
      const ageThen = age - (round - d) / this.roundsPerYear;
      if (ageThen < NUDGE_MIN_AGE) {
        this.handled = d;
        continue;
      }
      if (round - d > this.waitLimit) {
        out.skipped.push(d);
        this.handled = d;
        continue;
      }
      if (available) {
        out.show = true;
        out.dueRound = d;
        this.handled = d;
      }
      // else: still waiting for a decision where thinking is available
    }
    return out;
  }
}

/** THINK_NUDGE settings that don't fit (empty = fine). Stops the start; study-diff reports them. */
export function thinkNudgeProblems(c: NudgeCfg & { thinkTurn?: boolean; turnClock?: boolean }): string[] {
  if (!c.thinkNudge) return [];
  const out: string[] = [];
  if (!c.thinkTurn) out.push("THINK_NUDGE=1 with THINK_TURN=0: the nudge would ask for an action that doesn't exist");
  const every = c.thinkNudgeEveryTurns;
  if (!(Number.isFinite(every) && (every ?? 0) >= 2)) out.push(`THINK_NUDGE_EVERY_TURNS must be a number of rounds, at least 2; got ${every}`);
  const share = c.thinkNudgeShare;
  if (!(Number.isFinite(share) && (share as number) >= 0 && (share as number) <= 1)) out.push(`THINK_NUDGE_SHARE must be a number between 0 and 1; got ${share}`);
  if (!(c.thinkNudgeText ?? "").trim()) out.push("THINK_NUDGE_TEXT is empty");
  return out;
}

/**
 * THINK_NUDGE_ON_REPEAT (off by default): the line that replaces the hint after N identical decisions that changed
 * nothing, in two wordings (THINK_NUDGE_REPEAT_WORDING a|b), and the sentence added to the thinking call's prompt. N counts
 * decisions (a wait of several turns is one), so the lines say "times", never "turns".
 */
export const REPEAT_TEXT = {
  line: (wording: "a" | "b", n: number, desc: string) =>
    wording === "b"
      ? `You have done the same thing (${desc}) ${n} times in a row and nothing has changed. You could stop and think it over ("think").`
      : `You have tried the same thing ${n} times in a row and nothing has changed. It may help to stop and think: call "think" this round.`,
  thinkSentence: (desc: string, n: number) => `You have done the same thing (${desc}) ${n} times in a row, and nothing has changed.`,
  /** a short cycle of different steps that undo each other (agent.ts cycleOf) */
  cycleLine: (wording: "a" | "b", n: number, desc: string) =>
    wording === "b"
      ? `You have gone round the same steps (${desc}) ${n} times and nothing has changed. You could stop and think it over ("think").`
      : `You have repeated the same few steps ${n} times and nothing has changed. It may help to stop and think: call "think" this round.`,
  cycleThinkSentence: (desc: string, n: number) => `You have gone round the same steps (${desc}) ${n} times, and nothing has changed.`,
};
