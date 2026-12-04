// Replays logged decisions (llm.jsonl) in both observation layouts (OBS_LAYOUT, observe.ts), for the cache-layout
// measurement (docs/study-config.md, "Observation layout").
//
//   npx tsx src/tools/layout-replay.ts sequences <out.jsonl> <log dir>...   one line per agent life: its turns in both layouts
//   npx tsx src/tools/layout-replay.ts check <log dir>...                   facts equal, byte round trip, shared prefix
//   npx tsx src/tools/layout-replay.ts validity <replies.jsonl>             parseReply + checkActions on replayed replies
//
// A logged observation is parsed back into blocks (layout.ts) and rendered in each layout. Each life's decisions get
// turn numbers: the first from the age (turns lived this life, as the agent's epoch does), later ones by the gap
// that best lines up the stamped lines of consecutive observations (an agent can skip turns: walks, waits, babies).

import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { renderObservation, type ObsLayout } from "../agent/observe.ts";
import { observationFacts, parseObservation, stampClockForTurns } from "../agent/layout.ts";
import { systemPromptFor } from "../agent/prompt.ts";
import { USER_SUFFIX } from "../agentspec.ts";
import { checkActions, parseReply } from "../agent/reply.ts";

export interface LoggedDecision {
  t: number;
  agentId: string;
  playerId: number;
  lifeIndex?: number;
  observation: string;
  reply?: string;
}

export interface ReplayTurn {
  turn: number;
  gap: number;
  current: string;
  stable: string;
  reply?: string;
}

/** the decisions of each agent life (run dir, agent, player), oldest first */
export function lifeSequences(logDirs: string[]): { key: string; decisions: LoggedDecision[] }[] {
  const by = new Map<string, LoggedDecision[]>();
  for (const dir of logDirs) {
    const f = path.join(dir, "llm.jsonl");
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const r = JSON.parse(line);
      if (typeof r.observation !== "string" || !r.observation || r.observation.startsWith("You have no body")) continue;
      const key = `${path.basename(dir)}|${r.agentId}|${r.playerId}`;
      if (!by.has(key)) by.set(key, []);
      by.get(key)!.push(r);
    }
  }
  return [...by].map(([key, decisions]) => ({ key, decisions: decisions.sort((a, b) => a.t - b.t) }));
}

/** turns lived this life from the YOU section ("Age 15.6", an Eve appears at 14), 25 turns a year */
function lifeTurnFromText(obs: string, turnsPerYear = 25): number {
  const age = Number(/^Age ([\d.]+) of at most/m.exec(obs)?.[1] ?? 0);
  const eve = /, an Eve \(first of a family\)\./.test(obs);
  return Math.max(0, Math.round((age - (eve ? 14 : 0)) * turnsPerYear));
}

/** stamped facts only (the lines whose meaning depends on the turn) */
const stamped = (facts: string[]) => facts.filter((f) => f.includes("@"));

/** the gap (1..maxGap turns) after which most stamped lines of `a` (at turn n) read the same in `b` */
export function bestGap(a: string, n: number, b: string, maxGap = 12): number {
  const fa = new Set(stamped(observationFacts(a, "current", n).facts));
  let best = 1, bestHits = -1;
  for (let d = 1; d <= maxGap; d++) {
    const hits = stamped(observationFacts(b, "current", n + d).facts).filter((f) => fa.has(f)).length;
    if (hits > bestHits) [best, bestHits] = [d, hits];
  }
  return best;
}

export function replayLife(decisions: LoggedDecision[]): ReplayTurn[] {
  const out: ReplayTurn[] = [];
  let turn = 0;
  decisions.forEach((d, i) => {
    const gap = i === 0 ? 0 : bestGap(decisions[i - 1].observation, turn, d.observation);
    turn = i === 0 ? lifeTurnFromText(d.observation) : turn + gap;
    const blocks = parseObservation(d.observation, turn);
    const s = stampClockForTurns(turn);
    out.push({ turn, gap, current: renderObservation(blocks, "current", s), stable: renderObservation(blocks, "stable", s), reply: d.reply });
  });
  return out;
}

/** length of the common leading text */
export function sharedPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** the study's system prompt (deploy/study/shared.env: new baseline, no craft macro, 4 steps, 18 s food bonus, turn clock 2.4 s) */
export function studySystemPrompt(): string {
  return systemPromptFor({ promptBaseline: "new", craftMacro: false, actionListMax: 4, foodBonusS: 18, turnClock: true, turnGameS: 2.4, timeScale: 1, llmReasoningCap: true, llmReasoningMaxTokens: 400, promptThinkingLimit: false } as never);
}

/** what one layout's consecutive prompts share: sum of common leading characters / sum of prompt characters (turns 2+) */
export function prefixShare(lives: ReplayTurn[][], layout: ObsLayout, system = studySystemPrompt()): { shared: number; total: number; share: number; obsShare: number } {
  let shared = 0, total = 0, obsShared = 0, obsTotal = 0;
  for (const life of lives)
    for (let i = 1; i < life.length; i++) {
      const a = life[i - 1][layout] + "\n\n" + USER_SUFFIX, b = life[i][layout] + "\n\n" + USER_SUFFIX;
      const p = sharedPrefix(a, b);
      shared += system.length + p;
      total += system.length + b.length;
      obsShared += p;
      obsTotal += b.length;
    }
  return { shared, total, share: shared / total, obsShare: obsShared / obsTotal };
}

function logDirsFrom(args: string[]): string[] {
  const dirs: string[] = [];
  for (const a of args) {
    if (existsSync(path.join(a, "llm.jsonl"))) dirs.push(a);
    else if (existsSync(a)) for (const d of readdirSync(a)) if (existsSync(path.join(a, d, "llm.jsonl"))) dirs.push(path.join(a, d));
  }
  return dirs;
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "sequences") {
    const [out, ...dirs] = args;
    const lives = lifeSequences(logDirsFrom(dirs));
    const system = studySystemPrompt();
    const rows = lives.map(({ key, decisions }) => ({ key, system, suffix: USER_SUFFIX, turns: replayLife(decisions) }));
    writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    console.log(`${rows.length} lives, ${rows.reduce((s, r) => s + r.turns.length, 0)} turns -> ${out}`);
  } else if (cmd === "check") {
    const lives = lifeSequences(logDirsFrom(args));
    let n = 0, roundTrip = 0, equal = 0;
    const replays: ReplayTurn[][] = [];
    for (const { decisions } of lives) {
      const r = replayLife(decisions);
      replays.push(r);
      r.forEach((t, i) => {
        n++;
        if (t.current === decisions[i].observation) roundTrip++;
        if (JSON.stringify(observationFacts(t.current, "current", t.turn)) === JSON.stringify(observationFacts(t.stable, "stable"))) equal++;
      });
    }
    const gaps = replays.flatMap((r) => r.slice(1).map((t) => t.gap));
    console.log(JSON.stringify({ lives: lives.length, observations: n, byteRoundTrip: roundTrip, factsEqual: equal, gapHistogram: gaps.reduce((h: Record<number, number>, g) => ((h[g] = (h[g] ?? 0) + 1), h), {}) }));
    for (const layout of ["current", "stable"] as const) console.log(layout, JSON.stringify(prefixShare(replays, layout)));
  } else if (cmd === "validity") {
    // replies.jsonl: {"reply": "<model text>", ...} per line; counts parseable and acted-on replies as the harness does
    let n = 0, parsed = 0, valid = 0;
    for (const line of readFileSync(args[0], "utf8").split("\n")) {
      if (!line.trim()) continue;
      const r = JSON.parse(line);
      n++;
      const p = parseReply(r.reply ?? "");
      if (!p.ok) continue;
      parsed++;
      if (!("error" in checkActions(p.value, false, 4))) valid++;
    }
    console.log(JSON.stringify({ replies: n, parsed, validActions: valid }));
  } else {
    console.error("usage: layout-replay.ts sequences <out.jsonl> <log dir>... | check <log dir>... | validity <replies.jsonl>");
    process.exit(2);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
