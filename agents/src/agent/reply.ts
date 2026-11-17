// Parsing and checking the model's reply. Every way a turn can be wasted
// gets a plain explanation that goes into the next observation, so the model
// learns what went wrong. We never guess what a malformed action meant.

import { cleanText } from "../safety.ts";

export interface Action {
  type: string;
  x?: number;
  y?: number;
  person?: number;
  text?: string;
  slot?: number;
  seconds?: number;
  turns?: number;
  /** craft: the item to make */
  item?: string;
}

/** Required fields per action type (must match prompt.ts actionList). */
const SPECS: Record<string, { need?: ("xy" | "person" | "item" | "slot")[]; craft?: boolean }> = {
  use: { need: ["xy"] },
  drop: {},
  swap: { need: ["xy"] },
  take_out: { need: ["xy"] },
  eat: {},
  forage: {},
  craft: { need: ["item"], craft: true },
  undress: { need: ["slot"] },
  go: { need: ["xy"] },
  pick_up_baby: { need: ["person"] },
  feed: { need: ["person"] },
  jump: {},
  wait: {},
};

export function validActionTypes(craft: boolean): string[] {
  return Object.keys(SPECS).filter((k) => craft || !SPECS[k].craft);
}

const FORMAT = `Reply with one JSON object like {"thought":"...","action":{"type":"go","x":3,"y":4}}`;

/**
 * Pull the model's JSON object out of a reply. Forgiving where it's safe:
 * code fences, prose around the JSON, trailing commas, and several objects
 * (the LAST complete top-level one wins, as models often self-correct).
 */
export function parseReply(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  const t = (text ?? "").trim();
  if (!t) return { ok: false, reason: "your reply was empty" };
  const objs = topLevelObjects(t);
  for (let i = objs.length - 1; i >= 0; i--) {
    const v = tryJson(objs[i]);
    if (v && typeof v === "object" && !Array.isArray(v)) return { ok: true, value: v as Record<string, unknown> };
  }
  const whole = tryJson(t.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim());
  if (whole && typeof whole === "object" && !Array.isArray(whole)) return { ok: true, value: whole as Record<string, unknown> };
  const closed = closeTruncated(text);
  if (closed) return { ok: true, value: closed };
  if (!objs.length) return { ok: false, reason: t.includes("{") ? "your reply had an unfinished JSON object (cut off?)" : "your reply had no JSON object" };
  return { ok: false, reason: "your reply's JSON was malformed" };
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    // trailing commas before } or ] (outside strings)
    const fixed = stripTrailingCommas(s);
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
  // count open braces outside strings
  let depth = 0, inStr = false;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
  }
  if (inStr || depth < 1 || depth > 2) return null;
  const v = tryJson(trimmed + "}".repeat(depth));
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function stripTrailingCommas(s: string): string {
  let out = "";
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += s[++i] ?? "";
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/** Balanced top-level {...} spans, string-aware. */
function topLevelObjects(s: string): string[] {
  const out: string[] = [];
  let depth = 0, start = -1, inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}" && depth > 0) {
      depth--;
      if (depth === 0) out.push(s.slice(start, i + 1));
    }
  }
  return out;
}

/**
 * The model's action reduced to known fields with sane types: type is a short
 * identifier (an arbitrary string here used to flow, unquoted, into action
 * event text and from there into the narrator's prompt and the stream).
 */
export function sanitizeAction(v: unknown): Action | null {
  if (!v || typeof v !== "object") return null;
  const a = v as Record<string, unknown>;
  if (typeof a.type !== "string") return null;
  const type = /^[a-z_]{1,24}$/.test(a.type.trim()) ? a.type.trim() : "invalid";
  const out: Action = { type };
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && /^-?\d{1,9}(\.\d+)?$/.test(x.trim()) ? Number(x) : undefined);
  for (const k of ["x", "y", "person", "slot", "seconds", "turns"] as const) {
    const val = n(a[k]);
    if (val !== undefined) out[k] = val;
  }
  if (typeof a.item === "string") {
    // letters, digits, spaces and a little punctuation; object names are short
    const item = cleanText(a.item, 60).replace(/[^A-Za-z0-9 '\-]/g, " ").replace(/\s+/g, " ").trim();
    if (item) out.item = item;
  }
  return out;
}

/**
 * Check a parsed reply's action. Returns the action, or a reason the turn
 * did nothing, phrased for the model.
 */
export function checkAction(reply: Record<string, unknown>, craft: boolean): { action: Action } | { error: string } {
  const types = validActionTypes(craft);
  if (!("action" in reply) || reply.action == null) return { error: `your reply had no "action", so you did nothing. ${FORMAT}` };
  const raw = reply.action;
  if (typeof raw === "string") return { error: `"action" must be an object like {"type":"${types.includes(raw) ? raw : "go"}",...}, not a string; you did nothing` };
  const a = sanitizeAction(raw);
  if (!a) return { error: `"action" needs a "type" (one of: ${types.join(", ")}); you did nothing` };
  if (a.type === "invalid" || !SPECS[a.type] || (SPECS[a.type].craft && !craft)) {
    const shown = typeof (raw as { type?: unknown }).type === "string" ? cleanText((raw as { type: string }).type, 24).replace(/[^A-Za-z0-9_ ]/g, "") : "";
    return { error: `unknown action type "${shown}"; valid types: ${types.join(", ")}. You did nothing` };
  }
  for (const need of SPECS[a.type].need ?? []) {
    if (need === "xy" && !(Number.isFinite(a.x) && Number.isFinite(a.y))) return { error: `"${a.type}" needs numeric "x" and "y" (copy them from your observation); you did nothing` };
    if (need === "person" && !(Number.isFinite(a.person) && a.person! > 0)) return { error: `"${a.type}" needs "person": the number after # in the people list; you did nothing` };
    if (need === "item" && !a.item) return { error: `"craft" needs "item": the name of the thing to make, e.g. "Sharp Stone"; you did nothing` };
    if (need === "slot" && !(Number.isInteger(a.slot) && a.slot! >= 0 && a.slot! <= 5)) return { error: `"undress" needs "slot" 0-5; you did nothing` };
  }
  return { action: a };
}
