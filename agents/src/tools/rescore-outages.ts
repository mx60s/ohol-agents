// Re-score a run's lives under the validity rule (docs/data-format.md "Validity") from its logs alone, read-only:
// events.jsonl (births, deaths, lost connections, reconnects, "too slow"), llm.jsonl and its rotated parts (each
// decision's round, reply or error), positions.jsonl (one line per act window: turn, game time, who was in the world),
// outages.jsonl (pauses). For runs recorded before the rule existed (their lives were flagged by "alive during an
// outage pause").
//
//   npx tsx src/tools/rescore-outages.ts <run log dir> [--json]
//
// Per life: missed turns = act windows it was in the world for whose round its decision failed (an llm.jsonl error
// row with that round and no reply) or was dropped as too slow; disconnects and whether the same body came back (a
// reconnect event to the same player id before its death or the end of the logs, at the position it had); a hunger
// death within HUNGER_AFTER_TURNS act windows of a missed turn. A pause still on at the end of the logs leaves its
// lives "away": reported, not flagged (they may still come back).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { HUNGER_AFTER_TURNS, MISSED_TURNS_FLAG } from "../lives.ts";

type Row = Record<string, any>;

function jsonl(file: string): Row[] {
  if (!existsSync(file)) return [];
  const out: Row[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a torn last line of a live log
    }
  }
  return out;
}

export interface LifeScore {
  lifeId: string;
  agentId: string;
  playerId: number;
  bornAt: number;
  diedAt: number | null;
  deathReason: string | null;
  missedTurns: number;
  missedRounds: number[];
  disconnects: number;
  restored: number;
  /** still out of reach at the end of the logs (a pause still on) */
  away: boolean;
  pausesLived: number;
  reasons: string[];
}

export interface Rescore {
  lives: LifeScore[];
  flagged: number;
  oldRuleFlagged: number | null;
  byReason: Record<string, number>;
  pauses: { since: number; pausedAt: number; resumedAt: number | null; stretchS: number; windowsInStretch: number; gameSInStretch: number }[];
}

export function rescore(dir: string): Rescore {
  const events = jsonl(path.join(dir, "events.jsonl"));
  const llmFiles = readdirSync(dir).filter((f) => /^llm(\..*)?\.jsonl$/.test(f)).sort();
  const llm = llmFiles.flatMap((f) => jsonl(path.join(dir, f)));
  const windows = jsonl(path.join(dir, "positions.jsonl")).filter((r) => typeof r.turn === "number");
  const outages = jsonl(path.join(dir, "outages.jsonl"));
  const runId = path.basename(dir).replace(/-\d{4}-\d{2}-\d{2}T.*$/, "");

  // lives from births; deaths, lost connections, reconnects
  const lives = new Map<string, LifeScore>();
  const key = (agentId: string, pid: number) => `${agentId}|${pid}`;
  const current = new Map<string, LifeScore>(); // agentId -> life
  for (const e of events) {
    const pid = Number(e.data?.playerId ?? e.playerId);
    if (e.kind === "birth" && e.agentId) {
      const l: LifeScore = { lifeId: `${runId}:${pid}`, agentId: e.agentId, playerId: pid, bornAt: e.t, diedAt: null, deathReason: null, missedTurns: 0, missedRounds: [], disconnects: 0, restored: 0, away: false, pausesLived: 0, reasons: [] };
      const prev = current.get(e.agentId);
      if (prev && prev.away && prev.diedAt == null) prev.reasons.push("not-restored");
      lives.set(key(e.agentId, pid), l);
      current.set(e.agentId, l);
    } else if (e.kind === "death" && e.agentId) {
      const l = lives.get(key(e.agentId, pid));
      if (l) {
        l.diedAt = e.t;
        l.deathReason = String(e.data?.reason ?? "").replace(/^reason_/, "");
        l.away = false;
      }
    } else if (e.kind === "system" && e.agentId && / lost connection$/.test(e.text)) {
      const l = current.get(e.agentId);
      if (l && l.diedAt == null) {
        l.disconnects++;
        l.away = true;
      }
    } else if (e.kind === "system" && e.agentId && e.data?.reconnect === true) {
      const l = lives.get(key(e.agentId, pid));
      if (l && l.away) {
        l.away = false;
        l.restored++;
      }
    }
  }

  // missed turns: a failed or dropped decision for a round whose act window ran
  const failedRound = new Map<string, Set<number>>(); // agentId|pid -> rounds with an error and no reply
  const okRound = new Map<string, Set<number>>();
  for (const r of llm) {
    if (r.kind || typeof r.round !== "number" || !r.agentId) continue;
    const k = key(r.agentId, Number(r.playerId));
    const m = r.error != null && r.reply == null ? failedRound : okRound;
    if (!m.has(k)) m.set(k, new Set());
    m.get(k)!.add(r.round);
  }
  const windowTimes = windows.map((w) => w.t as number);
  const actIndexAt = (t: number) => {
    let lo = 0, hi = windowTimes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (windowTimes[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo; // act windows ended by t
  };
  const ranRounds = new Set(windows.map((w) => w.turn as number));
  for (const [k, rounds] of failedRound) {
    const l = lives.get(k);
    if (!l) continue;
    for (const n of rounds) if (ranRounds.has(n) && !okRound.get(k)?.has(n)) l.missedRounds.push(n);
  }
  // too slow: the reply missed the decide phase and an act window ran without it (the old coordinator)
  for (const e of events) {
    if (e.kind !== "system" || e.data?.tooSlow !== true || !e.agentId) continue;
    const l = lives.get(key(e.agentId, Number(e.playerId)));
    if (!l) continue;
    // the round whose decide phase it missed: the next act window after the event (only if one ran in that turn)
    const i = actIndexAt(e.t);
    const w = windows[i];
    if (w && w.t - e.t < 60_000) l.missedRounds.push(w.turn);
  }
  const windowByTurn = new Map(windows.map((w, i) => [w.turn as number, i]));
  for (const l of lives.values()) {
    l.missedRounds = [...new Set(l.missedRounds)].sort((a, b) => a - b);
    l.missedTurns = l.missedRounds.length;
    if (l.missedTurns >= MISSED_TURNS_FLAG) l.reasons.push("missed-turns");
    if (l.diedAt != null && /hunger/.test(l.deathReason ?? "") && l.missedRounds.length) {
      const lastMissed = windowByTurn.get(l.missedRounds.at(-1)!) ?? -Infinity;
      if (actIndexAt(l.diedAt) - (lastMissed + 1) <= HUNGER_AFTER_TURNS) l.reasons.push("hunger-after-missed-turns");
    }
  }

  // pauses: the failing stretch before each, and who lived through it
  const pauses: Rescore["pauses"] = [];
  const paused = outages.filter((o) => o.event === "paused");
  for (const p of paused) {
    const res = outages.find((o) => o.event === "resumed" && o.pausedAt === p.t) ?? null;
    const inStretch = windows.filter((w) => w.t > p.since && w.t <= p.t + 60_000 && w.t < (res?.t ?? Infinity));
    const g0 = windows.filter((w) => w.t <= p.since).at(-1)?.gameTime ?? null;
    const g1 = inStretch.at(-1)?.gameTime ?? g0;
    pauses.push({ since: p.since, pausedAt: p.t, resumedAt: res?.t ?? null, stretchS: Math.round((p.t - p.since) / 1000), windowsInStretch: inStretch.length, gameSInStretch: g0 != null && g1 != null ? Math.round((g1 - g0) * 1000) / 1000 : NaN });
    for (const l of lives.values()) if (l.bornAt <= p.t && (l.diedAt ?? Infinity) >= p.t) l.pausesLived++;
  }
  // position check on each reconnect against the last act window before it
  for (const e of events) {
    if (e.kind !== "system" || e.data?.reconnect !== true || !e.agentId) continue;
    const pid = Number(e.data.playerId);
    const l = lives.get(key(e.agentId, pid));
    const before = windows[actIndexAt(e.t) - 1];
    const pl = before?.players?.find((x: number[]) => x[0] === pid);
    // a body that was walking may have been mid-path (the position log interpolates), and a carried baby moves with its
    // carrier: only one standing on its own is compared
    const carried = before?.players?.some((x: number[]) => x[4] === -pid);
    if (l && pl && pl[5] === 0 && !carried && (pl[1] !== e.data.x || pl[2] !== e.data.y) && !l.reasons.includes("restored-changed")) l.reasons.push("restored-changed");
  }

  const all = [...lives.values()];
  const byReason: Record<string, number> = {};
  for (const l of all) for (const r of new Set(l.reasons)) byReason[r] = (byReason[r] ?? 0) + 1;
  // the old rule's flags, from the life store (snapshot, then the journal's later lines) if the run kept them
  let oldRuleFlagged: number | null = null;
  const research = path.join(dir, "..", "research");
  const last = new Map<string, Row>();
  try {
    const snap = JSON.parse(readFileSync(path.join(research, "lives.snapshot.json"), "utf8"));
    for (const r of Array.isArray(snap) ? snap : Object.values(snap.lives ?? snap)) if ((r as Row).runId === runId) last.set((r as Row).lifeId, r as Row);
  } catch {
    // no snapshot
  }
  for (const r of jsonl(path.join(research, "lives.journal.jsonl"))) if (r.runId === runId) last.set(r.lifeId, r);
  if (last.size) oldRuleFlagged = [...last.values()].filter((r) => r.validForStudy === false).length;
  return { lives: all, flagged: all.filter((l) => l.reasons.length).length, oldRuleFlagged, byReason, pauses };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: rescore-outages.ts <run log dir> [--json]");
    process.exit(2);
  }
  const r = rescore(dir);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log(`${r.lives.length} lives; flagged under the rule: ${r.flagged}${r.oldRuleFlagged != null ? ` (the old rule: ${r.oldRuleFlagged})` : ""}`);
    console.log(`reasons: ${Object.keys(r.byReason).length ? Object.entries(r.byReason).map(([k, v]) => `${k} ${v}`).join(", ") : "none"}`);
    for (const p of r.pauses) {
      console.log(`pause at ${new Date(p.pausedAt).toISOString()}: failing ${p.stretchS} s before it, ${p.windowsInStretch} act window(s) in that stretch (${p.gameSInStretch} game s), ${p.resumedAt ? `resumed after ${Math.round((p.resumedAt - p.pausedAt) / 60_000)} min` : "still paused"}`);
    }
    for (const l of r.lives) {
      if (!l.reasons.length && !l.missedTurns && !l.away) continue;
      console.log(`  ${l.lifeId} (${l.agentId}): missed ${l.missedTurns} turn(s)${l.missedRounds.length ? ` [rounds ${l.missedRounds.join(", ")}]` : ""}, ${l.disconnects} disconnect(s), ${l.restored} restored${l.away ? ", away at the end of the logs" : ""}${l.diedAt ? `, died (${l.deathReason})` : ""}${l.reasons.length ? ` -> FLAGGED: ${l.reasons.join(", ")}` : ""}`);
    }
  }
}
