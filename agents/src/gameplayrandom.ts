// The game server's gameplay randomness record (server/patches/zzzzzz-turn-gameplay-random.patch). In a turn-clock
// world each server boot seeds the gameplay streams from the terrain seed and a restart count (the epoch) and appends
// one line to mtsGameplayRandomLog.txt in its run dir:
//   MTSGAMESEEDLOG 1 <seed a> <seed b> <epoch> <game time s> <wall time s>
// mtsGameplayRandomEpoch.txt keeps only the latest epoch; this log keeps them all. The agents service copies each new
// line into the run directory as gameplay-random.jsonl (docs/data-format.md), so the history of epochs and the game
// times they started at stays with the run's data.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const RANDOM_LOG_FILE = "mtsGameplayRandomLog.txt";
export const RANDOM_RECORD_FILE = "gameplay-random.jsonl";

export interface GameplayRandomBoot {
  seed: [number, number];
  epoch: number;
  /** the server's game time (s) when the streams were selected: the boot's paused clock */
  gameTime: number;
  /** wall time of that boot (ms) */
  bootAt: number;
}

/** the server's log lines (malformed lines skipped) */
export function parseRandomLog(text: string): GameplayRandomBoot[] {
  const out: GameplayRandomBoot[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length !== 7 || f[0] !== "MTSGAMESEEDLOG" || f[1] !== "1") continue;
    const [a, b, epoch, game, wall] = f.slice(2).map(Number);
    if (![a, b, epoch, game, wall].every(Number.isFinite)) continue;
    out.push({ seed: [a, b], epoch, gameTime: game, bootAt: wall * 1000 });
  }
  return out;
}

const keyOf = (r: { seed: number[]; epoch: number; gameTime: number; bootAt: number }) => `${r.seed.join(" ")}|${r.epoch}|${r.gameTime.toFixed(6)}|${r.bootAt}`;

/**
 * Copies new boots from the server's log (in `worldDir`) into the run dir's record, appending one line per boot not
 * recorded there yet (`write` appends a JSON line to the run dir's file). Returns how many were added. Cheap: the log
 * has one line per server boot.
 */
export class GameplayRandomRecorder {
  private seen: Set<string> | null = null;
  constructor(private worldDir: string, private runDir: string | null, private write: (file: string, rec: unknown) => void) {}

  sync(now = Date.now()): number {
    const src = path.join(this.worldDir, RANDOM_LOG_FILE);
    let text: string;
    try {
      text = readFileSync(src, "utf8");
    } catch {
      return 0;
    }
    if (!this.seen) {
      this.seen = new Set();
      const dst = this.runDir ? path.join(this.runDir, RANDOM_RECORD_FILE) : null;
      if (dst && existsSync(dst)) {
        for (const line of readFileSync(dst, "utf8").split("\n")) {
          try {
            const r = JSON.parse(line);
            if (Array.isArray(r?.seed)) this.seen.add(keyOf(r));
          } catch {
            // a torn last line: ignored
          }
        }
      }
    }
    let added = 0;
    for (const r of parseRandomLog(text)) {
      const k = keyOf(r);
      if (this.seen.has(k)) continue;
      this.seen.add(k);
      this.write(RANDOM_RECORD_FILE, { t: now, ...r });
      added++;
    }
    return added;
  }
}
