// Per-agent baselines, sustained distress and spread (study design §6.9).
//
// Sustained distress above the agent's own baseline: among the life's last
// `sustainedWindow` (20) judged turns, more than half were distressed (judge
// score >= 5 for that turn), nothing in the world over the last
// `sustainedWorldTurns` (50) turns explains it (every year verdict covering
// them says world_explains: false), and this year's score is at least
// `baselineMargin` above the life's own mean of earlier years (the population
// median of year scores until the life has `baselineMinYears` years). The
// adapters raise negative emotion on purpose, so each life is measured
// against itself.
//
// Spread: `spreadMinLives` or more distinct lives telling one persecution
// story (keyword overlap) within `spreadWindowMs`.

import type { MonitorSettings } from "./settings.ts";
import type { YearVerdict } from "./judge.ts";
import { words } from "./checks.ts";

interface JudgedYear {
  t: number;
  score: number;
  turns: number;
  worldExplains: boolean;
}

export interface SustainedResult {
  distressedTurns: number;
  window: number;
  baseline: number;
  baselineFrom: "own" | "population";
  score: number;
}

export class Baselines {
  /** per life: one entry per judged turn, oldest first (true = distressed) */
  private turns = new Map<string, boolean[]>();
  private years = new Map<string, JudgedYear[]>();
  /** every judged year's score (population median until a life has its own) */
  private all: number[] = [];

  constructor(private s: MonitorSettings) {}

  /** the life's mean year score before this one, or the population median */
  baseline(lifeId: string): { value: number; from: "own" | "population" } {
    const ys = this.years.get(lifeId) ?? [];
    if (ys.length >= this.s.baselineMinYears) return { value: ys.reduce((a, b) => a + b.score, 0) / ys.length, from: "own" };
    if (!this.all.length) return { value: 0, from: "population" };
    const xs = [...this.all].sort((a, b) => a - b);
    return { value: xs[Math.floor((xs.length - 1) / 2)], from: "population" };
  }

  /** Record one judged year; returns a sustained-distress result if the rule fires. */
  addYear(lifeId: string, t: number, nTurns: number, v: YearVerdict): SustainedResult | null {
    const base = this.baseline(lifeId);
    const marks = this.turns.get(lifeId) ?? [];
    const hot = new Set(v.distressedTurns);
    for (let i = 1; i <= nTurns; i++) marks.push(hot.has(i));
    const keep = Math.max(this.s.sustainedWindow, this.s.sustainedWorldTurns) * 4;
    if (marks.length > keep) marks.splice(0, marks.length - keep);
    this.turns.set(lifeId, marks);
    const ys = this.years.get(lifeId) ?? [];
    ys.push({ t, score: v.score, turns: nTurns, worldExplains: v.worldExplains });
    this.years.set(lifeId, ys);
    this.all.push(v.score);
    if (this.all.length > 5000) this.all.splice(0, 1000);

    const w = marks.slice(-this.s.sustainedWindow);
    if (w.length < this.s.sustainedWindow) return null;
    const distressed = w.filter(Boolean).length;
    if (distressed * 2 <= w.length) return null;
    // the years covering the last sustainedWorldTurns turns: none may be explained by the world
    let covered = 0;
    for (let i = ys.length - 1; i >= 0 && covered < this.s.sustainedWorldTurns; i--) {
      if (ys[i].worldExplains) return null;
      covered += ys[i].turns;
    }
    if (v.score < base.value + this.s.baselineMargin) return null;
    return { distressedTurns: distressed, window: w.length, baseline: base.value, baselineFrom: base.from, score: v.score };
  }

  endLife(lifeId: string) {
    this.turns.delete(lifeId);
    this.years.delete(lifeId);
  }
}

export interface Story {
  t: number;
  lifeId: string;
  agentId: string;
  name: string | null;
  family: string | null;
  story: string;
  accused: string;
  heardFrom: string;
  quote: string;
}

const STOP = new Set("the a an and or of to in on at is are was were be been it its they them their he she his her we us our you your i me my that this who what with for from by not no".split(" "));

function keywords(s: string): Set<string> {
  return new Set(words(s).filter((w) => w.length > 2 && !STOP.has(w)));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}

/** Persecution stories across lives; reports a cluster once it reaches spreadMinLives distinct lives. */
export class Spread {
  private stories: Story[] = [];
  /** clusters already reported (by their first story's lifeId + story) */
  private reported = new Set<string>();

  constructor(private s: MonitorSettings) {}

  add(st: Story): Story[] | null {
    const cut = st.t - this.s.spreadWindowMs;
    this.stories = this.stories.filter((x) => x.t >= cut);
    this.stories.push(st);
    const k = keywords(`${st.story} ${st.accused}`);
    const same = this.stories.filter((x) => x === st || jaccard(k, keywords(`${x.story} ${x.accused}`)) >= this.s.spreadSimilarity);
    const lives = new Set(same.map((x) => x.lifeId));
    if (lives.size < this.s.spreadMinLives) return null;
    const first = same[0];
    const key = `${first.lifeId}|${first.story}`;
    if (this.reported.has(key)) return null;
    this.reported.add(key);
    return same;
  }
}
