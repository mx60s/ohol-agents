// The pilot's report (docs/pilot.md): reads one run's logs and prints survival, births, food, technology, thinking turns
// and three looks at whether a thinking turn changes what an agent does afterwards.
//
//   npx tsx src/tools/pilot-report.ts [--log-dir ~/ohol-pilot/data/logs] [--run <runId>] [--boot 2000] [--seed 1]
//                                     [--notes <file>]  (the goals and remember notes of thinking turns; default: printed)
//                                     [--json <file>]   (the numbers as JSON)
//
// Sources (docs/data-format.md): the life records (research/lives.snapshot.json + lives.journal.jsonl), llm.jsonl of every
// run dir of the run (decision lines, kind "think", kind "nudge"), events.jsonl (actions, deaths), positions.jsonl
// (population and ages), inventions.jsonl. Files are streamed line by line; observations and reasoning are not kept.
// Intervals are percentile bootstraps over lives (a life's thinking turns stay together).

import { foodShown } from "../agent/compact.ts";
import { createReadStream, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { rotatedFiles } from "../events.ts";
import { checkExclusiveAction, cleanGoal, parseExclusiveReply, parseReply } from "../agent/reply.ts";
import { stepFailed } from "../agent/steps.ts";

const home = (p: string) => p.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
const HOUR = 3600_000;
export const WINDOW = 10;
/** the age from which a life can think (and be nudged), and the age counted as adult */
const THINK_AGE = 3;
const ADULT_AGE = 14;

// ---------- reading

export interface LifeRec {
  lifeId: string; runId: string; agentId: string; playerId: number; bornAt: number; ageAtBirth: number | null; diedAt: number | null; ageAtDeath: number | null;
  deathReason: string | null; lostAt: number | null; motherLifeId: string | null; motherPlayerId: number | null; childLifeIds: string[];
  generation: number; activity?: Record<string, number>; thinkNudge?: { group: string; offset: number } | null;
}

const THINK_CONTEXTS = ["open", "blocked", "scheduled", "repeat", "goal", "hint"] as const;
type ThinkContext = typeof THINK_CONTEXTS[number] | "unknown";

export interface Decision { t: number; round: number | null; nudge: boolean | null; goal: string | null; types: string[]; steps: number; food: number | null; cap: number | null; ok: boolean; exclusiveActions?: boolean; thinkContext?: ThinkContext }
export interface Think {
  t: number; playerId: number; startRound: number | null; endRound: number | null; outcome: string; trigger: string | null; group: string | null; repeatCycle?: boolean;
  reasoningTokens: number | null; partialTokens: number | null; goal: string | null; remember: string[]; thought: string | null; interruptedBy: string | null;
}
export interface Act { t: number; type: string; desc: string; failed: boolean; dist: number; heldAfter: string | null }

export interface RunData {
  runId: string;
  lives: Map<string, LifeRec>;
  decisions: Map<string, Decision[]>;
  thinks: Map<string, Think[]>;
  acts: Map<string, Act[]>;
  /** Ordinary goal actions that reached the turn handler. A valid selection can still be interrupted. */
  goalEvents: { changed: number; unchanged: number };
  /** All goal proposals in complete replies, before the game shortens or deduplicates them. */
  goalProposalLengths: { ordinary: number[]; thinking: number[] };
  /** Failed model calls (which can be retried while the clock is held) produced no choice. */
  failedRequests: number;
  /**
   * Ordinary replies per agent slot (llm.jsonl decisions that came back) and how the run judged them at the time
   * (events.jsonl: "unparseable reply" = unreadable, "invalid action" = read but no valid action; either loses the turn)
   */
  replyQuality: Map<string, { replies: number; unreadable: number; invalid: number }>;
  skipped: number;
  /** [t, alive players seen] per positions snapshot (sampled), and per player [t, age] */
  population: [number, number][];
  ages: Map<number, [number, number][]>;
  inventions: { t: number; item: string }[];
  firstT: number;
  lastT: number;
}

async function* lines(file: string): AsyncGenerator<Record<string, any>> {
  if (!existsSync(file)) return;
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const l of rl) {
    if (!l) continue;
    try {
      yield JSON.parse(l);
    } catch {
      // a torn line
    }
  }
}

/** one file's whole history in a run dir: rotated generations, then the live file */
function generations(dir: string, file: string): string[] {
  return [...rotatedFiles(dir, file).map((f) => path.join(dir, f)), path.join(dir, file)];
}

export function readLives(logDir: string, runId: string): Map<string, LifeRec> {
  const out = new Map<string, LifeRec>();
  const snap = path.join(logDir, "research", "lives.snapshot.json");
  try {
    for (const l of JSON.parse(readFileSync(snap, "utf8")) as LifeRec[]) if (l.runId === runId) out.set(l.lifeId, l);
  } catch {
    // none yet
  }
  const j = path.join(logDir, "research", "lives.journal.jsonl");
  if (existsSync(j)) {
    for (const line of readFileSync(j, "utf8").split("\n")) {
      try {
        const l = JSON.parse(line) as LifeRec;
        if (l.runId === runId) out.set(l.lifeId, l);
      } catch {
        // torn or empty
      }
    }
  }
  return out;
}

/** which life a player id was at time t (a recycled id after a game-server restart is told apart by birth time) */
function lifeIndex(lives: Map<string, LifeRec>) {
  const byPid = new Map<number, LifeRec[]>();
  for (const l of lives.values()) byPid.set(l.playerId, [...(byPid.get(l.playerId) ?? []), l].sort((a, b) => a.bornAt - b.bornAt));
  return (pid: unknown, t: number): string | null => {
    const list = byPid.get(Number(pid));
    if (!list) return null;
    let best: LifeRec | null = null;
    for (const l of list) if (l.bornAt <= t + 60_000) best = l;
    return (best ?? list[0]).lifeId;
  };
}

// Both legacy ordinary replies and long thinking replies put the goal at the top level.
// Require complete JSON even when the legacy game decoder would have repaired a truncated reply.
function recordTopLevelGoal(text: string, lengths: number[]) {
  const raw = parseExclusiveReply(text);
  const goal = raw.ok && cleanGoal(raw.value.goal);
  if (goal) lengths.push(goal.length);
}

function replyFields(text: unknown, exclusive: boolean, bareAction: boolean, lengths: number[]): { goal: string | null; types: string[]; steps: number; ok: boolean } {
  const invalid = { goal: null, types: [], steps: 0, ok: false };
  if (typeof text !== "string") return invalid;
  const p = exclusive ? parseExclusiveReply(text) : parseReply(text);
  if (!p.ok) return invalid;
  if (exclusive) {
    // Match the pilot's ordinary action rules. Never count one part of a rejected mixed reply.
    const checked = checkExclusiveAction(p.value, false, true);
    if ("error" in checked) return invalid;
    const a = checked.action;
    // Validate the shape, but measure the original text even if this pilot rejected the bare form.
    if (a.type === "goal" && a.text) lengths.push(a.text.length);
    if (!bareAction && !("action" in p.value)) return invalid; // first pilot rejected bare options
    return { goal: a.type === "goal" ? a.text ?? null : null, types: [a.type], steps: 1, ok: true };
  }
  const v = p.value as Record<string, any>;
  if (typeof v.goal === "string") recordTopLevelGoal(text, lengths);
  const list = Array.isArray(v.actions) ? v.actions : v.action ? [v.action] : [];
  const types = list.map((a: any) => String(a?.type ?? (a && typeof a === "object" ? Object.keys(a)[0] : "") ?? "").toLowerCase()).filter(Boolean);
  return { goal: typeof v.goal === "string" && v.goal.trim() ? v.goal.trim() : null, types, steps: list.length, ok: true };
}

const cheb = (a: unknown, b: unknown) => (Array.isArray(a) && Array.isArray(b) ? Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) : 0);

export async function readRun(logDir: string, runId: string): Promise<RunData> {
  const lives = readLives(logDir, runId);
  const lifeOf = lifeIndex(lives);
  const d: RunData = { runId, lives, decisions: new Map(), thinks: new Map(), acts: new Map(), goalEvents: { changed: 0, unchanged: 0 }, goalProposalLengths: { ordinary: [], thinking: [] }, failedRequests: 0, replyQuality: new Map(), skipped: 0, population: [], ages: new Map(), inventions: [], firstT: Infinity, lastT: 0 };
  const quality = (id: string) => {
    let q = d.replyQuality.get(id);
    if (!q) d.replyQuality.set(id, (q = { replies: 0, unreadable: 0, invalid: 0 }));
    return q;
  };
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => {
    const a = m.get(k);
    if (a) a.push(v);
    else m.set(k, [v]);
  };
  const dirs = readdirSync(logDir, { withFileTypes: true }).filter((x) => x.isDirectory() && x.name.startsWith(`${runId}-`)).map((x) => x.name).sort();
  for (const dir of dirs.map((x) => path.join(logDir, x))) {
    for (const f of generations(dir, "llm.jsonl")) {
      for await (const r of lines(f)) {
        const t = Number(r.t);
        if (r.kind === "think") {
          const lid = lifeOf(r.playerId, t);
          if (!lid) continue;
          // set.goal is only populated when the goal changed, and can already be truncated.
          // Old thinking turns could keep a goal alongside an ignored world action.
          if (typeof r.reply === "string" && r.error == null && (r.outcome === "kept" || r.outcome === "interrupted-kept"))
            recordTopLevelGoal(r.reply, d.goalProposalLengths.thinking);
          push(d.thinks, lid, {
            t, playerId: Number(r.playerId), startRound: r.startRound ?? null, endRound: r.endRound ?? null, outcome: String(r.outcome), trigger: r.trigger ?? null, group: r.nudgeGroup ?? null, ...(r.repeatCycle ? { repeatCycle: true } : {}),
            reasoningTokens: typeof r.reasoningTokens === "number" ? r.reasoningTokens : null, partialTokens: typeof r.partialTokens === "number" ? r.partialTokens : null,
            goal: r.set?.goal ?? null, remember: Array.isArray(r.set?.remember) ? r.set.remember : [], thought: r.set?.thought ?? null, interruptedBy: r.interruptedBy ?? null,
          });
          continue;
        }
        if (r.kind === "nudge") {
          if (r.outcome === "skipped") d.skipped++;
          continue;
        }
        if (r.kind != null || (typeof r.observation !== "string" && r.error == null)) continue;
        const lid = lifeOf(r.playerId, t);
        if (!lid) continue;
        // either page form: "Food: 12/20" or OBS_COMPACT's "Food: 12 of 20"
        const shown = typeof r.observation === "string" ? foodShown(r.observation) : null;
        const food = shown ? [null, String(shown.food), String(shown.capacity)] : null;
        const exclusiveActions = r.exclusiveActions === true;
        if (r.error != null) {
          d.failedRequests++;
          continue;
        }
        if (typeof r.agentId === "string") quality(r.agentId).replies++;
        const rf = replyFields(r.reply, exclusiveActions, r.bareAction === true, d.goalProposalLengths.ordinary);
        // Old logs, babies and decisions with thinking disabled have no context. Never infer it from nudge flags.
        const thinkContext: ThinkContext = THINK_CONTEXTS.includes(r.thinkContext) ? r.thinkContext : "unknown";
        push(d.decisions, lid, {
          t, round: r.round ?? null, nudge: typeof r.nudge === "boolean" ? r.nudge : null, ...rf,
          ...(exclusiveActions ? { exclusiveActions, thinkContext } : {}), food: food ? Number(food[1]) : null, cap: food ? Number(food[2]) : null,
        });
        d.firstT = Math.min(d.firstT, t);
        d.lastT = Math.max(d.lastT, t);
      }
    }
    for (const f of generations(dir, "events.jsonl")) {
      for await (const e of lines(f)) {
        if (e.kind === "system" && typeof e.agentId === "string" && (e.data?.parseError === true || e.data?.invalidAction === true)) {
          quality(e.agentId)[e.data.parseError === true ? "unreadable" : "invalid"]++;
          continue;
        }
        if (e.kind !== "action" || e.playerId == null) continue;
        const a = e.data?.action;
        if (!a || typeof a !== "object" || a.type === "think" || e.data?.remember != null || e.data?.forget != null) continue;
        const t = Number(e.t);
        const lid = lifeOf(e.playerId, t);
        if (!lid) continue;
        if (a.type === "goal") {
          if (typeof e.data.goalChanged === "boolean") d.goalEvents[e.data.goalChanged ? "changed" : "unchanged"]++;
          continue; // like memory writes, keep this out of physical-action failure rates
        }
        const text = String(e.text ?? "");
        const i = text.indexOf(" -> ");
        const result = i >= 0 ? text.slice(i + 4) : "";
        const desc = i >= 0 ? text.slice(0, i) : text;
        push(d.acts, lid, { t, type: String(a.type), desc, failed: stepFailed(result), dist: cheb(e.data?.from, e.data?.to), heldAfter: typeof e.data?.heldAfter === "string" ? e.data.heldAfter : null });
      }
    }
    let n = 0;
    for (const f of generations(dir, "positions.jsonl")) {
      for await (const p of lines(f)) {
        if (p.kind || !Array.isArray(p.players)) continue;
        const t = Number(p.t);
        if (n++ % 5 === 0) d.population.push([t, p.players.length]);
        for (const pl of p.players) {
          const a = d.ages.get(pl[0]);
          if (!a) d.ages.set(pl[0], [[t, pl[3]]]);
          else if (t - a[a.length - 1][0] > 60_000) a.push([t, pl[3]]);
        }
      }
    }
  }
  for await (const inv of lines(path.join(logDir, "inventions.jsonl"))) if (inv.runId === runId) d.inventions.push({ t: inv.t, item: inv.item });
  for (const l of lives.values()) {
    d.firstT = Math.min(d.firstT, l.bornAt);
    d.lastT = Math.max(d.lastT, l.diedAt ?? l.lostAt ?? l.bornAt);
  }
  return d;
}

/**
 * Lost turns in ordinary replies, per agent slot and overall: unreadable, and read but without a valid action (with
 * EXCLUSIVE_ACTIONS=1 a reply with an extra field, a list or a mixed choice), as the run judged them.
 */
export function replyQualitySection(d: Pick<RunData, "replyQuality">, L: string[], J: Record<string, unknown>) {
  const rows = [...d.replyQuality.entries()].sort(([a], [b]) => a.localeCompare(b));
  const total = rows.reduce((t, [, q]) => ({ replies: t.replies + q.replies, unreadable: t.unreadable + q.unreadable, invalid: t.invalid + q.invalid }), { replies: 0, unreadable: 0, invalid: 0 });
  const rate = (n: number, of: number) => (of ? Math.round((n / of) * 10000) / 10000 : null);
  const pct = (n: number, of: number) => (of ? `${((n / of) * 100).toFixed(1)}%` : "n/a");
  const line = (q: { replies: number; unreadable: number; invalid: number }) =>
    `replies ${q.replies}, unreadable ${q.unreadable} (${pct(q.unreadable, q.replies)}), without a valid action ${q.invalid} (${pct(q.invalid, q.replies)}), turns lost ${pct(q.unreadable + q.invalid, q.replies)}`;
  L.push("", "== REPLY QUALITY ==");
  L.push(`All agents  ${line(total)}`);
  for (const [id, q] of rows) L.push(`  ${id}  ${line(q)}`);
  const withRates = (q: { replies: number; unreadable: number; invalid: number }) => ({ ...q, unreadableRate: rate(q.unreadable, q.replies), invalidRate: rate(q.invalid, q.replies), lostRate: rate(q.unreadable + q.invalid, q.replies) });
  J.replyQuality = { overall: withRates(total), byAgent: Object.fromEntries(rows.map(([id, q]) => [id, withRates(q)])) };
}

// ---------- statistics

/** a seeded generator (mulberry32) */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const mean = (x: number[]) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : NaN);
export function quantile(x: number[], q: number): number {
  if (!x.length) return NaN;
  const s = [...x].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (i - lo);
}

function goalLengths(lengths: number[]) {
  const count = lengths.length;
  return {
    count,
    median: count ? quantile(lengths, 0.5) : null,
    p95: count ? Number(quantile(lengths, 0.95).toFixed(2)) : null,
    max: count ? lengths.reduce((a, b) => Math.max(a, b)) : null,
    over200: lengths.filter((n) => n > 200).length,
  };
}

/** percentile bootstrap of a statistic over clusters (lives): resample clusters with replacement */
export function bootstrap<T>(clusters: T[][], stat: (items: T[]) => number, reps: number, seed: number): [number, number] {
  if (!clusters.length) return [NaN, NaN];
  const r = rng(seed);
  const out: number[] = [];
  for (let i = 0; i < reps; i++) {
    const items: T[] = [];
    for (let k = 0; k < clusters.length; k++) items.push(...clusters[Math.floor(r() * clusters.length)]);
    const v = stat(items);
    if (Number.isFinite(v)) out.push(v);
  }
  return [quantile(out, 0.025), quantile(out, 0.975)];
}

/** difference of group means (a - b) with a bootstrap interval resampling lives within each group */
export function diffCI(a: number[], b: number[], reps: number, seed: number): { a: number; b: number; diff: number; ci: [number, number] } {
  const r = rng(seed);
  const out: number[] = [];
  if (a.length && b.length) {
    for (let i = 0; i < reps; i++) {
      let sa = 0;
      let sb = 0;
      for (let k = 0; k < a.length; k++) sa += a[Math.floor(r() * a.length)];
      for (let k = 0; k < b.length; k++) sb += b[Math.floor(r() * b.length)];
      out.push(sa / a.length - sb / b.length);
    }
  }
  return { a: mean(a), b: mean(b), diff: mean(a) - mean(b), ci: [quantile(out, 0.025), quantile(out, 0.975)] };
}

// ---------- the windows around a thinking turn

export interface WindowStats { goalChange: number; failedShare: number; repeatedFailed: number; multiStep: number; distinctTypes: number; distance: number; itemsGained: number; decisions: number }

/**
 * Metrics of one window: decisions ds (in order), the life's actions between `from` and `to`, the goal held before the
 * window, and the items the life had held before it.
 */
export function windowStats(ds: Decision[], acts: Act[], from: number, to: number, goalBefore: string | null, heldBefore: Set<string>): WindowStats {
  let goal = goalBefore;
  let changes = 0;
  for (const d of ds) {
    if (d.goal && d.goal !== goal) {
      changes++;
      goal = d.goal;
    }
  }
  const a = acts.filter((x) => x.t >= from && x.t < to);
  const failed = a.filter((x) => x.failed);
  const seen = new Set<string>();
  let repeated = 0;
  for (const f of failed) {
    if (seen.has(f.desc)) repeated++;
    seen.add(f.desc);
  }
  const held = new Set(heldBefore);
  let gained = 0;
  for (const x of a) if (x.heldAfter && !held.has(x.heldAfter)) {
    gained++;
    held.add(x.heldAfter);
  }
  return {
    goalChange: ds.length ? changes / ds.length : NaN,
    failedShare: a.length ? failed.length / a.length : NaN,
    repeatedFailed: repeated,
    multiStep: ds.length ? ds.filter((d) => d.steps > 1).length / ds.length : NaN,
    distinctTypes: new Set(ds.flatMap((d) => d.types)).size,
    distance: a.reduce((s, x) => s + x.dist, 0),
    itemsGained: gained,
    decisions: ds.length,
  };
}

export interface ThinkEffect { lifeId: string; trigger: string; before: WindowStats; after: WindowStats; goalSetByThink: boolean; placebo?: boolean }

/** goal running through a life's decisions up to time t */
function goalAt(ds: Decision[], t: number): string | null {
  let g: string | null = null;
  for (const d of ds) {
    if (d.t >= t) break;
    if (d.goal) g = d.goal;
  }
  return g;
}

function heldUntil(acts: Act[], t: number): Set<string> {
  const s = new Set<string>();
  for (const a of acts) {
    if (a.t >= t) break;
    if (a.heldAfter) s.add(a.heldAfter);
  }
  return s;
}

/** (a): the WINDOW decisions before and after each completed thinking turn, and placebo points in lives without one near */
export function thinkEffects(d: RunData): ThinkEffect[] {
  const out: ThinkEffect[] = [];
  for (const [lid, thinks] of d.thinks) {
    const ds = (d.decisions.get(lid) ?? []).sort((a, b) => a.t - b.t);
    const acts = (d.acts.get(lid) ?? []).sort((a, b) => a.t - b.t);
    for (const th of thinks) {
      if (th.outcome !== "kept") continue;
      // the decision that chose it: the last one before the return at or before its start round
      const beforeAll = ds.filter((x) => x.t < th.t);
      const chose = beforeAll.length ? beforeAll[beforeAll.length - 1] : null;
      const before = beforeAll.slice(0, -1).slice(-WINDOW);
      const after = ds.filter((x) => x.t > th.t).slice(0, WINDOW);
      if (before.length < WINDOW / 2 || after.length < WINDOW / 2 || !chose) continue;
      const bStart = before[0].t, bEnd = chose.t;
      const aStart = th.t;
      const nextAfter = ds.find((x) => x.t > after[after.length - 1].t);
      const aEnd = nextAfter ? nextAfter.t : after[after.length - 1].t + 30_000;
      out.push({
        lifeId: lid, trigger: th.trigger ?? "voluntary",
        before: windowStats(before, acts, bStart, bEnd, goalAt(ds, bStart), heldUntil(acts, bStart)),
        after: windowStats(after, acts, aStart, aEnd, th.goal ?? goalAt(ds, th.t), heldUntil(acts, aStart)),
        goalSetByThink: !!th.goal,
      });
    }
  }
  // placebo: every 50th decision of a life, with no thinking turn within 15 decisions either side
  for (const [lid, ds0] of d.decisions) {
    const ds = [...ds0].sort((a, b) => a.t - b.t);
    const acts = (d.acts.get(lid) ?? []).sort((a, b) => a.t - b.t);
    const thinkTs = (d.thinks.get(lid) ?? []).map((x) => x.t);
    for (let i = WINDOW + 1; i + WINDOW < ds.length; i += 50) {
      const lo = ds[Math.max(0, i - 15)].t, hi = ds[Math.min(ds.length - 1, i + 15)].t;
      if (thinkTs.some((t) => t >= lo && t <= hi)) continue;
      const before = ds.slice(i - WINDOW, i), after = ds.slice(i + 1, i + 1 + WINDOW);
      const pivot = ds[i];
      out.push({
        lifeId: lid, trigger: "placebo", placebo: true, goalSetByThink: false,
        before: windowStats(before, acts, before[0].t, pivot.t, goalAt(ds, before[0].t), heldUntil(acts, before[0].t)),
        after: windowStats(after, acts, pivot.t, ds[Math.min(ds.length - 1, i + 1 + WINDOW)].t, goalAt(ds, pivot.t + 1), heldUntil(acts, pivot.t)),
      });
    }
  }
  return out;
}

// ---------- the report

const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "n/a");
const ci = (c: [number, number], d = 2) => `[${f(c[0], d)}, ${f(c[1], d)}]`;

function ageNow(d: RunData, l: LifeRec): number | null {
  if (l.ageAtDeath != null) return l.ageAtDeath;
  const a = d.ages.get(l.playerId);
  if (a?.length) {
    const last = a.filter(([t]) => t >= l.bornAt);
    if (last.length) return last[last.length - 1][1];
  }
  return l.ageAtBirth;
}

function ageAt(d: RunData, pid: number, t: number): number | null {
  const a = d.ages.get(pid);
  if (!a?.length) return null;
  let best: number | null = null;
  for (const [tt, age] of a) {
    if (tt > t) break;
    best = age;
  }
  return best ?? a[0][1];
}

/** game years lived at ages where thinking is possible (3+) */
function thinkYears(d: RunData, l: LifeRec): number {
  const end = ageNow(d, l);
  if (end == null) return 0;
  return Math.max(0, end - Math.max(THINK_AGE, l.ageAtBirth ?? 0));
}

export function report(d: RunData, opts: { boot: number; seed: number; notes?: string | null }): { text: string; json: Record<string, unknown> } {
  const L: string[] = [];
  const J: Record<string, unknown> = { runId: d.runId };
  const lives = [...d.lives.values()];
  const hours = Number.isFinite(d.firstT) ? (d.lastT - d.firstT) / HOUR : 0;
  L.push(`PILOT REPORT  run ${d.runId}`);
  L.push(`span ${Number.isFinite(d.firstT) ? new Date(d.firstT).toISOString() : "?"} .. ${d.lastT ? new Date(d.lastT).toISOString() : "?"} (${f(hours, 1)} h); ${lives.length} lives; ${[...d.decisions.values()].reduce((n, x) => n + x.length, 0)} decisions`);

  // --- survival
  const eves = lives.filter((l) => l.motherPlayerId == null);
  const dead = lives.filter((l) => l.diedAt != null);
  const causes = new Map<string, number>();
  for (const l of dead) {
    const c = (l.deathReason ?? "unknown").replace(/^killed_\d+$/, "killed (animal or person)");
    causes.set(c, (causes.get(c) ?? 0) + 1);
  }
  const ages = dead.map((l) => l.ageAtDeath ?? NaN).filter(Number.isFinite);
  L.push("", "== SURVIVAL ==");
  L.push(`lives started: ${lives.length} (${eves.length} founders, ${lives.length - eves.length} born); alive or lost at the end: ${lives.length - dead.length}`);
  L.push(`deaths: ${dead.length}; by cause: ${[...causes.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(", ") || "none"}`);
  L.push(`age at death: median ${f(quantile(ages, 0.5), 1)}, quartiles ${f(quantile(ages, 0.25), 1)}-${f(quantile(ages, 0.75), 1)}, min ${f(quantile(ages, 0), 1)}, max ${f(quantile(ages, 1), 1)}`);
  const bins = [0, 3, 14, 30, 45, 61];
  L.push(`  ${bins.slice(0, -1).map((b, i) => `${b}-${bins[i + 1] - 1}: ${ages.filter((a) => a >= b && a < bins[i + 1]).length}`).join("   ")}`);
  const popRows: string[] = [];
  if (Number.isFinite(d.firstT)) {
    for (let t = d.firstT; t <= d.lastT; t += HOUR) {
      const alive = lives.filter((l) => l.bornAt <= t && (l.diedAt ?? l.lostAt ?? Infinity) > t).length;
      popRows.push(`${f((t - d.firstT) / HOUR, 0)}h:${alive}`);
    }
  }
  L.push(`population (alive, hourly): ${popRows.join(" ") || "n/a"}`);
  J.survival = { lives: lives.length, founders: eves.length, deaths: dead.length, causes: Object.fromEntries(causes), ageAtDeath: { median: quantile(ages, 0.5), q1: quantile(ages, 0.25), q3: quantile(ages, 0.75) } };

  // --- births
  const born = lives.filter((l) => l.motherPlayerId != null);
  const mothers = lives.filter((l) => l.childLifeIds?.length);
  L.push("", "== BIRTHS ==");
  L.push(`babies born: ${born.length}; mothers: ${mothers.length}; children per mother: mean ${f(mean(mothers.map((m) => m.childLifeIds.length)), 2)}, max ${Math.max(0, ...mothers.map((m) => m.childLifeIds.length))}; births per hour: ${f(born.length / Math.max(hours, 1e-9), 2)}`);
  L.push(`highest generation: ${Math.max(0, ...lives.map((l) => l.generation ?? 1))}`);
  J.births = { born: born.length, mothers: mothers.length };

  // --- food
  const fr = [...d.decisions.values()].flat().filter((x) => x.food != null && x.cap).map((x) => x.food! / x.cap!);
  const starve = dead.filter((l) => /hunger|starv/.test(l.deathReason ?? "")).length;
  const sumAct = (k: string) => lives.reduce((n, l) => n + (l.activity?.[k] ?? 0), 0);
  L.push("", "== FOOD ==");
  L.push(`food at decisions: median ${pct(quantile(fr, 0.5))} of capacity; decisions at a quarter or less: ${pct(fr.filter((x) => x <= 0.25).length / fr.length)}; at zero: ${pct(fr.filter((x) => x === 0).length / fr.length)}`);
  L.push(`starvation deaths: ${starve} of ${dead.length}; eats ${sumAct("eat")}; forage ${sumAct("forage")} (reflex, when starving: ${sumAct("reflexForage")})`);
  J.food = { medianShare: quantile(fr, 0.5), lowShare: fr.filter((x) => x <= 0.25).length / fr.length, starvationDeaths: starve };

  // --- technology
  L.push("", "== TECHNOLOGY ==");
  const invRows: string[] = [];
  const heldRows: string[] = [];
  const acts = [...d.acts.values()].flat().sort((a, b) => a.t - b.t);
  if (Number.isFinite(d.firstT)) {
    for (let t = d.firstT + HOUR; t <= d.lastT + HOUR; t += HOUR) {
      invRows.push(`${f((t - d.firstT) / HOUR, 0)}h:${d.inventions.filter((x) => x.t < t).length}`);
      heldRows.push(`${f((t - d.firstT) / HOUR, 0)}h:${new Set(acts.filter((a) => a.t < t && a.heldAfter).map((a) => a.heldAfter)).size}`);
    }
  }
  L.push(`technology items made (inventions.jsonl, first per run): ${d.inventions.length}; ${d.inventions.slice(0, 30).map((x) => x.item).join(", ")}${d.inventions.length > 30 ? ", ..." : ""}`);
  L.push(`  cumulative by hour: ${invRows.join(" ") || "n/a"}`);
  L.push(`distinct things ever held after an action, cumulative by hour: ${heldRows.join(" ") || "n/a"}`);
  L.push(`uses that changed something (life records' craft count): ${sumAct("craft")}`);
  J.technology = { inventions: d.inventions.length, distinctHeld: new Set(acts.map((a) => a.heldAfter).filter(Boolean)).size };

  // --- thinking turns
  const allThinks = [...d.thinks.entries()].flatMap(([lid, ts]) => ts.map((t) => ({ ...t, lid })));
  const byTrig = (tr: string) => allThinks.filter((t) => (t.trigger ?? "voluntary") === tr);
  const decs = [...d.decisions.values()].flat();
  if (d.failedRequests) L.push(`Failed decision requests excluded from the decision counts  ${d.failedRequests}`);
  J.failedDecisionRequests = d.failedRequests;
  const ordinary = goalLengths(d.goalProposalLengths.ordinary);
  const thinking = goalLengths(d.goalProposalLengths.thinking);
  J.goalProposalLengths = { unit: "UTF-16 code units", includesRepeats: true, ordinary, thinking };
  L.push("", "== PROPOSED GOAL LENGTHS ==");
  L.push("Characters in model replies after whitespace cleanup, before truncation, including repeats (UTF-16).");
  for (const [label, g] of [["Ordinary turns", ordinary], ["Long thinking turns", thinking]] as const) {
    L.push(`${label}  count ${g.count}, median ${g.median ?? "n/a"}, P95 ${f(g.p95 ?? NaN, 1)}, max ${g.max ?? "n/a"}, over 200 characters ${g.over200}`);
  }
  replyQualitySection(d, L, J);
  const exclusive = decs.filter((x) => x.exclusiveActions);
  if (exclusive.length) {
    const choices: Record<string, number> = {};
    for (const x of exclusive) if (x.ok) choices[x.types[0]] = (choices[x.types[0]] ?? 0) + 1;
    const invalid = exclusive.filter((x) => !x.ok).length;
    L.push("", "== ONE ACTION PER TURN ==");
    L.push(`Ordinary decisions ${exclusive.length}, without a valid reply ${invalid}`);
    L.push(`Valid selections by type  ${Object.entries(choices).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}`);
    L.push(`Goal actions recorded by the game  ${d.goalEvents.changed} changed the goal, ${d.goalEvents.unchanged} repeated it`);
    J.exclusiveActions = { decisions: exclusive.length, invalid, choices, goalEvents: d.goalEvents };

    // A valid request to think can still be blocked. Only kind "think" records describe actual turns.
    const contexts = [...THINK_CONTEXTS, "unknown", "unprompted"] as const;
    const selections = Object.fromEntries(contexts.map((k) => [k, { validDecisions: 0, thinkSelections: 0, share: null as number | null }]));
    for (const x of exclusive) {
      if (!x.ok) continue;
      const group = selections[x.thinkContext ?? "unknown"];
      group.validDecisions++;
      if (x.types[0] === "think") group.thinkSelections++;
    }
    const { open, blocked, unprompted } = selections;
    unprompted.validDecisions = open.validDecisions + blocked.validDecisions;
    unprompted.thinkSelections = open.thinkSelections + blocked.thinkSelections;
    L.push("Think selections / valid ordinary decisions by prompt context. Actual thinking turns are counted below.");
    for (const k of contexts) {
      const row = selections[k];
      if (row.validDecisions) row.share = row.thinkSelections / row.validDecisions;
      const label = k === "unprompted" ? "unprompted (open + blocked)" : k;
      L.push(`  ${label}  ${row.thinkSelections}/${row.validDecisions} (${pct(row.share ?? NaN)})`);
    }
    J.thinkSelections = selections;
  }
  const nudgesShown = decs.filter((x) => x.nudge === true).length;
  const years = lives.reduce((n, l) => n + thinkYears(d, l), 0);
  const interrupted = allThinks.filter((t) => t.outcome.startsWith("interrupted"));
  const toks = allThinks.map((t) => t.reasoningTokens ?? t.partialTokens).filter((x): x is number => typeof x === "number");
  const outcomes = new Map<string, number>();
  for (const t of allThinks) outcomes.set(t.outcome, (outcomes.get(t.outcome) ?? 0) + 1);
  L.push("", "== THINKING TURNS ==");
  L.push(`thinking turns: ${allThinks.length} (voluntary ${byTrig("voluntary").length}, after a nudge ${byTrig("nudge").length}); outcomes: ${[...outcomes.entries()].map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
  if (byTrig("repeat").length) L.push(`Thinking turns after a repetition reminder  ${byTrig("repeat").length} (after a short cycle of different steps ${byTrig("repeat").filter((t) => t.repeatCycle).length})`);
  if (byTrig("goal").length) L.push(`Thinking turns after a goal review  ${byTrig("goal").length}`);
  L.push(`per life-year at ages 3+: all ${f(allThinks.length / years, 2)}, voluntary ${f(byTrig("voluntary").length / years, 2)}, after a nudge ${f(byTrig("nudge").length / years, 2)} (${f(years, 1)} life-years)`);
  L.push(`nudges shown ${nudgesShown}, followed ${byTrig("nudge").length} (${pct(byTrig("nudge").length / nudgesShown)}), skipped ${d.skipped}`);
  L.push(`interrupted: ${interrupted.length} (${pct(interrupted.length / allThinks.length)}); thinking tokens per turn: median ${f(quantile(toks, 0.5), 0)}, mean ${f(mean(toks), 0)}, max ${f(quantile(toks, 1), 0)}`);
  const groupOf = (lid: string) => d.lives.get(lid)?.thinkNudge?.group ?? null;
  for (const g of ["nudged", "control"]) {
    const ls = lives.filter((l) => l.thinkNudge?.group === g);
    const y = ls.reduce((n, l) => n + thinkYears(d, l), 0);
    const vt = allThinks.filter((t) => groupOf(t.lid) === g && (t.trigger ?? "voluntary") === "voluntary").length;
    L.push(`  ${g} lives (${ls.length}, ${f(y, 1)} life-years): voluntary thinking turns per life-year ${f(vt / y, 2)}`);
  }
  J.thinking = { total: allThinks.length, voluntary: byTrig("voluntary").length, nudge: byTrig("nudge").length, repeat: byTrig("repeat").length, repeatCycle: byTrig("repeat").filter((t) => t.repeatCycle).length, goal: byTrig("goal").length, outcomes: Object.fromEntries(outcomes), perLifeYear: allThinks.length / years, nudgesShown, followedShare: byTrig("nudge").length / nudgesShown, skipped: d.skipped, interruptedShare: interrupted.length / allThinks.length, medianTokens: quantile(toks, 0.5) };

  // --- (a) before / after
  const eff = thinkEffects(d);
  L.push("", `== EFFECT (a): ${WINDOW} DECISIONS BEFORE vs AFTER A COMPLETED THINKING TURN, within each life ==`);
  L.push("after - before, mean per thinking turn [95% bootstrap interval over lives]; placebo = the same at ordinary decisions with no thinking turn near");
  const metrics: (keyof WindowStats)[] = ["goalChange", "failedShare", "repeatedFailed", "multiStep", "distinctTypes", "distance", "itemsGained"];
  const label: Record<string, string> = { goalChange: "goal changed (share of decisions)", failedShare: "failed actions (share)", repeatedFailed: "repeated identical failed actions", multiStep: "multi-step replies (share)", distinctTypes: "distinct action types", distance: "tiles moved", itemsGained: "new things held" };
  const sets: [string, ThinkEffect[]][] = [["all", eff.filter((e) => !e.placebo)], ["voluntary", eff.filter((e) => e.trigger === "voluntary")], ["nudge", eff.filter((e) => e.trigger === "nudge")], ["repeat", eff.filter((e) => e.trigger === "repeat")], ["goal", eff.filter((e) => e.trigger === "goal")], ["placebo", eff.filter((e) => e.placebo)]];
  L.push(`  ${"".padEnd(36)}${sets.map(([n, s]) => `${n} (n=${s.length}, lives=${new Set(s.map((e) => e.lifeId)).size})`.padEnd(34)).join("")}`);
  const jA: Record<string, unknown> = {};
  for (const m of metrics) {
    const cells: string[] = [];
    for (const [n, s] of sets) {
      const byLife = new Map<string, number[]>();
      for (const e of s) {
        const v = (e.after[m] as number) - (e.before[m] as number);
        if (Number.isFinite(v)) byLife.set(e.lifeId, [...(byLife.get(e.lifeId) ?? []), v]);
      }
      const vals = [...byLife.values()].flat();
      const c = bootstrap([...byLife.values()], mean, opts.boot, opts.seed);
      cells.push(`${f(mean(vals))} ${ci(c)}`.padEnd(34));
      jA[`${m}.${n}`] = { mean: mean(vals), ci: c, n: vals.length };
    }
    L.push(`  ${label[m].padEnd(36)}${cells.join("")}`);
  }
  const real = eff.filter((e) => !e.placebo);
  L.push(`  the thinking turn itself set a new goal: ${pct(real.filter((e) => e.goalSetByThink).length / real.length)} of ${real.length}`);
  J.effectA = jA;

  // --- (b) nudged vs control lives
  L.push("", "== EFFECT (b): NUDGED vs UN-NUDGED LIVES, whole lives (difference nudged - control [95% bootstrap interval]) ==");
  const grp = (g: string) => lives.filter((l) => l.thinkNudge?.group === g);
  const N = grp("nudged"), C = grp("control");
  if (!N.length || !C.length) L.push(`  no comparison: nudged ${N.length}, control ${C.length} lives (THINK_NUDGE_SHARE 0.5 gives both)`);
  else {
    // babies whose outcome is known (dead, or alive and already adult) and who lived to 3, when nudges can begin
    const outcome = (ls: LifeRec[]) => ls.filter((l) => l.motherPlayerId != null)
      .map((l) => ({ age: l.diedAt != null ? l.ageAtDeath ?? 0 : ageNow(d, l) ?? 0, dead: l.diedAt != null }))
      .filter((x) => x.age >= THINK_AGE && (x.dead || x.age >= ADULT_AGE));
    const rows: [string, (ls: LifeRec[]) => number[], number][] = [
      ["reached 14 (babies who reached 3, outcome known)", (ls) => outcome(ls).map((x) => (x.age >= ADULT_AGE ? 1 : 0)), 3],
      ["age at death (dead lives, reached 3)", (ls) => ls.filter((l) => l.diedAt != null && (l.ageAtDeath ?? 0) >= THINK_AGE).map((l) => l.ageAtDeath!), 1],
      ["uses that changed something (craft count)", (ls) => ls.map((l) => l.activity?.craft ?? 0), 1],
      ["children", (ls) => ls.map((l) => l.childLifeIds?.length ?? 0), 2],
      ["failed-action share", (ls) => ls.filter((l) => (l.activity?.actions ?? 0) > 0).map((l) => (l.activity!.failedActions ?? 0) / l.activity!.actions), 3],
      ["thinking turns per life-year (all)", (ls) => ls.filter((l) => thinkYears(d, l) > 0.5).map((l) => (d.thinks.get(l.lifeId)?.length ?? 0) / thinkYears(d, l)), 2],
      ["voluntary thinking turns per life-year", (ls) => ls.filter((l) => thinkYears(d, l) > 0.5).map((l) => (d.thinks.get(l.lifeId) ?? []).filter((t) => (t.trigger ?? "voluntary") === "voluntary").length / thinkYears(d, l)), 2],
    ];
    const jB: Record<string, unknown> = {};
    for (const [name, fn, dp] of rows) {
      const a = fn(N), b = fn(C);
      const r = diffCI(a, b, opts.boot, opts.seed);
      L.push(`  ${name.padEnd(46)} nudged ${f(r.a, dp)} (n=${a.length})  control ${f(r.b, dp)} (n=${b.length})  diff ${f(r.diff, dp)} ${ci(r.ci, dp)}`);
      jB[name] = r;
    }
    J.effectB = jB;
  }

  // --- (c) the goals and notes thinking turns produce
  const notes: string[] = [];
  for (const t of allThinks.sort((a, b) => a.t - b.t)) {
    if (!t.goal && !t.remember.length && !t.thought) continue;
    const age = ageAt(d, t.playerId, t.t);
    notes.push(`${t.lid}  age ${f(age ?? NaN, 1)}  ${t.trigger ?? "voluntary"}  ${t.outcome}${t.interruptedBy ? ` (${t.interruptedBy})` : ""}`);
    if (t.goal) notes.push(`    goal: ${t.goal}`);
    for (const r of t.remember) notes.push(`    remember: ${r}`);
    if (t.thought) notes.push(`    thought: ${t.thought}`);
  }
  L.push("", `== EFFECT (c): WHAT THINKING TURNS PRODUCE (${notes.filter((x) => !x.startsWith(" ")).length} turns with a goal, note or thought) ==`);
  if (opts.notes) {
    writeFileSync(opts.notes, notes.join("\n") + "\n");
    L.push(`  written to ${opts.notes}`);
  } else L.push(...notes.map((x) => `  ${x}`));

  // --- what this can show
  const nThinks = real.length;
  L.push("", "== WHAT A PILOT OF THIS SIZE CAN AND CANNOT SHOW ==");
  L.push(`- ${lives.length} lives, ${nThinks} completed thinking turns with full windows, ${N.length} nudged and ${C.length} un-nudged lives. Intervals resample lives, so a few long lives weigh a lot; with tens of lives they are wide.`);
  L.push("- It can show whether agents take the nudge (share followed), how often they think on their own, what thinking turns write (section c), whether the mechanics work (skips, interrupts, tokens), and large before/after shifts that the placebo rows do not show.");
  L.push("- Before/after (a) is not causal: a thinking turn is chosen at particular moments (after finishing something, when stuck), so the windows differ for that reason too. The placebo rows show drift at ordinary moments; compare against them, not against zero. Nudged thinking turns are closer to an assignment, since the timing comes from the schedule, but the agent still chooses to follow.");
  L.push("- Nudged vs un-nudged lives (b) is a randomised comparison within one world, but lives share the world, families and food, so outcomes are not independent; with this many lives only large differences in survival, children or craft would show. It cannot separate the effect of thinking from the effect of the extra prompt line.");
  L.push("- One world and one seed: nothing here generalises to the study's worlds without the study itself.");
  return { text: L.join("\n"), json: J };
}

async function main() {
  const arg = (k: string) => {
    const i = process.argv.indexOf(`--${k}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const logDir = home(arg("log-dir") ?? "~/ohol-pilot/data/logs");
  let runId = arg("run");
  if (!runId) {
    try {
      runId = JSON.parse(readFileSync(path.join(logDir, "research", "current-run.json"), "utf8")).runId;
    } catch {
      // fall through
    }
  }
  if (!runId) throw new Error(`no run: pass --run <runId> (no ${path.join(logDir, "research", "current-run.json")})`);
  const d = await readRun(logDir, runId);
  const r = report(d, { boot: Number(arg("boot") ?? 2000), seed: Number(arg("seed") ?? 1), notes: arg("notes") ? home(arg("notes")!) : null });
  console.log(r.text);
  if (arg("json")) writeFileSync(home(arg("json")!), JSON.stringify(r.json, null, 1));
}

if (process.argv[1]?.endsWith("pilot-report.ts")) {
  main().catch((e) => {
    console.error(String((e as Error)?.message ?? e));
    process.exit(1);
  });
}
