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
import { runDirs } from "../monitor/logreader.ts";

export interface ResumeState {
  v: 1;
  playerId: number;
  /** wall ms of the save */
  savedAt: number;
  /** the game-paced clock (World.now()) and the server's game time (s; null without the turn clock) at the save */
  now: number;
  gameTime: number | null;
  /** Scaled World milliseconds per game millisecond when these timestamps were written. */
  timeScale?: number;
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
  lastGoalReminderAt?: number | null;
  /** Absolute server game seconds; absent in older saves and outside turn-clock play. */
  lastReflexGameS?: number;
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
  /** TRACE_FORMAT: this life's conversation and what the harness keeps beside it (agent/trace.ts TraceSaved) */
  trace?: unknown;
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

/** Older state files predate timeScale. Each run session has its own timestamped settings.json. */
export function recordedScaleAt(logDir: string, runId: string, at: number): number | undefined {
  if (!logDir || !Number.isFinite(at)) return undefined;
  try {
    const cutoff = `${runId}-${new Date(at).toISOString().replace(/[:.]/g, "-")}`;
    const dir = runDirs(logDir, runId).filter((d) => path.basename(d) <= cutoff).at(-1);
    if (!dir) return undefined;
    const k = JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8"))?.effective?.config?.timeScale;
    return typeof k === "number" && Number.isFinite(k) && k > 0 ? k : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How far to move a game-paced time saved by another process into this one's frame: the saved process's clock read
 * `savedNow` when the server's game time was `savedGame`; now the server is at `gameNow` and this process's clock reads
 * `nowNow`. k = TIME_SCALE. null: nothing to shift (no game times: without the turn clock the clock is the wall clock).
 */
export function frameShift(savedNow: number, savedGame: number | null | undefined, nowNow: number, gameNow: number | null, k: number): number | null {
  if (savedGame == null || !Number.isFinite(savedGame) || !Number.isFinite(savedNow) || !Number.isFinite(nowNow) || gameNow == null || !Number.isFinite(gameNow) || !(gameNow > 0)) return null;
  const thenInNewFrame = nowNow - (gameNow - savedGame) * 1000 * (k > 0 ? k : 1);
  return thenInNewFrame - savedNow;
}

/** Convert each old timestamp's distance from the save into the new scale, then reanchor it. */
export function restoreTimestamp(saved: Pick<ResumeState, "now" | "gameTime" | "timeScale">, now: number, game: number | null, k: number): ((t: number) => number) | null {
  const scale = Number.isFinite(k) && k > 0 ? k : 1;
  const shift = frameShift(saved.now, saved.gameTime, now, game, scale);
  if (shift == null) return null;
  const before = saved.timeScale;
  if (before == null || !Number.isFinite(before) || before <= 0 || before === scale) return (t) => t + shift;
  const atSave = saved.now + shift;
  return (t) => atSave + (t - saved.now) * scale / before;
}

/**
 * Shift the saved game-paced times into this process's frame: the saved instant was `gameTime` on the server; now the
 * server is at `gameNow` and this process's game-paced clock reads `nowNow`. k = TIME_SCALE (ms of game-paced clock per
 * game ms). Without game times (no turn clock) the clock is the wall clock: nothing to shift.
 */
export function shiftResumeTimes(st: ResumeState, nowNow: number, gameNow: number | null, k: number): ResumeState {
  const move = restoreTimestamp(st, nowNow, gameNow, k);
  if (!move) return st;
  return {
    ...st,
    timeScale: Number.isFinite(k) && k > 0 ? k : 1,
    history: st.history.map((h) => ({ ...h, t: move(h.t) })),
    goalSetAt: st.goalSetAt != null ? move(st.goalSetAt) : null,
    ...(st.lastGoalReminderAt == null ? {} : { lastGoalReminderAt: move(st.lastGoalReminderAt) }),
    recentThoughts: st.recentThoughts.map((x) => ({ ...x, t: move(x.t) })),
    lifeTurn0: st.lifeTurn0 != null ? move(st.lifeTurn0) : null,
    now: move(st.now),
  };
}
