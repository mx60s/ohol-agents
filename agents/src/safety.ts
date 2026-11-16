// Sanitizing for text that ends up on the public stream page, and for
// agent-sourced text that goes into prompts (in-game speech, goals, thoughts).

// C0/C1 control chars, zero-width and bidi-override chars, BOM. \n and \t are
// handled separately (collapsed to spaces by cleanText).
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]/g;

/** Strip control/invisible chars, collapse whitespace, cap length (adds "…" when cut). */
export function cleanText(s: unknown, max: number): string {
  if (typeof s !== "string") return "";
  let t = s.replace(CONTROL, "").replace(/\s+/g, " ").trim();
  if (t.length > max) t = t.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
  return t;
}

/**
 * Viewer-facing one-liner from a model (e.g. the director's reason): cleanText
 * plus no links, mentions, markup or wrapping quotes.
 */
export function cleanPhrase(s: unknown, max: number): string {
  if (typeof s !== "string") return "";
  const t = s
    .replace(CONTROL, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/\b\S+\.(?:com|net|org|io|gg|tv|xyz|ly|me|co)\b\S*/gi, "")
    .replace(/@\w+/g, "")
    .replace(/[<>`*_#[\]{}|\\]/g, "");
  return cleanText(t, max).replace(/^["'\s]+|["'\s]+$/g, "");
}

/** Multi-sentence model prose for the stream (narration, story). Keeps it plain. */
export function cleanProse(s: unknown, max: number): string {
  if (typeof s !== "string") return "";
  const t = s
    .replace(CONTROL, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/[<>`*#[\]{}|\\]/g, "")
    .replace(/^["']|["']$/g, "");
  return cleanText(t, max);
}

/** Cap at n words (keeps it under the limit even if the model ran long). */
export function capWords(s: string, n: number): string {
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length <= n) return s;
  return words.slice(0, n).join(" ").replace(/[,;:]$/, "") + "…";
}

/**
 * Agent-sourced text as a quoted, truncated, escaped data literal for prompts.
 * JSON.stringify keeps quotes/newlines inside from breaking out of the string.
 */
export function quoteData(s: unknown, max: number): string {
  if (s == null || s === "") return "none";
  return JSON.stringify(cleanText(String(s), max));
}

/**
 * Strict JSON-object parse of a model reply. Allows surrounding whitespace and
 * a ``` code fence, nothing else. Returns null if it isn't exactly one object.
 */
export function parseJsonObjectStrict(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return null;
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
