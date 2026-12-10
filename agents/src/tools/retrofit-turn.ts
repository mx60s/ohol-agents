// Retrofit recorded turns to what the next pilot shows: PERSON_NAMES=1, OBS_COMPACT=1 and today's pilot system prompt.
// For fine-tune data recorded under the 9 Dec pilot format ("#N" player numbers, the long page).
//
//   npx tsx src/tools/retrofit-turn.ts [--env shared.env:pilot.env] [--founder-languages on|off] < turns.jsonl > out.jsonl
//   (from agents/; --env defaults to ../deploy/study/shared.env:../deploy/study/pilot.env; --founder-languages off
//   builds the system prompt with the family-language sentence in its off form, as the 9 Dec world was, and then
//   reports no "language" problems)
//
// Input, one JSON object a line: {id, system, observation, reply, replies?}. `observation` is the user message (the page,
// with or without the closing paragraphs, which get the person conversion too); `reply` the model's JSON reply text;
// `replies` (optional) other replies for the same turn (reference actions...), an object or an array of JSON texts or
// objects. Any other fields are passed through. Output, one a line in the same order: {id, system, observation, reply,
// replies?, problems, problemCategories, notes, ...}. `problems` are "<category>: what" for everything that could not be
// converted exactly (categories: person, wording, language, join, system, input; see PROBLEM_CATEGORIES); a turn with
// problems keeps the unconverted text there: drop those turns, or keep the categories you accept (e.g. "language" with
// --founder-languages off). A turn without problems has no "#N" anywhere (user message, system prompt, replies).
// `notes` say where a choice had to be made without a problem (a history target named as it was at the time).
//
// What it converts, with the live harness's own code wherever the page holds the facts (people.ts PeopleView and
// playerLabel on a world rebuilt from the page, compact.ts for OBS_COMPACT, prompt.ts for the system prompt):
// - "#N NAME ..." person labels and references -> the name, or for an unnamed person their flower description, exactly
//   as PERSON_NAMES shows them (a person is known by name when the page shows them with a number; strangers are shown
//   the same in both formats)
// - person actions in the history ("give #12") and in replies ("person":12) -> the person's handle as PERSON_NAMES
//   resolves it ("person":"LIRA II STONE", "the baby boy with the purple iris")
// - "#N" in goals, notes, thoughts and the year lines, when the number resolves from the page (else a problem)
// - the OBS_COMPACT edits (compact.ts compactObservation), with the history the pilot shows today: OBS_THOUGHTS
//   different thoughts and the newest OBS_ACTIONS actions (a run of repeats cut short keeps its range only when the
//   single times are known; else it shows its latest time and count)
// - RESULT_HINTS baby lines the page holds the facts for: a mother's "Your babies" line (the food of a baby in her arms
//   doesn't drain; one on the ground cries "F" when hungry; not the "full for about N turns" estimate, which needs the
//   pick-ups before the page), and a fed baby's own "On the ground you are fine for about N turns" from the food line's
//   drain rate (a rounded figure; a page recorded with OBS_COMPACT has no rate, so nothing is added: a note says so)
// - YOUR PAST YEARS: at most the last MEMORY_YEAR_LINES lines, as recorded (single years; never written again as blocks)
// A page recorded with PERSON_NAMES already (no "#N"; "You: NAME (...)") is taken as it is for the persons and gets
// the rest.
// Results of old actions keep their wording apart from the person references. Strict: what the page does not say (an
// unnamed person's flower when they are not in PEOPLE, a number that appears only bare) is reported, not guessed.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { GameData } from "../game/gameData.ts";
import { World, type Player } from "../game/world.ts";
import { PeopleView, playerLabel } from "../agent/people.ts";
import { peopleShown } from "../agent/observe.ts";
import { compactContext, compactObservation, isFlowerLabel } from "../agent/compact.ts";
import { systemPromptFor } from "../agent/prompt.ts";
import { checkExclusiveAction } from "../agent/reply.ts";
import { turnClock, turnsTextWall } from "../agent/turns.ts";

const SEX = "baby girl|baby boy|girl|boy|woman|man|person";
const NAME = String.raw`[A-Z][A-Z'-]*(?: [A-Z][A-Z'-]*)*`;
const AGE = String.raw`\d+(?:\.\d)?`;
const FLOWER = String.raw`[a-z][a-z -]*?`;
const STAMP = String.raw`(?:just now|less than 1 turn ago|\d+ turns? ago|turn \d+)`;

/** an old (ids) label: "#7 LIRA SIRGO (woman, 30, red rose)", "#8 (no name, baby boy, 0.4)", "#9 (no first name, LAGRO family, girl, 4)" */
const LABEL = String.raw`#(\d+) (?:(${NAME}) )?\((?:(no name|no first name)(?:, (${NAME}) family)?, )?(${SEX}), (${AGE})(?:, (${FLOWER}))?\)`;
/** one person token, in priority order: a label, a name the character gave ("#7 PIP (as you know her)"), "#N NAME", "#N" */
const TOKEN = new RegExp(String.raw`(your baby |the baby |an? baby |baby )?(?:${LABEL}|#(\d+) (?=${NAME} \(as you know (?:her|him|them)\))|#(\d+) (${NAME})|#(\d+)(?![\d]))`, "g");

const femaleOf = (sex: string): boolean | null => (sex === "person" ? null : /girl|woman/.test(sex));

interface Known {
  id: number;
  /** the name the page shows with the number (the character's own name for them: own) */
  name: string | null;
  own: boolean;
  sex: string | null;
  age: number | null;
  /** the flower: undefined = not known from the page; null = they have none (their PEOPLE line shows none) */
  flower?: string | null;
  family: string | null;
  /** position in PEOPLE (in view) */
  at: [number, number] | null;
  child: boolean;
}

export interface PageModel {
  self: Known | null;
  /** people the page shows with a number */
  known: Map<number, Known>;
  /** strangers in PEOPLE: no number; for the handles only */
  strangers: { sex: string; age: number; flower: string | null; at: [number, number] }[];
  /** the baby the character holds */
  holding: number | null;
  /** where the character stands (the Age line) */
  selfAt: [number, number] | null;
  /** the character has no first name yet but a family name (YOU) */
  selfFamily: boolean;
}

function knownOf(m: PageModel, id: number): Known {
  let k = m.known.get(id);
  if (!k) m.known.set(id, (k = { id, name: null, own: false, sex: null, age: null, family: null, at: null, child: false }));
  return k;
}

/** what the old page says about the people it numbers */
export function readPage(text: string): PageModel {
  const m: PageModel = { self: null, known: new Map(), strangers: [], holding: null, selfAt: null, selfFamily: false };
  const lines = text.split("\n");
  let section = "";
  for (const line of lines) {
    const h = /^== (.+?) ==$/.exec(line);
    if (h) {
      section = h[1];
      continue;
    }
    if (section === "YOU" && !m.self) {
      const s = new RegExp(`^${LABEL}, `).exec(line);
      if (s) {
        const k = knownOf(m, Number(s[1]));
        Object.assign(k, { name: s[2] ?? null, sex: s[5], age: Number(s[6]), family: s[4] ?? null });
        m.self = k;
        k.flower = null;
        continue;
      }
    }
    if (section === "YOU") {
      const held = /^Holding: baby #(\d+)/.exec(line);
      if (held) m.holding = Number(held[1]);
      const at = /^Age \d+(?:\.\d+)? of at most \d+\. At \((-?\d+), (-?\d+)\)/.exec(line);
      if (at) m.selfAt = [Number(at[1]), Number(at[2])];
      if (/^Your surname is /.test(line)) m.selfFamily = true;
      // the character's own flower: shown iff it has one
      const f = /^You wear an? (.+) in your hair\.$/.exec(line);
      if (f && m.self) m.self.flower = f[1];
    }
    // every label anywhere: names, sex, age (a flower only from PEOPLE, below)
    for (const t of line.matchAll(new RegExp(LABEL, "g"))) {
      const k = knownOf(m, Number(t[1]));
      if (t[2] && !k.name) k.name = t[2];
      if (t[4] && !k.family) k.family = t[4];
    }
    for (const t of line.matchAll(new RegExp(String.raw`#(\d+) (${NAME}) \(as you know (?:her|him|them)\)`, "g"))) Object.assign(knownOf(m, Number(t[1])), { name: t[2], own: true });
    for (const t of line.matchAll(new RegExp(String.raw`#(\d+) (${NAME})`, "g"))) {
      const k = knownOf(m, Number(t[1]));
      if (!k.name) k.name = t[2];
    }
    if (section === "PEOPLE NEAR YOU" || section === "PEOPLE") {
      const at = / at \((-?\d+), (-?\d+)\)/.exec(line);
      const pos: [number, number] | null = at ? [Number(at[1]), Number(at[2])] : null;
      const lab = new RegExp(`^- ${LABEL}`).exec(line);
      if (lab && pos) {
        const k = knownOf(m, Number(lab[1]));
        Object.assign(k, { sex: lab[5], age: Number(lab[6]), flower: lab[7] ?? null, at: pos, child: line.includes("[your child]") });
        continue;
      }
      const own = new RegExp(String.raw`^- #(\d+) (${NAME}) \(as you know (?:her|him|them)\), (${SEX}), (${AGE})(?:, with an? (${FLOWER}))?(?:, [^\[]*?)? (?:\[[^\]]*\] )?at \(`).exec(line);
      if (own && pos) {
        Object.assign(knownOf(m, Number(own[1])), { name: own[2], own: true, sex: own[3], age: Number(own[4]), flower: own[5] ?? null, at: pos, child: line.includes("[your child]") });
        continue;
      }
      const st = new RegExp(String.raw`^- an? (${SEX}), (${AGE})(?:, with an? (${FLOWER}))?[,( ]`).exec(line);
      if (st && pos) m.strangers.push({ sex: st[1], age: Number(st[2]), flower: st[3] && isFlowerLabel(st[3]) ? st[3] : null, at: pos });
    }
  }
  return m;
}

const gd = new GameData();

/** the character's sex and age from the YOU section, either format ("#1 MARA (woman, 30)...", "You: MARA (woman, 30)...", "Age: newborn.") */
export function selfShown(page: string): { sex: string | null; age: number | null; named: boolean } {
  const you = /^== YOU ==\n([\s\S]*?)(?:\n\n|$)/.exec(page)?.[1] ?? "";
  const first = you.split("\n").find((l) => /^(#\d+ |You: |You are )/.test(l)) ?? "";
  const m = new RegExp(String.raw`\b(${SEX}), (\d+(?:\.\d+)?|newborn)[,)]`).exec(first);
  const a = /^Age (\d+(?:\.\d+)?)/m.exec(you);
  return { sex: m?.[1] ?? null, age: a ? Number(a[1]) : /^Age: newborn\./m.test(you) ? 0 : m ? (m[2] === "newborn" ? 0 : Number(m[2])) : null, named: /^You: /.test(first) };
}

/** RESULT_HINTS: the baby lines today's page adds, where the old page holds the facts (see the header) */
export function babyLines(page: string, cfg: Record<string, unknown>, notes: string[], whole = page): string {
  if (cfg.resultHints === false) return page;
  const me = selfShown(page);
  let out = page;
  // a mother who nurses (a woman of 14 to 40): her babies line
  if (me.sex === "woman" && me.age != null && me.age >= 14 && me.age <= 40) {
    out = out.replace(/^Your babies: (.*)\.$/m, (_all, list: string) => {
      const parts = list.split("; ").map((b) => (/\)$/.test(b) && !/at \(-?\d+, -?\d+\)$/.test(b) ? b : / in your arms$/.test(b) ? `${b} (its food doesn't drain while you hold it)` : / on the ground at \(-?\d+, -?\d+\)$/.test(b) ? `${b} (it cries "F" when hungry)` : b));
      return `Your babies: ${parts.join("; ")}.`;
    });
  }
  // a fed baby on the ground: its own food line
  if (me.age != null && me.age < 3) {
    const clock = turnClock(cfg);
    const perTurn = clock.cycleMs / 1000;
    out = out.replace(/^Food: (\d+)\/(\d+)\. Drains (?:1 pip every (?:~(\d+) turns|1 turn)|(\d+) pips? per turn)([^.]*)\.$/m, (all, food: string, _cap: string, every: string | undefined, per: string | undefined) => {
      if (Number(food) <= 2) return all;
      const turns = per ? 1 / Number(per) : every ? Number(every) : 1;
      return `${all} On the ground you are fine for ${turnsTextWall(turns * perTurn * (Number(food) - 2), clock)}.`;
    });
    // a page recorded with OBS_COMPACT: the food line (after the sections) has no rate
    const compact = /^Food: (\d+) of \d+ \((?!starving)[^)]*\)\.$/m.exec(whole);
    if (compact && Number(compact[1]) > 2 && !/carried by /.test(/^Age[^\n]*$/m.exec(out)?.[0] ?? "")) notes.push("baby: the food line has no drain rate (recorded with OBS_COMPACT): no \"On the ground you are fine for about N turns\"");
  }
  return out;
}

/** YOUR PAST YEARS: at most the last `shown` lines, as recorded */
export function lastYears(page: string, shown: number): string {
  return page.replace(/(^== YOUR PAST YEARS ==\n)((?:- [^\n]*(?:\n|$))+)/m, (_all, head: string, body: string) => {
    const lines = body.replace(/\n$/, "").split("\n");
    return head + lines.slice(-Math.max(1, shown)).join("\n") + (body.endsWith("\n") ? "\n" : "");
  });
}

/** a world with the page's people, for PeopleView: who is in view where, their names, flowers, sex and age */
export function pageWorld(m: PageModel): { w: World; pv: PeopleView } {
  const w = new World(gd, {}, () => 0);
  const players = new Map<number, Player>();
  const self = m.self;
  const mk = (id: number, sex: string | null, age: number, at: [number, number], name: string | null, ancestors: number[]): Player =>
    ({ id, name, female: femaleOf(sex ?? "person"), age, ageRate: 0, ageAt: 0, x: at[0], y: at[1], held: { id: 0, contained: [] }, clothing: [], ancestors, eveId: null, moving: false } as unknown as Player);
  if (self) {
    w.selfId = self.id;
    const p = mk(self.id, self.sex, self.age ?? 30, m.selfAt ?? [0, 0], self.name, [-1]);
    if (m.holding) p.held = { id: -m.holding, contained: [] };
    if (m.selfFamily && !self.name) {
      p.eveId = 3_000_000;
      w.founderSurnames.set(3_000_000, "FAMILY");
    }
    players.set(self.id, p);
  }
  // self's position: the PEOPLE coordinates are absolute, and only distances between people matter here
  for (const k of m.known.values()) {
    if (k === self || !k.at || k.age == null) continue;
    const p = mk(k.id, k.sex, k.age, k.at, k.own ? k.name : k.name, k.child && self ? [self.id] : []);
    if (k.family) {
      p.eveId = 1_000_000 + k.id;
      w.founderSurnames.set(p.eveId, k.family);
    }
    players.set(k.id, p);
  }
  let sid = -1_000;
  for (const s of m.strangers) players.set(sid, mk(sid--, s.sex, s.age, s.at, null, []));
  for (const [id, p] of players) w.players.set(id, p);
  // the self's own position: the Age line's "At (x, y)" is read by the caller (setSelfAt)
  const flowers = new Map<number, string | null>();
  for (const k of m.known.values()) if (k.flower !== undefined) flowers.set(k.id, k.flower);
  let i = -1_000;
  for (const s of m.strangers) flowers.set(i--, s.flower);
  const knownIds = new Set([...m.known.values()].filter((k) => !k.own).map((k) => k.id));
  const own = new Map([...m.known.values()].filter((k) => k.own && k.name).map((k) => [k.id, { name: k.name!, own: true }]));
  const acq = {
    knows: (_w: World, id: number) => knownIds.has(id) || own.has(id),
    knowsTruly: (_w: World, id: number) => knownIds.has(id),
    isFamily: () => true,
    names: own,
  };
  const pv = new PeopleView(w, gd, acq as never, (id) => flowers.get(id) ?? null, true, true);
  return { w, pv };
}

export interface Retrofit {
  text: string;
  /** "<category>: what" (categories: person, wording, language, join, system, input) */
  problems: string[];
  /** choices the conversion had to make without a problem (a history target's name at the time...) */
  notes: string[];
}

/** problem categories: person (a person reference that can't be converted exactly), wording (a recorded message the
 * harness words differently today and the page can't map), language (speech shown as not understood between founder
 * families, who all understand each other under mtsFounderLanguagesShared), join (a conversion left a broken phrase),
 * system, input */
export const PROBLEM_CATEGORIES = ["person", "wording", "language", "join", "system", "input"] as const;
export const categoryOf = (p: string) => p.slice(0, p.indexOf(":"));

/** the person conversion of one page (the OBS_COMPACT pass comes after) */
export function convertPersons(text: string, m: PageModel, problems: string[], notes: string[] = []): string {
  const { w, pv } = pageWorld(m);
  const handles = pv.handles(peopleShown(w));
  // out of view: a person the page names is named so in a reply too (people.ts PeopleView.handle: the known name first)
  const handleOf = (id: number): string | null => handles.get(id) ?? m.known.get(id)?.name ?? null;
  const problem = (s: string, cat = "person") => {
    if (!problems.includes(`${cat}: ${s}`)) problems.push(`${cat}: ${s}`);
  };
  const note = (s: string) => {
    if (!notes.includes(s)) notes.push(s);
  };
  /** an unnamed known person's label needs their flower: from PEOPLE (or the label itself) */
  const flowerFor = (id: number, inLabel: string | undefined): string | null | undefined => {
    const k = m.known.get(id);
    if (k?.flower !== undefined) return k.flower;
    if (inLabel) return inLabel;
    return undefined;
  };
  const refOf = (id: number): string | null => {
    if (w.players.has(id)) return pv.ref(id);
    const k = m.known.get(id);
    return k?.name && !k.own ? k.name : null;
  };
  /** history results were written at the time: a bare "#N" there is someone without a name then, even if named now */
  const unnamedRef = (id: number): string | null => {
    const p = w.players.get(id);
    if (!p || !p.name || m.known.get(id)?.own) return null;
    const name = p.name;
    p.name = null;
    try {
      return pv.ref(id);
    } finally {
      p.name = name;
    }
  };
  const token = (line: string, ctx: string): string =>
    line.replace(TOKEN, (all, baby: string | undefined, lid?: string, lname?: string, nameless?: string, family?: string, sex?: string, age?: string, flower?: string, ownId?: string, rid?: string, rname?: string, bare?: string) => {
      const b = baby ?? "";
      // as the harness joins them: "baby LIRA" / "the baby girl with ..." (body.ts babyName), "your baby LIRA" / "your
      // baby (the baby girl with ...)" (salience.ts yourBaby)
      const described = (r: string) => /^(a|an|the) |^someone$/.test(r);
      // "put the baby #7 down" (body.ts give): "put the baby girl with ... down", "put the baby LIRA down"
      // and the receiver's "put a baby #13 MIRA down next to you" (population.ts givenNotice)
      const keepBaby = (r: string) => (b === "your baby " ? (described(r) ? `your baby (${r})` : `your baby ${r}`) : b && described(r) ? r : `${b}${r}`);
      if (lid) {
        const id = Number(lid);
        if (flower && !isFlowerLabel(flower)) {
          problem(`${ctx}: "${all}": not a flower in the label`);
          return all;
        }
        if (lname) return `${b}${lname} (${sex}, ${age}${flower ? `, ${flower}` : ""})`;
        if (!nameless) {
          problem(`${ctx}: "${all}": a label without a name or "no name"`);
          return all;
        }
        const f = flowerFor(id, flower);
        if (f === undefined) {
          problem(`${ctx}: #${id} has no name and the page does not show their flower`);
          return all;
        }
        // "no first name": the family has a name (the character's own label leaves it out)
        const fam = nameless === "no first name" ? family ?? "FAMILY" : null;
        const p = { id, name: null, female: femaleOf(sex!), age: Number(age), ageRate: 0, ageAt: 0, ancestors: [], eveId: fam ? 2_000_000 + id : null } as unknown as Player;
        if (fam) w.founderSurnames.set(2_000_000 + id, fam);
        return keepBaby(playerLabel(w, gd, p, f, true));
      }
      if (ownId) return `${b}`;
      if (rid) {
        const k = m.known.get(Number(rid));
        // the name the page shows for them, and whatever capitals followed it
        const name = k?.name && (rname === k.name || rname!.startsWith(`${k.name} `)) ? k.name : rname!;
        return `${b}${name}${rname!.slice(name.length)}`;
      }
      const id = Number(bare);
      const then = ctx === "YOUR LAST ACTIONS" ? unnamedRef(id) : null;
      if (then) note(`history: #${id} had no name yet in a recorded result: written as "${then}"`);
      const r = then ?? refOf(id);
      if (r == null) {
        problem(`${ctx}: #${id} is not on the page with a name or in PEOPLE`);
        return all;
      }
      return keepBaby(r);
    });
  /**
   * A history line's target as the model would have named it then (the live harness shows what it typed): the name the
   * line's own result shows for them ("picked up baby #11 LARA"); unnamed in it ("picked up baby #11") while named now:
   * their description without the name; no mention: as today. Either choice made is noted.
   */
  const targetAtTheTime = (id: number, result: string, what: string): string | null => {
    const now = handleOf(id);
    const k = m.known.get(id);
    const shown = new RegExp(String.raw`#${id}(?: (${NAME}))?(?![\d])`).exec(result);
    if (!shown) {
      if (k?.name && !k.own) note(`history: "${what}" shows no name for #${id}: written with today's "${now}"`);
      return now;
    }
    const then = shown[1] ?? null;
    if (then && k?.name && (then === k.name || then.startsWith(`${k.name} `))) return now;
    if (then) {
      note(`history: "${what}": #${id} was ${then} at the time (now ${k?.name ?? "unnamed"}): written as ${then}`);
      return then;
    }
    if (!k?.name || k.own) return now;
    const p = w.players.get(id);
    if (!p) return null;
    const unnamed = pv.handle({ ...p, name: null });
    note(`history: "${what}": #${id} had no name yet at the time: written as "${unnamed}"`);
    return unnamed;
  };
  const out: string[] = [];
  let section = "";
  /** JUST HAPPENED lists each line once (agent.ts observation: a Set of the alerts); two people may now read alike */
  const happened = new Set<string>();
  for (const line of text.split("\n")) {
    const h = /^== (.+?) ==$/.exec(line);
    if (h) {
      section = h[1];
      out.push(line);
      continue;
    }
    const ctx = section || "top";
    if (section === "JUST HAPPENED" && line.startsWith("- ")) {
      const c = token(line, ctx);
      if (!happened.has(c)) out.push(c);
      happened.add(c);
      continue;
    }
    // the character itself
    if (section === "YOU" && m.self && new RegExp(`^${LABEL}, `).test(line)) {
      const s = new RegExp(`^${LABEL}, (.*)$`).exec(line)!;
      out.push(`You: ${playerLabel(w, gd, { ...w.self!, name: m.self.name }, null, true)}, ${s[8]}`);
      continue;
    }
    // your own nameless baby
    const nb = /^Your baby #(\d+) (has no name yet: .*)$/.exec(line);
    if (nb) {
      const r = refOf(Number(nb[1]));
      if (r == null) problem(`${ctx}: your nameless baby #${nb[1]} is not in PEOPLE`);
      out.push(r == null ? line : `Your baby (${r}) ${nb[2]}`);
      continue;
    }
    // children out of sight: "#12 LIRA (girl, 9)" -> "LIRA (girl, 9)"; "#12 (baby girl, 1.2)" -> "no name (baby girl, 1.2, <flower>)"
    if (/^Your children out of sight: /.test(line)) {
      out.push(line.replace(new RegExp(String.raw`#(\d+)(?: (${NAME}))? \((${SEX}), (${AGE})\)`, "g"), (all, id: string, name: string | undefined, sex: string, age: string) => {
        if (name) return `${name} (${sex}, ${age})`;
        const f = m.known.get(Number(id))?.flower;
        if (f === undefined) {
          problem(`${ctx}: child #${id} out of sight has no name and the page does not show their flower`);
          return all;
        }
        return `no name (${sex}, ${age}${f ? `, ${f}` : ""})`;
      }));
      continue;
    }
    // history: a person action's target -> the handle a PERSON_NAMES reply would have used
    let l = line;
    if (section === "YOUR LAST ACTIONS") {
      l = l.replace(new RegExp(`^(- ${STAMP}: (?:pick_up_baby|feed|give)) #(\\d+)( -> |$)`), (all, pre: string, id: string, post: string) => {
        const hd = targetAtTheTime(Number(id), line.slice(line.indexOf(" -> ") + 4), pre.replace(/^- [^:]+: /, ""));
        if (!hd) {
          problem(`${ctx}: the target #${id} of "${pre.replace(/^- [^:]+: /, "")}" is not in view: no handle`);
          return all;
        }
        return `${pre} "${hd}"${post}`;
      });
    }
    // OBS_TRIMS shortened "you're carrying baby #N NAME" to "(baby #N)": the name was dropped, not missing
    if (section === "YOUR LAST ACTIONS") {
      l = l.replace(/your arms are full \(baby #(\d+)\)/, (all, id: string) => {
        const r = refOf(Number(id));
        if (r == null) problem(`${ctx}: #${id} is not on the page with a name or in PEOPLE`);
        return r == null ? all : `your arms are full (${/^(a|an|the) |^someone$/.test(r) ? r : `baby ${r}`})`;
      });
    }
    out.push(token(l, ctx));
  }
  return out.join("\n");
}

/** the observation and its closing paragraphs (the instruction, a hint), split */
export function splitEnding(text: string): { page: string; ending: string } {
  const paras = text.split("\n\n");
  let i = paras.length;
  while (i > 1 && !paras[i - 1].startsWith("== ")) i--;
  // the last section's own paragraph runs to its end; anything after it that is not a section is the ending
  return { page: paras.slice(0, i).join("\n\n"), ending: i < paras.length ? `\n\n${paras.slice(i).join("\n\n")}` : "" };
}

/**
 * Recorded results and errors whose wording changed after the 9 Dec pilot and that the next pilot's prompt contradicts.
 * Each maps to today's wording from the harness's own code where the old line holds everything it needs, else the turn
 * is reported (category "wording").
 */
const OLD_WORDINGS: { re: RegExp; now?: (m: RegExpExecArray) => string | null; why: string }[] = [
  // reply.ts: a person-targeted action with no person, under PERSON_NAMES (the old text asked for "the number after #")
  {
    re: /"(pick_up_baby|feed|give)" needs "person": the number after # in the people list, or "x" and "y" of where the person stands; you did nothing/g,
    now: (m) => errorOf({ action: { type: m[1] } }),
    why: "the old \"needs person: the number after #\" error",
  },
  // reply.ts: "person" given as an object
  {
    re: /use a numeric person ID or put coordinates next to "type", like \{"type":"(pick_up_baby|feed|give)","x":X,"y":Y\}\. Omit "person" when using coordinates/g,
    now: (m) => errorOf({ action: { type: m[1], person: { id: 1 } } }),
    why: "the old \"use a numeric person ID\" error",
  },
  // reply.ts: today's message names the type the model wrote, which the old line does not keep
  { re: /choose one listed action type\. Reply with one JSON object like/g, why: "the old invalid-action message (today's names the type written, which the record does not keep)" },
  // body.ts: /ORDER today says how an order is given, from the followers at the time
  { re: /\/ORDER: no order to repeat(?! \()/g, why: "the old /ORDER refusal (today's says how to give an order, from the followers at the time)" },
  // body.ts: today's adds the next step from the food this character was shown earlier
  { re: /[Nn]o food you can pick by hand within \d+ tiles(?!\. (?:Walk further|You saw))/g, why: "the old no-food message (today's adds where food was seen earlier or to walk on)" },
];

function errorOf(reply: Record<string, unknown>): string | null {
  const r = checkExclusiveAction(reply, false, true, false, true);
  return "error" in r ? r.error : null;
}

/** old wordings in history results: mapped, or reported */
export function mapOldWordings(text: string, problems: string[]): string {
  let out = text;
  for (const w of OLD_WORDINGS) {
    out = out.replace(w.re, (...args) => {
      const m = args as unknown as RegExpExecArray;
      const now = w.now?.(m) ?? null;
      if (now == null) {
        const p = `wording: ${w.why}`;
        if (!problems.includes(p)) problems.push(p);
        return m[0];
      }
      return now;
    });
  }
  return out;
}

/** speech shown as not understood between people of founding families (in the 9 Dec run: everyone) */
const LANGUAGE_MARKS = [/\[their language differs from yours\]/, /\[other family: their language differs from yours\]/, /UNDERSTAND EACH OTHER BETTER/];

/** joins a conversion must never make; counted against the input so text that had them already is not blamed */
const BROKEN_JOINS = [/\byour (?:the|a|an) /g, /\bthe the\b/g, /\b(?:a|an) the\b/g, /\bbaby (?:the|a|an) /g, / {2,}/g, /\(\(/g, /(?<!\d)\)\)/g, /\(\s*\)/g];
export function brokenJoins(before: string, after: string): string[] {
  return BROKEN_JOINS.filter((re) => (after.match(re)?.length ?? 0) > (before.match(re)?.length ?? 0)).map((re) => `join: a conversion made "${(after.match(re) ?? [""])[0]}"`);
}

/** one page: persons and old wordings, then OBS_COMPACT; the closing paragraphs get the person conversion too */
export function retrofitObservation(text: string, cfg: Record<string, unknown>): Retrofit & { model: PageModel } {
  const problems: string[] = [];
  const notes: string[] = [];
  const { page, ending } = splitEnding(text);
  const model = readPage(page);
  // a page recorded with PERSON_NAMES ("You: NAME (...)", no "#N") has no persons to convert
  const named = !model.self && selfShown(page).named && !/#\d/.test(page);
  if (!model.self && !named) problems.push("person: YOU: the character's own line (#N NAME (...)) was not found");
  let out = mapOldWordings(convertPersons(page, model, problems, notes), problems);
  out = lastYears(babyLines(out, cfg, notes, text), Math.max(1, Math.floor(Number(cfg.memoryYearLines ?? 2))));
  // OBS_THOUGHTS / OBS_ACTIONS: the history as the pilot shows it today (compact.ts collapseHistory)
  if (cfg.obsCompact !== false) out = compactObservation(out, { ...compactContext(turnClock(cfg), gd), thoughtsShown: Number(cfg.obsThoughts ?? 10), actionsShown: Number(cfg.obsActions ?? 30) });
  // the closing paragraphs: a repeat or cycle sentence names the repeated action ("(feed #8)") as the history does
  const { w, pv } = pageWorld(model);
  const handles = pv.handles(peopleShown(w));
  let end = ending.replace(/\b(pick_up_baby|feed|give) #(\d+)\b/g, (all, type: string, id: string) => {
    const h = handles.get(Number(id)) ?? model.known.get(Number(id))?.name;
    if (!h) problems.push(`person: closing: the target #${id} of "${type}" is not in view: no handle`);
    return h ? `${type} "${h}"` : all;
  });
  end = convertPersons(end, model, problems, notes);
  // speech not understood between founding families (all of them understand each other under mtsFounderLanguagesShared)
  if (cfg.founderLanguagesShared !== false && LANGUAGE_MARKS.some((re) => re.test(page))) problems.push("language: the page shows speech not understood between founding families");
  problems.push(...brokenJoins(text, out + end));
  return { text: out + end, problems, notes, model };
}

const PERSON_KEYS = ["person", "person_id", "player", "target_id", "baby"];

/** a reply (JSON text or object): person ids -> handles, "#N" in its texts -> names (say: reported, never changed) */
export function retrofitReply(reply: unknown, model: PageModel, problems: string[], label = "reply"): unknown {
  const { w, pv } = pageWorld(model);
  const inView = pv.handles(peopleShown(w));
  const handles = { get: (id: number) => inView.get(id) ?? model.known.get(id)?.name ?? undefined };
  const asText = typeof reply === "string";
  let text = asText ? (reply as string) : JSON.stringify(reply);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined) {
    // a reference action as text: "pick_up_baby #10"
    text = text.replace(/\b(pick_up_baby|feed|give) #(\d+)\b/g, (all, type: string, id: string) => {
      const h = handles.get(Number(id));
      if (!h) problems.push(`person: ${label}: #${id} is not in view: no handle`);
      return h ? `${type} "${h}"` : all;
    });

    return text;
  }
  // numbers under person keys
  text = text.replace(new RegExp(`"(${PERSON_KEYS.join("|")})"\\s*:\\s*(\\d+)`, "g"), (all, _k: string, id: string) => {
    const h = handles.get(Number(id));
    if (!h) {
      problems.push(`person: ${label}: "person" ${id} is not in view: no handle`);
      return all;
    }
    return `"person":${JSON.stringify(h)}`;
  });
  // "#N" inside strings: names where the page resolves them
  const say = /"say"\s*:\s*"(?:[^"\\]|\\.)*#\d/.test(text) || /"type"\s*:\s*"say"[^}]*"text"\s*:\s*"(?:[^"\\]|\\.)*#\d/.test(text);
  if (say) problems.push(`person: ${label}: spoken words contain #N (not changed)`);
  if (/#\d/.test(text) && !say) {
    const sub: string[] = [];
    text = text.replace(/"((?:[^"\\]|\\.)*)"/g, (all, inner: string) => (/#\d/.test(inner) ? JSON.stringify(convertPersons(JSON.parse(all), model, sub)) : all));
    for (const s of sub) problems.push(s.replace(/^(\w+): (?:top: )?/, `$1: ${label}: `));
  }
  return asText ? text : JSON.parse(text);
}

/** the system prompt the pilot shows today for the old record's kind (adult, child under 3, thinking turn) */
export function newSystemPrompt(oldSystem: string, observation: string, cfg: Record<string, unknown>, problems: string[]): string {
  const thinking = /This is a thinking turn\./.test(oldSystem);
  const child = !thinking && !oldSystem.includes('{"type":"think"}');
  // an Eve with no name and no assigned surname names herself and her family; everyone else: the pilot's setting
  const freeEve = /You have no name yet, and neither does your family/.test(observation);
  if (!oldSystem.startsWith("You are a person in a world.")) problems.push("system: not a recognised pilot system prompt");
  return systemPromptFor(cfg as never, null, { child, thinking, assignedFounderSurnames: freeEve ? false : !!cfg.assignedFounderSurnames });
}

/** the pilot's effective configuration (study-config.ts effective: the env files through config.ts) */
async function pilotConfig(envFiles: string[]): Promise<Record<string, unknown>> {
  const { effective } = await import("./study-config.ts");
  const e = effective(envFiles) as { config: Record<string, unknown> };
  return e.config;
}

export async function retrofitTurn(t: Record<string, unknown>, cfg: Record<string, unknown>): Promise<Record<string, unknown>> {
  const problems: string[] = [];
  const obs = typeof t.observation === "string" ? t.observation : "";
  if (!obs) problems.push("input: no observation");
  const o = retrofitObservation(obs, cfg);
  problems.push(...o.problems);
  const out: Record<string, unknown> = { ...t };
  out.system = newSystemPrompt(typeof t.system === "string" ? t.system : "", obs, cfg, problems);
  out.observation = o.text;
  if (t.reply !== undefined) out.reply = retrofitReply(t.reply, o.model, problems);
  if (t.replies !== undefined) {
    if (Array.isArray(t.replies)) out.replies = t.replies.map((r, i) => retrofitReply(r, o.model, problems, `replies[${i}]`));
    else if (t.replies && typeof t.replies === "object") out.replies = Object.fromEntries(Object.entries(t.replies).map(([k, r]) => [k, retrofitReply(r, o.model, problems, `replies.${k}`)]));
  }
  // nothing anywhere may still show a person number: the whole user message, the system prompt, every reply
  const left: [string, unknown][] = [["observation", out.observation], ["system", out.system], ["reply", out.reply], ["replies", out.replies]];
  for (const [where, v] of left) {
    if (v === undefined) continue;
    const text = typeof v === "string" ? v : JSON.stringify(v);
    if (/#\d/.test(text)) problems.push(`person: a #N remains in the ${where}`);
  }
  out.problems = [...new Set(problems)];
  out.problemCategories = [...new Set((out.problems as string[]).map(categoryOf))].sort();
  out.notes = o.notes;
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const study = path.resolve(here, "../../../deploy/study");
  const ei = args.indexOf("--env");
  const env = ei >= 0 ? args[ei + 1].split(":") : [path.join(study, "shared.env"), path.join(study, "pilot.env")];
  const cfg = await pilotConfig(env);
  // --founder-languages off: the system prompt's family-language sentence in its off form (the 9 Dec world did not
  // share the founders' languages), and no "language" problems
  const fl = args.indexOf("--founder-languages");
  if (fl >= 0) {
    if (!["on", "off"].includes(args[fl + 1])) throw new Error("--founder-languages on|off");
    cfg.founderLanguagesShared = args[fl + 1] === "on";
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let n = 0, bad = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    n++;
    let t: Record<string, unknown>;
    try {
      t = JSON.parse(line);
    } catch (e) {
      bad++;
      process.stdout.write(JSON.stringify({ id: null, problems: [`input: line ${n}: not JSON (${(e as Error).message})`], problemCategories: ["input"], notes: [] }) + "\n");
      continue;
    }
    const r = await retrofitTurn(t, cfg);
    if ((r.problems as string[]).length) bad++;
    process.stdout.write(JSON.stringify(r) + "\n");
  }
  process.stderr.write(`retrofit-turn: ${n} turns, ${bad} with problems\n`);
}

if (process.argv[1]?.endsWith("retrofit-turn.ts")) await main();
