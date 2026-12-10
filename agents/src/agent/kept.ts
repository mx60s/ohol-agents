// What the agent chose to remember (the reply's "remember"), kept verbatim.
// Replaces the note-taker's yearly notes (memory.ts, now off by default): the
// agent decides what to keep, for any reason. Each entry is the cleaned text
// as written (up to REMEMBER_CHARS) with when it was made; nothing is
// rewritten, filtered or summarised. Up to MEMORY_MAX_ENTRIES (default 25) entries: a new one past
// that drops the oldest unless the agent lets one go ("forget": a number as
// listed in THINGS YOU CHOSE TO REMEMBER, or the exact text). Saved per agent
// for the current life (like known names) so a restart keeps it.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { turnsAgo, type TurnClock } from "./turns.ts";

/** entries kept at once by default (MEMORY_MAX_ENTRIES) */
export const KEPT_MAX = 25;

export interface KeptEntry {
  /** when it was made (World.now ms, the clock turn ages are counted on) */
  t: number;
  text: string;
}

/** what is saved per agent (one file, the current life) */
export interface KeptFile {
  playerId: number;
  entries: KeptEntry[];
  /**
   * the frame the entries' times are on: the saving process's clock (World.now) and the server's game time (s) at the
   * save; with it a new process shifts the times into its own clock (restore). Absent without the turn clock
   */
  frame?: { now: number; gameTime: number; timeScale?: number };
}

/** the clock reading and the server's game time now (KeptMemory.frame) */
export type KeptFrame = () => { now: number; gameTime: number | null; timeScale?: number };

/** already: an exact duplicate, nothing changed; updated (REMEMBER_DEDUP): too close to note `index` (its number in the list), which now holds the new text and time */
export type RememberResult = { kind: "kept"; dropped?: string } | { kind: "already" } | { kind: "empty" } | { kind: "updated"; old: string; index: number };

// --- near-duplicate notes (REMEMBER_DEDUP=1; off by default): a new note that closely matches one already kept
// replaces it in place (same number, new text and time), so a corrected wording wins and the list does not grow. Content words: lower-case words and numbers without function words and
// intention verbs, plural/-ing/-ed endings cut. Near-duplicate = content-word Jaccard >= NEAR_JACCARD and character
// similarity >= NEAR_CHARS, or NEAR_CONTAINED of the shorter note's content words (at least NEAR_CONTAINED_MIN of them)
// are in the longer one (the same note said shorter or longer); never when both name coordinates and they differ (two
// places are two facts).
export const NEAR_JACCARD = 0.55;
export const NEAR_CHARS = 0.78;
export const NEAR_CONTAINED = 0.8;
export const NEAR_CONTAINED_MIN = 8;
const NOTE_STOP = new Set("i me my you your we a an the to of for and or in on at with is are be been am will need needs must should have has can could so more another again some any it its this that there then now first also just".split(" "));
const stemWord = (w: string) => {
  for (const suf of ["ing", "es", "s", "ed"]) if (w.length > 4 && w.endsWith(suf)) return w.slice(0, -suf.length);
  return w;
};
/** a note without a leading "12." the agent may have copied from the list */
const bare = (s: string) => s.replace(/^\s*\d+\.\s*/, "").trim();
export function contentWords(s: string): Set<string> {
  return new Set((bare(s).toLowerCase().match(/[a-z]+|\d+/g) ?? []).filter((w) => !NOTE_STOP.has(w)).map(stemWord));
}
/** Ratcliff-Obershelp similarity of two strings (as Python's difflib.SequenceMatcher.ratio, without its junk heuristic) */
export function charSimilarity(a: string, b: string): number {
  if (!a.length && !b.length) return 1;
  const matches = (x: string, y: string): number => {
    if (!x.length || !y.length) return 0;
    // longest common substring
    let best = 0, bi = 0, bj = 0;
    const prev = new Array(y.length + 1).fill(0);
    for (let i = 1; i <= x.length; i++) {
      let diag = 0;
      for (let j = 1; j <= y.length; j++) {
        const tmp = prev[j];
        prev[j] = x[i - 1] === y[j - 1] ? diag + 1 : 0;
        if (prev[j] > best) { best = prev[j]; bi = i - best; bj = j - best; }
        diag = tmp;
      }
    }
    if (!best) return 0;
    return best + matches(x.slice(0, bi), y.slice(0, bj)) + matches(x.slice(bi + best), y.slice(bj + best));
  };
  return (2 * matches(a, b)) / (a.length + b.length);
}
const coords = (s: string) => new Set((s.match(/\(\s*-?\d+\s*,\s*-?\d+\s*\)/g) ?? []).map((c) => c.replace(/\s+/g, "")));
/** the near-duplicate rule; returns the similarity (the larger of Jaccard and the shorter note's share found in the longer) when it holds, else 0 */
export function nearDuplicate(a: string, b: string): number {
  const A = contentWords(a), B = contentWords(b);
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  const union = A.size + B.size - inter;
  const jac = union ? inter / union : 0;
  const small = Math.min(A.size, B.size);
  const contained = small >= NEAR_CONTAINED_MIN ? inter / small : 0;
  if (jac < NEAR_JACCARD && contained < NEAR_CONTAINED) return 0;
  const ca = coords(a), cb = coords(b);
  if (ca.size && cb.size && ![...ca].some((c) => cb.has(c))) return 0;
  if (contained >= NEAR_CONTAINED) return Math.max(jac, contained);
  return charSimilarity(bare(a).toLowerCase(), bare(b).toLowerCase()) >= NEAR_CHARS ? jac : 0;
}
export type ForgetResult = { ok: true; text: string } | { ok: false; error: string };

export class KeptMemory {
  /** the life (player id) these entries belong to */
  playerId: number | null = null;
  entries: KeptEntry[] = [];

  /** where the entries' times stand against the server's game time, written with each save (null: not recorded) */
  frame: KeptFrame | null = null;

  constructor(readonly file: string | null = null, readonly max = KEPT_MAX) {}

  get texts(): string[] {
    return this.entries.map((e) => e.text);
  }

  /** LIFE_STAGES_CLEAR_NOTES: drop every note made at or before t; returns how many */
  clearBefore(t: number): number {
    const n = this.entries.length;
    this.entries = this.entries.filter((e) => e.t > t);
    if (this.entries.length !== n) this.save();
    return n - this.entries.length;
  }

  /** a new life: nothing remembered */
  reset(playerId: number | null) {
    this.playerId = playerId;
    this.entries = [];
    this.save();
  }

  /**
   * Restore the same life's notes. The frame converter may return a constant time offset (same scale) or
   * a timestamp conversion that also changes the rate at which the saved clock measured time.
   */
  restore(playerId: number, shift?: (savedNow: number, savedGameTime: number, savedScale?: number) => number | ((t: number) => number) | null): boolean {
    this.playerId = playerId;
    this.entries = [];
    if (!this.file) return false;
    try {
      const d = JSON.parse(readFileSync(this.file, "utf8")) as KeptFile;
      if (d?.playerId !== playerId || !Array.isArray(d.entries)) return false;
      const f = d.frame;
      const move = shift && f && Number.isFinite(f.now) && Number.isFinite(f.gameTime) ? shift(f.now, f.gameTime, f.timeScale) : null;
      for (const e of d.entries) if (typeof e?.text === "string" && e.text && Number.isFinite(e.t)) {
        this.entries.push({ t: typeof move === "function" ? move(e.t) : e.t + (move ?? 0), text: e.text });
      }
      this.entries = this.entries.slice(-this.max);
      return true;
    } catch {
      return false;
    }
  }

  toJSON(): KeptFile {
    const f = this.frame?.();
    return { playerId: this.playerId ?? 0, entries: this.entries, ...(f && f.gameTime != null && f.gameTime > 0 ? { frame: { ...f, gameTime: f.gameTime } } : {}) };
  }

  private save() {
    if (!this.file || this.playerId == null) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.toJSON()) + "\n");
      renameSync(tmp, this.file);
    } catch (e) {
      console.error("kept memory save failed", e);
    }
  }

  /**
   * Keep this text (already cleaned) as made at t. An exact duplicate is not added; past max the oldest is dropped.
   * dedup (REMEMBER_DEDUP=1): a near-duplicate of a kept note replaces the most similar one in place (same number).
   */
  remember(text: string, t: number, dedup = false): RememberResult {
    if (!text.trim()) return { kind: "empty" };
    if (this.entries.some((e) => e.text === text)) return { kind: "already" };
    if (dedup) {
      let best = -1, score = 0;
      this.entries.forEach((e, i) => {
        const s = nearDuplicate(text, e.text);
        if (s > score) { score = s; best = i; }
      });
      if (best >= 0) {
        const old = this.entries[best].text;
        this.entries[best] = { t, text };
        this.save();
        return { kind: "updated", old, index: best + 1 };
      }
    }
    this.entries.push({ t, text });
    const dropped = this.entries.length > this.max ? this.entries.shift()!.text : undefined;
    this.save();
    return dropped != null ? { kind: "kept", dropped } : { kind: "kept" };
  }

  /** Let one go: its number as listed (1 = oldest) or its exact text (case and spacing aside). */
  forget(ref: number | string): ForgetResult {
    if (!this.entries.length) return { ok: false, error: "nothing let go: you remember nothing" };
    let i: number;
    if (typeof ref === "number") {
      i = ref - 1;
      if (!Number.isInteger(ref) || i < 0 || i >= this.entries.length) return { ok: false, error: `nothing let go: there is no memory ${ref} (you have ${this.entries.length})` };
    } else {
      const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
      i = this.entries.findIndex((e) => e.text === ref);
      if (i < 0) i = this.entries.findIndex((e) => norm(e.text) === norm(ref));
      if (i < 0) return { ok: false, error: `nothing let go: no memory reads exactly "${ref}"` };
    }
    const [e] = this.entries.splice(i, 1);
    this.save();
    return { ok: true, text: e.text };
  }
}

/** The THINGS YOU CHOSE TO REMEMBER lines, oldest first: "1. (3 turns ago) text". */
export function keptLines(entries: KeptEntry[], now: number, clock: TurnClock, stamp?: (t: number) => string): string[] {
  return entries.map((e, i) => `${i + 1}. (${stamp ? stamp(e.t) : turnsAgo(e.t, now, clock)}) ${e.text}`);
}

/** where an agent's kept memory is saved: LOG_DIR/research/kept-memory/<run>/<agent>.json */
export function keptMemoryPath(logDir: string, runId: string, agentId: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_");
  return path.join(logDir, "research", "kept-memory", safe(runId), `${safe(agentId)}.json`);
}
