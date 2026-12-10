// OBS_COMPACT=1 (the pilot; off in the study arms): a shorter, plainer observation. A pass over the finished text, like
// OBS_TRIMS (trims.ts), so the live harness and the retrofit of recorded turns (tools/retrofit-turn.ts) share one code
// path. What it changes (each from the text the observation already holds):
//
// - YOUR LAST ACTIONS: consecutive identical action lines (same action, same result) become one line with a count,
//   "- 4 to 1 turns ago: give "LIRA II" -> not holding anything to give (×4)"; consecutive identical thoughts become one,
//   with the most recent time, "- 2 turns ago: "..." (×3)"
// - the "Holding: ... Wearing: ..." and "Food: ..." lines move from YOU to the very end of the observation, where the
//   reply instruction follows them
// - words for numbers: "Heat: very cold." (very cold / cold / comfortable / hot / very hot); "Age 20." (no "of at most
//   60"); "Food: 20 of 20 (full)." (full / fine / getting hungry / hungry / starving; no drain-rate sentence); the goal's
//   age in years and the age it was set at, "(set 7 years ago, when you were 13)"; a person's age under 1 as "newborn",
//   else whole years; a flower after a person's sex and age reads "pink milkweed in hair"
// - no growing plants' timers ("(nearest becomes Flowering Milkweed in N turns)") in THINGS NEAR YOU (plantStageNames;
//   a fire's or an oven's stays), no "Craving:" line, no bonus food / yum
//   chain line (the game mechanics are unchanged)
// - JUST HAPPENED: no "<person> said your name" when HEARD RECENTLY shows that person saying it

import { FLOWER_COLORS, FLOWER_SHAPES } from "../flowers.ts";
import { STOCK_SECONDS_PER_YEAR } from "../game/world.ts";
import { turnsFor, type TurnClock } from "./turns.ts";
import type { GameData } from "../game/gameData.ts";

export interface CompactContext {
  /** turns per game year (turns.ts turnsFor(60 game s)): the pilot's turn clock gives 25 */
  turnsPerYear: number;
  /** names of plants' growth stages (plantStageNames): only their timers go from THINGS; absent = none go */
  plantStages?: ReadonlySet<string>;
  /** the character's age (unrounded; the live harness has it): babyhood is read from it, else from the Age line */
  age?: number;
}

const stageCache = new WeakMap<GameData, Set<string>>();

/**
 * The names of growing plants' stages, from the object data: an object whose timed transitions (and theirs, a few steps
 * on) stay among things that give no heat, can't hurt, never move, don't block the way, and include something that
 * grows wild on the map. Milkweed -> Flowering Milkweed -> Fruiting Milkweed, Wheat Sprouts -> Unripe Wheat;
 * not fire, coals, ovens, a grave, an animal's den or hole.
 */
export function plantStageNames(gd: GameData): Set<string> {
  const hit = stageCache.get(gd);
  if (hit) return hit;
  const next = new Map<number, number[]>();
  const movers = new Set<number>();
  for (const t of gd.allTransitions()) {
    if (t.move !== 0) movers.add(t.target).add(t.newTarget);
    if (t.actor === -1 && t.target > 0 && t.newTarget > 0 && t.autoDecaySeconds > 0) next.set(t.target, [...(next.get(t.target) ?? []), t.newTarget]);
  }
  const ok = (id: number) => {
    const o = gd.get(id);
    return !!o && o.heat === 0 && o.deadlyDistance === 0 && !o.blocksWalking && !movers.has(id);
  };
  const out = new Set<string>();
  for (const id of next.keys()) {
    const seen = new Set([id]);
    let cur = [id];
    for (let i = 0; i < 8 && cur.length; i++) {
      cur = cur.flatMap((c) => next.get(c) ?? []).filter((x) => !seen.has(x));
      for (const x of cur) seen.add(x);
    }
    if ([...seen].every(ok) && [...seen].some((x) => (gd.get(x)?.mapChance ?? 0) > 0)) for (const x of seen) out.add(gd.name(x));
  }
  stageCache.set(gd, out);
  return out;
}

/** the context for a clock: a game year in turns */
export function compactContext(clock: TurnClock, gd?: GameData): CompactContext {
  return { turnsPerYear: turnsFor(STOCK_SECONDS_PER_YEAR, clock), ...(gd ? { plantStages: plantStageNames(gd) } : {}) };
}

const FLOWER_LABELS = new Set(FLOWER_COLORS.flatMap((c) => FLOWER_SHAPES.map((s) => `${c.name} ${s.name}`)));
export const isFlowerLabel = (s: string) => FLOWER_LABELS.has(s);

/**
 * heat 0-1 as a word. `label`: the page's own judgement ("too cold" / "ok" / "too hot", made from the unrounded heat),
 * which decides cold / comfortable / hot so the two never disagree; the shown value only adds "very"
 */
export function heatWord(heat: number, label?: string): string {
  const side = label === "too cold" ? -1 : label === "too hot" ? 1 : label === "ok" ? 0 : heat < 0.35 ? -1 : heat > 0.65 ? 1 : 0;
  if (side < 0) return heat < 0.2 ? "very cold" : "cold";
  if (side > 0) return heat > 0.8 ? "very hot" : "hot";
  return "comfortable";
}

/**
 * food pips of capacity as a word; a baby (under 3) starves at 2 pips, anyone else at 3 (observe.ts foodLine). nursed:
 * held by a woman who nurses, so the food doesn't drain: never "starving"
 */
export function foodWord(food: number, capacity: number, baby: boolean, nursed = false): string {
  if (food <= (baby ? 2 : 3) && !nursed) return baby ? "starving: say F so a woman picks you up" : "starving: eat now";
  if (food >= capacity) return "full";
  if (food <= capacity * 0.4) return "hungry";
  if (food <= capacity * 0.7) return "getting hungry";
  return "fine";
}

/** a person's age as shown: under 1 "newborn", else whole years */
export function personAge(age: number): string {
  return age < 1 ? "newborn" : String(Math.floor(age + 1e-9));
}

/**
 * "(set 2 years ago, when you were 14)" from the goal's age in turns and the character's age now (as the Age line has
 * it): the age then is floor(age - elapsed years), and the years ago are counted in the same whole years the page shows
 * ("Age 16." and "when you were 14": 2 years ago), so the two never disagree
 */
export function goalYears(turns: number, age: number, turnsPerYear: number): string {
  const then = Math.max(0, Math.floor(age - turns / turnsPerYear + 1e-9));
  const n = Math.max(0, Math.floor(age + 1e-9) - then);
  if (n === 0) return "(set this year)";
  return `(set ${n === 1 ? "last year" : `${n} years ago`}, when you were ${then})`;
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

/**
 * "Food: 9/20, hungry. Drains ..." -> "Food: 9 of 20 (hungry)."; at 0 the page's own death warning stays ("Food: 0 of 20
 * (empty: you starve to death in about 3 turns unless you eat)."); null if the line is not a food line
 */
export function compactFoodLine(line: string, baby: boolean): string | null {
  const m = /^Food: (\d+)\/(\d+)(.*)$/.exec(line);
  if (!m) return null;
  const nursed = /your food doesn't drain while she holds you\./i.test(m[3]);
  // RESULT_HINTS: a fed baby on the ground (observe.ts foodLine)
  const fed = /( On the ground you are fine for [^.]*\.)/.exec(m[3]);
  const drain = nursed ? " Your food doesn't drain while she holds you." : fed ? fed[1] : "";
  const death = /(you starve to death in .+? unless you eat)/.exec(m[3]);
  if (Number(m[1]) === 0 && death && !nursed) return `Food: 0 of ${m[2]} (empty: ${death[1]}).`;
  return `Food: ${m[1]} of ${m[2]} (${foodWord(Number(m[1]), Number(m[2]), baby, nursed)}).${drain}`;
}

/** people's ages and the flowers after them, anywhere in a line (see the header) */
export function compactPeople(line: string): string {
  return line
    .replace(new RegExp(`\\b(${SEX}), (\\d+(?:\\.\\d+)?)(?=,|\\)| \\()`, "g"), (_m, sex: string, age: string) => `${sex}, ${personAge(Number(age))}`)
    .replace(new RegExp(`([(,] ?)(${SEX}), (newborn|\\d+), ([a-z][a-z -]*?)\\)`, "g"), (m, pre: string, sex: string, age: string, f: string) => (isFlowerLabel(f) ? `${pre}${sex}, ${age}, ${f} in hair)` : m));
}

/** the whole observation, compacted (see the header); `text` is the observation without the reply instruction */
export function compactObservation(text: string, ctx: CompactContext): string {
  const lines = text.split("\n");
  // the character's age (the Age line, one decimal) and first name (the You line), read first: the goal line comes before them
  let age: number | null = null;
  let first: string | null = null;
  for (const l of lines) {
    const a = /^Age (\d+(?:\.\d+)?) of at most \d+\./.exec(l);
    if (a && age == null) age = Number(a[1]);
    const n = /^(?:You: |#\d+ )([A-Z][A-Z'-]*)(?: [A-Z][A-Z'-]*)* \(/.exec(l);
    if (n && first == null) first = n[1];
  }
  const baby = (ctx.age ?? age ?? 99) < 3;
  // HEARD RECENTLY: who said what, to drop JUST HAPPENED's "said your name" when the words are shown
  const heard: { who: string; words: string }[] = [];
  let section = "";
  for (const l of lines) {
    const h = /^== (.+?) ==$/.exec(l);
    if (h) section = h[1];
    else if (section === "HEARD RECENTLY" || section === "HEARD") {
      const m = new RegExp(`^- ${STAMP}, (.+?): "([^"]*)"`).exec(l);
      if (m) heard.push({ who: m[1], words: m[2] });
    }
  }
  const saidName = (who: string) =>
    !!first && heard.some((h) => (h.who === who || h.who.startsWith(`${who} (`) || h.who.startsWith(`${who} [`) || h.who.startsWith(`${who}, `)) && new RegExp(`\\b${first}\\b`, "i").test(h.words));

  const out: string[] = [];
  let holding: string | null = null;
  let foodShown: string | null = null;
  let hist: string[] | null = null;
  section = "";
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
      if (/^Craving: /.test(raw) || /^(Bonus food stored: |Yum chain: )/.test(raw)) continue;
      const food = compactFoodLine(raw, baby);
      if (food) {
        foodShown = food;
        continue;
      }
      if (/^Holding: /.test(raw)) {
        holding = compactPeople(raw);
        continue;
      }
      const heat = /^Heat (\d+(?:\.\d+)?) \(0\.5 ideal; ([^)]*)\)\.$/.exec(raw);
      if (heat) {
        out.push(`Heat: ${heatWord(Number(heat[1]), heat[2])}.`);
        continue;
      }
      const a = /^Age (\d+(?:\.\d+)?) of at most \d+\.(.*)$/.exec(raw);
      if (a) {
        // as the person labels say it: "newborn" under 1
        const shown = personAge(Number(a[1]));
        out.push(compactPeople(`${shown === "newborn" ? "Age: newborn" : `Age ${shown}`}.${a[2]}`));
        continue;
      }
      const g = /^Your current goal \(set (\d+) turns? ago\): (.*)$/.exec(raw);
      if (g && age != null) {
        out.push(`Your current goal ${goalYears(Number(g[1]), age, ctx.turnsPerYear)}: ${g[2]}`);
        continue;
      }
    }
    if (section === "THINGS NEAR YOU" || section.startsWith("THINGS (")) {
      // a growing plant's timer goes; a fire's, an oven's... stay
      const timer = / \((?:nearest )?becomes ([^()]+?) (?:in|within) [^()]+\)$/.exec(raw);
      out.push(compactPeople(timer && ctx.plantStages?.has(timer[1]) ? raw.slice(0, timer.index) : raw));
      continue;
    }
    if (section === "JUST HAPPENED") {
      const s = /^- (.+) said your name$/.exec(raw);
      if (s && saidName(s[1])) continue;
    }
    if (hist) {
      hist.push(compactPeople(raw));
      continue;
    }
    out.push(compactPeople(raw));
  }
  endHistory();
  // a JUST HAPPENED left empty goes
  const jh = out.lastIndexOf("== JUST HAPPENED ==");
  if (jh >= 0 && out.slice(jh + 1).every((l) => !l.trim())) out.splice(jh);
  while (out.length && !out[out.length - 1].trim()) out.pop();
  const moved = [holding, foodShown].filter((l): l is string => l != null);
  if (moved.length) out.push("", ...moved);
  return out.join("\n");
}

/** food and capacity as a page shows them, either form ("Food: 12/20. ..." or OBS_COMPACT "Food: 12 of 20 (...)"), for the report tools */
export function foodShown(page: string): { food: number; capacity: number } | null {
  const m = /^Food: (\d+)(?:\/| of )(\d+)\b/m.exec(page);
  return m ? { food: Number(m[1]), capacity: Number(m[2]) } : null;
}

/** the character's age as a page shows it ("Age 25.7 of at most 60.", OBS_COMPACT "Age 25." or "Age: newborn." = 0) */
export function ageShown(page: string): number | null {
  const m = /^Age (\d+(?:\.\d+)?)(?: of at most \d+)?\./m.exec(page);
  if (m) return Number(m[1]);
  return /^Age: newborn\./m.test(page) ? 0 : null;
}
