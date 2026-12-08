// An agent's short-term state for the life it is playing, saved to disk so an agents-service restart (crash, deploy,
// hot update) continues the same life with the same memory: recent actions and results, goal, thoughts, pending
// events, and the action list it was running. What the agent chose to remember, whom it knows, its think cooldown and
// its year lines have their own files (kept.ts, people.ts, thinkturn.ts, memory.ts).
//
// Times on the game-paced clock (World.now(): history, goal and thought dates) are stored with the server's game time
// at the save, so a new process (whose game-paced clock has another origin) can shift them into its own frame.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Salient } from "./salience.ts";
import type { SearchResult } from "../game/search.ts";

export interface ResumeState {
  v: 1;
  playerId: number;
  /** wall ms of the save */
  savedAt: number;
  /** the game-paced clock (World.now()) and the server's game time (s; null without the turn clock) at the save */
  now: number;
  gameTime: number | null;
  /** written by a graceful stop (the world was frozen at once), not mid-play */
  clean: boolean;
  /** the body is exactly as the world had it when play stopped (a graceful stop, or the moment the connection dropped) */
  bodyExact?: boolean;
  /** where the character stood, its food and what it held: compared with the world after the restart */
  /** walk: a walk in flight at the save (its start, destination and the path's tiles; x,y is the destination) */
  body: { x: number; y: number; food: number; held: number; walk?: { from: [number, number]; to: [number, number]; path?: [number, number][] } | null } | null;
  history: { t: number; action: string; result: string; n?: number }[];
  historyN: number;
  goal: string | null;
  goalSetAt: number | null;
  lastThought: string | null;
  recentThoughts: { t: number; text: string }[];
  lastAction: string | null;
  lastSaid: string | null;
  lastSearch: SearchResult | null;
  pastLifeNotes: string[];
  lifeTurn0: number | null;
  stageAge: number | null;
  pending: Salient[];
  /** the steps of the action list not yet run when saved (descriptions); [] = none running */
  stepsLeft: string[];
}

export function resumeStatePath(logDir: string, runId: string, agentId: string): string {
  return path.join(logDir, "research", "agent-state", `${runId}-${agentId}.json`);
}

/** atomic write (temp file + rename); never throws */
export function saveResumeState(file: string | null, st: ResumeState): boolean {
  if (!file) return false;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(st));
    renameSync(tmp, file);
    return true;
  } catch (e) {
    console.error("resume state: save failed", (e as Error)?.message ?? e);
    return false;
  }
}

/** the saved state for this player, or null (none, unreadable, another life) */
export function loadResumeState(file: string | null, playerId: number): ResumeState | null {
  if (!file) return null;
  try {
    const st = JSON.parse(readFileSync(file, "utf8")) as ResumeState;
    if (st?.v !== 1 || st.playerId !== playerId || !Array.isArray(st.history)) return null;
    return st;
  } catch {
    return null;
  }
}

/**
 * How far to move a game-paced time saved by another process into this one's frame: the saved process's clock read
 * `savedNow` when the server's game time was `savedGame`; now the server is at `gameNow` and this process's clock reads
 * `nowNow`. k = TIME_SCALE. null: nothing to shift (no game times: without the turn clock the clock is the wall clock).
 */
export function frameShift(savedNow: number, savedGame: number | null | undefined, nowNow: number, gameNow: number | null, k: number): number | null {
  if (savedGame == null || !Number.isFinite(savedGame) || !Number.isFinite(savedNow) || gameNow == null || !(gameNow > 0)) return null;
  const thenInNewFrame = nowNow - (gameNow - savedGame) * 1000 * (k > 0 ? k : 1);
  return thenInNewFrame - savedNow;
}

/**
 * Shift the saved game-paced times into this process's frame: the saved instant was `gameTime` on the server; now the
 * server is at `gameNow` and this process's game-paced clock reads `nowNow`. k = TIME_SCALE (ms of game-paced clock per
 * game ms). Without game times (no turn clock) the clock is the wall clock: nothing to shift.
 */
export function shiftResumeTimes(st: ResumeState, nowNow: number, gameNow: number | null, k: number): ResumeState {
  const d = frameShift(st.now, st.gameTime, nowNow, gameNow, k);
  if (d == null) return st;
  return {
    ...st,
    history: st.history.map((h) => ({ ...h, t: h.t + d })),
    goalSetAt: st.goalSetAt != null ? st.goalSetAt + d : null,
    recentThoughts: st.recentThoughts.map((x) => ({ ...x, t: x.t + d })),
    lifeTurn0: st.lifeTurn0 != null ? st.lifeTurn0 + d : null,
    now: st.now + d,
  };
}
