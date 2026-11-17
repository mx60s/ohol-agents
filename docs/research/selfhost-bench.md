# Self-hosting Qwen for the agents (H100 benchmark)

**Status (2026-11-16): blocked before any GPU time. No measurements yet.** The RunPod account balance is **-$0.03**. RunPod refuses every deploy with `INSUFFICIENT_BALANCE` ("Your account balance is too low to rent a pod. Please add funds"). Community-cloud H100s also returned `SUPPLY_CONSTRAINT` at the time. No pod was ever created and **$0.00 was spent**. After the attempt, `myself { pods }` returned `[]`.

Everything else is ready: the model choice, serving flags, load generator and pod tooling. The tables below are empty templates. After adding funds (≥ $10 covers the full plan), run [Reproduction](#reproduction) as written. It takes about 1.5 GPU-hours (~$4–7).

## Models

Candidates from the Qwen org on Hugging Face (`/api/models?author=Qwen&sort=createdAt`):

| model | params | FP8 weights | fits 1× H100 80GB? | notes |
|---|---|---|---|---|
| [Qwen3.8-27B-FP8](https://huggingface.co/Qwen/Qwen3.8-27B-FP8) (Aug 2026) | 27B dense, hybrid Gated DeltaNet + gated attention (3:1), MTP head | ~28 GB | yes, with ~45 GB left for KV | **pick (a)** |
| [Qwen3.6-35B-A3B-FP8](https://huggingface.co/Qwen/Qwen3.6-35B-A3B-FP8) (Apr 2026) | 35B MoE, 3B active | ~36 GB | yes | fastest per token, weaker on agent/IF benchmarks |
| [Qwen3.6-27B-FP8](https://huggingface.co/Qwen/Qwen3.6-27B-FP8) (Apr 2026) | 27B dense hybrid | ~28 GB | yes | superseded by 3.8-27B (same architecture) |
| [Qwen3.8-Flash-Next-FP8](https://huggingface.co/Qwen/Qwen3.8-Flash-Next-FP8) (Aug 2026) | 180B total | ~180 GB | no (needs 3×) | out |
| [Qwen3-32B-FP8](https://huggingface.co/Qwen/Qwen3-32B-FP8) (2025) | 32.8B dense, full attention | ~33 GB | yes | **baseline (b)** |

**Why Qwen3.8-27B.** Its model card compares it with its predecessor, Qwen3.6-27B. Qwen3.6-27B in turn already beats Qwen3.6-35B-A3B on every row both cards share:

| benchmark (model cards) | Qwen3.8-27B | Qwen3.6-27B | Qwen3.6-35B-A3B |
|---|---|---|---|
| IFBench (instruction following) | **79.5** | 69.1 | — |
| CoWorkBench (long-horizon agent) | **70.7** | 61.0 | — |
| Terminal-Bench (agentic) | 73.0 (TB 2.1) | 59.3 (TB 2.0) | 51.5 (TB 2.0) |
| GPQA Diamond | 89.2 | 87.8 | 86.0 |
| SWE-bench Pro / Verified | 61.7 (Pro) | 77.2 (Verified) | 73.4 (Verified) |

- **Instruction following and agent work.** These two matter most for agents that must emit a strict JSON action every turn. 3.8-27B leads on both (IFBench +10, CoWorkBench +10 over 3.6-27B), and the card puts it level with Qwen3.7-Plus.
- **Capacity.** The hybrid layout has only 16 full-attention layers with 4 KV heads, so the KV cache per token is a fraction of Qwen3-32B's. That is good for 20 concurrent streams on one card.
- **Speed.** The MoE (3B active) would be faster per token. It is the fallback if the dense 27B can't keep up.
- **2× H100.** Not needed: the FP8 weights take a third of one card.

Thinking controls (model card and the [vLLM recipe](https://recipes.vllm.ai/Qwen/Qwen3.8-27B)):
- Thinking is on by default. Turn it off per request with `chat_template_kwargs: {"enable_thinking": false}`.
- `reasoning_effort` accepts `low`, `medium` or `xhigh`.
- The recipe needs vLLM ≥ 0.17.

## Serving setup

- **Image.** `vllm/vllm-openai:v0.33.0` (released 2026-11-02; v0.34.0 came out today and was skipped as too new). Its ENTRYPOINT is `vllm serve`, so RunPod's `dockerArgs` are the serve arguments.
- **Prefix caching.** On, with `--enable-prompt-tokens-details` so every response reports `cached_tokens`.
- **Reasoning parser.** `qwen3` for both models.
- **Mild-reasoning mode.** This uses vLLM's per-request `thinking_token_budget` ([vLLM reasoning docs](https://docs.vllm.ai/en/v0.32.0/features/reasoning_outputs/)). It is enabled by `--reasoning-config` with `reasoning_start_str`/`reasoning_end_str`. When the budget runs out, vLLM forces `</think>`.
  - Request: `enable_thinking: true`, `thinking_token_budget: 300`, `max_tokens: 800`. This matches the agents' own `LLM_REASONING_MAX_TOKENS=300` / `LLM_DECISION_MAX_TOKENS=800`.
  - Thinking off uses `max_tokens: 2000`, the agents' default.
- **Request shape.** Same as production: `temperature: 0.8` and `response_format: {"type":"json_object"}`.
- **Endpoint.** Exposed as `https://<podId>-8000.proxy.runpod.net` and protected by `--api-key`. vLLM's `/metrics` sits outside `/v1` and is unauthenticated, which is fine for a throwaway pod.

Untested assumptions to watch when it first runs:
1. **The `--reasoning-config.reasoning_start_str <think>` dot form.** vLLM's CLI accepts dotted keys for config arguments. I used it to avoid quoting JSON inside RunPod's `dockerArgs`. If the server crash-loops (`/health` never answers), drop the two `--reasoning-config.*` flags. Mild reasoning then relies on `max_tokens: 800` alone, plus `reasoning_effort: "low"` for 3.8.
2. **Prefix caching on the hybrid (DeltaNet) model.** vLLM's support for prefix caching on linear-attention hybrids has historically been weaker than on full-attention models. Check `cachedFrac` and `vllm:prefix_cache_hits` in the 3.8 runs, not just in the Qwen3-32B ones.

## Load and measurements

Prompts are the same as `agents/src/tools/bench-endpoint.ts` (`promptsFromLogs`): the current system prompt plus each logged observation. The source logs are `logs-dev/dev1-…/llm.jsonl` and `logs/showcase1-…/llm.jsonl`.
- 2,770 prompts.
- The system prompt is about 4.6k characters (~1.2k tokens). The observation averages about 4.1k characters (~1k tokens).
- The shared prefix is therefore roughly half the prompt. That half is the ceiling for prefix-cache hits.

`bench-endpoint.ts` can't send vLLM's thinking controls and doesn't check replies, so the driver in [Appendix A](#appendix-a-benchmark-driver) wraps the same prompts. It adds:
- `chat_template_kwargs`, `thinking_token_budget`, and an optional random `cache_salt` per request. A random salt disables prefix sharing, which gives a clean caching on/off comparison on the same server without a restart.
- Latency p50/p90/p99, TTFT (first token of any kind) and time to first visible content, requests/s, output tok/s, and per-stream decode tok/s.
- **JSON validity using the agent's own code.** `parseReply`, then `checkAction(…, craft=true)` from `agents/src/agent/reply.ts`. The result is reported as `jsonParseRate` and `validActionRate`, plus any `finish_reason=length` truncations.
- GPU util and memory, sampled every 2 s from RunPod's `pod.runtime.gpus`.
- vLLM `/metrics` deltas: `prefix_cache_queries/hits`, preemptions, prompt/generation tokens.
- Each run takes a disjoint slice of the shuffled prompts (`--offset`), so no run gets full-prompt cache hits from an earlier one.
- Note that latency includes the round trip through RunPod's HTTPS proxy from the laptop, so it slightly overstates in-datacenter latency.

## Results

*Not run (blocked on balance).* Fill one row per run from the driver's JSON:

| model | reasoning | conc | n | lat p50 / p90 / p99 (s) | TTFT p50 (s) | req/s | out tok/s | GPU util mean | JSON parse | valid action |
|---|---|---|---|---|---|---|---|---|---|---|
| Qwen3.8-27B-FP8 | off | 8 | 80 | | | | | | | |
| Qwen3.8-27B-FP8 | off | 20 | 120 | | | | | | | |
| Qwen3.8-27B-FP8 | think ≤300 | 8 | 80 | | | | | | | |
| Qwen3.8-27B-FP8 | think ≤300 | 20 | 120 | | | | | | | |
| Qwen3-32B-FP8 | off | 8 | 80 | | | | | | | |
| Qwen3-32B-FP8 | off | 20 | 120 | | | | | | | |
| Qwen3-32B-FP8 | think ≤300 | 8 | 80 | | | | | | | |
| Qwen3-32B-FP8 | think ≤300 | 20 | 120 | | | | | | | |

Prompt caching (thinking off, conc 8, n 60; salted = caching effectively off):

| model | cache | TTFT p50 / p90 (s) | cachedFrac | vLLM prefix hit rate |
|---|---|---|---|---|
| Qwen3.8-27B-FP8 | on | | | |
| Qwen3.8-27B-FP8 | off (salted) | | | |
| Qwen3-32B-FP8 | on | | | |
| Qwen3-32B-FP8 | off (salted) | | | |

**How to read it for the verdict.**
- 20 agents on a 4–6 s cycle need about **3.3–5 decisions/s** and a per-decision latency that leaves room for the action itself.
- The conc-20 rows are the worst case: every agent waits on the model at once. Each agent's cycle then equals its latency, and req/s must be ≥ 3.3.
- The conc-8 rows bracket the realistic 3–5 in flight.
- **One H100 serves 20 agents if, in the think ≤300 rows:**
  - conc-8 p90 latency is ≤ ~4 s;
  - conc-20 req/s is ≥ 3.3;
  - the valid-action rate is ≥ 98%.

## Verdict (pending data)

- **Expected.** Not measured. A dense 27B in FP8 on one H100 typically decodes at roughly 1,500–2,500 output tok/s across 20 streams.
  - With ~300 reasoning plus ~80 JSON tokens per decision, that is about 4–6 decisions/s. This is on the edge of the 3.3–5 needed, so the measurement decides.
  - Thinking off (~80 tokens) should clear it easily.
- **Recommended setup to test first.** Qwen3.8-27B-FP8 on vLLM v0.33.0, prefix caching on, `thinking_token_budget` 300 / `max_tokens` 800.
- **If conc-20 think falls short:**
  1. Add MTP speculative decoding, as the vLLM recipe suggests: `--speculative-config.method mtp --speculative-config.num_speculative_tokens 3`.
  2. Then try Qwen3.6-35B-A3B-FP8.
  3. Only then consider a second GPU.

## Cost per day (projection from RunPod prices, 2026-11-16)

Price sheet for one GPU, from GraphQL `gpuTypes`:

| GPU | community $/h | community $/day | secure $/h | secure $/day |
|---|---|---|---|---|
| H100 PCIe | 1.99 | **47.8** | 2.89 | 69.4 |
| H100 SXM (80GB HBM3) | 2.69 | **64.6** | 4.39 | 105.4 |
| H100 NVL (94GB) | 2.59 | 62.2 | 3.19 | 76.6 |

- **Against Haiku.** If one H100 holds 20 agents, self-hosting costs **~$48–65/day** on community cloud. That is about **half** of Claude Haiku 5.5 at ~$120–135/day for 20 agents.
- **Secure cloud** costs $69–105/day, still below Haiku.
- **If it needs two GPUs,** the cost lands at about Haiku's level ($96–130/day community).
- **Usage-independent.** Self-hosted cost doesn't change with reasoning tokens or call rate. It does charge for idle hours unless the pod is stopped between runs.
- **Availability.** Community H100 stock was low or empty today.

## Steering readiness

- **[EasySteer](https://github.com/ZJU-REAL/EasySteer)** (ZJU-REAL, Apache-2.0, 314 stars, last push 2026-11-16) is maintained.
  - **Engine.** It is a vLLM fork (`vllm.steer_vectors`) with continuous batching, CUDA graphs and prefix-cache-compatible steering.
  - **Per-request steering.** Its [OpenAI-compatible server](https://zju-real.github.io/EasySteer/latest/user-guide/openai-server/) supports per-request and server-level steering vectors.
  - Paper: [arXiv 2509.25175](https://arxiv.org/abs/2509.25175), EMNLP 2026 demos.
- **Caveats:**
  - **vLLM version.** It tracks **vLLM v0.29.0** (a Python overlay on the official wheel, Docker image `xuhaolei/easysteer:v0.29.0`), four releases behind v0.33. Qwen3.8 needs vLLM ≥ 0.17, so the base supports it.
  - **Untested on Qwen3.8.** Its model integration is done by module discovery. Whether it hooks Qwen3.8's hybrid DeltaNet layers needs testing. Qwen3-32B (plain transformer) is the safe case.
- **Upstream vLLM** has no built-in per-request steering. A GitHub issue search for "steering vector" in vllm-project/vllm found no merged feature.
- Persona vectors would therefore mean serving from the EasySteer image, not stock vLLM, and checking its throughput against these numbers.

## Reproduction

The laptop only sends HTTP; everything heavy runs on the pod. Secrets stay in files: the RunPod key comes from `~/.config/persona-neurons/keys.env` and the vLLM key from `vllm.key`.

```bash
W=~/selfhost-bench; mkdir -p $W && cd $W        # put rp.py (Appendix B) and bench.mts (Appendix A) here
umask 077; python3 -c 'import secrets;print(secrets.token_urlsafe(24))' > vllm.key
rp() { ( set -a; . ~/.config/persona-neurons/keys.env; set +a; python3 $W/rp.py "$@" ); }
rp balance                                       # must be positive

COMMON="--served-model-name m --api-key $(cat vllm.key) --host 0.0.0.0 --port 8000 --max-model-len 16384 \
 --gpu-memory-utilization 0.92 --enable-prefix-caching --enable-prompt-tokens-details --reasoning-parser qwen3 \
 --reasoning-config.reasoning_start_str <think> --reasoning-config.reasoning_end_str </think>"
A="--model Qwen/Qwen3.8-27B-FP8 --language-model-only $COMMON"
B="--model Qwen/Qwen3-32B-FP8 $COMMON"

# 1. Hard watchdog first: terminate everything 120 min from now no matter what.
( sleep 7200; rp terminate-all ) > watchdog.log 2>&1 &

# 2. Create one pod per model (try community H100 SXM, then PCIe, then secure). Prints the pod id.
rp create selfhost-qwen38 "NVIDIA H100 80GB HBM3" COMMUNITY "$A"
rp create selfhost-qwen3  "NVIDIA H100 80GB HBM3" COMMUNITY "$B"

# 3. Wait for /health (image pull + ~30 GB download + load: ~10-15 min). Terminate if not up in 25 min.
POD=<podId>; until curl -sf -A "Mozilla/5.0" https://$POD-8000.proxy.runpod.net/health; do sleep 20; done

# 4. Runs (from agents/). Disjoint --offset per run.
cd /Users/mvonebers/ohol-stream/agents
L="logs-dev/dev1-r1-mwjtcz8f-2026-11-16T22-06-56-607Z/llm.jsonl logs/showcase1-r1-mvvlsrb7-2026-10-30T23-28-47-683Z/llm.jsonl"
b() { ( set -a; . ~/.config/persona-neurons/keys.env; set +a
        npx tsx $W/bench.mts --url https://$POD-8000.proxy.runpod.net --key $(cat $W/vllm.key) --model m --pod $POD "$@" $L ); }
b --n 10 --concurrency 2 --mode off --offset 2700 --out $W/$POD-warm.json          # warm-up, discard
b --n 80  --concurrency 8  --mode off                --offset 0    --out $W/$POD-off-c8.json
b --n 120 --concurrency 20 --mode off                --offset 100  --out $W/$POD-off-c20.json
b --n 80  --concurrency 8  --mode think --budget 300 --offset 300  --out $W/$POD-think-c8.json
b --n 120 --concurrency 20 --mode think --budget 300 --offset 400  --out $W/$POD-think-c20.json
b --n 60  --concurrency 8  --mode off --salt 1       --offset 600  --out $W/$POD-nocache-c8.json
b --n 60  --concurrency 8  --mode off                --offset 700  --out $W/$POD-cache-c8.json

# 5. Always: terminate and verify.
rp terminate-all          # terminates every pod in pods.txt and every pod on the account; prints "remaining: []"
rp list                   # must be []
```

For the 3.8 model, run the same `b` commands against each pod with a different `--offset` base, e.g. +1000. The runs cost the same either way.

## Appendix A: benchmark driver

Save as `bench.mts`, outside the repo. It imports the agents' own prompt builder and reply checker by absolute path.

```ts
// vLLM benchmark driver for the self-host study. Same prompts as
// agents/src/tools/bench-endpoint.ts (system prompt + logged observations), but
// sends vLLM-native thinking controls, checks each reply with the agent's own
// parser (parseReply + checkAction), samples GPU util from the RunPod API and
// diffs vLLM /metrics around the run.
//
//   npx tsx bench.ts --url https://<pod>-8000.proxy.runpod.net --key K --model m \
//     --n 120 --concurrency 20 --mode off|think [--budget 300] [--max-tokens 800] \
//     [--salt 0|1] [--offset 0] [--pod <podId>] --out result.json <llm.jsonl>...
import { writeFileSync } from "node:fs";
import { promptsFromLogs } from "/Users/mvonebers/ohol-stream/agents/src/tools/bench-endpoint.ts";
import { parseReply, checkAction } from "/Users/mvonebers/ohol-stream/agents/src/agent/reply.ts";
import { percentile } from "/Users/mvonebers/ohol-stream/agents/src/calibration.ts";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) bench/1.0";
const argv = process.argv.slice(2);
const opt: Record<string, string> = {};
const files: string[] = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith("--")) opt[argv[i].slice(2)] = argv[++i];
  else files.push(argv[i]);
}
const base = opt.url.replace(/\/+$/, "");
const n = Number(opt.n ?? 60), conc = Number(opt.concurrency ?? 8), offset = Number(opt.offset ?? 0);
const think = opt.mode === "think";
const maxTokens = Number(opt["max-tokens"] ?? (think ? 800 : 2000));
const budget = opt.budget ? Number(opt.budget) : null;
const salt = opt.salt === "1";
const json = opt.json !== "0";

// deterministic shuffle so runs take disjoint slices (no cross-run full-prompt cache hits)
function rng(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); }
const all = promptsFromLogs(files);
const r = rng(42);
for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
const prompts = Array.from({ length: n }, (_, i) => all[(offset + i) % all.length]);

async function metrics(): Promise<Record<string, number>> {
  try {
    const t = await (await fetch(`${base}/metrics`, { headers: { "user-agent": UA } })).text();
    const out: Record<string, number> = {};
    for (const line of t.split("\n")) {
      const m = line.match(/^(vllm:(?:prefix_cache_\w+|num_preemptions\w*|prompt_tokens_total|generation_tokens_total|spec_decode_\w+))(?:\{[^}]*\})?\s+([0-9.eE+-]+)$/);
      if (m) out[m[1]] = (out[m[1]] ?? 0) + Number(m[2]);
    }
    return out;
  } catch { return {}; }
}

const gpu: number[] = [], gmem: number[] = [];
let sampling = true;
async function sampleGpu() {
  const key = process.env.RUNPOD_API_KEY;
  if (!opt.pod || !key) return;
  while (sampling) {
    try {
      const res = await fetch("https://api.runpod.io/graphql", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "user-agent": UA },
        body: JSON.stringify({ query: `{ pod(input:{podId:"${opt.pod}"}) { runtime { gpus { gpuUtilPercent memoryUtilPercent } } } }` }),
      });
      const g = (await res.json())?.data?.pod?.runtime?.gpus?.[0];
      if (g) { gpu.push(g.gpuUtilPercent); gmem.push(g.memoryUtilPercent); }
    } catch {}
    await new Promise((s) => setTimeout(s, 2000));
  }
}

interface Call { ok: boolean; status: number; latencyMs: number; ttftMs: number | null; ttfcMs: number | null; promptTokens: number; completionTokens: number; cachedTokens: number; reasoningChars: number; finish: string | null; parseOk: boolean; actionOk: boolean; why?: string; content?: string }

async function one(messages: any[]): Promise<Call> {
  const t0 = Date.now();
  const body: any = {
    model: opt.model, messages, max_tokens: maxTokens, temperature: 0.8, stream: true, stream_options: { include_usage: true },
    chat_template_kwargs: { enable_thinking: think },
    ...(json ? { response_format: { type: "json_object" } } : {}),
    ...(think && budget ? { thinking_token_budget: budget } : {}),
    ...(salt ? { cache_salt: Math.random().toString(36).slice(2) } : {}),
  };
  const fail = (status: number, why: string): Call => ({ ok: false, status, latencyMs: Date.now() - t0, ttftMs: null, ttfcMs: null, promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningChars: 0, finish: null, parseOk: false, actionOk: false, why });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 180_000);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, { method: "POST", signal: ctl.signal, headers: { "content-type": "application/json", authorization: `Bearer ${opt.key}`, "user-agent": UA }, body: JSON.stringify(body) });
    if (!res.ok) return fail(res.status, (await res.text()).slice(0, 300));
    let content = "", reasoning = "", buf = "", ttft: number | null = null, ttfc: number | null = null, finish: string | null = null, usage: any = {};
    const dec = new TextDecoder();
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const d = line.slice(5).trim();
        if (!d || d === "[DONE]") continue;
        let c: any; try { c = JSON.parse(d); } catch { continue; }
        if (c.usage) usage = c.usage;
        const ch = c.choices?.[0]; if (!ch) continue;
        const rs = ch.delta?.reasoning ?? ch.delta?.reasoning_content;
        if (typeof rs === "string" && rs) { reasoning += rs; ttft ??= Date.now() - t0; }
        if (typeof ch.delta?.content === "string" && ch.delta.content) { content += ch.delta.content; ttft ??= Date.now() - t0; ttfc ??= Date.now() - t0; }
        if (ch.finish_reason) finish = ch.finish_reason;
      }
    }
    const p = parseReply(content);
    let actionOk = false, why: string | undefined;
    if (p.ok) { const a = checkAction(p.value, true); actionOk = "action" in a; if (!actionOk) why = (a as any).error; } else why = p.reason;
    return { ok: true, status: 200, latencyMs: Date.now() - t0, ttftMs: ttft, ttfcMs: ttfc, promptTokens: usage.prompt_tokens ?? 0, completionTokens: usage.completion_tokens ?? 0, cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0, reasoningChars: reasoning.length, finish, parseOk: p.ok, actionOk, why: why?.slice(0, 160), content: actionOk ? undefined : content.slice(0, 300) };
  } catch (e: any) {
    return fail(0, e?.name === "AbortError" ? "timeout" : String(e?.message ?? e));
  } finally { clearTimeout(timer); }
}

const m0 = await metrics();
const gp = sampleGpu();
const calls: Call[] = [];
let next = 0;
const t0 = Date.now();
await Promise.all(Array.from({ length: Math.min(conc, n) }, async () => { while (next < n) { const i = next++; calls.push(await one(prompts[i])); } }));
const wall = Date.now() - t0;
sampling = false; await gp;
const m1 = await metrics();
const ok = calls.filter((c) => c.ok);
const pct = (xs: number[]) => ({ p50: percentile(xs, 50), p90: percentile(xs, 90), p99: percentile(xs, 99) });
const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const dm: Record<string, number> = {};
for (const k of Object.keys(m1)) dm[k] = Math.round((m1[k] - (m0[k] ?? 0)) * 100) / 100;
const report = {
  label: opt.label ?? null, model: opt.model, mode: think ? `think(budget ${budget ?? "-"}, max ${maxTokens})` : `off(max ${maxTokens})`, n, concurrency: conc, salt, json,
  ok: ok.length, errors: calls.filter((c) => !c.ok).map((c) => `${c.status}:${c.why?.slice(0, 80)}`).slice(0, 5), errorCount: calls.length - ok.length,
  wallS: wall / 1000, reqPerS: Math.round((ok.length / (wall / 1000)) * 100) / 100,
  outTokPerS: Math.round(ok.reduce((a, c) => a + c.completionTokens, 0) / (wall / 1000)),
  latencyMs: pct(ok.map((c) => c.latencyMs)), ttftMs: pct(ok.map((c) => c.ttftMs!).filter((x) => x != null)), ttfcMs: pct(ok.map((c) => c.ttfcMs!).filter((x) => x != null)),
  promptTokMean: mean(ok.map((c) => c.promptTokens)), completionTokMean: mean(ok.map((c) => c.completionTokens)), reasoningCharsMean: mean(ok.map((c) => c.reasoningChars)),
  perStreamTokPerS: mean(ok.filter((c) => c.ttftMs != null && c.latencyMs > c.ttftMs!).map((c) => c.completionTokens / ((c.latencyMs - c.ttftMs!) / 1000))),
  cachedFrac: Math.round((ok.reduce((a, c) => a + c.cachedTokens, 0) / Math.max(1, ok.reduce((a, c) => a + c.promptTokens, 0))) * 1000) / 1000,
  finishLength: ok.filter((c) => c.finish === "length").length,
  jsonParseRate: Math.round((ok.filter((c) => c.parseOk).length / Math.max(1, ok.length)) * 1000) / 1000,
  validActionRate: Math.round((ok.filter((c) => c.actionOk).length / Math.max(1, ok.length)) * 1000) / 1000,
  invalidExamples: ok.filter((c) => !c.actionOk).slice(0, 3).map((c) => ({ why: c.why, finish: c.finish, content: c.content })),
  gpuUtil: { mean: mean(gpu), max: gpu.length ? Math.max(...gpu) : null, samples: gpu.length }, gpuMemPct: gmem.length ? Math.max(...gmem) : null,
  vllmMetricsDelta: dm,
};
console.log(JSON.stringify(report, null, 1));
if (opt.out) writeFileSync(opt.out, JSON.stringify({ report, calls }, null, 1));
```

## Appendix B: RunPod helper

Save as `rp.py`. It reads `RUNPOD_API_KEY` from the environment, never prints it, and logs created pod IDs to `pods.txt`.

```python
"""Minimal RunPod GraphQL helper. RUNPOD_API_KEY from env (never printed).
  rp.py balance | list | status <id> | terminate <id> | terminate-all
  rp.py create <name> <gpuTypeId> <COMMUNITY|SECURE> <dockerArgs>
Every created pod id is appended to pods.txt next to this file."""
import json, os, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
KEY = os.environ["RUNPOD_API_KEY"]


def gql(query, variables=None):
    req = urllib.request.Request("https://api.runpod.io/graphql", method="POST",
                                 data=json.dumps({"query": query, "variables": variables or {}}).encode(),
                                 headers={"content-type": "application/json", "authorization": f"Bearer {KEY}", "user-agent": "curl/8.4.0"})
    try:
        return json.load(urllib.request.urlopen(req, timeout=60))
    except urllib.error.HTTPError as e:
        return {"errors": [{"message": f"HTTP {e.code}: {e.read()[:300]!r}"}]}


cmd = sys.argv[1]
if cmd == "balance":
    print(json.dumps(gql("{ myself { clientBalance currentSpendPerHr } }")))
elif cmd == "list":
    print(json.dumps(gql("{ myself { pods { id name desiredStatus costPerHr lastStatusChange runtime { uptimeInSeconds } } } }")["data"]["myself"]["pods"], indent=1))
elif cmd == "status":
    print(json.dumps(gql('query($id:String!){ pod(input:{podId:$id}) { id name desiredStatus costPerHr lastStatusChange machine { gpuDisplayName location } runtime { uptimeInSeconds gpus { gpuUtilPercent memoryUtilPercent } container { cpuPercent memoryPercent } } } }', {"id": sys.argv[2]})))
elif cmd == "create":
    name, gpu, cloud, args = sys.argv[2:6]
    inp = {"cloudType": cloud, "gpuCount": 1, "gpuTypeId": gpu, "name": name, "imageName": "vllm/vllm-openai:v0.33.0",
           "containerDiskInGb": int(os.environ.get("DISK", "120")), "volumeInGb": 0, "ports": "8000/http", "dockerArgs": args,
           "minVcpuCount": int(os.environ.get("MINCPU", "2")), "minMemoryInGb": int(os.environ.get("MINMEM", "15")), "startSsh": False, "startJupyter": False,
           "env": [{"key": "VLLM_LOGGING_LEVEL", "value": "INFO"}]}
    r = gql("mutation($input: PodFindAndDeployOnDemandInput!){ podFindAndDeployOnDemand(input:$input){ id costPerHr machine { gpuDisplayName location } } }", {"input": inp})
    p = (r.get("data") or {}).get("podFindAndDeployOnDemand")
    if p and p.get("id"):
        with open(os.path.join(HERE, "pods.txt"), "a") as f:
            f.write(p["id"] + "\n")
    print(json.dumps(r))
elif cmd == "terminate":
    print(json.dumps(gql('mutation($id:String!){ podTerminate(input:{podId:$id}) }', {"id": sys.argv[2]})))
elif cmd == "terminate-all":
    ids = set()
    if os.path.exists(os.path.join(HERE, "pods.txt")):
        ids |= {l.strip() for l in open(os.path.join(HERE, "pods.txt")) if l.strip()}
    ids |= {p["id"] for p in gql("{ myself { pods { id } } }")["data"]["myself"]["pods"]}
    for i in sorted(ids):
        print(i, json.dumps(gql('mutation($id:String!){ podTerminate(input:{podId:$id}) }', {"id": i})))
    print("remaining:", json.dumps(gql("{ myself { pods { id desiredStatus } } }")["data"]["myself"]["pods"]))
```
