// Minimal OpenAI-compatible chat client (OpenRouter by default).

import type { Config } from "../config.ts";
import type { LlmStatus } from "../api-types.ts";
import { cleanPhrase } from "../safety.ts";
import { replayFields, requestForLog } from "./replaylog.ts";
import { CutHealth } from "./thinkcut.ts";
import { ReplyQuality } from "./replyquality.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  /**
   * Static text worth caching (same on every call). System messages count as
   * cacheable unless this is false. See wireMessages().
   */
  cache?: boolean;
}

export interface LlmResult {
  text: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyMs: number;
  model: string;
  finishReason: string | null;
  /** prompt tokens read from the provider's cache (usage.prompt_tokens_details.cached_tokens); 0 if not reported */
  cachedTokens?: number;
  /** prompt tokens written to the cache (usage.prompt_tokens_details.cache_write_tokens); 0 if not reported */
  cacheWriteTokens?: number;
  /** hidden reasoning tokens (usage.completion_tokens_details.reasoning_tokens); 0 if not reported */
  reasoningTokens?: number;
  /**
   * The model's reasoning text when the provider returns it (message.reasoning,
   * else the text/summary parts of message.reasoning_details); null when absent
   * or LLM_CAPTURE_REASONING=0. Untrusted model output, like `text`.
   */
  reasoningText?: string | null;
  /** ms from request to the first streamed token (LLM_STREAM=1); null when not streamed */
  ttftMs?: number | null;
  /** the upstream provider that served the call (OpenRouter's top-level `provider`), if reported */
  provider?: string | null;
  /** the messages exactly as sent (wireMessages), for replay logging */
  sentMessages?: unknown[];
  /** the request body as finally sent, minus messages (requestForLog: no credentials) */
  request?: Record<string, unknown>;
  /** the model the server reports (the response's `model`), null if absent */
  servedModel?: string | null;
  /** the life's route the call used (STUDY_ARM; agent/router.ts): the model name sent and the pod */
  route?: { model: string; pod: string | null; adapter?: import("./pods.ts").ControlAdapter; kind?: "mixer" | "base-zero-genome" | "control"; via?: "dense" | "mixer" };
  /** earlier attempts of this call that failed and were retried: a timeout (the attempt timed out) or an error */
  retries?: { outcome: "timeout" | "error"; status: number; ms: number; error: string }[];
  /** ChatOptions.onReasoning closed the stream (the thinking cut, thinkcut.ts): text and finishReason are partial */
  stoppedByClient?: boolean;
  /**
   * The reasoning text of a call made with ChatOptions.onReasoning, whatever LLM_CAPTURE_REASONING says: the
   * thinking cut needs it for its second step. Not logged (llmLogFields logs reasoningText only).
   */
  cutReasoning?: string;
  /** the thinking cut (thinkcut.ts): how the thought ended, its tokens, the second step's time */
  thinkCut?: import("./thinkcut.ts").ThinkCutInfo;
  /** message.tool_calls as the server parsed them (TRACE_TOOL_CHOICE=auto; agent/trace.ts); absent when there are none */
  toolCalls?: unknown[];
}

/**
 * The per-call fields for an llm.jsonl line: tokens (incl. cached and
 * reasoning), cost, latency, model, the raw reasoning text (untrimmed and
 * uncapped, for exact replay; omitted when there is none) and the replay
 * fields (replaylog.ts: systemSha, messages, content, request, servedModel).
 * runDir: where prompts/<sha>.txt go (the run's log dir); null = none written.
 */
export function llmLogFields(r: LlmResult, runDir: string | null = null) {
  return {
    latencyMs: r.latencyMs, promptTokens: r.promptTokens, completionTokens: r.completionTokens,
    cachedTokens: r.cachedTokens ?? 0, cacheWriteTokens: r.cacheWriteTokens ?? 0, reasoningTokens: r.reasoningTokens ?? 0,
    costUsd: r.costUsd, model: r.model, provider: r.provider ?? null, ttftMs: r.ttftMs ?? null,
    ...(r.route ? { requestedModel: r.route.model, pod: r.route.pod } : {}),
    // which route served the call: routeKind mixer with servedVia dense = the life's weights on the dense path (the
    // response's model is the agent's name again: the dense middleware restores it)
    ...(r.route?.kind ? { routeKind: r.route.kind } : {}),
    ...(r.route?.via ? { servedVia: r.route.via } : {}),
    ...(r.route?.adapter ? { controlAdapter: r.route.adapter } : {}),
    ...(r.retries?.length ? { retries: r.retries } : {}),
    ...(r.reasoningText ? { reasoning: r.reasoningText } : {}),
    ...(r.thinkCut ? { thinkCut: r.thinkCut } : {}),
    ...replayFields(r, runDir),
  };
}

/** Models that only cache with explicit cache_control breakpoints through OpenRouter. */
export function needsExplicitCache(model: string): boolean {
  return /^~?(anthropic\/|google\/gemini)/.test(model);
}

/**
 * Messages as sent. For models that need explicit breakpoints, the last
 * cacheable message (the static system prompt) becomes a content-part array
 * with cache_control {type: "ephemeral"} (OpenRouter's documented format;
 * Gemini only uses the last breakpoint, Anthropic allows four). Other models
 * cache implicitly and get plain strings, which every OpenAI-compatible
 * endpoint accepts. The text is never changed.
 */
export function wireMessages(messages: ChatMessage[], model: string, cache: boolean): unknown[] {
  let mark = -1;
  if (cache && needsExplicitCache(model)) {
    messages.forEach((m, i) => {
      if (m.cache ?? m.role === "system") mark = i;
    });
  }
  return messages.map((m, i) =>
    i === mark
      ? { role: m.role, content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }] }
      : { role: m.role, content: m.content },
  );
}

/** Reasoning text from an OpenRouter chat message, or null. */
export function reasoningOf(message: any): string | null {
  if (typeof message?.reasoning === "string" && message.reasoning.trim()) return message.reasoning;
  // vLLM's reasoning parser
  if (typeof message?.reasoning_content === "string" && message.reasoning_content.trim()) return message.reasoning_content;
  const details = message?.reasoning_details;
  if (Array.isArray(details)) {
    const parts = details
      .map((d: any) => (d?.type === "reasoning.text" ? d.text : d?.type === "reasoning.summary" ? d.summary : null))
      .filter((t: unknown): t is string => typeof t === "string" && t.length > 0);
    if (parts.length) return parts.join("\n");
  }
  return null;
}

/** Optional spend hooks shared across runs (rolling daily cap, ledger). */
export interface SpendGate {
  /** called with the cost of every successful call */
  onCost(usd: number): void;
  /** non-null = LLM calls are paused, with the reason */
  pausedReason(): string | null;
}

/** The call's hard deadline (ChatOptions.deadline) passed: aborted, no more attempts. */
/**
 * elapsedMs is measured on the monotonic clock (performance.now), which stops while the host is suspended; wallMs on the
 * wall clock. When they differ by more than HOST_SUSPEND_MIN_MS the host was asleep during the call (a laptop lid): the
 * message says so, so a deadline missed because of a suspend is recognisable in the data.
 */
export class LlmDeadlineError extends Error {
  readonly hostSuspendedMs: number;
  constructor(readonly elapsedMs: number, readonly attempts: number, readonly wallMs: number = elapsedMs) {
    const suspended = wallMs - elapsedMs >= HOST_SUSPEND_MIN_MS ? wallMs - elapsedMs : 0;
    super(`call deadline passed after ${elapsedMs} ms (${attempts} attempt${attempts === 1 ? "" : "s"}); aborted${suspended ? `; the host was suspended for about ${Math.round(suspended / 1000)} s meanwhile (wall clock ${wallMs} ms)` : ""}`);
    this.name = "LlmDeadlineError";
    this.hostSuspendedMs = suspended;
  }
}

/** a wall-clock jump past the monotonic clock of at least this much means the host was suspended (asleep) */
export const HOST_SUSPEND_MIN_MS = 10_000;

/**
 * Life summaries' (year lines') own health: their calls never touch the shared provider health (no backoff, no outage
 * clock: they think for up to LLM_REASONING_MAX_TOKENS and can be slow under load), so their failures are counted here,
 * shown in /api/state stats.summaries, and alerted when they fail persistently (population.ts checkSummaries).
 */
export class SummaryHealth {
  calls = 0;
  failures = 0;
  consecutiveFailures = 0;
  lastError: string | null = null;
  lastOkAt: number | null = null;
  /** the first failure of the current streak */
  failingSince: number | null = null;

  constructor(private now: () => number = Date.now) {}

  success() {
    this.calls++;
    this.consecutiveFailures = 0;
    this.failingSince = null;
    this.lastOkAt = this.now();
  }

  failure(e: unknown) {
    this.calls++;
    this.failures++;
    this.consecutiveFailures++;
    this.failingSince ??= this.now();
    this.lastError = describeLlmError(e);
  }

  /** failing persistently: at least `minFails` failures in a row over at least `minMs` */
  failing(minFails = 5, minMs = 15 * 60_000): boolean {
    return this.consecutiveFailures >= minFails && this.failingSince != null && this.now() - this.failingSince >= minMs;
  }

  status() {
    return { calls: this.calls, failures: this.failures, consecutiveFailures: this.consecutiveFailures, lastError: this.lastError, lastOkAt: this.lastOkAt, failingSince: this.failingSince };
  }
}

/** The caller aborted the call (ChatOptions.signal): not a provider failure, never counted against its health. */
export class LlmAbortedError extends Error {
  constructor(readonly elapsedMs: number) {
    super(`call aborted by the caller after ${elapsedMs} ms`);
    this.name = "LlmAbortedError";
  }
}

/**
 * No call was made: the run's spend cap is reached, LLM calls are paused, or the client is backing off after provider
 * failures. Not a failure of the call itself (the thinking cut's alarm does not count it).
 */
export class LlmUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmUnavailableError";
  }
}

/**
 * A streamed reply that broke (ChatOptions.streamIdleMs): no chunk for that long after the first one ("stalled",
 * aborted), or the stream ended without a finish reason ("ended"). Not retried: the decision is a missed turn.
 */
export class LlmStreamError extends Error {
  constructor(readonly kind: "stalled" | "ended", detail: string) {
    super(kind === "stalled" ? `stream stalled: ${detail}; aborted` : `stream ended early: ${detail}`);
    this.name = "LlmStreamError";
  }
}

/** HTTP failure from the provider (status kept for backoff decisions). */
export class LlmHttpError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterMs: number | null = null) {
    super(message);
  }
}

const SEC = 1000;
const MIN = 60 * SEC;

/**
 * Provider health, shared by every LLM caller (agents, narrator, director,
 * story) and across runs. After a failed call, no call is made until
 * retryAt; then exactly one probe call goes out (others keep waiting), and
 * its outcome resets or extends the backoff. Delays double per consecutive
 * failure:
 * - 401/402/403 (bad key, out of credits): 1 min, up to 30 min
 * - 429: the provider's Retry-After, else 5 s, up to 5 min
 * - 5xx, timeouts, network errors: 2 s, up to 5 min
 */
export class LlmHealth {
  private ok = true;
  private since: number | null = null;
  private lastError: string | null = null;
  private failures = 0;
  private retryAt: number | null = null;
  private probing = false;
  /** first outage-class failure (see isOutageStatus) of the current failing streak */
  private outageStart: number | null = null;
  /** ms epoch of the last successful call (any caller, a probe included): the provider answers */
  lastSuccessAt: number | null = null;

  constructor(private now: () => number = Date.now) {}

  /** true = don't call the provider now */
  get unavailable(): boolean {
    if (this.retryAt != null && this.now() < this.retryAt) return true;
    return !this.ok && this.probing;
  }

  /** claim the call slot; false = backing off (or another probe is in flight) */
  begin(): boolean {
    if (this.unavailable) return false;
    if (!this.ok) this.probing = true;
    return true;
  }

  /** a claimed call slot ended without an outcome (the caller aborted it): a probe may go out again; nothing else changes */
  release() {
    this.probing = false;
  }

  success() {
    this.lastSuccessAt = this.now();
    if (!this.ok) this.since = this.now();
    this.ok = true;
    this.failures = 0;
    this.retryAt = null;
    this.probing = false;
    this.outageStart = null;
  }

  failure(e: unknown) {
    const now = this.now();
    if (this.ok || this.since == null) this.since = now;
    this.ok = false;
    this.probing = false;
    this.failures++;
    this.lastError = describeLlmError(e);
    const n = Math.min(this.failures - 1, 20);
    const status = e instanceof LlmHttpError ? e.status : 0;
    if (this.outageStart == null && isOutageStatus(status)) this.outageStart = now;
    let delay: number;
    if (status === 401 || status === 402 || status === 403) delay = Math.min(30 * MIN, MIN * 2 ** n);
    else if (status === 429) delay = Math.min(5 * MIN, (e as LlmHttpError).retryAfterMs ?? 5 * SEC * 2 ** n);
    else delay = Math.min(5 * MIN, 2 * SEC * 2 ** n);
    this.retryAt = now + delay;
  }

  /** ms epoch when the current outage began (see isOutageStatus); null while ok or failing only with 429 / other 4xx */
  get outageSince(): number | null {
    return this.ok ? null : this.outageStart;
  }

  status(): LlmStatus {
    return {
      ok: this.ok, lastError: this.lastError, since: this.since, consecutiveFailures: this.failures, retryAt: this.ok ? null : this.retryAt,
      outageSince: this.outageSince,
    };
  }
}

/**
 * Failures that mean the provider can't serve us (they count toward the
 * outage pause, LLM_OUTAGE_PAUSE_S): bad key / no credits (401, 402, 403),
 * server errors (5xx), a missing endpoint (404, e.g. a terminated GPU pod), and
 * timeouts / network errors (status 0). Not 429 (slow down) or other 4xx (a bad request).
 */
export function isOutageStatus(status: number): boolean {
  // 404: the endpoint itself is gone (a terminated GPU pod's proxy), not a bad request
  return status === 401 || status === 402 || status === 403 || status === 404 || status >= 500 || status === 0;
}

/** Short, viewer-safe error text: "HTTP 402: Insufficient credits" (no links, no echoed payloads). */
export function describeLlmError(e: unknown): string {
  if (e instanceof LlmHttpError) return cleanPhrase(`HTTP ${e.status}: ${e.message}`, 160) || `HTTP ${e.status}`;
  const err = e as { name?: string; message?: string; cause?: { code?: string } } | null;
  if (err?.name === "AbortError" || err?.name === "TimeoutError") return "timed out";
  const code = err?.cause?.code;
  return cleanPhrase(code ? `network error (${code})` : err?.message ?? String(e), 160) || "error";
}

/** The provider's error message from a JSON error body, else the raw body start. */
function errorMessage(body: string): string {
  try {
    const j = JSON.parse(body);
    const m = j?.error?.message ?? j?.message;
    if (typeof m === "string") return m.slice(0, 200);
  } catch {
    // not JSON
  }
  return body.slice(0, 200);
}

function retryAfterMs(h: string | null): number | null {
  if (!h) return null;
  const s = Number(h);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
}

export class Llm {
  totalCost = 0;
  calls = 0;
  failures = 0;
  /** calls aborted by their hard deadline (ChatOptions.deadline) */
  deadlineAborts = 0;
  /** attempts that timed out (LLM_ATTEMPT_TIMEOUT_S), retried or not; not the stream breaks below */
  attemptTimeouts = 0;
  /** streamed calls aborted because no data came for ChatOptions.streamIdleMs (LlmStreamError "stalled") */
  streamStalls = 0;
  /** streamed calls whose stream ended without a finish reason (LlmStreamError "ended") */
  streamEndedEarly = 0;
  /** isolated calls (ChatOptions.isolated: thinking turns) that returned a reply; they are not in `calls` */
  isolatedCalls = 0;
  /** isolated calls that failed, timed out or passed their deadline (caller aborts not included); not in `failures` */
  isolatedFailures = 0;
  readonly health: LlmHealth;
  /** the thinking cut's own steps (second requests, broken streams), for the cut's failure alarm (thinkcut.ts) */
  readonly cutHealth: CutHealth;
  /**
   * The ordinary replies' alarm (LLM_REPLY_ALARM_*): every ordinary decision that came back counts, failed = unreadable
   * (no JSON) or cut off (finish reason length); too large a share in the window pauses the run like the cut's alarm.
   * The same class as the cut's: record("single", ok).
   */
  readonly replyHealth: CutHealth;
  /** ordinary replies by agent, invalid actions included (agent/replyquality.ts): watched, never part of the alarm above */
  readonly replyQuality: ReplyQuality;
  /** life summaries (ChatOptions.accounting "summary"): their own counts, outside the shared health */
  readonly summaryHealth = new SummaryHealth();
  private timeoutMs: number;
  /** retries after an attempt timed out (LLM_TIMEOUT_RETRIES); errors (5xx, network) keep up to 2 */
  private timeoutRetries: number;

  constructor(private cfg: Config, private gate?: SpendGate, health?: LlmHealth, timeoutMs?: number) {
    this.health = health ?? new LlmHealth();
    this.timeoutMs = timeoutMs ?? cfg.llmAttemptTimeoutMs ?? 45000;
    this.timeoutRetries = cfg.llmTimeoutRetries ?? 2;
    this.cutHealth = new CutHealth({ windowMs: cfg.llmThinkCutAlarmWindowMs ?? 120_000, minCalls: cfg.llmThinkCutAlarmMinCalls ?? 10, maxFailShare: cfg.llmThinkCutAlarmFailShare ?? 0.3 });
    this.replyHealth = new CutHealth({ windowMs: cfg.llmReplyAlarmWindowMs ?? 300_000, minCalls: cfg.llmReplyAlarmMinCalls ?? 30, maxFailShare: cfg.llmReplyAlarmFailShare ?? 0.2 }, Date.now, "ordinary replies were unreadable or cut off");
    this.replyQuality = new ReplyQuality(cfg.llmReplyAlarmWindowMs ?? 300_000);
  }

  /** per-run cap (MAX_COST_USD) reached; 0 = no cap */
  get overRunBudget() {
    return this.cfg.maxCostUsd > 0 && this.totalCost >= this.cfg.maxCostUsd;
  }

  /** reason LLM calls are paused by the shared gate (rolling daily cap), else null */
  get pausedReason(): string | null {
    return this.gate?.pausedReason() ?? null;
  }

  /** true = make no LLM calls now (per-run cap reached, paused, or backing off after provider failures) */
  get overBudget() {
    return this.overRunBudget || this.pausedReason != null || this.health.unavailable;
  }

  /** Spend from a non-chat call on the same account (the director's Jev decisions): counts toward the run and daily caps. */
  addCost(usd: number) {
    if (!(usd > 0) || !Number.isFinite(usd)) return;
    this.totalCost += usd;
    this.gate?.onCost(usd);
  }

  /**
   * `extra`: optional provider fields merged into the request (e.g. OpenRouter
   * `reasoning`); dropped along with response_format if the provider rejects the request (400).
   */
  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<LlmResult> {
    if (this.overRunBudget || this.pausedReason != null) throw new LlmUnavailableError(`LLM calls stopped: ${this.pausedReason ?? "run spend cap reached"}`);
    // an isolated call (a thinking turn) never touches the shared health: it doesn't claim the probe slot, and its
    // outcome neither starts nor ends a backoff or an outage; while the others back off it is not made either
    // a life summary (accounting "summary") is kept out of the shared health the same way, counted in summaryHealth
    const summary = opts.accounting === "summary";
    const iso = opts.isolated === true || summary;
    if (iso ? this.health.unavailable : !this.health.begin()) throw new LlmUnavailableError(`LLM backing off after errors: ${this.health.status().lastError ?? "unavailable"}`);
    const t0 = Date.now();
    // elapsed times on the monotonic clock: a host suspend (a sleeping laptop) does not inflate them
    const m0 = performance.now();
    const elapsed = () => Math.round(performance.now() - m0);
    const signal = opts.signal;
    const aborted = () => {
      if (!iso) this.health.release();
      return new LlmAbortedError(elapsed());
    };
    if (signal?.aborted) throw aborted();
    // a life's route (agent/router.ts): its model name on its pod; the call is still the agents' model
    const route = opts.route ?? null;
    const model = route?.model ?? opts.model ?? this.cfg.llmModel;
    const agentModel = route != null || model === this.cfg.llmModel;
    const baseUrl = route?.baseUrl ?? this.cfg.llmBaseUrl;
    const stream = opts.stream ?? this.cfg.llmStream === true;
    const body: Record<string, unknown> = {
      model,
      messages: opts.wire ?? wireMessages(messages, model, this.cfg.llmPromptCache ?? true),
      max_tokens: opts.maxTokens ?? this.cfg.llmMaxTokens,
      temperature: 0.8,
      ...(opts.json === false ? {} : { response_format: { type: "json_object" } }),
      usage: { include: true },
      // routing/reasoning config is for the agents' model only; overhead models (narrator, director, story) keep defaults
      ...requestOptions(agentModel ? this.cfg : {}, opts),
      ...(stream ? { stream: true, stream_options: opts.onReasoning ? { include_usage: true, continuous_usage_stats: true } : { include_usage: true } } : {}),
      // agent-supplied fields (e.g. the reasoning cap) win over config defaults
      ...(opts.extra ?? {}),
    };
    let lastErr: unknown;
    const deadline = opts.deadline ?? Infinity;
    const retries: NonNullable<LlmResult["retries"]> = [];
    let timeouts = 0;
    let attempt = 0;
    /** an attempt was aborted by the deadline's own timer (it can fire a moment before the wall clock reaches it) */
    let deadlineHit = false;
    for (; attempt < 3; attempt++) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      if (signal?.aborted) throw aborted();
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      opts.onAttempt?.();
      // covers the whole exchange, body included (a stalled body used to hang the caller forever); never past the deadline
      const attemptMs = Math.min(opts.attemptTimeoutMs ?? this.timeoutMs, left);
      const byDeadline = attemptMs === left;
      const ta = Date.now();
      const timer = setTimeout(() => ctl.abort(), attemptMs);
      try {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.cfg.llmApiKey}`,
            "x-title": "ohol-agents",
          },
          body: JSON.stringify(body),
          signal: ctl.signal,
        });
        if (!res.ok) {
          const errText = await res.text();
          // some providers reject response_format; retry without it
          const extraKeys = Object.keys(opts.extra ?? {}).filter((k) => k in body);
          if (res.status === 400 && !opts.noFallback && (body.response_format || extraKeys.length)) {
            delete body.response_format;
            for (const k of extraKeys) delete body[k];
            lastErr = new LlmHttpError(400, errorMessage(errText));
            continue;
          }
          throw new LlmHttpError(res.status, errorMessage(errText), retryAfterMs(res.headers.get("retry-after")));
        }
        const { j, ttftMs, stopped } = stream ? await readStream(res, t0, opts.onReasoning, () => ctl.abort(), opts.streamIdleMs, opts.onProgress) : { j: (await res.json()) as any, ttftMs: null, stopped: false };
        const message = j.choices?.[0]?.message;
        const text: string = message?.content ?? "";
        const u = j.usage ?? {};
        const cost = typeof u.cost === "number" ? u.cost : 0;
        this.totalCost += cost;
        this.gate?.onCost(cost);
        if (summary) this.summaryHealth.success();
        else if (iso) this.isolatedCalls++;
        else {
          this.calls++;
          this.health.success();
        }
        return {
          text,
          promptTokens: u.prompt_tokens ?? 0,
          completionTokens: u.completion_tokens ?? 0,
          costUsd: cost,
          latencyMs: elapsed(),
          // the served id ("m") is reported under its real name (LLM_MODEL_NAME)
          model: (j.model ?? model) === this.cfg.llmModel && this.cfg.llmModelName ? this.cfg.llmModelName : j.model ?? model,
          finishReason: j.choices?.[0]?.finish_reason ?? null,
          cachedTokens: Number(u.prompt_tokens_details?.cached_tokens) || 0,
          cacheWriteTokens: Number(u.prompt_tokens_details?.cache_write_tokens) || 0,
          reasoningTokens: Number(u.completion_tokens_details?.reasoning_tokens) || 0,
          reasoningText: this.cfg.llmCaptureReasoning === false ? null : reasoningOf(message),
          ...(opts.onReasoning ? { cutReasoning: reasoningOf(message) ?? "" } : {}),
          ttftMs,
          provider: typeof j.provider === "string" ? j.provider : null,
          sentMessages: body.messages as unknown[],
          request: requestForLog(body),
          servedModel: typeof j.model === "string" ? j.model : null,
          ...(retries.length ? { retries } : {}),
          ...(route ? { route: { model: route.model, pod: route.pod ?? null, ...(route.adapter ? { adapter: route.adapter } : {}), ...(route.kind ? { kind: route.kind } : {}), ...(route.via ? { via: route.via } : {}) } } : {}),
          ...(stopped ? { stoppedByClient: true } : {}),
          ...(Array.isArray(message?.tool_calls) && message.tool_calls.length ? { toolCalls: message.tool_calls } : {}),
        };
      } catch (e) {
        // the caller's abort: no outcome, nothing counted
        if (signal?.aborted) throw aborted();
        lastErr = e;
        const streamBreak = e instanceof LlmStreamError;
        const timedOut = ctl.signal.aborted && !streamBreak;
        if (timedOut && !iso) this.attemptTimeouts++;
        if (streamBreak && !iso) e.kind === "stalled" ? this.streamStalls++ : this.streamEndedEarly++;
        // the deadline aborted it: no retry
        if (timedOut && byDeadline) {
          deadlineHit = true;
          break;
        }
        // a broken stream (streamIdleMs): a missed turn, never re-sent
        if (e instanceof LlmStreamError) break;
        // only transient errors are worth retrying right away; 4xx (bad key, no credits, rate limit) are not
        if (e instanceof LlmHttpError && e.status < 500) break;
        // a timed-out attempt is re-sent only LLM_TIMEOUT_RETRIES times (its GPU work is lost)
        if (timedOut && ++timeouts > this.timeoutRetries) break;
        if (attempt < 2) {
          retries.push({ outcome: timedOut ? "timeout" : "error", status: e instanceof LlmHttpError ? e.status : 0, ms: Date.now() - ta, error: describeLlmError(e) });
          await new Promise((r) => setTimeout(r, Math.max(0, Math.min(1000 * (attempt + 1), deadline - Date.now()))));
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }
    if (signal?.aborted) throw aborted();
    if (deadlineHit || Date.now() >= deadline) {
      if (!iso) this.deadlineAborts++;
      lastErr = new LlmDeadlineError(elapsed(), Math.min(attempt + 1, 3), Date.now() - t0);
    }
    if (summary) {
      this.summaryHealth.failure(lastErr);
      throw lastErr;
    }
    if (iso) {
      this.isolatedFailures++;
      throw lastErr;
    }
    this.failures++;
    // one life's own problem (its agent model unknown to the pod, or its weights refused): a failed call for that life,
    // not a sign the provider is failing, so no shared backoff and no outage clock (the router handles the life)
    // a request the provider refused for what it is (a 400 for an over-long observation, a 422): this caller's problem, the
    // same for every retry, so no backoff for everyone and no outage clock. Everything else (network, timeouts, 5xx, 429,
    // 401-404) is the provider's: the shared health, the backoff and the outage clock (docs/turn-clock.md "Failures")
    // ownCause: this life's calls time out while the provider answers the others (turn clock: its own cause, bounded)
    if (lifeCauseError(lastErr) || opts.ownCause) this.health.release();
    else this.health.failure(lastErr);
    throw lastErr;
  }
}

/** the provider refused the request as longer than the model's context (vLLM: 400 "maximum context length is N tokens") */
export function contextLengthError(e: unknown): boolean {
  // vLLM, with a prompt exactly at the limit (nothing left for the reply): "max_tokens must be at least 1, got 0"
  return e instanceof LlmHttpError && (e.status === 400 || e.status === 413) && /context length|context window|too long|too many tokens|maximum.*tokens|exceeds|max_tokens must be at least 1, got -?\d+/i.test(e.message);
}

/**
 * A failure that is one life's own cause, not the provider's (turn clock: bounded per life, never on the shared health):
 * the provider refused this request (requestOnlyError) or this life's route (lifeOnlyError).
 */
export function lifeCauseError(e: unknown): boolean {
  return requestOnlyError(e) || lifeOnlyError(e);
}

/**
 * A deterministic refusal of this request (4xx other than auth / credits 401-403, a missing endpoint 404, a request
 * timeout 408 and rate limits 429): a 400 for an over-long prompt, a 413, a 422. Sending it again gets the same answer,
 * and it says nothing about the provider serving the others.
 */
export function requestOnlyError(e: unknown): boolean {
  if (!(e instanceof LlmHttpError)) return false;
  const st = e.status;
  return st >= 400 && st < 500 && ![401, 402, 403, 404, 408, 429].includes(st);
}

/**
 * Errors that concern one life's route, not the provider: the dense middleware's 404 for an agent model it doesn't know
 * (the router registers the life again) and its 422 for invalid weights in the registry (the request is refused rather
 * than answered by the base model). Repeats show up in the serving watch and the mixer's /health, which pause the world.
 */
export function lifeOnlyError(e: unknown): boolean {
  if (!(e instanceof LlmHttpError)) return false;
  return (e.status === 404 && /not registered with the mixer|unknown agent model/i.test(e.message)) || (e.status === 422 && /invalid weights/i.test(e.message));
}

/**
 * Read an SSE chat-completions stream into the non-streaming response shape
 * ({ model, provider, choices: [{ message, finish_reason }], usage }), so the
 * caller parses both the same way. ttftMs = first content or reasoning delta.
 */
export async function readStream(
  res: Response,
  t0: number,
  onReasoning?: (reasoning: string, completionTokens: number) => boolean,
  abort?: () => void,
  idleMs?: number,
  onProgress?: (reasoning: string, completionTokens: number) => void,
): Promise<{ j: any; ttftMs: number | null; stopped: boolean }> {
  let stopped = false;
  // idleMs: after the first chunk, a gap longer than this aborts the read (a stalled proxy); the wait for the
  // first chunk (prompt read under load) is left to the call's deadline. Also: a stream that ends without a
  // finish reason is an error, not a reply.
  let idled = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const touch = () => {
    if (!idleMs || !abort) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idled = true;
      abort();
    }, idleMs);
  };
  /** content has started: the thought is over (by itself or at the server's budget); never cut after that */
  let contentSeen = false;
  let content = "";
  let reasoning = "";
  const toolCalls: { id?: string; type: "function"; function: { name: string; arguments: string } }[] = [];
  const details: any[] = [];
  let ttftMs: number | null = null;
  const j: any = { choices: [{ message: {}, finish_reason: null }] };
  const decoder = new TextDecoder();
  let buf = "";
  const handle = (line: string) => {
    if (!line.startsWith("data:")) return; // ": OPENROUTER PROCESSING" keep-alives, blank lines
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let c: any;
    try {
      c = JSON.parse(data);
    } catch {
      return;
    }
    if (c.error) {
      const code = Number(c.error.code);
      throw new LlmHttpError(Number.isFinite(code) && code >= 400 ? code : 502, String(c.error.message ?? "stream error").slice(0, 200));
    }
    if (c.model) j.model = c.model;
    if (typeof c.provider === "string") j.provider = c.provider;
    if (c.usage) j.usage = c.usage;
    const ch = c.choices?.[0];
    if (!ch) return;
    const d = ch.delta ?? {};
    if (typeof d.reasoning !== "string" && typeof d.reasoning_content === "string") d.reasoning = d.reasoning_content;
    const got = (typeof d.content === "string" && d.content) || (typeof d.reasoning === "string" && d.reasoning) || (Array.isArray(d.reasoning_details) && d.reasoning_details.length);
    if (got && ttftMs == null) ttftMs = Date.now() - t0;
    if (typeof d.content === "string") content += d.content;
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const k = Number(tc?.index) || 0;
        const cur = (toolCalls[k] ??= { id: tc?.id, type: "function", function: { name: "", arguments: "" } });
        if (typeof tc?.function?.name === "string") cur.function.name += tc.function.name;
        if (typeof tc?.function?.arguments === "string") cur.function.arguments += tc.function.arguments;
      }
    }
    if (typeof d.reasoning === "string") reasoning += d.reasoning;
    if (Array.isArray(d.reasoning_details)) details.push(...d.reasoning_details);
    if (ch.finish_reason) j.choices[0].finish_reason = ch.finish_reason;
    if (typeof d.content === "string" && d.content) contentSeen = true;
    if (onProgress && typeof d.reasoning === "string" && d.reasoning) onProgress(reasoning, Number(c.usage?.completion_tokens) || 0);
    if (onReasoning && !contentSeen && !ch.finish_reason && typeof d.reasoning === "string" && d.reasoning) {
      const toks = Number(c.usage?.completion_tokens) || 0;
      if (onReasoning(reasoning, toks)) stopped = true;
    }
  };
  try {
    read: for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      touch();
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i).replace(/\r$/, ""));
        buf = buf.slice(i + 1);
        if (stopped) break read;
      }
    }
  } catch (e) {
    if (idled) throw new LlmStreamError("stalled", `no data for ${idleMs} ms`);
    throw e;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
  if (idled) throw new LlmStreamError("stalled", `no data for ${idleMs} ms`);
  if (stopped) {
    // close the connection so the server stops generating (vLLM aborts a request whose client went away)
    abort?.();
  } else if (buf) handle(buf);
  if (idleMs && !stopped && !j.choices[0].finish_reason) throw new LlmStreamError("ended", "no finish reason");
  j.choices[0].message = { role: "assistant", content, ...(reasoning ? { reasoning } : {}), ...(details.length ? { reasoning_details: details } : {}), ...(toolCalls.length ? { tool_calls: toolCalls.filter(Boolean) } : {}) };
  return { j, ttftMs, stopped };
}

/** Per-call options. reasoning / provider override the config (LLM_REASONING_EFFORT, LLM_PROVIDER_*); null = send none. */
export interface ChatOptions {
  maxTokens?: number;
  model?: string;
  json?: boolean;
  /** OpenRouter `reasoning` object, e.g. { effort: "low" } or { max_tokens: 200 } */
  reasoning?: Record<string, unknown> | null;
  /** OpenRouter `provider` routing object, e.g. { sort: "throughput" } */
  provider?: Record<string, unknown> | null;
  /** extra provider fields merged last into the request (dropped on a 400 like response_format) */
  extra?: Record<string, unknown>;
  /**
   * A life's route (STUDY_ARM, agent/router.ts): this model name at this base URL (null = LLM_BASE_URL).
   * The call counts as the agents' model (request options, reported name). Absent = as before.
   */
  route?: { model: string; baseUrl: string | null; pod?: string | null; adapter?: import("./pods.ts").ControlAdapter; kind?: "mixer" | "base-zero-genome" | "control"; via?: "dense" | "mixer" } | null;
  /** hard deadline (ms epoch) for the whole call, retries included: aborted then (LlmDeadlineError); never sent */
  deadline?: number;
  /** stream this call (default LLM_STREAM); never sent as such */
  stream?: boolean;
  /**
   * Streamed calls: called after each reasoning delta (before any content) with the reasoning so far and the
   * completion tokens reported so far (continuous usage stats are requested); true = close the stream now and
   * return what came (stoppedByClient). The thinking cut (thinkcut.ts).
   */
  onReasoning?: (reasoning: string, completionTokens: number) => boolean;
  /** streamed calls: told the reasoning text received so far after every reasoning chunk (the request is unchanged;
   * completionTokens is 0 when the server sends no running usage). A thinking turn keeps it in case it is interrupted */
  onProgress?: (reasoning: string, completionTokens: number) => void;
  /** the caller's abort: the request is cancelled (vLLM frees the sequence) and LlmAbortedError thrown; never a health failure */
  signal?: AbortSignal;
  /** this call's attempt timeout (ms) instead of the client's LLM_ATTEMPT_TIMEOUT_S */
  attemptTimeoutMs?: number;
  /**
   * The call never touches the shared provider health (no probe slot, no success or failure: no backoff, no outage clock,
   * no recovery) or the shared counters (calls, failures, deadline aborts, attempt timeouts, stream breaks); it is counted
   * in isolatedCalls / isolatedFailures instead. Refused (LlmUnavailableError) while the others back off. Thinking turns.
   */
  isolated?: boolean;
  /**
   * The caller's failures are its own (turn clock: a life whose calls keep timing out while the provider answers the
   * others, TurnClockOptions.onOwnCause): a failure releases the probe slot instead of starting a backoff or the outage
   * clock; a success still counts.
   */
  ownCause?: boolean;
  /**
   * "summary": a life summary (year line). Like isolated it never touches the shared provider health or counters (a slow
   * or failed summary neither starts a backoff nor counts toward the outage pause) and is refused while the others back
   * off; its outcome is counted in Llm.summaryHealth instead (/api/state stats.summaries)
   */
  accounting?: "summary";
  /**
   * The messages exactly as they go on the wire, in place of wireMessages(messages): for shapes ChatMessage does not
   * have (assistant tool_calls, tool results, several cache breakpoints; agent/trace.ts traceNativeMessages). The
   * `messages` argument is then only the caller's own record of the same conversation.
   */
  wire?: unknown[];
  /** a 400 is a failure: response_format and the extra fields are never dropped for a retry */
  noFallback?: boolean;
  /** called at the start of each attempt (retries included): state kept by onReasoning must start over */
  onAttempt?: () => void;
  /**
   * Streamed calls: abort when no data arrives for this long after the first chunk (LlmStreamError, not
   * retried), and treat a stream that ends without a finish reason as an error. Unset = neither.
   */
  streamIdleMs?: number;
}

/**
 * OpenRouter request extras from config, added only when set (so a plain
 * OpenAI-compatible endpoint sees an unchanged request):
 * - LLM_REASONING_EFFORT -> reasoning: { effort } ("off" is sent as "none";
 *   mandatory-reasoning models reject "none")
 * - LLM_PROVIDER_SORT / LLM_PROVIDER_ORDER / LLM_PROVIDER_ALLOW_FALLBACKS -> provider: { sort, order, allow_fallbacks }
 */
export function requestOptions(
  cfg: Partial<Pick<Config, "llmReasoningEffort" | "llmProviderSort" | "llmProviderOrder" | "llmProviderAllowFallbacks">>,
  opts: Pick<ChatOptions, "reasoning" | "provider"> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const effort = cfg.llmReasoningEffort?.trim();
  const reasoning = opts.reasoning !== undefined ? opts.reasoning : effort ? { effort: effort === "off" ? "none" : effort } : null;
  if (reasoning) out.reasoning = reasoning;
  let provider = opts.provider !== undefined ? opts.provider : null;
  if (opts.provider === undefined) {
    const p: Record<string, unknown> = {};
    if (cfg.llmProviderSort) p.sort = cfg.llmProviderSort;
    if (cfg.llmProviderOrder?.length) {
      p.order = cfg.llmProviderOrder;
      p.allow_fallbacks = cfg.llmProviderAllowFallbacks !== false;
    }
    if (Object.keys(p).length) provider = p;
  }
  if (provider) out.provider = provider;
  return out;
}

/** Pull the first JSON object out of a model reply. */
export function parseJsonReply(text: string): any {
  const t = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try {
    return JSON.parse(t);
  } catch {
    const s = t.indexOf("{");
    const e = t.lastIndexOf("}");
    if (s >= 0 && e > s) return JSON.parse(t.slice(s, e + 1));
    throw new Error("no JSON in reply");
  }
}
