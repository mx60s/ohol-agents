// Thinking turns on recorded prompts (agent/thinkturn.ts), for a GPU pod against local vLLM. No game, no harness.
//
//   choose: each recorded decision prompt with the "think" line added to its action list (prompt.ts thinkActionLine,
//           exactly as THINK_TURN=1 adds it), through the harness's decision call. Tallies how often the reply picks
//           think: overall, after a failed action, with food below half, with a danger line in view; per model.
//   think:  each recorded observation as a thinking call (the suffix, THINK_TOKENS budget, THINK_ANSWER_TOKENS reply,
//           streamed, as the agent makes it). Reports thinking tokens, the share hitting the budget, readable replies,
//           and repetition in the thought (share of repeated word 5-grams, the most repeated 8-gram); per model.
//
//   npx tsx src/tools/think-replay.ts --mode choose|think --data turns.jsonl --out out.jsonl [--models base,<adapters>]
//        [--n 200] [--conc 36] [--base http://127.0.0.1:8000/v1] [--key-file f] [--soft 600] [--think-tokens 1800]
//        [--answer-tokens 500] [--think-turns 3] [--cooldown 25] [--remember-max 2] [--deadline-s 120]
//        [--cut sentence|hard] (choose: the ordinary turns' thinking cut, as in the study)
// turns.jsonl: {id, system, user} per line (as cut-replay.ts). Every model sees the same n rows. Output: one line per
// call, then one summary line per model ({summary: ...}). --models: one condition per name (base, the concision adapter,
// personality adapters).

import { foodShown } from "../agent/compact.ts";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { Llm } from "../agent/llm.ts";
import { decisionCall } from "../agent/agent.ts";
import { parseReply, checkActions } from "../agent/reply.ts";
import { thinkActionLine, thinkSuffix, type ThinkPromptOptions } from "../agent/prompt.ts";
import { readThinkReply } from "../agent/thinkturn.ts";
import { prevResultOf } from "../monitor/logreader.ts";
import { stepFailed } from "../agent/steps.ts";
import type { Config } from "../config.ts";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};

/** the think line, put into a recorded system prompt's action list right after the wait line (where THINK_TURN=1 puts it) */
export function withThinkAction(system: string, t: ThinkPromptOptions): string {
  const lines = system.split("\n");
  const i = lines.findIndex((l) => l.startsWith(`- {"type":"wait"`));
  if (i < 0) throw new Error("no wait line in the system prompt: not a recorded agent prompt");
  lines.splice(i + 1, 0, `- ${thinkActionLine(t)}`);
  return lines.join("\n");
}

/** what the observation shows: the last action failed, food below half, a dangerous animal in view or just reported */
export function conditionsOf(obs: string): { failed: boolean; foodBelowHalf: boolean; danger: boolean } {
  const prev = prevResultOf(obs);
  const f = foodShown(obs);
  return {
    failed: prev != null && stepFailed(prev),
    foodBelowHalf: !!f && f.food < f.capacity / 2,
    danger: /^DANGER: /m.test(obs) || /^- an? [a-z ]+ is (right here|\d+ tiles? away)/m.test(obs),
  };
}

/** repetition in a long thought: share of word 5-grams that repeat an earlier one, and the most repeated 8-gram's count */
export function repetition(text: string): { rep5: number; max8: number } {
  const w = text.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  const grams = (n: number) => {
    const m = new Map<string, number>();
    for (let i = 0; i + n <= w.length; i++) {
      const k = w.slice(i, i + n).join(" ");
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const g5 = grams(5);
  const total5 = Math.max(0, w.length - 4);
  return { rep5: total5 ? Math.round((1 - g5.size / total5) * 1000) / 1000 : 0, max8: Math.max(0, ...grams(8).values()) };
}

async function main() {
  const mode = arg("mode", "choose") as "choose" | "think";
  const base = arg("base", "http://127.0.0.1:8000/v1")!;
  const keyFile = arg("key-file");
  const out = arg("out")!;
  const n = Number(arg("n", "200"));
  const conc = Number(arg("conc", "36"));
  const soft = Number(arg("soft", "600"));
  const deadlineS = Number(arg("deadline-s", "120"));
  const thinkTokens = Number(arg("think-tokens", "1800"));
  const answerTokens = Number(arg("answer-tokens", "500"));
  const t: ThinkPromptOptions = { turns: Number(arg("think-turns", "3")), cooldownTurns: Number(arg("cooldown", "25")), rememberMax: Number(arg("remember-max", "2")), danger: true };
  const models = (arg("models") ?? "base").split(",").filter(Boolean);
  const rows = readFileSync(arg("data")!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { id: string; system: string; user: string }).slice(0, n);
  const cfg = {
    llmBaseUrl: base, llmApiKey: keyFile ? readFileSync(keyFile, "utf8").trim() : "x", llmModel: "base", llmModelName: "Qwen/Qwen3-32B-FP8",
    llmReasoningStyle: "vllm", llmReasoningCap: true, llmReasoningMaxTokens: soft, llmDecisionMaxTokens: 4000, llmMaxTokens: 4000,
    llmReasoningEffort: "", llmProviderOrder: [], llmProviderAllowFallbacks: true, llmPromptCache: true, llmStream: false, llmCaptureReasoning: true,
    maxCostUsd: 0, llmAttemptTimeoutMs: deadlineS * 1000, llmTimeoutRetries: 0,
    llmThinkCut: arg("cut", "sentence"), llmThinkCutAllowanceTokens: 150, llmThinkCutAnswerTokens: 400, llmThinkCutIdleMs: 60_000,
  } as unknown as Config;
  writeFileSync(out, "");
  for (const model of models) {
    const recs: Record<string, any>[] = [];
    for (let i = 0; i < rows.length; i += conc) {
      await Promise.all(rows.slice(i, i + conc).map(async (row) => {
        // a fresh client per call: one failure must not put the others into backoff
        const llm = new Llm({ ...cfg, llmModel: model } as Config);
        const deadline = Date.now() + deadlineS * 1000;
        const ta = Date.now();
        let rec: Record<string, unknown>;
        try {
          if (mode === "choose") {
            const chat = (m: Parameters<Llm["chat"]>[0], o: Parameters<Llm["chat"]>[1] = {}) => llm.chat(m, { ...o, deadline });
            const res = await decisionCall({ chat }, [{ role: "system", content: withThinkAction(row.system, t) }, { role: "user", content: row.user }], { ...cfg, llmModel: model } as Config, { uncapped: new Set(), strikes: new Map() });
            const p = parseReply(res.text);
            const c = p.ok ? checkActions(p.value as Record<string, unknown>, false, 4, true) : null;
            const types = c && !("error" in c) ? c.steps.map((s) => s.type) : [];
            rec = { parsed: p.ok, actions: types, think: types.at(-1) === "think", ...conditionsOf(row.user), latency: (Date.now() - ta) / 1000 };
          } else {
            const res = await llm.chat([{ role: "system", content: row.system }, { role: "user", content: `${row.user}\n\n${thinkSuffix(t)}` }], {
              maxTokens: thinkTokens + answerTokens, stream: true, streamIdleMs: 60_000, deadline, isolated: true,
              extra: { chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: thinkTokens },
            });
            const r = readThinkReply(res.text, t.rememberMax);
            const rt = res.reasoningTokens ?? 0;
            rec = {
              reasoning_tokens: rt, completion_tokens: res.completionTokens, hit_budget: rt >= thinkTokens - 2, finish: res.finishReason, readable: r.ok,
              goal: r.ok ? r.goal : null, remember: r.ok ? r.remember.length : 0, thought: r.ok ? r.thought : null,
              ...repetition(res.reasoningText ?? ""), latency: (Date.now() - ta) / 1000, ttft: res.ttftMs ?? null,
            };
          }
        } catch (e) {
          rec = { error: String(e).slice(0, 300), latency: (Date.now() - ta) / 1000 };
        }
        recs.push(rec);
        appendFileSync(out, JSON.stringify({ id: row.id, mode, model, ...rec }) + "\n");
      }));
    }
    const ok = recs.filter((r) => !r.error);
    const share = (xs: Record<string, any>[], f: (r: Record<string, any>) => boolean) => (xs.length ? Math.round((xs.filter(f).length / xs.length) * 1000) / 1000 : null);
    const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : null);
    const summary = mode === "choose"
      ? {
          model, calls: recs.length, errors: recs.length - ok.length, think: share(ok, (r) => r.think),
          afterFailed: { n: ok.filter((r) => r.failed).length, think: share(ok.filter((r) => r.failed), (r) => r.think) },
          foodBelowHalf: { n: ok.filter((r) => r.foodBelowHalf).length, think: share(ok.filter((r) => r.foodBelowHalf), (r) => r.think) },
          danger: { n: ok.filter((r) => r.danger).length, think: share(ok.filter((r) => r.danger), (r) => r.think) },
          listEndingInThink: share(ok, (r) => r.think && r.actions.length > 1),
        }
      : {
          model, calls: recs.length, errors: recs.length - ok.length,
          reasoningTokens: { p50: pct(ok.map((r) => r.reasoning_tokens), 50), p90: pct(ok.map((r) => r.reasoning_tokens), 90), max: Math.max(0, ...ok.map((r) => r.reasoning_tokens)) },
          hitBudget: share(ok, (r) => r.hit_budget), readable: share(ok, (r) => r.readable), setGoal: share(ok, (r) => !!r.goal), remembered: share(ok, (r) => r.remember > 0),
          rep5: { p50: pct(ok.map((r) => r.rep5), 50), p90: pct(ok.map((r) => r.rep5), 90) }, max8Over3: share(ok, (r) => r.max8 > 3),
          latency: { p50: pct(ok.map((r) => r.latency), 50), p90: pct(ok.map((r) => r.latency), 90) },
        };
    console.log(JSON.stringify(summary));
    appendFileSync(out, JSON.stringify({ summary }) + "\n");
  }
}

if (process.argv[1] && /think-replay\.ts$/.test(process.argv[1])) await main();
