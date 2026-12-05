// The "finish the sentence" thinking cut (LLM_THINK_CUT): when the thinking limit is reached, the model
// may finish the sentence (or paragraph) it is in, then answers. docs/study-config.md "Thinking cut".
//
// Mechanism (vLLM 0.34, Qwen3, reasoning parser qwen3), two steps:
//  1. the decision request as in mode `hard`, but streamed, with thinking_token_budget = the hard stop
//     (the limit + LLM_THINK_CUT_ALLOWANCE_TOKENS) and max_tokens = hard stop + LLM_THINK_CUT_ANSWER_TOKENS. The client
//     watches the reasoning; once LLM_REASONING_MAX_TOKENS (the soft limit) are reached it closes the
//     connection at the first boundary (findBoundary). A thought that ends by itself, or that the server
//     ends at the hard stop, goes on to its answer in this same request: one call, nothing extra.
//  2. only after a boundary cut: the same messages plus the assistant turn "<think>\n{thought}\n</think>\n\n",
//     continue_final_message: true, response_format json_object, max_tokens = LLM_THINK_CUT_ANSWER_TOKENS.
//     vLLM 0.34 starts the reply in content when the prompt already closes the thought
//     (parser_engine.set_prompt_token_ids) and constrains it to JSON from the first token
//     (v1/structured_output: is_reasoning_end(prompt_token_ids)). The "\n\n" after "</think>" is the Qwen3 chat
//     template's own form of a closed thought; the control arm's concision adapter is trained on that template form
//     too, so its replies after the prefill follow the same text as in its training rows.
// Not used: continuing a partial thought (the Qwen3 template always closes an assistant message's thought);
// stop strings (literal only, checked over the whole output including the JSON reply; no regex, so
// abbreviations can't be told apart); a logits processor in the server (a change to the pods' launch).

import { LlmDeadlineError, LlmStreamError, LlmUnavailableError, type ChatMessage, type ChatOptions, type Llm, type LlmResult } from "./llm.ts";
import { parseReply } from "./reply.ts";

export type ThinkCutMode = "hard" | "sentence" | "paragraph";
/** how a thought ended: by itself, at a boundary after the soft limit (the client cut), or at the hard stop (server) */
export type ThinkEnd = "natural" | "boundary" | "hard";

export interface ThinkCutInfo {
  mode: ThinkCutMode;
  end: ThinkEnd;
  /**
   * the thought's own tokens: natural / hard, vLLM's reasoning_tokens; boundary, the closed thought's tokens in
   * step 2's prompt (its prompt minus step 1's, minus thinkWrapTokens)
   */
  thinkTokens: number;
  /** boundary: the completion tokens reported when the cut was seen (a few past the boundary); else null */
  tokensAtCut: number | null;
  soft: number;
  stop: number;
  /** ms of step 1 */
  step1Ms: number;
  step1PromptTokens: number;
  step1CachedTokens: number;
  /** ms of step 2 (boundary cuts only), null otherwise */
  step2Ms: number | null;
  step2PromptTokens: number | null;
  step2CachedTokens: number | null;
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
  /** thinking tokens past the soft limit before the hard stop (the server's thinking_token_budget) */
  llmThinkCutAllowanceTokens?: number;
  llmThinkCutAnswerTokens?: number;
  /** ms without a chunk (after the first) that aborts the streamed first step; 0 = default 60 s */
  llmThinkCutIdleMs?: number;
}

export const THINK_CUT_MODES = ["hard", "sentence", "paragraph"] as const;

export function cutLimits(cfg: ThinkCutConfig) {
  const soft = cfg.llmReasoningMaxTokens;
  const allowance = cfg.llmThinkCutAllowanceTokens && cfg.llmThinkCutAllowanceTokens > 0 ? cfg.llmThinkCutAllowanceTokens : 150;
  const answer = cfg.llmThinkCutAnswerTokens && cfg.llmThinkCutAnswerTokens > 0 ? cfg.llmThinkCutAnswerTokens : 400;
  const stop = soft + allowance;
  return { soft, allowance, stop, answer, total: stop + answer };
}

/**
 * Why these settings can't run the sentence / paragraph cut (empty = they can; mode hard = nothing checked).
 * Checked at startup (config.ts stops the start) and by study-diff. The limit, the allowance and the answer cap
 * are one set: the total per reply (limit + allowance + answer) must fit LLM_DECISION_MAX_TOKENS.
 */
export function thinkCutProblems(c: ThinkCutConfig & { llmThinkCutRaw?: string; llmReasoningStyle?: string; llmReasoningCap?: boolean; llmCaptureReasoning?: boolean; llmDecisionMaxTokens?: number }): string[] {
  const out: string[] = [];
  const raw = c.llmThinkCutRaw;
  if (raw != null && raw !== "" && !(THINK_CUT_MODES as readonly string[]).includes(raw)) return [`LLM_THINK_CUT=${raw} is not one of ${THINK_CUT_MODES.join(", ")}`];
  if (!c.llmThinkCut || c.llmThinkCut === "hard") return out;
  const m = `LLM_THINK_CUT=${c.llmThinkCut}`;
  if (c.llmReasoningStyle !== "vllm") out.push(`${m} needs LLM_REASONING_STYLE=vllm`);
  if (c.llmReasoningCap === false) out.push(`${m} needs LLM_REASONING_CAP=1`);
  if (!(c.llmReasoningMaxTokens >= 100)) out.push(`${m} needs LLM_REASONING_MAX_TOKENS (the limit) >= 100; got ${c.llmReasoningMaxTokens}`);
  if (c.llmCaptureReasoning === false) out.push(`${m} needs LLM_CAPTURE_REASONING=1 (the logs must hold the thought the cut ended)`);
  const a = c.llmThinkCutAllowanceTokens ?? 150, ans = c.llmThinkCutAnswerTokens ?? 400;
  if (!(a >= 50 && a <= 1000)) out.push(`LLM_THINK_CUT_ALLOWANCE_TOKENS must be 50-1000 (the measured next sentence end past the limit: p99 38, max 119); got ${a}`);
  if (!(ans >= 150 && ans <= 1000)) out.push(`LLM_THINK_CUT_ANSWER_TOKENS must be 150-1000 (measured replies: max 189); got ${ans}`);
  const total = c.llmReasoningMaxTokens + a + ans;
  if (c.llmDecisionMaxTokens != null && total > c.llmDecisionMaxTokens) out.push(`limit + allowance + answer (${total}) exceeds LLM_DECISION_MAX_TOKENS (${c.llmDecisionMaxTokens})`);
  return out;
}

/**
 * How the cut's own steps are doing, over a sliding window (one per Llm, shared by the run's agents). A second
 * step that keeps failing (e.g. a 400 on every continuation, or replies the harness can't read) or a stream that keeps
 * breaking would otherwise be almost silent: each is a missed turn, and every first step that succeeds resets the
 * provider's health. The window holds every cut decision: second steps (ok, or failed), broken streams (failed), and
 * decisions whose thought ended by itself or at the hard stop in one request (ok). Not counted at all: a call that
 * passed its deadline (a slow server, the turn's own limit; LlmDeadlineError) and a call never made because the client
 * was backing off or over budget (LlmUnavailableError); the provider outage pause covers those. When at least
 * `minCalls` decisions in `windowMs` include a share >= `maxFailShare` of failures, `failing` is set; the population
 * then pauses the run like an LLM outage and raises an alert (population.ts checkOutage).
 */
export class CutHealth {
  step2Calls = 0;
  step2Failures = 0;
  streamFailures = 0;
  /** decisions answered in one request (the thought ended by itself or at the hard stop) */
  singleCalls = 0;
  /** since: when the alarm fired; firstFailureAt: the first failure in the window then (turns were lost from there) */
  failing: { since: number; firstFailureAt: number; reason: string; calls: number; failures: number } | null = null;
  lastError: string | null = null;
  /** the latest decision prompt sent under the cut (Agent.decide), for the recovery probe: a real one, not a toy */
  sample: ChatMessage[] | null = null;
  private recent: { t: number; ok: boolean }[] = [];
  constructor(readonly o: { windowMs: number; minCalls: number; maxFailShare: number } = { windowMs: 120_000, minCalls: 10, maxFailShare: 0.3 }, private now: () => number = Date.now, private what = "the thinking cut's steps failed") {}

  /**
   * a cut decision's outcome: step "2" = the second request; "stream" = the first step's stream broke (stall / early
   * end); "single" = answered in one request (ok)
   */
  record(step: "2" | "stream" | "single", ok: boolean, err?: unknown) {
    const t = this.now();
    if (step === "single") this.singleCalls++;
    else if (step === "2") {
      this.step2Calls++;
      if (!ok) this.step2Failures++;
    } else if (!ok) this.streamFailures++;
    if (!ok) this.lastError = String((err as Error)?.message ?? err ?? "error").slice(0, 200);
    this.recent.push({ t, ok });
    this.recent = this.recent.filter((r) => t - r.t <= this.o.windowMs);
    const n = this.recent.length, fails = this.recent.filter((r) => !r.ok).length;
    if (!this.failing && n >= this.o.minCalls && fails / n >= this.o.maxFailShare) {
      const firstFailureAt = this.recent.find((r) => !r.ok)!.t;
      this.failing = { since: t, firstFailureAt, calls: n, failures: fails, reason: `${this.what} ${fails} of ${n} times in the last ${Math.round(this.o.windowMs / 1000)} s (last: ${this.lastError})` };
    }
  }

  /** a probe decision ran both steps: start counting afresh */
  recover() {
    this.failing = null;
    this.recent = [];
  }

  status() {
    const t = this.now();
    const recent = this.recent.filter((r) => t - r.t <= this.o.windowMs);
    return { step2Calls: this.step2Calls, step2Failures: this.step2Failures, streamFailures: this.streamFailures, singleCalls: this.singleCalls, recentCalls: recent.length, recentFailures: recent.filter((r) => !r.ok).length, failing: this.failing, lastError: this.lastError };
  }
}

/**
 * Tokens of "<think>\n" before and "\n</think>\n\n" after the thought in step 2's prompt (Qwen3's tokenizer): 4 when
 * the thought ends in punctuation (its last token takes the line break, ".\n"), 5 when it ends in a letter or digit
 * (a list item). Measured with vLLM 0.34's /tokenize on the pod and with the model's tokenizer.json on the
 * shakedown run's 1,176 recorded cut thoughts: this rule is exact for 1,170, one token low for 6.
 */
export function thinkWrapTokens(thought: string): number {
  return /[\p{L}\p{N}]$/u.test(thought) ? 5 : 4;
}

/**
 * One decision under the sentence / paragraph cut. `llm` carries the life's route and the decision's
 * deadline (both steps share it). Never retried with a larger total: a reply that runs out of tokens comes
 * back as it is (finish_reason "length") and is a wasted turn, so no reply holds a round past
 * hard stop + answer tokens. A failure of either step throws, which the caller treats as a missed turn;
 * step 1's partial output is never used after a boundary cut, so nothing can act twice. `health` (optional)
 * is told each second step's outcome and each broken stream.
 */
export async function cutDecision(
  llm: Pick<Llm, "chat">,
  messages: ChatMessage[],
  cfg: ThinkCutConfig & { llmThinkCut: "sentence" | "paragraph" },
  health?: CutHealth,
): Promise<LlmResult & { thinkCut: ThinkCutInfo }> {
  const mode = cfg.llmThinkCut;
  const { soft, stop, answer, total } = cutLimits(cfg);
  // per attempt (a retry after a network error starts a new stream: nothing carries over)
  let from: number | null = null;
  let cutAt: number | null = null;
  let tokensAtCut = 0;
  let prevLen = 0;
  const onAttempt = () => {
    from = null;
    cutAt = null;
    tokensAtCut = 0;
    prevLen = 0;
  };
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
    onAttempt,
    noFallback: true,
    streamIdleMs: cfg.llmThinkCutIdleMs && cfg.llmThinkCutIdleMs > 0 ? cfg.llmThinkCutIdleMs : 60_000,
  };
  let r1: LlmResult;
  try {
    r1 = await llm.chat(messages, step1Opts);
  } catch (e) {
    if (e instanceof LlmStreamError) health?.record("stream", false, e);
    throw e;
  }
  const step1Ms = Date.now() - t1;
  const base = { mode, soft, stop, step1Ms, step1PromptTokens: r1.promptTokens, step1CachedTokens: r1.cachedTokens ?? 0 };
  if (!r1.stoppedByClient || cutAt == null) {
    // ended by itself or at the hard stop; the answer came in the same request
    const rt = r1.reasoningTokens ?? 0;
    const end: ThinkEnd = rt >= stop ? "hard" : "natural";
    health?.record("single", true);
    return { ...r1, thinkCut: { ...base, end, thinkTokens: rt, tokensAtCut: null, step2Ms: null, step2PromptTokens: null, step2CachedTokens: null } };
  }
  // the thought from the stream itself (independent of LLM_CAPTURE_REASONING, which only decides what is logged)
  const thought = (r1.cutReasoning ?? "").slice(0, cutAt).replace(/^\n+/, "").trimEnd();
  const t2 = Date.now();
  let r2: LlmResult;
  try {
    r2 = await llm.chat([...messages, { role: "assistant", content: `<think>\n${thought}\n</think>\n\n` }], {
      maxTokens: answer,
      extra: { chat_template_kwargs: { enable_thinking: true }, continue_final_message: true, add_generation_prompt: false },
      stream: false,
      noFallback: true,
    });
  } catch (e) {
    // a passed deadline or a call never made (backoff, budget) is not the cut failing: not counted
    if (!(e instanceof LlmDeadlineError || e instanceof LlmUnavailableError)) health?.record("2", false, e);
    throw e;
  }
  const readable = parseReply(r2.text);
  if (readable.ok) health?.record("2", true);
  else health?.record("2", false, new Error(`second step's reply unreadable (${readable.reason}; finish ${r2.finishReason})`));
  const step2Ms = Date.now() - t2;
  // the thought's own tokens: step 2's prompt is step 1's plus the closed thought
  const own = r1.promptTokens > 0 && r2.promptTokens > r1.promptTokens ? r2.promptTokens - r1.promptTokens - thinkWrapTokens(thought) : null;
  const thinkTokens = own != null && own > 0 ? own : tokensAtCut;
  return {
    ...r2,
    promptTokens: r1.promptTokens,
    cachedTokens: r1.cachedTokens ?? 0,
    completionTokens: tokensAtCut + r2.completionTokens,
    reasoningTokens: thinkTokens,
    // logged only when LLM_CAPTURE_REASONING allows (step 1's reasoningText is null otherwise)
    reasoningText: r1.reasoningText == null ? null : thought,
    costUsd: r1.costUsd + r2.costUsd,
    latencyMs: r1.latencyMs + r2.latencyMs,
    ttftMs: r1.ttftMs ?? null,
    // the replay fields describe step 1 (what the thought was generated from); step 2's request is in request.step2
    sentMessages: r1.sentMessages,
    request: { ...r1.request, step2: r2.request },
    thinkCut: { ...base, end: "boundary", thinkTokens, tokensAtCut, step2Ms, step2PromptTokens: r2.promptTokens, step2CachedTokens: r2.cachedTokens ?? 0 },
  };
}
