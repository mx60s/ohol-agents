// The replay experiment's variants, as transformations of a recorded decision (system prompt + user message, as the
// pilot sent them). The pilot's call log records the observation text, not the world state it was built from, so the
// views can't be rebuilt by observe.ts; each switch is applied to the recorded text with the harness's own functions
// where it can be (trims.ts, layout.ts, prompt.ts texts) and faithful text rules where it can't (stamps, sections),
// checked against observe.ts on synthetic states (variants.test.ts).

import { trimObservation } from "../../agent/trims.ts";
import { layoutV2, RECENT_TURNS } from "../../agent/layout.ts";
import { GOAL_FIELD, historyNoteLine, PROMPT_FACT_LINES, REMEMBER_FIELD } from "../../agent/prompt.ts";
import { STAGE_STEPS, stageLine } from "../../agent/lifestages.ts";
import { REPEAT_TEXT, THINK_NUDGE_TEXT } from "../../agent/thinknudge.ts";

export const QUESTION = "What do you do next? Reply with JSON only.";
export const HINT_TODAY = 'When you have finished something and are not sure what to do next, you can spend this turn deep in thought ("think").';

export interface Turn {
  system: string;
  user: string;
}

/** split a recorded user message into the observation body, the hint/nudge line (if any) and the closing question */
export function splitUser(user: string): { body: string; hint: string | null } {
  const q = user.endsWith(QUESTION) ? user.slice(0, -QUESTION.length).trimEnd() : user.trimEnd();
  const parts = q.split("\n\n");
  const last = parts[parts.length - 1];
  if (parts.length > 1 && !last.includes("\n") && !last.startsWith("== ") && !last.startsWith("- ") && !/^Thinking at length/.test(last)) return { body: parts.slice(0, -1).join("\n\n"), hint: last };
  return { body: q, hint: null };
}

export function joinUser(body: string, hint: string | null): string {
  return `${body}${hint ? `\n\n${hint}` : ""}\n\n${QUESTION}`;
}

/** remove a whole section (its header line through the blank line before the next) */
export function dropSection(body: string, header: RegExp): string {
  return body.split("\n\n").filter((p) => !header.test(p.split("\n")[0])).join("\n\n");
}

/** keep only the last n action lines of YOUR LAST ACTIONS (the thoughts stay) */
export function keepActions(body: string, n: number): string {
  return body.split("\n\n").map((p) => {
    if (!p.startsWith("== YOUR LAST ACTIONS ==")) return p;
    const lines = p.split("\n");
    const isAct = (l: string) => /^- (just now|\d+ turns? ago|turn \d+): /.test(l) && !/: "/.test(l.slice(0, l.indexOf(": ") + 3));
    const actIdx = lines.map((l, i) => (isAct(l) ? i : -1)).filter((i) => i >= 0);
    const drop = new Set(actIdx.slice(0, Math.max(0, actIdx.length - n)));
    return lines.filter((_, i) => !drop.has(i)).join("\n").replace(/\(You see your last 30 actions/, `(You see your last ${n} actions`);
  }).join("\n\n");
}

/** the age shown in YOU ("Age 29.9 of at most 60"), or null */
export function ageOf(body: string): number | null {
  const m = /^Age (\d+(?:\.\d+)?) of at most/m.exec(body);
  return m ? Number(m[1]) : null;
}

/**
 * Stamps written once: in a real v2 view an event's "turn N" never changes; the log's "N turns ago" is game time
 * rounded, so the same event can come out a turn apart on consecutive views. A stamp seen before for the same text in
 * the same stream (within 2 turns) is reused.
 */
export class StampMemory {
  private m = new Map<string, number[]>();
  /** a new view: stamps given out in it are not given again, and action stamps never go backwards within it */
  private used = new Set<string>();
  private floor = -Infinity;
  view() {
    this.used = new Set();
    this.floor = -Infinity;
  }
  get(text: string, t: number, ordered = false): number {
    const seen = this.m.get(text) ?? [];
    for (const v of seen) {
      if (Math.abs(v - t) > 2 || this.used.has(`${text}@${v}`) || (ordered && v < this.floor)) continue;
      this.used.add(`${text}@${v}`);
      if (ordered) this.floor = v;
      return v;
    }
    const v = ordered ? Math.max(t, this.floor) : t;
    seen.push(v);
    this.m.set(text, seen);
    this.used.add(`${text}@${v}`);
    if (ordered) this.floor = v;
    return v;
  }
}

/**
 * The v2 layout from a recorded current-layout view: "N turns ago" older than RECENT_TURNS on actions, notes and the goal
 * becomes "turn T" with T = (age x 25) - N, the turn of this life (observe.ts: turn = age x 25, so lifeTurn(now) is age x
 * 25), the history note says "30 or more", then layout.ts layoutV2 re-orders. `stamps` keeps stamps stable along a
 * stream. `windowStart`: with chunked trimming, how many of the oldest action lines to leave out (prep.ts: the chunked
 * window emulated from below, 21-30 lines instead of 30-39, since older lines aren't in the log).
 */
export function recordedToV2(body: string, stamps: StampMemory | null = null, windowStart = 0): string {
  const age = ageOf(body);
  if (age == null) return body;
  const now = Math.round(age * 25);
  stamps?.view();
  const T = (text: string, n: number, ordered = false) => (stamps ? stamps.get(text, now - n, ordered) : now - n);
  let dropped = 0;
  const out = body.split("\n").map((l) => {
    let m = /^- (\d+) turns? ago: (.*)$/.exec(l);
    if (m && Number(m[1]) > RECENT_TURNS && !/^"/.test(m[2])) return `- turn ${T(m[2], Number(m[1]), true)}: ${m[2]}`;
    m = /^(\d+)\. \((\d+) turns? ago\) (.*)$/.exec(l);
    if (m && Number(m[2]) > RECENT_TURNS) return `${m[1]}. (turn ${T(`note:${m[3]}`, Number(m[2]))}) ${m[3]}`;
    m = /^Your current goal \(set (\d+) turns? ago\): (.*)$/.exec(l);
    if (m && Number(m[1]) > RECENT_TURNS) return `Your current goal (set at turn ${T(`goal:${m[2]}`, Number(m[1]))}): ${m[2]}`;
    return l.replace(/^\(You see your last (\d+) actions/, "(You see your last $1 or more actions");
  });
  // the chunked window, emulated: leave out the oldest `windowStart` action lines
  const res: string[] = [];
  let inActs = false;
  for (const l of out) {
    if (l.startsWith("== ")) inActs = l === "== YOUR LAST ACTIONS ==";
    if (inActs && dropped < windowStart && /^- (turn \d+|\d+ turns? ago|just now): (?!")/.test(l)) {
      dropped++;
      continue;
    }
    res.push(l);
  }
  return layoutV2(res.join("\n"), now);
}

/** OBS_TRIMS on a recorded turn: the observation trimmed, the history note added to the system prompt */
export function withTrims(t: Turn, shown = 30, yearLines = 2, v2 = false): Turn {
  const { body, hint } = splitUser(t.user);
  return { system: `${t.system}\n\n${historyNoteLine(shown, yearLines, v2)}`, user: joinUser(trimObservation(body), hint) };
}

/** replace the reply format's remember / goal wording, or add the passing sentence */
export function withSystem(system: string, which: "remember_examples" | "goal_owner" | "prompt_facts"): string {
  if (which === "remember_examples") return system.replace(REMEMBER_FIELD.today, REMEMBER_FIELD.examples);
  if (which === "goal_owner") return system.replace(GOAL_FIELD.today, GOAL_FIELD.owner);
  return system.replace(PROMPT_FACT_LINES.anchor, `${PROMPT_FACT_LINES.anchor} ${PROMPT_FACT_LINES.passing}`);
}

/**
 * ACTION_LIST=0 (one action per turn) on a recorded system prompt: the paragraph that offers an "actions" list is taken
 * out, which leaves exactly the prompt prompt.ts builds with the switch on. The recorded observation is left as it was
 * (its older lines may still show steps of earlier lists).
 */
export function withOneAction(system: string): string {
  return system.replace(/^Instead of "action" you may give "actions": [^\n]*\n/m, "");
}

/** the hint line replaced (null = no line) */
export function withHint(user: string, line: string | null): string {
  const { body } = splitUser(user);
  return joinUser(body, line);
}

export const HINT_LINES = {
  plain: HINT_TODAY,
  scheduled: THINK_NUDGE_TEXT,
  repeatA: (n: number, desc: string) => REPEAT_TEXT.line("a", n, desc),
  repeatB: (n: number, desc: string) => REPEAT_TEXT.line("b", n, desc),
};

/** LIFE_STAGES at a child's turn, as if the step had just passed: goal and earlier thoughts gone, the line under JUST HAPPENED */
export function withLifeStage(user: string, female: boolean, clearNotes: boolean): string {
  const { body, hint } = splitUser(user);
  const age = ageOf(body) ?? 0;
  // the replay's variant as measured: the latest of the steps at 3 and 5, both clearing (the live switch now clears at 3 only)
  const step = [...STAGE_STEPS].reverse().find((s) => (s.age === 3 || s.age === 5) && s.age <= age);
  if (!step) return user;
  const line = stageLine(step, female);
  let b = body.split("\n").filter((l) => !l.startsWith("Your current goal")).join("\n");
  // earlier thoughts: the "Your recent thoughts:" block inside YOUR LAST ACTIONS
  b = b.replace(/Your recent thoughts:\n(- [^\n]*: "[^\n]*"\n?)+/, "");
  if (clearNotes) b = dropSection(b, /^== THINGS YOU CHOSE TO REMEMBER ==/);
  if (line) b = /\n== JUST HAPPENED ==\n/.test(`\n${b}`) ? b.replace(/== JUST HAPPENED ==\n/, `== JUST HAPPENED ==\n- ${line}\n`) : `${b}\n\n== JUST HAPPENED ==\n- ${line}`;
  return joinUser(b, hint);
}

/** a goal set by a thinking turn just now: the goal line replaced, the think result added to the history */
export function withGoal(user: string, goal: string, thinkTurns = 6): string {
  const { body, hint } = splitUser(user);
  const lines = body.split("\n");
  const gi = lines.findIndex((l) => l.startsWith("Your current goal"));
  const gl = `Your current goal (just set): ${goal}`;
  if (gi >= 0) lines[gi] = gl;
  else {
    const ni = lines.findIndex((l) => /^(Your name is|No name yet|You have no name yet)/.test(l));
    lines.splice(ni >= 0 ? ni + 1 : 1, 0, gl);
  }
  let b = lines.join("\n");
  b = b.replace(/(== YOUR LAST ACTIONS ==\n(?:\([^\n]*\)\n)?)/, `$1`);
  const ai = b.indexOf("== YOUR LAST ACTIONS ==");
  if (ai >= 0) {
    const end = b.indexOf("\n\n", ai);
    const ins = `\n- just now: think -> you thought for ${thinkTurns} turns; goal set: "${goal}"`;
    b = end >= 0 ? b.slice(0, end) + ins + b.slice(end) : b + ins;
  }
  return joinUser(b, hint);
}

/** Sample a nearby carried child only from the current people list, never from history or speech. */
export function hasNearbyCarriedChild(user: string): boolean {
  const people = user.split(/^== PEOPLE(?: NEAR YOU)? ==\n/m)[1]?.split("\n\n")[0] ?? "";
  return /carried by #\d+/.test(people);
}

/** people in view: id -> { female, age, carriedBy } from PEOPLE lines ("- #14 LILY II MAPLE (woman, 18, ...) ...") and YOU */
export function peopleOf(body: string): Map<number, { female: boolean | null; age: number | null; carriedBy: number | null }> {
  const out = new Map<number, { female: boolean | null; age: number | null; carriedBy: number | null }>();
  for (const l of body.split("\n")) {
    const m = /^- #(\d+)[^(]*\((woman|man|girl|boy|baby girl|baby boy), (\d+(?:\.\d+)?)/.exec(l);
    if (!m) continue;
    const c = /carried by #(\d+)/.exec(l);
    out.set(Number(m[1]), { female: /woman|girl/.test(m[2]), age: Number(m[3]), carriedBy: c ? Number(c[1]) : null });
  }
  return out;
}

const nurses = (p: { female: boolean | null; age: number | null } | undefined) => !!p && p.female === true && p.age != null && p.age >= 14 && p.age <= 40;

/** the agent itself: id, sex, age from the first YOU line ("#14 LILY II MAPLE (woman, 18), ..."), and the baby it holds */
export function selfOf(body: string): { id: number | null; female: boolean | null; age: number | null; holdingBaby: number | null } {
  const m = /^#(\d+)[^(]*\((?:no name, )?(woman|man|girl|boy|baby girl|baby boy), (\d+(?:\.\d+)?)/m.exec(body);
  const h = /^Holding: baby #(\d+)/m.exec(body);
  return { id: m ? Number(m[1]) : null, female: m ? /woman|girl/.test(m[2]) : null, age: ageOf(body) ?? (m ? Number(m[3]) : null), holdingBaby: h ? Number(h[1]) : null };
}

/** RESULT_HINTS texts in place of today's, on recorded result and cry lines (game/body.ts, agent/salience.ts) */
export function withResultHints(user: string): string {
  const { body } = splitUser(user);
  const people = peopleOf(body);
  const me = selfOf(body);
  const iNurse = nurses({ female: me.female, age: me.age });
  return user
    .replace(/nothing happened \((#\d+[^()]*?) is being carried by (#\d+[^()]*?)\)/g, "nothing happened ($1 is in $2's arms: a carried baby can't be taken; $2 would have to put the baby down first)")
    .replace(/used held item on (#\d+[^:]*?): nothing happened \(your arms are full: you're carrying (?:baby )?(#\d+)[^;]*; put the baby down first\)/g, (all, who: string, held: string) =>
      who.startsWith(held)
        ? iNurse
          ? `feed ${who}: nothing happened. You are carrying ${who}, and holding a baby is what nurses it: its food doesn't drain while you hold it, so nothing more is needed. "feed" gives food or clothing you hold to someone else, and you can't do it while carrying a baby`
          : `feed ${who}: nothing happened. You are carrying ${who}, but only a woman aged 14 to 40 nurses a baby by holding it. "feed" gives food or clothing you hold to someone else, and you can't do it while carrying a baby: put the baby down first`
        : all)
    .replace(/tried to pick up (#(\d+)[^:]*?): your arms are full \(carrying ([^)]*)\); put them down first/g, (all, who: string, id: string, held: string) => {
      const p = people.get(Number(id));
      return p?.age != null && p.age >= 5 ? `tried to pick up ${who}: ${who} is ${Math.floor(p.age)}, and only someone under 5 can be carried. A baby can't be handed over: you put ${held} down, and the other person picks the baby up` : all;
    })
    .replace(/your baby (#(\d+)) says "(F+)" \(hungry; holding it nurses it\)/g, (all, ref: string, id: string, f: string) =>
      me.holdingBaby === Number(id)
        ? iNurse ? `your baby ${ref} says "${f}" in your arms (you are nursing it: holding it is all it needs)` : `your baby ${ref} says "${f}" in your arms (you can't nurse: only a woman aged 14 to 40 nurses a baby by holding it)`
        : all);
}

/**
 * BABY_CRY_WHEN_NURSED=0 as the people around hear it: a baby's bare "F" while a nursing woman carries it is never
 * uttered, so it is removed from HEARD and JUST HAPPENED (babies named by #id only; strangers' cries stay).
 */
export function withoutNursedCries(user: string): string {
  const { body, hint } = splitUser(user);
  const people = peopleOf(body);
  const me = selfOf(body);
  const quiet = new Set<number>();
  for (const [id, p] of people) {
    if (p.age == null || p.age >= 3 || p.carriedBy == null) continue;
    const c = p.carriedBy === me.id ? { female: me.female, age: me.age } : people.get(p.carriedBy);
    if (nurses(c)) quiet.add(id);
  }
  if (me.holdingBaby != null && nurses({ female: me.female, age: me.age })) quiet.add(me.holdingBaby);
  if (!quiet.size) return user;
  const cry = (l: string) => [...quiet].some((id) => new RegExp(`#${id}\\b[^"]*"F{1,3}"`).test(l));
  const b = body.split("\n").filter((l) => !(l.startsWith("- ") && cry(l))).join("\n");
  return joinUser(b, hint);
}

/**
 * Lines that never change moved up, every fact and time wording kept: YOU's stable lines stay first, then PAST YEARS and
 * the SEARCH section (no relative stamps in either), then the rest of YOU under "== YOU (now) ==", then everything else
 * in its order. Notes keep their "N turns ago", so they stay where they are.
 */
export function stableUp(body: string): string {
  const parts = body.split("\n\n");
  const youIdx = parts.findIndex((p) => p.startsWith("== YOU =="));
  if (youIdx < 0) return body;
  const STABLE = ["#", "You wear ", "Your followers:", "Your name is ", "You follow ", "Speech: at your age", "No name yet", "You have no name yet"];
  const you = parts[youIdx].split("\n");
  const st = you.slice(1).filter((l) => STABLE.some((p) => l.startsWith(p)));
  const rest = you.slice(1).filter((l) => !STABLE.some((p) => l.startsWith(p)));
  const moved = parts.filter((p) => /^== (YOUR PAST YEARS|SEARCH)/.test(p.split("\n")[0]));
  const others = parts.filter((p, i) => i !== youIdx && !moved.includes(p));
  return [["== YOU ==", ...st].join("\n"), ...moved, ["== YOU (now) ==", ...rest].join("\n"), ...others].join("\n\n");
}
