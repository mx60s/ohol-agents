// A free local stand-in for an OpenAI-compatible provider, for end-to-end
// tests of the agents service, the calibration harness and bench-endpoint
// without paid calls.
//
//   npx tsx src/tools/fake-llm.ts [--port 8791] [--latency-ms 800] [--json-error-rate 0.05] [--fail 402] [--vllm]
//   LLM_BASE_URL=http://127.0.0.1:8791 LLM_API_KEY=x npm run dev
//
// Replies with a random simple action (forage / wait / jump) in the agents'
// JSON format, plus usage with cached and reasoning tokens, a reasoning text
// and a `provider`, cost 0. --fail <status> answers every call with that HTTP
// status (e.g. 402 to test the outage pause); POST /fail?status=200 changes
// it at runtime. With "stream": true in the request it answers as SSE like
// OpenRouter: a reasoning delta at once, content after the latency, then a
// usage chunk and [DONE].
//
// --vllm: answer like the study's self-hosted vLLM pod as the launch's mode probe (mode-probe.ts) checks it, so a
// study world can start on it (deploy/study/fly-smoke.env, a host smoke test): no reasoning when the request sends
// chat_template_kwargs.enable_thinking false (ordinary turns), reasoning plus a thinking reply when thinking is on,
// plain text without response_format (life summaries, year lines), no `provider`. The pilot requires a goal on return.
//
// A request that carries `tools` is a trace-format decision (TRACE_FORMAT=1; agent/trace.ts): the reply is a short
// thought and one <tool_call> block naming one of the request's tools (eat, wait, look or say; with --mixed also go),
// as content with tool_choice "none" and as message.tool_calls with "auto". Its thinking call (tools with
// response_format json_object) gets the JSON reply with a goal.

import http from "node:http";
import { THINK_QUESTION } from "../agent/prompt.ts";
import { NUDGED_REPLY_FORMAT } from "../agent/thinknudge.ts";

export const FAKE_PROVIDER = "FakeHost";

type FakeReply = { thought: string; say?: string; action?: Record<string, unknown>; goal?: string; call?: { name: string; arguments: Record<string, unknown> } };

export interface FakeLlmOptions {
  port?: number;
  /** the context length GET /v1/models reports (default 16384) */
  maxModelLen?: number;
  latencyMs?: number;
  /** extra ms before the first streamed token (the rest of latencyMs comes after it) */
  ttftMs?: number;
  jsonErrorRate?: number;
  failStatus?: number;
  random?: () => number;
  /**
   * --mixed (end-to-end tests): instead of forage/wait/jump, a third of replies say a
   * unique "HI C<n>" (n = call number), a third walk 6-10 tiles from "At (x, y)" in the
   * observation, the rest forage
   */
  mixed?: boolean;
  /** --vllm: thinking only when enable_thinking isn't false, plain text without response_format (see the header) */
  vllm?: boolean;
  /** called with each request body and the reply sent (test drivers) */
  onCall?: (n: number, body: any, reply: FakeReply) => void;
}

export function startFakeLlm(o: FakeLlmOptions = {}) {
  const rnd = o.random ?? Math.random;
  let fail = o.failStatus ?? 200;
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const bodies: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      // vLLM's model list: the served id and the context length (the launch's mode-probe checks it against LLM_MAX_MODEL_LEN)
      if (req.method === "GET" && url.pathname.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "m", object: "model", max_model_len: o.maxModelLen ?? 16384 }] }));
      if (url.pathname === "/fail") {
        fail = Number(url.searchParams.get("status") ?? 200);
        return res.end(JSON.stringify({ fail }));
      }
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      res.on("close", () => inFlight--);
      let body: any = {};
      try {
        body = JSON.parse(raw);
      } catch {
        // ignore
      }
      bodies.push(body);
      const ttft = o.ttftMs ?? 0;
      const rest = Math.max(0, (o.latencyMs ?? 0) - ttft);
      setTimeout(() => {
        if (fail !== 200) {
          res.statusCode = fail;
          return res.end(JSON.stringify({ error: { message: `fake provider failing with ${fail}`, code: fail } }));
        }
        const promptChars = JSON.stringify(body.messages ?? "").length;
        const r = rnd();
        let action: Record<string, unknown> = r < 0.5 ? { type: "forage" } : r < 0.7 ? { type: "wait", seconds: 3 } : r < 0.85 ? { type: "jump" } : { type: "wait", seconds: 1 };
        let say: string | undefined = rnd() < 0.15 ? "HELLO" : undefined;
        if (o.mixed) {
          const at = String(body.messages?.at(-1)?.content ?? "").match(/At \((-?\d+), (-?\d+)\)/);
          const d = () => (rnd() < 0.5 ? -1 : 1) * (6 + Math.floor(rnd() * 5));
          say = r < 0.34 ? `HI C${calls}` : undefined;
          action = r >= 0.34 && r < 0.67 && at ? { type: "go", x: Number(at[1]) + d(), y: Number(at[2]) + d() } : r < 0.34 ? { type: "jump" } : { type: "forage" };
        }
        const thinking = !o.vllm || body.chat_template_kwargs?.enable_thinking !== false;
        const plainText = o.vllm && !body.response_format;
        // Match the ending of the actual call. Ordinary decisions can also have reasoning enabled.
        const ending = String(body.messages?.at(-1)?.content ?? "").split("\n\n").at(-1)!;
        const reply: FakeReply = { thought: "fake model: keep eating" };
        if (ending.startsWith("Choose one action for this turn") || ending.endsWith(NUDGED_REPLY_FORMAT)) {
          reply.action = say ? { type: "say", text: say } : action.type === "wait" ? { type: "wait", turns: action.seconds } : action;
        } else if (ending.startsWith(THINK_QUESTION)) {
          reply.goal = "fake model: find food";
        } else {
          reply.say = say;
          reply.action = action;
          if (o.vllm && thinking) reply.goal = "fake model: find food";
        }
        // a trace-format decision: one of the request's tools, called as the constrained model would write it
        const traceTools: string[] | null = Array.isArray(body.tools) && body.response_format?.type !== "json_object" ? body.tools.map((t: any) => String(t?.function?.name)) : null;
        let toolCalls: unknown[] | undefined;
        let traceText: string | null = null;
        if (traceTools) {
          const last = String(body.messages?.at(-1)?.content ?? "");
          const at = last.match(/You (?:are at|walked \d+ tiles? to) \((-?\d+), (-?\d+)\)/);
          const d = () => (rnd() < 0.5 ? -1 : 1) * (6 + Math.floor(rnd() * 5));
          let c: { name: string; arguments: Record<string, unknown> } = r < 0.5 ? { name: "eat", arguments: {} } : r < 0.7 ? { name: "wait", arguments: { turns: 1 } } : r < 0.85 ? { name: "look", arguments: {} } : { name: "say", arguments: { text: "HELLO" } };
          if (o.mixed) c = r < 0.34 ? { name: "say", arguments: { text: `HI C${calls}` } } : r < 0.67 && at ? { name: "go", arguments: { x: Number(at[1]) + d(), y: Number(at[2]) + d() } } : { name: "eat", arguments: {} };
          if (!traceTools.includes(c.name)) c = { name: traceTools.includes("wait") ? "wait" : traceTools[0], arguments: traceTools.includes("wait") ? { turns: 1 } : {} };
          reply.call = c;
          delete reply.action;
          delete reply.say;
          delete reply.goal;
          const block = `<tool_call>\n{"name": "${c.name}", "arguments": ${JSON.stringify(c.arguments)}}\n</tool_call>`;
          if (body.tool_choice === "auto" || body.tool_choice === "required") {
            toolCalls = [{ id: `call-${calls}`, type: "function", function: { name: c.name, arguments: JSON.stringify(body.tool_choice === "required" ? { thought: reply.thought, ...c.arguments } : c.arguments) } }];
            traceText = body.tool_choice === "required" ? "" : `${reply.thought}\n`;
          } else traceText = `${reply.thought}\n${block}`;
        }
        o.onCall?.(calls, body, reply);
        const content = traceText != null ? (rnd() < (o.jsonErrorRate ?? 0) ? "I would like to eat now." : traceText) : plainText ? "Age 20-21: (fake model) I picked berries and stayed near my family."
          : rnd() < (o.jsonErrorRate ?? 0) ? "I would like to forage now." : JSON.stringify(reply);
        const reasoning = thinking ? "Fake reasoning: food is low, so forage." : undefined;
        const usage = {
          prompt_tokens: Math.round(promptChars / 4), completion_tokens: 60, cost: 0,
          prompt_tokens_details: { cached_tokens: Math.round(promptChars / 8), cache_write_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: thinking ? 40 : 0 },
        };
        const model = body.model ?? "fake";
        const provider = o.vllm ? {} : { provider: FAKE_PROVIDER };
        if (!body.stream) {
          setTimeout(() => {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ model, ...provider, choices: [{ message: { role: "assistant", content, ...(reasoning ? { reasoning } : {}), ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? "tool_calls" : "stop" }], usage }));
          }, rest);
          return;
        }
        res.setHeader("content-type", "text/event-stream");
        res.write(": OPENROUTER PROCESSING\n\n");
        const send = (c: object) => res.write(`data: ${JSON.stringify({ model, ...provider, ...c })}\n\n`);
        send({ choices: [{ delta: { role: "assistant", ...(reasoning ? { reasoning } : {}) } }] });
        setTimeout(() => {
          const half = Math.ceil(content.length / 2);
          send({ choices: [{ delta: { content: content.slice(0, half) } }] });
          send({ choices: [{ delta: { content: content.slice(half) }, finish_reason: "stop" }] });
          send({ choices: [], usage });
          res.end("data: [DONE]\n\n");
        }, rest);
      }, ttft);
    });
  });
  server.listen(o.port ?? 0, "127.0.0.1");
  return {
    server,
    bodies,
    ready: new Promise<number>((r) => server.once("listening", () => r((server.address() as { port: number }).port))),
    calls: () => calls,
    maxInFlight: () => maxInFlight,
    setFail: (s: number) => (fail = s),
    close: () => (server.closeAllConnections(), server.close()),
  };
}

if (process.argv[1]?.endsWith("fake-llm.ts")) {
  const a = process.argv.slice(2);
  const opt = (k: string, d: number) => {
    const i = a.indexOf(`--${k}`);
    return i >= 0 ? Number(a[i + 1]) : d;
  };
  const f = startFakeLlm({
    port: opt("port", 8791), latencyMs: opt("latency-ms", 800), ttftMs: opt("ttft-ms", 200),
    jsonErrorRate: opt("json-error-rate", 0.05), failStatus: opt("fail", 200), mixed: a.includes("--mixed"), vllm: a.includes("--vllm"),
  });
  f.ready.then((port) => console.log(`fake LLM provider on http://127.0.0.1:${port} (OpenAI-compatible /chat/completions)`));
}
