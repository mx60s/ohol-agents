// The "finish the sentence" thinking cut (LLM_THINK_CUT): when the thinking limit is reached, the model
// may finish the sentence (or paragraph) it is in, then answers. docs/study-config.md "Thinking cut".
//
// Mechanism (vLLM 0.34, Qwen3, reasoning parser qwen3), two steps:
//  1. the decision request as in mode `hard`, but streamed, with thinking_token_budget = the hard stop
//     (LLM_THINK_CUT_STOP_TOKENS) and max_tokens = hard stop + LLM_THINK_CUT_ANSWER_TOKENS. The client
//     watches the reasoning; once LLM_REASONING_MAX_TOKENS (the soft limit) are reached it closes the
//     connection at the first boundary (findBoundary). A thought that ends by itself, or that the server
//     ends at the hard stop, goes on to its answer in this same request: one call, nothing extra.
//  2. only after a boundary cut: the same messages plus the assistant turn "<think>\n{thought}\n</think>\n\n",
//     continue_final_message: true, response_format json_object, max_tokens = LLM_THINK_CUT_ANSWER_TOKENS.
//     vLLM 0.34 starts the reply in content when the prompt already closes the thought
//     (parser_engine.set_prompt_token_ids) and constrains it to JSON from the first token
//     (v1/structured_output: is_reasoning_end(prompt_token_ids)).
// Not used: continuing a partial thought (the Qwen3 template always closes an assistant message's thought);
// stop strings (literal only, checked over the whole output including the JSON reply; no regex, so
// abbreviations can't be told apart); a logits processor in the server (a change to the pods' launch).

import type { ChatMessage, ChatOptions, Llm, LlmResult } from "./llm.ts";

export type ThinkCutMode = "hard" | "sentence" | "paragraph";
/** how a thought ended: by itself, at a boundary after the soft limit (the client cut), or at the hard stop (server) */
export type ThinkEnd = "natural" | "boundary" | "hard";

export interface ThinkCutInfo {
  mode: ThinkCutMode;
  end: ThinkEnd;
  /** thinking tokens of the thought as used (boundary: reported count when the cut was seen, a few past the boundary at most) */
  thinkTokens: number;
  soft: number;
  stop: number;
  /** ms of step 2 (boundary cuts only), null otherwise */
  step2Ms: number | null;
  /** ms of step 1 */
  step1Ms: number;
}

/** words that end in a full stop without ending the sentence (lower case, without the final ".") */
const ABBREV = new Set(["e.g", "i.e", "vs", "cf", "approx", "mr", "mrs", "ms", "dr", "st", "jr", "sr", "no", "nr", "fig", "ca", "resp", "incl", "esp", "min", "max", "sec"]);
/** "Step 1." / "Option 2." / "No. 3": a numbered label, not a sentence */
const LABEL_NUMBER = /\b(?:step|option|phase|plan|part|item|point|case|priority|choice|rule|stage|level|no|nr|number|#)\s*\d+$/i;
const CLOSERS = `)"'\`]*_”’」』`;
const LATIN_END = ".?!";
const CJK_END = "。？！";
const isLower = (c: string) => /\p{Ll}/u.test(c);

/** start of the line holding index i */
const lineStart = (t: string, i: number) => t.lastIndexOf("\n", i - 1) + 1;
/** a list item line: "1. ...", "a) ...", "- ...", "* ...", "• ..." */
const LIST_ITEM = /^\s*(?:\d+[.)]|[A-Za-z][.)]|[-*•])\s/;
/** a line of a JSON draft inside the thought: `"key": ...` */
const JSON_LINE = /^\s*"[\w ]+"\s*:/;

/** quotes and brackets of one line are all closed (straight double quotes paired, “” and () [] 「」 matched) */
export function balanced(line: string): boolean {
  const n = (c: string) => line.split(c).length - 1;
  return n('"') % 2 === 0 && n("“") <= n("”") && n("(") <= n(")") && n("[") <= n("]") && n("「") <= n("」");
}

/** the "." at text[i] ends an abbreviation, an initial, a list marker or a numbered label (not a sentence) */
function nonFinalDot(lineBefore: string): boolean {
  if (/^\s*(\d+|[A-Za-z]|[ivxIVX]+)$/.test(lineBefore)) return true; // list marker "1." / "a." / "iv."
  if (LABEL_NUMBER.test(lineBefore)) return true; // "Step 1." "No. 3"
  const word = /([\p{L}.]+)$/u.exec(lineBefore)?.[1] ?? "";
  if (!word) return false;
  if (ABBREV.has(word.toLowerCase())) return true;
  if (/^(\p{L}\.)+\p{L}$/u.test(word)) return true; // "e.g", "a.m", "U.S", "p.m"
  if (/^\p{Lu}$/u.test(word)) return true; // an initial: "John J."
  return false;
}

/**
 * Where a thought may be closed: the index just after the first boundary whose end lies at or after `from`, or
 * null if none is confirmed yet (a sentence end needs the next non-blank character to be sure).
 * sentence: [.!?] (plus closing quotes/brackets) followed by a line break, or by a blank and a character that
 *   is not a lowercase letter; or 。？！; never after an abbreviation or initial (e.g., p.m., U.S., Mr., John J.),
 *   a list marker or numbered label ("1.", "Step 1.", "No. 3"), inside an ellipsis ("...", "…"), in a JSON draft
 *   line, or while a quote or bracket opened on the line is still open. Also the end of a list item line (balanced).
 *   Decimals (2.5) have no blank and never count. Text without any of these runs to the hard stop.
 * paragraph: a blank line ("\n\n") after text, unless the line before ends with ":" (a list follows), is a JSON
 *   draft line or leaves a quote or bracket open.
 * Derived from the shakedown run's recorded thoughts and checked on them (tools/cut-boundaries.ts).
 */
export function findBoundary(text: string, from: number, mode: "sentence" | "paragraph"): number | null {
  if (mode === "paragraph") {
    let i = text.indexOf("\n\n", Math.max(0, from - 1));
    while (i >= 0) {
      const before = text.slice(0, i).trimEnd();
      const last = before.slice(lineStart(before, before.length));
      if (before && !before.endsWith(":") && before.length >= from && !JSON_LINE.test(last) && balanced(last)) return before.length;
      i = text.indexOf("\n\n", i + 2);
    }
    return null;
  }
  for (let i = Math.max(0, from - 2); i < text.length; i++) {
    const c = text[i];
    if (c === "\n") {
      // end of a list item line (its last character is the boundary)
      const ls = lineStart(text, i);
      const line = text.slice(ls, i);
      const lineEnd = ls + line.trimEnd().length;
      if (lineEnd >= from && LIST_ITEM.test(line) && line.trim().length > 3 && !/[:,]$/.test(line.trimEnd()) && balanced(line)) return lineEnd;
      continue;
    }
    const cjk = CJK_END.includes(c);
    if (!cjk && !LATIN_END.includes(c)) continue;
    if (c === "." && text[i - 1] === ".") continue; // inside an ellipsis (handled at its first dot)
    let j = i + 1;
    while (j < text.length && (LATIN_END.includes(text[j]) || CJK_END.includes(text[j]))) j++;
    const run = text.slice(i, j);
    if (run.includes("..")) continue; // an ellipsis trails off, it doesn't end
    if (text[j] === "…") continue;
    while (j < text.length && CLOSERS.includes(text[j])) j++;
    const end = j;
    if (end < from) continue;
    if (j >= text.length) return null; // the next character decides
    const ls = lineStart(text, i);
    const lineBefore = text.slice(ls, i);
    if (!balanced(text.slice(ls, end))) continue; // inside quoted speech or brackets
    if (JSON_LINE.test(lineBefore)) continue;
    if (cjk) return end;
    if (text[j] !== " " && text[j] !== "\t" && text[j] !== "\n") continue; // 2.5, e.g, "x".y, ".},"
    if (c === "." && nonFinalDot(lineBefore)) continue;
    let k = j;
    while (k < text.length && (text[k] === " " || text[k] === "\t")) k++;
    if (k < text.length && text[k] === "\n") return end;
    if (k >= text.length) return null;
    if (isLower(text[k])) continue; // "etc. and", "so. maybe"
    if (c === "." && /\d/.test(text[k]) && /\b(no|nr|number)$/i.test(lineBefore)) continue;
    return end;
  }
  return null;
}

/** settings of the cut (config.ts) */
export interface ThinkCutConfig {
  llmThinkCut?: ThinkCutMode;
  /** soft limit: the thinking budget */
  llmReasoningMaxTokens: number;
  llmThinkCutStopTokens?: number;
  llmThinkCutAnswerTokens?: number;
  /** ms without a chunk (after the first) that aborts the streamed first step; 0 = default 20 s */
  llmThinkCutIdleMs?: number;
}

export function cutLimits(cfg: ThinkCutConfig) {
  const soft = cfg.llmReasoningMaxTokens;
  const stop = cfg.llmThinkCutStopTokens && cfg.llmThinkCutStopTokens > soft ? cfg.llmThinkCutStopTokens : soft + 200;
  const answer = cfg.llmThinkCutAnswerTokens && cfg.llmThinkCutAnswerTokens > 0 ? cfg.llmThinkCutAnswerTokens : 400;
  return { soft, stop, answer, total: stop + answer };
}

/**
 * One decision under the sentence / paragraph cut. `llm` carries the life's route and the decision's
 * deadline (both steps share it). Never retried with a larger total: a reply that runs out of tokens comes
 * back as it is (finish_reason "length") and is a wasted turn, so no reply holds a round past
 * hard stop + answer tokens. A failure of either step throws, which the caller treats as a missed turn;
 * step 1's partial output is never used after a boundary cut, so nothing can act twice.
 */
export async function cutDecision(llm: Pick<Llm, "chat">, messages: ChatMessage[], cfg: ThinkCutConfig & { llmThinkCut: "sentence" | "paragraph" }): Promise<LlmResult & { thinkCut: ThinkCutInfo }> {
  const mode = cfg.llmThinkCut;
  const { soft, stop, answer, total } = cutLimits(cfg);
  let from: number | null = null;
  let cutAt: number | null = null;
  let tokensAtCut = 0;
  let prevLen = 0;
  const onReasoning = (reasoning: string, tokens: number): boolean => {
    if (from == null && tokens >= soft) from = prevLen;
    prevLen = reasoning.length;
    if (from == null) return false;
    const b = findBoundary(reasoning, from, mode);
    if (b == null) return false;
    cutAt = b;
    tokensAtCut = tokens;
    return true;
  };
  const t1 = Date.now();
  const step1Opts: ChatOptions = {
    maxTokens: total,
    extra: { chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: stop },
    stream: true,
    onReasoning,
    noFallback: true,
    streamIdleMs: cfg.llmThinkCutIdleMs && cfg.llmThinkCutIdleMs > 0 ? cfg.llmThinkCutIdleMs : 20_000,
  };
  const r1 = await llm.chat(messages, step1Opts);
  const step1Ms = Date.now() - t1;
  if (!r1.stoppedByClient || cutAt == null) {
    // ended by itself or at the hard stop; the answer came in the same request
    const rt = r1.reasoningTokens ?? 0;
    const end: ThinkEnd = rt >= stop ? "hard" : "natural";
    return { ...r1, thinkCut: { mode, end, thinkTokens: rt, soft, stop, step2Ms: null, step1Ms } };
  }
  const thought = (r1.reasoningText ?? "").slice(0, cutAt).replace(/^\n+/, "").trimEnd();
  const t2 = Date.now();
  const r2 = await llm.chat([...messages, { role: "assistant", content: `<think>\n${thought}\n</think>\n\n` }], {
    maxTokens: answer,
    extra: { chat_template_kwargs: { enable_thinking: true }, continue_final_message: true, add_generation_prompt: false },
    stream: false,
    noFallback: true,
  });
  const step2Ms = Date.now() - t2;
  return {
    ...r2,
    promptTokens: r1.promptTokens + r2.promptTokens,
    cachedTokens: (r1.cachedTokens ?? 0) + (r2.cachedTokens ?? 0),
    completionTokens: tokensAtCut + r2.completionTokens,
    reasoningTokens: tokensAtCut,
    reasoningText: thought,
    costUsd: r1.costUsd + r2.costUsd,
    latencyMs: r1.latencyMs + r2.latencyMs,
    ttftMs: r1.ttftMs ?? null,
    // the replay fields describe step 1 (what the thought was generated from); step 2's request is in thinkCut
    sentMessages: r1.sentMessages,
    request: { ...r1.request, step2: r2.request },
    thinkCut: { mode, end: "boundary", thinkTokens: tokensAtCut, soft, stop, step2Ms, step1Ms },
  };
}
