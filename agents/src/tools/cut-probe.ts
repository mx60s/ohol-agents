// Before a launch: does the sentence cut work through this endpoint (the RunPod proxy in front of a study pod)?
//
//   npx tsx src/tools/cut-probe.ts --base https://<POD>-8000.proxy.runpod.net/v1 --key-file ~/.config/ohol/serving_api_key
//        [--pods '<LLM_PODS json>'] [--model base] [--n 6] [--soft 80] [--stop 400] [--idle-s 60] [--deadline-s 120]
// --pods: every pod's "llm" URL is probed too (deploy/study/launch-checks.sh passes LLM_BASE_URL and LLM_PODS).
// --arm mixed [--mixer-key-file f] [--mixer-set cleaned]: on each pod with a mixer (LLM_PODS "mixer"), a probe agent is
//   registered (one pole at 0.5), half the decisions use its adapter model, and it is released afterwards; a
//   mixed-arm endpoint without a mixer fails. In the mixed arm every agent runs on an adapter, so the cut must work there.
//
// 1. One raw streamed request: do reasoning chunks arrive spread out as they are generated (streaming passes
//    through), or all at the end (the proxy buffers: the cut could only happen after the whole thought)? Prints the
//    time to the first and last chunk, the number of chunks and the longest gap between them.
// 2. `n` decisions at once through the harness's own decisionCall in mode sentence, with a small soft limit so
//    each thought is cut and both steps run: how each thought ended, each step's time, and whether the reply is a
//    valid action (parseReply + checkActions).
//    A model none of whose thoughts reached the limit (a concise adapter may think briefly) gets up to two more rounds
//    of `n` decisions with the limit halved each time (not below 20).
// Exit 0 when streaming passes through, every decision returned, for every model at least one was cut at a sentence end
// (both steps ran) and every reply is valid; else 1. The key is read from the file and never printed.

import { readFileSync } from "node:fs";
import { Llm } from "../agent/llm.ts";
import { decisionCall } from "../agent/agent.ts";
import { parseReply, checkActions } from "../agent/reply.ts";
import { systemPromptFor } from "../agent/prompt.ts";
import type { Config } from "../config.ts";
import { ProbeTally, transientProbeError } from "./probe-exit.ts";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const keyFile = arg("key-file");
const trim = (u: string) => u.replace(/\/+$/, "");
const podList = ((): { llm?: string; mixer?: string }[] => {
  try {
    return JSON.parse(arg("pods") ?? "[]");
  } catch {
    console.log("FAIL --pods is not JSON");
    process.exit(1);
  }
})();
const bases = [...new Set([arg("base"), ...podList.map((p) => p.llm ?? "")].filter((b): b is string => !!b).map(trim))];
const mixerOf = (base: string) => podList.find((p) => p.llm && trim(p.llm) === base)?.mixer ?? null;
const arm = arg("arm", "");
const mixerKeyFile = arg("mixer-key-file");
const mixerSet = arg("mixer-set", "cleaned")!;
if (!bases.length) {
  console.error("usage: cut-probe.ts --base <url>/v1 --key-file <file> [--model base] [--n 6] [--soft 80] [--stop 400]");
  process.exit(2);
}
const readKey = (f: string | undefined) => (f ? readFileSync(f.replace(/^~(?=\/)/, process.env.HOME ?? "~"), "utf8").trim() : "");
const key = readKey(keyFile);
const mixerKey = mixerKeyFile ? readKey(mixerKeyFile) : key;
const model = arg("model", "base")!;
const n = Number(arg("n", "6"));
const soft = Number(arg("soft", "80"));
const stop = Number(arg("stop", "400"));
const idleS = Number(arg("idle-s", "60"));
const deadlineS = Number(arg("deadline-s", "120"));

const system = systemPromptFor({ actionListMax: 4, foodBonusS: 18 });
const user = [
  "== YOU ==",
  "You are a woman, age 21.4. Food 3/10. You hold nothing. You are at (0, 0).",
  "",
  "== NEARBY ==",
  "- Wild Gooseberry Bush at (2, 1), 2 tiles away",
  "- Big Hard Rock at (-1, 3), 3 tiles away",
  "- a baby girl, age 0.5, at (1, 0), not held",
  "",
  "What do you do next? Reply with JSON only.",
].join("\n");
const messages = [{ role: "system" as const, content: system }, { role: "user" as const, content: user }];
const tally = new ProbeTally();
const fail = (m: string) => tally.fail(m);
const failOn = (m: string, e: unknown) => tally.failOn(m, e);

async function probe(base: string) {
  console.log(`== ${base}`);
  // 1. streaming through the endpoint
  {
    const t0 = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), deadlineS * 1000);
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST", signal: ctl.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model, messages, max_tokens: 700, temperature: 0.8, response_format: { type: "json_object" },
          chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: 300,
          stream: true, stream_options: { include_usage: true, continuous_usage_stats: true },
        }),
      });
      const tHead = Date.now() - t0;
      if (!res.ok) tally.fail(`streamed request: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`, transientProbeError(new Error(`HTTP ${res.status}`)));
      else {
        const times: number[] = [];
        let finish: string | null = null;
        let buf = "";
        const dec = new TextDecoder();
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line.startsWith("data:") || line.endsWith("[DONE]")) continue;
            try {
              const c = JSON.parse(line.slice(5));
              const d = c.choices?.[0]?.delta ?? {};
              if (d.reasoning || d.reasoning_content || d.content) times.push(Date.now() - t0);
              finish = c.choices?.[0]?.finish_reason ?? finish;
            } catch {
              // not JSON
            }
          }
        }
        const gaps = times.slice(1).map((t, i) => t - times[i]);
        const first = times[0] ?? NaN, last = times.at(-1) ?? NaN;
        console.log(`stream: headers ${tHead} ms, first chunk ${first} ms, last ${last} ms, ${times.length} chunks, longest gap ${gaps.length ? Math.max(...gaps) : 0} ms, finish ${finish}`);
        if (!finish) fail("the stream ended without a finish reason");
        if (times.length < 10) fail(`only ${times.length} chunks: the endpoint does not pass the stream through`);
        else if (last - first < Math.max(200, 0.2 * last)) fail("chunks arrived together at the end: the endpoint buffers the stream (the cut could not end a thought early)");
        if (gaps.length && Math.max(...gaps) > idleS * 1000) fail(`a gap of ${Math.max(...gaps)} ms exceeds LLM_THINK_CUT_IDLE_S=${idleS}`);
      }
    } catch (e) {
      failOn(`streamed request: ${String(e).slice(0, 200)}`, e);
    } finally {
      clearTimeout(timer);
    }
  }

  // the mixed arm: a probe agent's adapter on this pod's mixer
  let adapter: string | null = null;
  let release: (() => Promise<void>) | null = null;
  if (arm === "mixed") {
    const mixer = mixerOf(base);
    if (!mixer) {
      fail(`mixed arm: no mixer for ${base} in --pods: an adapter model can't be checked`);
    } else {
      const { MixerClient } = await import("../agent/router.ts");
      const mc = new MixerClient(trim(mixer), mixerKey, 300_000);
      const id = `cut-probe-${Date.now()}`;
      try {
        adapter = (await mc.register(id, { O_high: 0.5 }, mixerSet)).model;
        release = async () => void (await mc.release(id).catch((e) => fail(`releasing the probe agent ${id}: ${String(e).slice(0, 120)}`)));
        console.log(`adapter: probe agent registered on ${mixer} as ${adapter}`);
      } catch (e) {
        failOn(`mixed arm: registering a probe agent on ${mixer} failed: ${String(e).slice(0, 200)}`, e);
      }
    }
  }
  // 2. both steps, n decisions at once, through the harness's decision call (odd ones on the adapter, if any). A model
  // whose thoughts all ended before the soft limit (a concise adapter can think briefly) gets up to two more rounds with
  // the soft limit halved each time (not below 20): every model must still run both steps at least once.
  const decide = async (k: number, m: string, softLimit: number) => {
    const cfg = {
      llmBaseUrl: base, llmApiKey: key, llmModel: m, llmModelName: "Qwen/Qwen3-32B-FP8", llmReasoningStyle: "vllm", llmReasoningCap: true,
      llmReasoningMaxTokens: softLimit, llmDecisionMaxTokens: 4000, llmMaxTokens: 4000, llmReasoningEffort: "", llmProviderOrder: [], llmProviderAllowFallbacks: true,
      llmPromptCache: true, llmStream: false, llmCaptureReasoning: true, maxCostUsd: 0, llmAttemptTimeoutMs: deadlineS * 1000, llmTimeoutRetries: 0,
      llmThinkCut: "sentence", llmThinkCutAllowanceTokens: Math.max(50, stop - softLimit), llmThinkCutAnswerTokens: 400, llmThinkCutIdleMs: idleS * 1000,
    } as unknown as Config;
    const llm = new Llm(cfg);
    const deadline = Date.now() + deadlineS * 1000;
    const t0 = Date.now();
    try {
      const r = await decisionCall({ chat: (ms, o = {}) => llm.chat(ms, { ...o, deadline }) }, messages, cfg, { uncapped: new Set(), strikes: new Map() });
      const p = parseReply(r.text);
      const valid = p.ok && !("error" in checkActions(p.value as Record<string, unknown>, false, 4));
      const tc = r.thinkCut;
      console.log(`decision ${k} (${m}, limit ${softLimit}): ${tc?.end ?? "?"} at ${tc?.thinkTokens ?? "?"} thinking tokens, step 1 ${tc?.step1Ms ?? "?"} ms, step 2 ${tc?.step2Ms ?? "-"} ms, total ${Date.now() - t0} ms, ${valid ? "valid" : `INVALID: ${p.ok ? "action" : p.reason}`}; thought ends ${JSON.stringify((r.reasoningText ?? "").slice(-60))}`);
      if (!valid) fail(`decision ${k}: reply not a valid action: ${r.text.slice(0, 120)}`);
      return { m, end: tc?.end ?? null };
    } catch (e) {
      failOn(`decision ${k} (${m}): ${String(e).slice(0, 200)}`, e);
      return { m, end: null };
    }
  };
  const models = adapter ? [model, adapter] : [model];
  let results = await Promise.all(Array.from({ length: n }, (_, k) => decide(k + 1, adapter && k % 2 === 1 ? adapter : model, soft)));
  let next = n + 1;
  for (let round = 1, limit = soft; round <= 2; round++) {
    const short = models.filter((m) => !results.some((r) => r.m === m && r.end === "boundary"));
    if (!short.length) break;
    limit = Math.max(20, Math.floor(limit / 2));
    console.log(`no sentence-end cut yet for ${short.join(", ")}: ${n} more decisions at limit ${limit}`);
    results = results.concat(await Promise.all(Array.from({ length: n }, (_, k) => decide(next++, short[k % short.length], limit))));
  }
  await release?.();
  for (const m of models) {
    if (!results.some((r) => r.m === m && r.end === "boundary")) fail(`${m}: no thought was cut at a sentence end: the second step never ran`);
  }
}
for (const b of bases) await probe(b);
console.log(tally.failed ? `PROBE FAILED (${tally.failed}${tally.transient === tally.failed ? ", every one transient" : ""})` : `PROBE OK (${bases.length} endpoint${bases.length > 1 ? "s" : ""}): streaming passes through; both steps work; replies valid`);
process.exit(tally.exitCode);
