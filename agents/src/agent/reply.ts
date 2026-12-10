// Parsing and checking the model's reply. Every way a turn can be wasted
// gets a plain explanation that goes into the next observation, so the model
// learns what went wrong. We never guess what a malformed action meant:
// only spelling variants and a fixed list of aliases are accepted.

import { cleanText, parseJsonObjectStrict } from "../safety.ts";

export interface Action {
  type: string;
  x?: number;
  y?: number;
  person?: number;
  /** PERSON_NAMES: the person as the agent wrote them ("LYRA SIRGO", "red poppy"), resolved when the action runs */
  who?: string;
  text?: string;
  /** forget: one memory's number in the observation */
  number?: number;
  slot?: number;
  seconds?: number;
  turns?: number;
  /** craft: the item to make */
  item?: string;
  /** search: the words to look up ("" clears the last search) */
  what?: string;
  /** emote: the emote word; command: the command word */
  name?: string;
  /** drop / take_out: the container worn in this clothing slot (0 hat .. 5 backpack) instead of a tile */
  worn?: number;
  /** TRACE_FORMAT: a thing or person by name ("Stone", "LENA II"), resolved when the action runs (agent/trace.ts) */
  target?: string;
}

/** clothing slots as the server numbers them (protocol.txt SELF/SREMV) */
export const WORN_SLOTS = ["hat", "tunic", "front shoe", "back shoe", "bottom", "backpack"];

/**
 * The emotes a player can send, by the server's emotion index (OneLifeData7 contentSettings/emotionWords.ini
 * line order; allowedEmotRange 38 and forbiddenEmots leave these 19; the client sends "/word" as EMOT 0 0 i).
 */
export const EMOTES: Record<string, number> = {
  happy: 0, mad: 1, angry: 2, sad: 3, devious: 4, joy: 5, blush: 6, hubba: 9, ill: 10, yoohoo: 11, hmph: 12, love: 13, oreally: 14, shock: 15,
  point: 34, wait: 35, wave: 36, here: 37, upyours: 38,
};

/** The client's slash commands that ask the server something (LivingLifePage.cpp: /MOTHER, /LEADER, /PROPERTY, /ORDER, /UNFOLLOW). */
export const COMMANDS: Record<string, string> = { MOTHER: "MOTH", LEADER: "LEAD", PROPERTY: "PROP", ORDER: "ORDR", UNFOLLOW: "UNFOL" };

/** Required fields per action type (must match prompt.ts actionList). */
const SPECS: Record<string, { need?: ("xy" | "person" | "item" | "slot" | "what" | "name")[]; craft?: boolean; think?: boolean }> = {
  use: { need: ["xy"] },
  drop: {},
  swap: { need: ["xy"] },
  take_out: { need: ["xy"] }, // or "worn"
  eat: {},
  forage: {},
  craft: { need: ["item"], craft: true },
  undress: { need: ["slot"] },
  go: { need: ["xy"] },
  pick_up_baby: { need: ["person"] },
  feed: { need: ["person"] },
  give: { need: ["person"] },
  jump: {},
  wait: {},
  search: { need: ["what"] },
  emote: { need: ["name"] },
  command: { need: ["name"] },
  // a thinking turn (THINK_TURN=1, thinkturn.ts): only when the feature is on, else unknown like any other word
  think: { think: true },
};

/**
 * Other spellings of the action types. "pick_up" means pick_up_baby when a
 * person is given, else use (picking up a thing is a bare-hand use).
 * Keys are normalised: lowercase, spaces and hyphens as "_".
 */
const ALIASES: Record<string, string> = {
  use_on: "use", interact: "use", apply: "use", grab: "use",
  hand: "give", give_to: "give", pass: "give", hand_over: "give", pass_to: "give",
  put_down: "drop", set_down: "drop", place: "drop", put: "drop",
  exchange: "swap", swap_with: "swap",
  takeout: "take_out", take_from: "take_out", remove: "take_out",
  wear: "eat", put_on: "eat", consume: "eat", eat_held: "eat", use_on_self: "eat", dress: "eat",
  gather_food: "forage",
  make: "craft", build: "craft",
  take_off: "undress", remove_clothing: "undress",
  walk: "go", move: "go", walk_to: "go", go_to: "go", goto: "go", move_to: "go",
  pickup_baby: "pick_up_baby", pick_baby: "pick_up_baby", carry: "pick_up_baby", carry_baby: "pick_up_baby", hold_baby: "pick_up_baby", pick_up_person: "pick_up_baby",
  use_on_person: "feed", feed_baby: "feed",
  wiggle: "jump",
  idle: "wait",
  plan: "think", reflect: "think",
  lookup: "search", look_up: "search", how: "search", how_to: "search", how_to_make: "search", recipe: "search", hint: "search", hints: "search", find_recipe: "search",
};

export function validActionTypes(craft: boolean, think = false): string[] {
  return Object.keys(SPECS).filter((k) => (craft || !SPECS[k].craft) && (think || !SPECS[k].think));
}

/** a known type (or alias of one) that is available: "think" and its aliases only with thinking turns on */
function knownType(n: string, think: boolean): boolean {
  const t = SPECS[n] ? n : ALIASES[n];
  return !!t && (think || !SPECS[t]?.think);
}

/** max length of a "remember" entry (kept verbatim, see kept.ts) */
export const REMEMBER_CHARS = 200;

/** One-action pilot goals use the model's reply budget. Keep the full text after normalizing it. */
export function cleanGoal(value: unknown): string {
  return cleanText(value, Infinity);
}

/** keys of a "remember" object that hold the memory itself ({"text": "...", "importance": "high"} keeps only the text) */
const REMEMBER_TEXT_KEYS = ["text", "memory", "remember", "note", "content", "fact"];

/**
 * The reply's optional "remember": the texts to keep, each cleaned like say/goal and kept as written (kept.ts).
 * The rule:
 * - a string is one memory;
 * - a list (the shakedown's Qwen3-32B sent lists in 236 of 692 replies) is one memory per item, each item read
 *   by this rule (strings, or objects as below);
 * - an object is read for its text only: the value of its first text key (REMEMBER_TEXT_KEYS: "text", "memory",
 *   ...), so {"text": "...", "importance": "high"} keeps the text and never "high"; an object whose keys are all
 *   list numbers ({"1": "...", "2": "..."}) is a numbered list, one memory per value; any other object is not
 *   read;
 * - empty values ("", null, [], {}) are nothing to keep.
 * `unusable`: a non-empty value (or part of one) the rule can't read (a number, true, an object without text):
 * the agent is told it was not kept, never dropped silently. The old per-turn "note" field stays ignored: it is not
 * read as "remember" (the notebook was removed on purpose).
 */
export function parseRemember(reply: Record<string, unknown>): { texts: string[]; unusable: boolean } {
  const texts: string[] = [];
  let unusable = false;
  const add = (v: string) => {
    const t = cleanText(v, REMEMBER_CHARS);
    if (t && !texts.includes(t)) texts.push(t);
  };
  const walk = (v: unknown, depth: number) => {
    if (v === undefined || v === null) return;
    if (typeof v === "string") return add(v);
    if (depth < 2 && Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    if (depth < 2 && isObj(v)) {
      const keys = Object.keys(v);
      if (!keys.length) return;
      const k = REMEMBER_TEXT_KEYS.find((t) => typeof v[t] === "string");
      if (k) return add(v[k] as string);
      if (keys.every((x) => /^\d+$/.test(x))) return keys.forEach((x) => walk(v[x], depth + 1));
    }
    unusable = true;
  };
  walk(reply.remember, 0);
  return { texts, unusable };
}

/** "forget" values that mean "nothing to forget" (the shakedown's Qwen3-32B sent 0 in 154 of 692 replies) */
const FORGET_NONE = /^(none|nothing|no|n\/?a|null|-+|no memory|nothing to forget)$/i;

/**
 * The reply's optional "forget": the memories to let go, each the number of a memory as listed
 * (3, "3", "#3", "3.") or its exact text; a list of those for several. [] = nothing to forget: absent,
 * null, false, "", [], 0 or any number below 1, "0", "none" and the like.
 */
export function parseForget(reply: Record<string, unknown>): (number | string)[] {
  const one = (v: unknown): (number | string)[] => {
    if (typeof v === "number") return Number.isFinite(v) && v >= 1 ? [v] : [];
    if (typeof v !== "string") return [];
    const m = /^\s*#?\s*(\d{1,4})\s*\.?\s*$/.exec(v);
    if (m) return Number(m[1]) >= 1 ? [Number(m[1])] : [];
    const t = cleanText(v, REMEMBER_CHARS);
    return t && !FORGET_NONE.test(t) ? [t] : [];
  };
  const v = reply.forget;
  const out = Array.isArray(v) ? v.flatMap(one) : one(v);
  return [...new Set(out)];
}

const FORMAT = `Reply with one JSON object like {"thought":"...","action":{"type":"go","x":3,"y":4}}`;

/** ACTION_LIST=0 (one action per turn): what the agent is told when its reply had several actions anyway */
export const ONE_ACTION_TEXT = {
  /** the history line's label (in place of "(actions list)") */
  label: "(other actions)",
  firstOnly: (n: number) => `you do one action each turn, so only the first of the ${n} actions in your reply counted; the other ${n - 1} ${n - 1 === 1 ? "was" : "were"} not done`,
};

/**
 * Pull the model's JSON object out of a reply. Forgiving where it's safe:
 * <think>/<reasoning> blocks (which often draft JSON) are dropped first; then
 * every balanced {...} span is a candidate, string-aware, so prose with
 * braces around the JSON doesn't matter. The LAST top-level object with an
 * "action"/"actions" key wins (models draft, then correct themselves), else
 * the last object. Candidates that fail strict JSON get a lenient pass:
 * trailing commas, // comments, single quotes, unquoted keys.
 */
export function parseReply(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  const raw = text ?? "";
  if (!raw.trim()) return { ok: false, reason: "your reply was empty" };
  const t = stripReasoning(raw);
  if (!t.trim()) return { ok: false, reason: "your reply had only reasoning and no JSON object (cut off?)" };
  const { objs, openStart } = objectSpans(t);
  // an object that never closed (cut off) contains everything after it: try closing it first
  const closed = openStart >= 0 ? closeTruncated(t.slice(openStart)) : null;
  if (closed && ("action" in closed || "actions" in closed)) return { ok: true, value: closed };
  const top = objs.filter((o) => !o.nested && o.value && (o.start < openStart || openStart < 0 || !closed));
  const withAction = top.filter((o) => "action" in o.value! || "actions" in o.value!);
  const pick = withAction.at(-1) ?? top.at(-1);
  if (pick) return { ok: true, value: pick.value! };
  if (closed) return { ok: true, value: closed };
  if (!objs.length) return { ok: false, reason: t.includes("{") ? "your reply had an unfinished JSON object (cut off?)" : "your reply had no JSON object" };
  return { ok: false, reason: "your reply's JSON was malformed" };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A single complete reply. Never recover one choice from a list, a draft, or a truncated second choice. */
export function parseExclusiveReply(text: string): ReturnType<typeof parseReply> {
  // Some providers leave a leading reasoning block in the answer. Do not strip tags inside JSON strings.
  const body = (text ?? "").trim().replace(/^<(think|thinking|reasoning)>[\s\S]*?<\/\1>\s*/i, "");
  const value = parseJsonObjectStrict(body);
  if (!value) return { ok: false, reason: "expected one complete JSON object" };
  // JSON.parse silently keeps the last of duplicate keys, including two actions or two types.
  // Scan only already-valid JSON. Quoted strings consume their escapes and any braces inside.
  const stack: Set<string>[] = [];
  for (const m of body.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    const token = m[0];
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (m[1]) {
      const key = JSON.parse(token.slice(0, -m[1].length)) as string;
      const keys = stack.at(-1)!;
      if (keys.has(key)) return { ok: false, reason: "use each JSON field only once" };
      keys.add(key);
    }
  }
  return { ok: true, value };
}

/** Drop reasoning: <think>...</think> (also <thinking>, <reasoning>), a dangling "...</think>" prefix, an unclosed trailing <think>. */
export function stripReasoning(s: string): string {
  let t = s.replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, " ");
  const closers = [...t.matchAll(/<\/(think|thinking|reasoning)>/gi)];
  if (closers.length) {
    const last = closers[closers.length - 1];
    t = t.slice(last.index! + last[0].length);
  }
  const open = t.search(/<(think|thinking|reasoning)>/i);
  if (open >= 0) t = t.slice(0, open);
  return t.replace(/^\s+/, "");
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    const fixed = lenient(s);
    if (fixed === s) return undefined;
    try {
      return JSON.parse(fixed);
    } catch {
      return undefined;
    }
  }
}

/**
 * A reply cut off just before its closing braces ("...\"y\": 130 }\n"):
 * close it, but only when the last value is clearly complete (ends in a
 * brace, bracket, quote, or a number followed by a line break). A number
 * cut mid-way ("-15" of "-154") is never completed.
 */
function closeTruncated(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  const body = text.slice(start).replace(/```\s*$/, "");
  const trimmed = body.trimEnd();
  const complete = /[}\]"]$/.test(trimmed) || (/[\d]$/.test(trimmed) && /\n\s*$/.test(body)) || /\b(true|false|null)$/.test(trimmed);
  if (!complete) return null;
  // count open braces and brackets outside strings
  const stack: string[] = [];
  let inStr = false;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") stack.pop();
  }
  if (inStr || stack.length < 1 || stack.length > 3) return null;
  const v = tryJson(trimmed + stack.reverse().join(""));
  return isObj(v) ? v : null;
}

/** JSON-ish to JSON: drop trailing commas and // comments, single-quoted strings to double, quote bare keys. */
function lenient(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') {
      // copy a double-quoted string verbatim
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      out += s.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "'") {
      // single-quoted string: ends at a ' followed by , : } ] (so apostrophes inside survive)
      let j = i + 1, str = "";
      while (j < s.length && !(s[j] === "'" && /^\s*[,:}\]]/.test(s.slice(j + 1)))) {
        if (s[j] === "\\" && j + 1 < s.length) {
          str += s[j + 1] === "'" ? "'" : s[j] + s[j + 1];
          j += 2;
          continue;
        }
        str += s[j] === '"' ? '\\"' : s[j];
        j++;
      }
      out += `"${str}"`;
      i = j;
      continue;
    }
    if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") continue;
    }
    // bare key: {type: "go"} / , x: 3
    const m = /^[A-Za-z_][A-Za-z0-9_]*(?=\s*:)/.exec(s.slice(i, i + 40));
    if (m && /[{,]\s*$/.test(out)) {
      out += `"${m[0]}"`;
      i += m[0].length - 1;
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * Every balanced {...} span, string-aware (double quotes). A span that isn't
 * valid JSON(-ish) is skipped and the scan continues inside it, so stray
 * braces in prose don't hide the real object; spans inside a skipped one are
 * marked nested and never chosen as the reply. openStart: where an object
 * that never closed begins (a cut-off reply), else -1.
 */
function objectSpans(s: string): { objs: { value: Record<string, unknown> | null; nested: boolean; start: number }[]; openStart: number } {
  const objs: { value: Record<string, unknown> | null; nested: boolean; start: number }[] = [];
  let openStart = -1;
  let skippedUntil = -1;
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "{") continue;
    const end = balancedEnd(s, i);
    if (end < 0) {
      if (openStart < 0 && i > skippedUntil) openStart = i;
      continue;
    }
    const nested = i < skippedUntil;
    const v = tryJson(s.slice(i, end + 1));
    objs.push({ value: isObj(v) ? v : null, nested, start: i });
    if (isObj(v)) {
      if (!nested) i = end; // the whole object is consumed
    } else skippedUntil = Math.max(skippedUntil, end);
  }
  return { objs, openStart };
}

/** index of the } closing the { at i, or -1 */
function balancedEnd(s: string, i: number): number {
  let depth = 0, inStr = false;
  for (let k = i; k < s.length; k++) {
    const c = s[k];
    if (inStr) {
      if (c === "\\") k++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return k;
  }
  return -1;
}

/** "Pick Up", "pick-up", " PICK_UP " -> "pick_up" */
function normType(t: string): string {
  return t.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** a number, or a numeric string ("12", "#12", " -3 ") */
function num(x: unknown): number | undefined {
  if (typeof x === "number" && Number.isFinite(x)) return x;
  if (typeof x === "string" && /^\s*#?-?\d{1,9}(\.\d+)?\s*$/.test(x)) return Number(x.trim().replace(/^#/, ""));
  return undefined;
}

/** coordinates from x/y, "pos":[x,y], "target":{x,y}, or "x":"(3, -4)" */
function coords(a: Record<string, unknown>): [number, number] | null {
  const x = num(a.x), y = num(a.y);
  if (x !== undefined && y !== undefined) return [x, y];
  for (const k of ["x", "pos", "position", "target", "at", "xy", "coords", "tile"]) {
    const v = a[k];
    if (Array.isArray(v) && v.length === 2 && num(v[0]) !== undefined && num(v[1]) !== undefined) return [num(v[0])!, num(v[1])!];
    if (isObj(v) && num(v.x) !== undefined && num(v.y) !== undefined) return [num(v.x)!, num(v.y)!];
    if (typeof v === "string") {
      const m = /^\s*\(?\s*(-?\d{1,9})\s*,\s*(-?\d{1,9})\s*\)?\s*$/.exec(v);
      if (m) return [Number(m[1]), Number(m[2])];
    }
  }
  return null;
}

/**
 * The model's action reduced to known fields with sane types. The type is
 * normalised (case, spaces, hyphens) and mapped through ALIASES; anything
 * else becomes "invalid" (an arbitrary string here used to flow, unquoted,
 * into action event text and from there into the narrator's prompt and the
 * stream). A bare string is a type with no arguments ("forage").
 */
export function sanitizeAction(v: unknown, think = false, names = false): Action | null {
  if (typeof v === "string") v = { type: v };
  if (!isObj(v)) return null;
  const a = typeof v.type === "string" ? v : keyedType(v, think);
  if (!a || typeof a.type !== "string") return null;
  const n = normType(a.type);
  const out: Action = { type: "invalid" };
  const xy = coords(a);
  if (xy) [out.x, out.y] = xy;
  const person = num(a.person) ?? num(a.person_id) ?? num(a.player) ?? num(a.id) ?? num(a.target_id) ?? num(a.baby);
  if (person !== undefined) out.person = person;
  // PERSON_NAMES: a person by name or flower ("person":"LYRA SIRGO", "person":"red poppy"): kept as written, resolved
  // by the agent (only words a name or a description is made of: letters, digits, spaces and , . ' ( ) -; anything
  // else is not read). Off, as before: a name is not read, and the coordinates below may come from "baby" or "player"
  else if (names && !xy && typeof a.person === "string" && !coords({ at: a.person })) {
    const who = cleanText(a.person, 80);
    if (who && /[A-Za-z]/.test(who) && /^[A-Za-z0-9 ,.'()-]+$/.test(who)) out.who = who;
  }
  // the prompt's "the person is "person":ID or "x":X,"y":Y of where they stand", read as one value of "person":
  // {"x":X,"y":Y}, [X,Y], "(X, Y)", or {"id":ID}
  else if (!xy) {
    for (const k of ["person", "baby", "target", "player"]) {
      const v = a[k];
      if (v === undefined || v === null) continue;
      const at = coords({ at: v });
      if (at) {
        [out.x, out.y] = at;
        break;
      }
      const id = isObj(v) ? num(v.id) ?? num(v.person) ?? num(v.player_id) : undefined;
      if (id !== undefined) {
        out.person = id;
        break;
      }
    }
  }
  for (const k of ["slot", "seconds", "turns"] as const) {
    const val = num(a[k]);
    if (val !== undefined) out[k] = val;
  }
  // "worn": 5, "5" or "backpack"
  if (a.worn !== undefined && a.worn !== null && a.worn !== false) {
    const w = num(a.worn) ?? (typeof a.worn === "string" ? WORN_SLOTS.indexOf(a.worn.trim().toLowerCase().replace(/_/g, " ")) : -1);
    out.worn = w ?? -1;
  }
  if (typeof a.item === "string") {
    // letters, digits, spaces and a little punctuation; object names are short
    const item = cleanText(a.item, 60).replace(/[^A-Za-z0-9 '\-]/g, " ").replace(/\s+/g, " ").trim();
    if (item) out.item = item;
  }
  if (typeof a.text === "string") {
    const text = cleanText(a.text, 200);
    if (text) out.text = text;
  }
  let type = n;
  if (ALIASES[n] === "search" || n === "search") {
    // the words to look up: "what" (also "item", "query", "thing", "text"); "" clears
    const raw = [a.what, a.item, a.query, a.thing, a.name, a.text].find((v) => typeof v === "string");
    if (typeof raw === "string") out.what = cleanText(raw, 60).replace(/[^A-Za-z0-9 '\-]/g, " ").replace(/\s+/g, " ").trim();
    delete out.text;
    delete out.item;
  }
  if (n === "emote" || n === "command") {
    // the word: "name" (also "emote"/"command"/"what"/"text"), with or without the client's "/"
    const raw = [a.name, a.emote, a.command, a.what, a.text].find((v) => typeof v === "string");
    if (typeof raw === "string") {
      const w = raw.trim().replace(/^\//, "").replace(/[^A-Za-z]/g, "");
      if (w) out.name = n === "emote" ? w.toLowerCase() : w.toUpperCase();
    }
    delete out.text;
  }
  if (n === "pick_up" || n === "pickup" || n === "take") type = out.person !== undefined && !xy ? "pick_up_baby" : "use";
  else if (ALIASES[n]) type = ALIASES[n];
  if (/^[a-z_]{1,24}$/.test(type) && (SPECS[type] || type === "say")) out.type = type;
  return out;
}

/**
 * {"wait":{"turns":1}}, {"drop":{"x":1,"y":2}}, {"eat":{}}: the type written as
 * the only key, its arguments as the value (Qwen does this). Only when that key
 * is a known type or alias; otherwise null.
 */
function keyedType(v: Record<string, unknown>, think = false): Record<string, unknown> | null {
  const keys = Object.keys(v);
  if (keys.length !== 1) return null;
  const k = keys[0], n = normType(k);
  if (!(knownType(n, think) || n === "pick_up" || n === "pickup" || n === "say")) return null;
  const val = v[k];
  if (val == null) return { type: k };
  if (isObj(val)) return { ...val, type: k };
  // {"wait":1}, {"say":"F"}: the one argument as a plain value
  if (n === "wait" && typeof val === "number") return { type: k, turns: val };
  if (n === "say" && typeof val === "string") return { type: "say", text: val };
  if ((n === "search" || ALIASES[n] === "search") && typeof val === "string") return { type: k, what: val };
  return null;
}

/**
 * Check a parsed reply's action. Returns the action, or a reason the turn
 * did nothing, phrased for the model. Also accepted: a bare string action
 * ("action":"forage"), and the action's fields at the top level of the reply
 * ({"type":"go","x":1,"y":2}).
 */
export function checkAction(reply: Record<string, unknown>, craft: boolean, think = false, names = false): { action: Action } | { error: string } {
  let raw: unknown = reply.action;
  if (raw == null && typeof reply.type === "string") raw = reply;
  // speaking was the whole turn: not an invalid reply
  if (raw == null && hasSay(reply)) return { action: { type: "say" } as Action };
  if (raw == null) return { error: `your reply had no "action", so you did nothing. ${FORMAT}` };
  return checkOne(raw, craft, hasSay(reply), think, names);
}

// Only fields from the advertised action may appear. In particular a nested say, goal,
// actions list or second memory must not be silently discarded by sanitizeAction.
const EXCLUSIVE_ARGS: Record<string, readonly string[]> = {
  say: ["text"], goal: ["text"], remember: ["text"], forget: ["number"],
  use: ["x", "y", "item"], drop: ["x", "y", "worn"], swap: ["x", "y"], take_out: ["x", "y", "worn", "item"],
  eat: [], forage: ["x", "y"], craft: ["item"], undress: ["slot"], go: ["x", "y"],
  pick_up_baby: ["person", "x", "y"], feed: ["person", "x", "y"], give: ["person", "x", "y"],
  jump: [], emote: ["name"], command: ["name"], wait: ["turns"], think: [], search: ["what"],
};

/** Validate the whole decision before accepting even its thought. No first-of-many fallback. */
export function checkExclusiveAction(reply: Record<string, unknown>, craft: boolean, think = false, tester = false, names = false): ReturnType<typeof checkAction> {
  // Qwen occasionally copies the chosen option verbatim, e.g. {"type":"think"}.
  // Pass every field through the same allowlist so shorthand never admits a second action.
  if (typeof reply.type === "string" && !("action" in reply)) {
    const { thought, ...action } = reply;
    reply = "thought" in reply ? { thought, action } : { action };
  }
  const a = reply.action;
  if (!isObj(a) || typeof a.type !== "string" || Object.keys(reply).some((k) => k !== "action" && k !== "thought" && !(tester && k === "issue"))) {
    return { error: `choose one action. Speech, setting a goal, remembering and forgetting each take a turn. ${FORMAT}` };
  }
  if (("thought" in reply && typeof reply.thought !== "string") || ("issue" in reply && typeof reply.issue !== "string")) {
    return { error: `optional fields must be text. ${FORMAT}` };
  }
  const type = a.type;
  if (!Object.hasOwn(EXCLUSIVE_ARGS, type) || (type === "think" && !think) || (type === "craft" && !craft)) return { error: unknownTypeError(type, a, craft, think) };
  if ((type === "give" || type === "feed" || type === "pick_up_baby") && isObj(a.person)) {
    return names
      ? { error: `"person" is one text: the person's name, or their flower like "red poppy"; or put coordinates next to "type", like {"type":"${type}","x":X,"y":Y}` }
      : { error: `use a numeric person ID or put coordinates next to "type", like {"type":"${type}","x":X,"y":Y}. Omit "person" when using coordinates` };
  }
  if (Object.entries(a).some(([k, v]) => k !== "type" && (!EXCLUSIVE_ARGS[type].includes(k) || (typeof v !== "string" && typeof v !== "number")))) {
    return { error: `include only the listed fields for "${type}" with one value each` };
  }
  if (type === "goal" || type === "say" || type === "remember") {
    const text = type === "goal" ? cleanGoal(a.text) : cleanText(a.text, type === "remember" ? REMEMBER_CHARS : 200);
    return text ? { action: { type, text } } : { error: `"${type}" needs one nonempty "text" string` };
  }
  if (type === "forget") {
    if (typeof a.number !== "number" || !Number.isSafeInteger(a.number) || a.number < 1) return { error: `"forget" needs one positive memory number, e.g. {"type":"forget","number":1}` };
    return { action: { type, number: a.number } };
  }
  // A malformed optional target must not silently become "nearest" or take priority over a second one.
  if ("x" in a || "y" in a) {
    if (num(a.x) === undefined || num(a.y) === undefined) return { error: `"${type}" needs both "x" and "y" for a tile` };
    if ("worn" in a || "person" in a) return { error: `choose only one target for "${type}"` };
  }
  if ("item" in a && !cleanText(a.item, 60)) return { error: `"item" needs a name` };
  return checkAction(reply, craft, think, names);
}

/**
 * One-action replies: what the agent is told for an action type that isn't listed. It names the type it sent, points
 * at the listed action that does what the word suggests (never done in its place: the agent is corrected, not
 * rewritten), and lists the valid types.
 */
const SUGGEST: Record<string, (a: Record<string, unknown>) => string> = {
  pick: (a) => ("person" in a || "baby" in a
    ? `to pick up a baby, use "pick_up_baby"`
    : `to pick up a thing, use "use" with empty hands on its tile: {"type":"use","x":X,"y":Y}`),
  drop: () => `to put down what you hold, use "drop" (with "x","y" of an empty tile, or none for next to you)`,
  go: () => `to walk, use "go" with "x","y"`,
  give: () => `to hand something to a person, use "give"`,
  eat: () => `to eat or put on what you hold, use "eat"`,
  use: () => `to use what you hold (or bare hands) on a thing, use "use" with its "x","y"`,
  make: () => `there is no crafting action: things are made by using one thing on another with "use"`,
  say: () => `to speak, use "say" with "text"`,
  search: () => `to look up how something is made, use "search" with "what"`,
  forage: () => `to pick and eat food, use "forage"`,
  take_out: () => `to take an item out of a container, use "take_out" with its "x","y"`,
  wait: () => `to do nothing for a while, use "wait"`,
  think: () => `to think it over, use "think" (when it is listed)`,
};
const SUGGEST_FOR: Record<string, string> = {
  pick_up: "pick", pickup: "pick", pick: "pick", take: "pick", grab: "pick", get: "pick", collect: "pick", gather: "pick", lift: "pick", hold: "pick", carry: "pick", pick_up_item: "pick", pick_up_object: "pick",
  put_down: "drop", set_down: "drop", place: "drop", put: "drop", release: "drop", throw: "drop",
  walk: "go", move: "go", walk_to: "go", go_to: "go", goto: "go", move_to: "go", travel: "go", explore: "go", run: "go",
  hand: "give", give_to: "give", pass: "give", hand_over: "give", offer: "give", share: "give",
  consume: "eat", wear: "eat", put_on: "eat", dress: "eat", drink: "eat",
  use_on: "use", interact: "use", apply: "use", combine: "use", chop: "use", dig: "use", cut: "use", plant: "use", fill: "use",
  craft: "make", make: "make", build: "make", create: "make",
  talk: "say", speak: "say", shout: "say", tell: "say", ask: "say", call: "say", sing: "say", name: "say",
  lookup: "search", look_up: "search", recipe: "search", how_to: "search",
  gather_food: "forage", harvest: "forage", eat_food: "forage", find_food: "forage",
  takeout: "take_out", take_from: "take_out", remove: "take_out", take_out_item: "take_out",
  idle: "wait", rest: "wait", sleep: "wait", stay: "wait",
  plan: "think", reflect: "think",
};

export function unknownTypeError(type: string, a: Record<string, unknown>, craft: boolean, think: boolean): string {
  const shown = cleanText(type, 24).replace(/[^A-Za-z0-9_ ]/g, "");
  const n = normType(type);
  const hint = SUGGEST[SUGGEST_FOR[n] ?? ""];
  const valid = Object.keys(EXCLUSIVE_ARGS).filter((k) => (think || k !== "think") && (craft || k !== "craft"));
  return `"${shown}" is not an action you can choose, so you did nothing.${hint ? ` ${hint(a).replace(/^./, (c) => c.toUpperCase())}.` : ""} The action types are: ${valid.join(", ")}`;
}

/** the reply also has top-level "say" words (then {"type":"say"} without text just means "speaking is my turn") */
function hasSay(reply: Record<string, unknown>): boolean {
  return typeof reply.say === "string" && reply.say.trim().length > 0;
}

/**
 * The reply's steps: one "action", or an "actions" list (also accepted as an
 * array under "action") of up to `max` steps, run in order. Steps past `max`
 * and everything from the first invalid step on are not run; notes say so.
 */
export function checkActions(reply: Record<string, unknown>, craft: boolean, max: number, think = false, single = false, names = false): { steps: Action[]; notes: string[] } | { error: string } {
  // also {"action":{"type":"actions","actions":[...]}}: the list wrapped as one action (Qwen does this)
  // (the list key also comes as "steps" or "items")
  const wrapped = wrappedList(reply.action);
  const listed = Array.isArray(reply.actions) ? reply.actions : Array.isArray(reply.action) ? reply.action : wrapped;
  if (!listed) {
    const c = checkAction(reply, craft, think, names);
    return "error" in c ? c : { steps: [c.action], notes: [] };
  }
  // ACTION_LIST=0: one action per turn; the first of several is the turn's action, and the result line says so
  if (single) {
    if (!listed.length) return { error: `your reply had no action, so you did nothing. ${FORMAT}` };
    const c = checkOne(listed[0], craft, hasSay(reply), think, names);
    if ("error" in c) return listed.length > 1 ? { error: `${c.error}. ${ONE_ACTION_TEXT.firstOnly(listed.length).replace(/^y/, "Y")}` } : c;
    return { steps: [c.action], notes: listed.length > 1 ? [ONE_ACTION_TEXT.firstOnly(listed.length)] : [] };
  }
  if (!listed.length) return { error: `your "actions" list was empty, so you did nothing. ${FORMAT}` };
  const notes: string[] = [];
  let list = listed;
  if (list.length > max) {
    notes.push(max === 1 ? `only one action runs per turn; the other ${list.length - 1} were not done` : `only ${max} steps run per turn; the last ${list.length - max} were not done`);
    list = list.slice(0, max);
  }
  const steps: Action[] = [];
  for (let i = 0; i < list.length; i++) {
    let c = checkOne(list[i], craft, hasSay(reply), think, names);
    // a thinking turn takes the rest of the turn: only alone or as the last step
    if (!("error" in c) && c.action.type === "think" && i < list.length - 1) c = { error: `"think" can only be the only action or the last one in a list; you did nothing` };
    if ("error" in c) {
      if (i === 0) return { error: list.length > 1 ? `step 1: ${c.error}` : c.error };
      notes.push(`step ${i + 1} and later not done: ${c.error.replace(/; you did nothing$|\. You did nothing$/, "")}`);
      break;
    }
    steps.push(c.action);
  }
  return { steps, notes };
}

/** {"type":"actions","actions"|"steps"|"items":[...]}: an actions list written as one action. */
function wrappedList(a: unknown): unknown[] | null {
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  const o = a as Record<string, unknown>;
  if (!/^actions$/i.test(String(o.type ?? "actions"))) return null;
  for (const k of ["actions", "steps", "items"]) if (Array.isArray(o[k])) return o[k] as unknown[];
  return null;
}

function checkOne(raw: unknown, craft: boolean, topSay = false, think = false, names = false): { action: Action } | { error: string } {
  const types = validActionTypes(craft, think);
  if (Array.isArray(raw)) return { error: `"action" must be one object like {"type":"go",...}, not a list; you did nothing` };
  const a = sanitizeAction(raw, think, names);
  if (!a) return { error: `"action" needs a "type" (one of: ${types.join(", ")}); you did nothing` };
  const given = typeof raw === "string" ? raw : (raw as { type: string }).type;
  if (a.type === "invalid" || (a.type !== "say" && SPECS[a.type].craft && !craft) || (a.type !== "say" && SPECS[a.type].think && !think)) {
    const shown = cleanText(given, 24).replace(/[^A-Za-z0-9_ ]/g, "");
    return { error: `unknown action type "${shown}"; valid types: ${types.join(", ")}. You did nothing` };
  }
  if (a.type === "say" && !a.text && !topSay) return { error: `to speak, put the words in "say" (e.g. "say":"HELLO"); you did nothing` };
  for (const need of SPECS[a.type]?.need ?? []) {
    if (need === "xy" && a.type === "take_out" && a.worn !== undefined) continue;
    if (need === "xy" && !(Number.isFinite(a.x) && Number.isFinite(a.y))) return { error: `"${a.type}" needs numeric "x" and "y" (copy them from your observation); you did nothing` };
    // a person: "person":ID (the number after #), or "x","y" of where they stand (people shown without a number)
    if (names && need === "person" && a.person !== undefined && !a.who && !(Number.isFinite(a.x) && Number.isFinite(a.y)))
      return { error: `"${a.type}" needs "person" as a name or a flower, not a number: e.g. "person":"LYRA SIRGO" or "person":"red poppy" (or "x" and "y" of where they stand); you did nothing` };
    if (need === "person" && !(Number.isFinite(a.person) && a.person! > 0) && !(names && a.who) && !(Number.isFinite(a.x) && Number.isFinite(a.y)))
      return names
        ? { error: `"${a.type}" needs "person": their name as you know it, or their flower like "red poppy" (or "x" and "y" of where they stand); you did nothing` }
        : { error: `"${a.type}" needs "person": the number after # in the people list, or "x" and "y" of where the person stands; you did nothing` };
    if (need === "item" && !a.item) return { error: `"craft" needs "item": the name of the thing to make, e.g. "Sharp Stone"; you did nothing` };
    if (need === "what" && a.what === undefined) return { error: `"search" needs "what": the name of a thing, e.g. "Fire" ("" clears the last search); you did nothing` };
    if (need === "name" && a.type === "emote" && !(a.name && a.name in EMOTES)) return { error: `"emote" needs "name": one of ${Object.keys(EMOTES).join(", ")}; you did nothing` };
    if (need === "name" && a.type === "command" && !(a.name && a.name in COMMANDS)) return { error: `"command" needs "name": one of ${Object.keys(COMMANDS).join(", ")}; you did nothing` };
    if (need === "slot" && !(Number.isInteger(a.slot) && a.slot! >= 0 && a.slot! <= 5)) return { error: `"undress" needs "slot" 0-5; you did nothing` };
  }
  if (a.worn !== undefined && (a.type === "drop" || a.type === "take_out") && !(Number.isInteger(a.worn) && a.worn >= 0 && a.worn <= 5))
    return { error: `"worn" needs a clothing slot 0-5 (5 backpack); you did nothing` };
  // without PERSON_NAMES a person is a number (as before): a name is not read
  if (!names) delete a.who;
  // PERSON_NAMES: a number is never a person (refused above without coordinates); with "x","y" the coordinates say
  // who, and the number is dropped so no "#N" is echoed back (last actions, the "had moved" note)
  else if (a.person !== undefined) delete a.person;
  return { action: a };
}
