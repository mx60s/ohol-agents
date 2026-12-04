// The decision requests of mode `hard` as raw bytes, for the byte-identity test (thinkcut.test.ts).
// Run against another checkout to regenerate the golden from it:
//   npx tsx src/agent/hard-golden.ts <agents/src dir of that checkout> > src/agent/fixtures/hard-requests-0ee3dbd.json
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export const GOLDEN_MESSAGES = [
  { role: "system" as const, content: "You are a person in a world.\nReply with JSON only." },
  { role: "user" as const, content: "== YOU ==\nYou are 20.\n\nWhat do you do next? Reply with JSON only." },
];
export const goldenCfg = (base: string) => ({
  llmBaseUrl: base, llmApiKey: "k", llmModel: "base", llmModelName: "Qwen/Qwen3-32B-FP8", llmReasoningStyle: "vllm", llmReasoningCap: true,
  llmReasoningMaxTokens: 400, llmDecisionMaxTokens: 4000, llmMaxTokens: 4000, llmReasoningEffort: "", llmProviderOrder: [], llmProviderAllowFallbacks: true,
  llmPromptCache: true, llmStream: false, llmCaptureReasoning: true, maxCostUsd: 0, llmAttemptTimeoutMs: 120000, llmTimeoutRetries: 0, llmThinkCut: "hard",
});

/** raw request bodies of: a normal decision; a decision that ran out of tokens and its retry */
export async function goldenRequests(srcDir: string, fn: "cappedDecision" | "decisionCall"): Promise<string[]> {
  const { Llm } = await import(path.join(srcDir, "agent/llm.ts"));
  const agentMod = await import(path.join(srcDir, "agent/agent.ts"));
  const call = agentMod[fn];
  const bodies: string[] = [];
  let n = 0;
  const s = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      bodies.push(b);
      n++;
      const content = n === 2 ? "" : '{"action":{"type":"wait"}}';
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: n === 2 ? "length" : "stop" }], usage: { completion_tokens: n === 2 ? 4000 : 10 } }));
    });
  });
  s.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  try {
    const cfg = goldenCfg(base);
    const llm = new Llm(cfg);
    const state = () => ({ uncapped: new Set<string>(), strikes: new Map<string, number>() });
    const deadlined = { chat: (m: unknown, o: Record<string, unknown> = {}) => llm.chat(m, { ...o, deadline: Date.now() + 60_000 }) };
    await call(deadlined, GOLDEN_MESSAGES, cfg, state());
    await call(deadlined, GOLDEN_MESSAGES, cfg, state());
  } finally {
    s.close();
  }
  return bodies;
}

if (process.argv[1]?.endsWith("hard-golden.ts")) {
  const dir = path.resolve(process.argv[2] ?? path.dirname(path.dirname(new URL(import.meta.url).pathname)));
  process.stdout.write(JSON.stringify(await goldenRequests(dir, process.argv[3] === "decisionCall" ? "decisionCall" : "cappedDecision"), null, 1) + "\n");
}
