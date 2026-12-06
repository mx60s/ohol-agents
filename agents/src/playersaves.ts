// The game server's player saves (player-saves.patch, mtsPlayerSaves=1): playerSaves.txt in its run dir lists the living
// players it keeps across restarts, one "P <email> <id> ..." line each (the email %XX-escaped). Only the email and the
// player id are read here: a resumed run uses them to find restored bodies that belong to no open life of ours (a body
// whose life our records saw die, rolled back by a kill -9 within the save interval), so their slots log in at once and
// end them (agent.ts endRolledBack) instead of leaving them standing unplayed.

import { readFileSync } from "node:fs";
import path from "node:path";

export const PLAYER_SAVES_FILE = "playerSaves.txt";

/** the (email, player id) of each saved player; [] for anything unreadable */
export function parsePlayerSaves(text: string): { email: string; playerId: number }[] {
  const out: { email: string; playerId: number }[] = [];
  const lines = text.split("\n");
  if (!/^MTSPLAYERSAVE \d+ /.test(lines[0] ?? "")) return out;
  for (const line of lines.slice(1)) {
    const m = line.match(/^P (\S+) (\d+) /);
    if (!m) continue;
    let email: string;
    try {
      email = m[1] === "-" ? "" : m[1].replace(/%([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    } catch {
      continue;
    }
    if (email) out.push({ email, playerId: Number(m[2]) });
  }
  return out;
}

/** the saved players in a run dir, or [] (no saves, unreadable) */
export function readPlayerSaves(dir: string): { email: string; playerId: number }[] {
  try {
    return parsePlayerSaves(readFileSync(path.join(dir, PLAYER_SAVES_FILE), "latin1"));
  } catch {
    return [];
  }
}
