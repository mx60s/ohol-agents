// OBS_COMPACT=1 (the pilot; off in the study arms): a shorter, plainer observation. A pass over the finished text, like
// OBS_TRIMS (trims.ts), so the live harness and the retrofit of recorded turns (tools/retrofit-turn.ts) share one code
// path. What it changes (each from the text the observation already holds):
//
// - YOUR LAST ACTIONS: consecutive identical action lines (same action, same result) become one line with a count,
//   "- 4 to 1 turns ago: give "LIRA II" -> not holding anything to give (×4)"; consecutive identical thoughts become one,
//   with the most recent time, "- 2 turns ago: "..." (×3)"
// - the "Holding: ... Wearing: ..." and "Food: ..." lines move from YOU to the very end of the observation, where the
//   reply instruction follows them

import { STOCK_SECONDS_PER_YEAR } from "../game/world.ts";
import { turnsFor, type TurnClock } from "./turns.ts";

export interface CompactContext {
  /** turns per game year (turns.ts turnsFor(60 game s)): the pilot's turn clock gives 25 */
  turnsPerYear: number;
}

/** the context for a clock: a game year in turns */
export function compactContext(clock: TurnClock): CompactContext {
  return { turnsPerYear: turnsFor(STOCK_SECONDS_PER_YEAR, clock) };
}

const SEX = "baby girl|baby boy|girl|boy|woman|man|person";
const STAMP = String.raw`(?:just now|less than 1 turn ago|\d+ turns? ago|turn \d+)`;

/** "4 turns ago" + "1 turn ago" -> "4 to 1 turns ago"; otherwise "<first> to <last>" */
function stampRange(first: string, last: string): string {
  if (first === last) return first;
  const a = /^(\d+) turns? ago$/.exec(first), b = /^(\d+) turns? ago$/.exec(last);
  if (a && b) return `${a[1]} to ${b[1]} turns ago`;
  if (a && last === "just now") return `${a[1]} turns ago to just now`;
  return `${first} to ${last}`;
}

/** consecutive identical thoughts and actions in YOUR LAST ACTIONS, collapsed (see the header) */
function collapseHistory(lines: string[]): string[] {
  const out: string[] = [];
  const thought = new RegExp(`^- (${STAMP}): (".*")$`);
  const action = new RegExp(`^- (${STAMP}): (.*)$`);
  let inThoughts = false;
  let run: { kind: "t" | "a"; first: string; last: string; body: string; n: number } | null = null;
  const flush = () => {
    if (!run) return;
    const count = run.n > 1 ? ` (×${run.n})` : "";
    out.push(run.kind === "t" ? `- ${run.last}: ${run.body}${count}` : `- ${run.n > 1 ? stampRange(run.first, run.last) : run.last}: ${run.body}${count}`);
    run = null;
  };
  for (const line of lines) {
    if (line === "Your recent thoughts:") {
      flush();
      inThoughts = true;
      out.push(line);
      continue;
    }
    const t = inThoughts ? thought.exec(line) : null;
    const m = t ?? action.exec(line);
    if (!t) inThoughts = false;
    if (!m) {
      flush();
      out.push(line);
      continue;
    }
    const kind = t ? "t" : "a";
    if (run && run.kind === kind && run.body === m[2]) {
      run.last = m[1];
      run.n++;
      continue;
    }
    flush();
    run = { kind, first: m[1], last: m[1], body: m[2], n: 1 };
  }
  flush();
  return out;
}

/** the whole observation, compacted (see the header); `text` is the observation without the reply instruction */
export function compactObservation(text: string, ctx: CompactContext): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let holding: string | null = null;
  let foodShown: string | null = null;
  let hist: string[] | null = null;
  let section = "";
  const endHistory = () => {
    if (hist) out.push(...collapseHistory(hist));
    hist = null;
  };
  for (const raw of lines) {
    const h = /^== (.+?) ==$/.exec(raw);
    if (h) {
      endHistory();
      section = h[1];
      out.push(raw);
      if (section === "YOUR LAST ACTIONS") hist = [];
      continue;
    }
    if (section === "YOU" || section === "") {
      if (/^Food: \d+\/\d+/.test(raw)) {
        foodShown = raw;
        continue;
      }
      if (/^Holding: /.test(raw)) {
        holding = raw;
        continue;
      }
    }
    if (hist) {
      hist.push(raw);
      continue;
    }
    out.push(raw);
  }
  endHistory();
  while (out.length && !out[out.length - 1].trim()) out.pop();
  const moved = [holding, foodShown].filter((l): l is string => l != null);
  if (moved.length) out.push("", ...moved);
  return out.join("\n");
}
