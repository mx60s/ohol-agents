// A whole fake serving pod for a local world in the mixed arm, no GPU: the fake LLM (fake-llm.ts) and the
// fake mixer (fake-mixer.ts) in one process, and a log of which model each call used.
//
//   npm run fake-pod                          # LLM on :8791, mixer on :8792
//   (game server: ./server/reset-local.sh)
//   cd agents && STUDY_ARM=mixed LLM_BASE_URL=http://127.0.0.1:8791 MIXER_URL=http://127.0.0.1:8792 LLM_API_KEY=x \
//     LLM_REASONING_STYLE=vllm LLM_MODEL=base npm run dev
//
// Every 30 s it prints the registered adapters and how many calls each model name got; a call with a model
// name the mixer never returned (other than "base" for an all-zero genome) is flagged at once.
// Options: --llm-port, --mixer-port, --latency-ms (LLM), --mixer-latency-ms, --mixer-fail <status> (every POST).

import { startFakeLlm } from "./fake-llm.ts";
import { startFakeMixer } from "./fake-mixer.ts";

const a = process.argv.slice(2);
const opt = (k: string, d: number) => {
  const i = a.indexOf(`--${k}`);
  return i >= 0 ? Number(a[i + 1]) : d;
};
const mixer = await startFakeMixer({ port: opt("mixer-port", 8792), latencyMs: opt("mixer-latency-ms", 300), failStatus: a.includes("--mixer-fail") ? opt("mixer-fail", 503) : undefined });
const perModel = new Map<string, number>();
const llm = startFakeLlm({
  port: opt("llm-port", 8791), latencyMs: opt("latency-ms", 800), ttftMs: 200, jsonErrorRate: 0.02, mixed: true,
  onCall: (_n, body) => {
    if (typeof body?.model !== "string") return; // not a chat call (the /v1/models probe)
    const m = body.model;
    perModel.set(m, (perModel.get(m) ?? 0) + 1);
    const known = m === "base" || [...mixer.registry.values()].some((e) => e.model === m);
    if (!known) console.error(`!! call with model ${m}, which the mixer has not registered`);
  },
});
const port = await llm.ready;
console.log(`fake pod: LLM http://127.0.0.1:${port}, mixer ${mixer.url} (POST ${mixer.url}/fault?status=503&count=5 to fail registrations)`);
setInterval(() => {
  console.log(`[fake pod] ${mixer.registry.size} adapters registered; calls by model: ${JSON.stringify(Object.fromEntries(perModel))}`);
}, 30_000).unref();
await new Promise(() => {});
