// Replay recorded game turns through the harness's own decision call (decisionCall: hard cut, or the
// sentence / paragraph cut of agent/thinkcut.ts) in turn-clock rounds: `conc` calls at once, the next round
// when all are back. Validity by the harness's parseReply + checkActions. For measuring on a GPU pod against
// local vLLM; every call has the harness's hard deadline.
//
//   npx tsx src/tools/cut-replay.ts --data turns.jsonl --out out.jsonl --mode sentence --soft 400 --stop 700
//        [--models base,<adapter names>] [--answer 400] (--stop: the hard stop, or --allowance past the limit) [--rounds 20] [--conc 36] [--base http://127.0.0.1:8000/v1] [--deadline-s 120] [--key-file f]
// turns.jsonl: {id, system, user} per line. Round r uses rows r*conc .. r*conc+conc-1 (wrapping).
// Output: one line per call, and a last line {rounds: [seconds...]}.
// --thinkers k (thinking turns, agent/thinkturn.ts): k thinking calls run alongside the rounds all the time (each one
// as the agent makes it: the thinking suffix, --think-tokens budget, --think-answer reply, streamed; a new one starts
// when one ends, models in turn), so the round times show what k agents thinking at once cost the others. Measure
// 0, 1, 2 and 4. Their calls are logged with "thinker": true and do not count toward the rounds.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { Llm, LlmDeadlineError } from "../agent/llm.ts";
import { decisionCall } from "../agent/agent.ts";
import { parseReply, checkActions } from "../agent/reply.ts";
import { thinkSuffix } from "../agent/prompt.ts";
import { readThinkReply } from "../agent/thinkturn.ts";
import type { Config } from "../config.ts";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const mode = (arg("mode", "hard") as "hard" | "sentence" | "paragraph");
const soft = Number(arg("soft", "400"));
const stop = Number(arg("stop", "0"));
const answer = Number(arg("answer", "400"));
const rounds = Number(arg("rounds", "20"));
const conc = Number(arg("conc", "36"));
const base = arg("base", "http://127.0.0.1:8000/v1")!;
const deadlineS = Number(arg("deadline-s", "120"));
const keyFile = arg("key-file");
const out = arg("out")!;
/** --models a,b,...: the k-th call of a round uses models[k % n] (a mixed-arm pod: each agent its own adapter) */
const models = (arg("models") ?? "base").split(",").filter(Boolean);
const rows = readFileSync(arg("data")!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { id: string; system: string; user: string });

const cfg = {
  llmBaseUrl: base, llmApiKey: keyFile ? readFileSync(keyFile, "utf8").trim() : "x", llmModel: "base", llmModelName: "Qwen/Qwen3-32B-FP8",
  llmReasoningStyle: "vllm", llmReasoningCap: true, llmReasoningMaxTokens: soft, llmDecisionMaxTokens: 4000, llmMaxTokens: 4000,
  llmReasoningEffort: "", llmProviderOrder: [], llmProviderAllowFallbacks: true, llmPromptCache: true, llmStream: false, llmCaptureReasoning: true,
  maxCostUsd: 0, llmAttemptTimeoutMs: deadlineS * 1000, llmTimeoutRetries: 0,
  llmThinkCut: mode, llmThinkCutAllowanceTokens: stop > soft ? stop - soft : Number(arg("allowance", "150")), llmThinkCutAnswerTokens: answer,
} as unknown as Config;

writeFileSync(out, "");
const roundS: number[] = [];
// background thinkers (--thinkers k)
const thinkers = Number(arg("thinkers", "0"));
const thinkTokens = Number(arg("think-tokens", "1800"));
const thinkAnswer = Number(arg("think-answer", "500"));
let replaying = true;
let thinkerRow = 0;
const thinkerLoops = Array.from({ length: thinkers }, async (_, k) => {
  while (replaying) {
    const row = rows[thinkerRow++ % rows.length];
    const model = models[(k + thinkerRow) % models.length];
    const llm = new Llm({ ...cfg, llmModel: model } as Config);
    const ta = Date.now();
    let rec: Record<string, unknown>;
    try {
      const res = await llm.chat([{ role: "system", content: row.system }, { role: "user", content: `${row.user}\n\n${thinkSuffix({ turns: 3, cooldownTurns: 25, rememberMax: 2, danger: true })}` }], {
        maxTokens: thinkTokens + thinkAnswer, stream: true, streamIdleMs: 60_000, deadline: Date.now() + deadlineS * 1000, isolated: true,
        extra: { chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: thinkTokens },
      });
      rec = { reasoning_tokens: res.reasoningTokens ?? 0, completion_tokens: res.completionTokens, readable: readThinkReply(res.text, 2).ok, latency: (Date.now() - ta) / 1000 };
    } catch (e) {
      rec = { error: String(e).slice(0, 300), latency: (Date.now() - ta) / 1000 };
    }
    appendFileSync(out, JSON.stringify({ thinker: true, k, id: row.id, model, ...rec }) + "\n");
  }
});
for (let r = 0; r < rounds; r++) {
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: conc }, async (_, k) => {
      const row = rows[(r * conc + k) % rows.length];
      // a fresh client per call: one failure must not put the other agents of the replay into backoff
      const model = models[k % models.length];
      const llm = new Llm({ ...cfg, llmModel: model } as Config);
      const deadline = Date.now() + deadlineS * 1000;
      const ta = Date.now();
      let rec: Record<string, unknown>;
      try {
        // the gaps between reasoning chunks of the streamed first step (ms), for the idle limit
        const gaps: number[] = [];
        let last = 0;
        const chat = (m: Parameters<Llm["chat"]>[0], o: Parameters<Llm["chat"]>[1] = {}) => {
          const inner = o.onReasoning;
          const onAttempt = o.onAttempt;
          return llm.chat(m, {
            ...o, deadline,
            ...(inner ? {
              onAttempt: () => { gaps.length = 0; last = 0; onAttempt?.(); },
              onReasoning: (r: string, t: number) => { const now = Date.now(); if (last) gaps.push(now - last); last = now; return inner(r, t); },
            } : {}),
          });
        };
        const res = await decisionCall({ chat }, [{ role: "system", content: row.system }, { role: "user", content: row.user }], { ...cfg, llmModel: model } as Config, { uncapped: new Set(), strikes: new Map() });
        const p = parseReply(res.text);
        let valid = false, error: string | null = null;
        if (p.ok) {
          const c = checkActions(p.value as Record<string, unknown>, false, 4);
          if ("error" in c) error = c.error;
          else valid = true;
        } else error = "parse: " + p.reason;
        const rt = res.reasoningTokens ?? 0;
        rec = {
          reasoning: res.reasoningText ?? "", content: res.text, finish: res.finishReason, latency: (Date.now() - ta) / 1000,
          reasoning_tokens: res.thinkCut?.thinkTokens ?? rt, completion_tokens: res.completionTokens, prompt_tokens: res.promptTokens, cached_tokens: res.cachedTokens,
          end: res.thinkCut?.end ?? (rt >= soft ? "hard" : "natural"), step1_ms: res.thinkCut?.step1Ms ?? null, step2_ms: res.thinkCut?.step2Ms ?? null,
          gap_max_ms: gaps.length ? Math.max(...gaps) : null, gaps_ms: gaps,
          parsed: p.ok, valid, error, retries: res.retries?.length ?? 0, tokens_at_cut: res.thinkCut?.tokensAtCut ?? null,
          step1_prompt_tokens: res.thinkCut?.step1PromptTokens ?? null, step2_prompt_tokens: res.thinkCut?.step2PromptTokens ?? null,
        };
      } catch (e) {
        rec = { error: String(e).slice(0, 300), deadline: e instanceof LlmDeadlineError, latency: (Date.now() - ta) / 1000 };
      }
      appendFileSync(out, JSON.stringify({ id: row.id, round: r, mode, soft, stop, model, ...rec }) + "\n");
    }),
  );
  roundS.push((Date.now() - t0) / 1000);
  console.log(`round ${r}: ${roundS.at(-1)!.toFixed(1)} s`);
}
replaying = false;
await Promise.all(thinkerLoops);
appendFileSync(out, JSON.stringify({ rounds: roundS, thinkers }) + "\n");
