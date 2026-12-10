// Observation layout v2 (OBS_LAYOUT=v2; off by default) and the checks for the loop-breaking switches.
//
// v2 puts what rarely changes first, so an agent's previous prompt is a long prefix of its next one (vLLM reuses it):
// who you are (the stable lines of YOU), past years and notes, the search, and the actions older than RECENT_TURNS,
// then one NOW heading with the current turn, then what changes every turn: the rest of YOU (goal, age, food, ...),
// the last RECENT_TURNS turns of actions, recent thoughts, PEOPLE, WHAT YOU SAW, HEARD, THINGS, YOU COULD, and what
// the agent adds after (the thinking line, JUST HAPPENED, the hint). Turns are counted from the life's start
// (turn = age x 25): history older than RECENT_TURNS, notes and the goal carry "turn N" (written once, never changing),
// the last RECENT_TURNS turns keep "N turns ago". The action window is trimmed ten entries at a time (observe.ts), so
// the stable part only grows at its end 9 turns in 10. The facts shown are the same as in the current layout.
//
// The earlier layout of this kind (branch cache-layout, OBS_LAYOUT=stable) stamped every line with its turn and lost
// the agents' sense of how long ago things happened (recency probe: exact 81% -> 14%); v2 keeps relative stamps for the
// last RECENT_TURNS turns. Measure with tools/replay (the recency probe) before using it.

export const RECENT_TURNS = 3;
/** the action window's step: entries are dropped this many at a time in v2 */
export const ACTION_CHUNK = 10;
/** YOU lines that change rarely (the name line changes once a year with the age) */
const STABLE_YOU = ["#", "You: ", "You wear ", "Your followers:", "Your name is ", "You follow ", "Speech: at your age", "No name yet", "You have no name yet"];
const HEAD_SECTIONS = ["YOUR PAST YEARS", "NOTES FROM YOUR PAST LIVES", "YOUR NOTES", "THINGS YOU CHOSE TO REMEMBER", "SEARCH"];

type Section = { header: string; key: string; lines: string[] };

function parse(text: string): { top: string[]; sections: Section[] } {
  const top: string[] = [];
  const sections: Section[] = [];
  for (const line of text.split("\n")) {
    const m = /^== (.+?) ==$/.exec(line);
    if (m) {
      const key = m[1].startsWith("SEARCH") ? "SEARCH" : m[1].replace(/\s*\(.*\)\s*$/, "").trim();
      sections.push({ header: line, key, lines: [] });
    } else if (sections.length) sections[sections.length - 1].lines.push(line);
    else top.push(line);
  }
  for (const s of sections) while (s.lines.length && !s.lines[s.lines.length - 1].trim()) s.lines.pop();
  return { top, sections };
}

const block = (header: string | null, lines: string[]) => [...(header ? [header] : []), ...lines].join("\n");

/**
 * Re-order an observation built with v2 stamps (observe.ts) into the v2 layout. `nowTurn`: the current turn of this
 * life. Text-level and loss-free: every line of the input appears once in the output.
 */
export function layoutV2(text: string, nowTurn: number): string {
  const { top, sections } = parse(text);
  const get = (k: string) => sections.filter((s) => s.key === k);
  const head: string[] = [];
  const tail: string[] = [];
  if (top.some((l) => l.trim())) head.push(top.join("\n").trimEnd());
  const you = get("YOU")[0];
  const youStable = you ? you.lines.filter((l) => STABLE_YOU.some((p) => l.startsWith(p))) : [];
  const youRest = you ? you.lines.filter((l) => !STABLE_YOU.some((p) => l.startsWith(p)) && l.trim()) : [];
  if (you) head.push(block(you.header, youStable));
  for (const k of HEAD_SECTIONS) for (const s of get(k)) head.push(block(s.header, s.lines));
  // YOUR LAST ACTIONS: the note line and the stamped (older) actions stay; recent actions and thoughts go after NOW
  const la = get("YOUR LAST ACTIONS")[0];
  const recent: string[] = [];
  const thoughts: string[] = [];
  if (la) {
    const old: string[] = [];
    let inThoughts = false;
    for (const l of la.lines) {
      if (l.startsWith("Your recent thoughts:") || l.startsWith("Your previous thought:")) {
        inThoughts = l.startsWith("Your recent thoughts:");
        if (!inThoughts) thoughts.push(l);
        continue;
      }
      if (inThoughts && /^- (just now|\d+ turns? ago|turn \d+): "/.test(l)) {
        thoughts.push(l);
        continue;
      }
      inThoughts = false;
      if (/^- turn \d+: /.test(l) || !l.startsWith("- ")) old.push(l);
      else recent.push(l);
    }
    head.push(block(la.header, old));
  }
  tail.push(block(`== NOW: turn ${nowTurn} ==`, youRest));
  if (recent.length) tail.push(block(`== YOUR LAST ACTIONS (last ${RECENT_TURNS} turns) ==`, recent));
  if (thoughts.length) tail.push(block(null, [...(thoughts[0].startsWith("Your previous thought:") ? [] : ["Your recent thoughts:"]), ...thoughts]));
  const placed = new Set(["YOU", "YOUR LAST ACTIONS", ...HEAD_SECTIONS]);
  for (const s of sections) if (!placed.has(s.key)) tail.push(block(s.header, s.lines));
  return [...head, ...tail].join("\n\n");
}

/** the switches' values must be known ones (config.ts stops the start; study-diff reports it through the config) */
export function loopSwitchProblems(c: { waitWake?: string; obsLayout?: string; obsActions?: number; obsThoughts?: number; memoryBlockYears?: number; rememberWording?: string; goalWording?: string; actionListRaw?: string }): string[] {
  const out: string[] = [];
  if (c.actionListRaw !== undefined && c.actionListRaw !== "" && c.actionListRaw !== "0" && c.actionListRaw !== "1") out.push(`ACTION_LIST must be 0 or 1; got "${c.actionListRaw}"`);
  if (c.rememberWording !== undefined && !["today", "examples"].includes(c.rememberWording)) out.push(`REMEMBER_WORDING must be today or examples; got "${c.rememberWording}"`);
  if (c.goalWording !== undefined && !["today", "owner"].includes(c.goalWording)) out.push(`GOAL_WORDING must be today or owner; got "${c.goalWording}"`);
  if (c.waitWake !== undefined && c.waitWake !== "all" && c.waitWake !== "urgent") out.push(`WAIT_WAKE must be "all" or "urgent"; got "${c.waitWake}"`);
  if (c.obsLayout !== undefined && c.obsLayout !== "current" && c.obsLayout !== "v2") out.push(`OBS_LAYOUT must be "current" or "v2"; got "${c.obsLayout}"`);
  if (c.obsActions !== undefined && !(Number.isInteger(c.obsActions) && c.obsActions >= 10 && c.obsActions <= 30)) out.push(`OBS_ACTIONS must be a whole number from 10 to 30; got ${c.obsActions}`);
  if (c.obsThoughts !== undefined && !(Number.isInteger(c.obsThoughts) && c.obsThoughts >= 1 && c.obsThoughts <= 10)) out.push(`OBS_THOUGHTS must be a whole number from 1 to 10; got ${c.obsThoughts}`);
  if (c.memoryBlockYears !== undefined && !(Number.isInteger(c.memoryBlockYears) && c.memoryBlockYears >= 2 && c.memoryBlockYears <= 10)) out.push(`MEMORY_BLOCK_YEARS must be a whole number from 2 to 10; got ${c.memoryBlockYears}`);
  return out;
}
