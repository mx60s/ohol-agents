// A test rig for the trace format (TRACE_FORMAT=1): one or more Agents on in-process FakeGames under the turn clock,
// with a scripted model. Used by trace.test.ts and tools/trace-demo.ts.
import { GameData } from "../game/gameData.ts";
import { FakeGame, type FakePlayer } from "../game/fakeGame.ts";
import { FakeClockPort } from "../game/fakeClock.ts";
import { Body } from "../game/body.ts";
import { Agent } from "./agent.ts";
import { TurnCoordinator } from "../turnclock.ts";
import { ThinkGate } from "./thinkturn.ts";
import { emptyTrace, requestChars, type ToolDef } from "./trace.ts";
import { shortRef } from "./traceview.ts";
import { LlmAbortedError, LlmHttpError, type ChatMessage, type ChatOptions, type Llm } from "./llm.ts";
import type { Config } from "../config.ts";
import type { EventLog } from "../events.ts";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** a reply of the scripted model: a thought and one tool call, as the constrained model writes it */
export function call(name: string, args: Record<string, unknown> = {}, thought = ""): string {
  return `${thought ? `${thought}\n` : ""}<tool_call>\n{"name": "${name}", "arguments": ${JSON.stringify(args)}}\n</tool_call>`;
}

export const traceCfg = {
  runId: "t", recipeHints: true, craftMacro: false, llmModel: "fake", llmReasoningCap: false, llmDecisionMaxTokens: 800, llmReasoningMaxTokens: 300,
  decisionIntervalMs: 8000, babyDecisionIntervalMs: 8000, babyIdleMaxMs: 60000, decisionCycleMs: 8000, memoryMode: "per-life", actionListMax: 1, actionList: false,
  turnClock: true, turnGameS: 2.4, timeScale: 1, babyIdleTurns: 10,
  thinkTurn: true, thinkTurns: 6, thinkTokens: 1400, thinkAnswerTokens: 500, thinkCooldownTurns: 0, thinkMaxConcurrent: 0,
  thinkDeadlineMs: 5000, thinkModel: "route", thinkRememberMax: 0, llmThinkCutIdleMs: 60000,
  exclusiveActions: true, personNames: true, resultHints: true, obsTrims: true, obsCompact: true, rememberDedup: true, memoryMaxEntries: 100,
  llmOrdinaryThinking: "off", llmReasoningStyle: "vllm", llmReplyMaxTokens: 400, waitWake: "urgent",
  traceFormat: true, traceTurnsMax: 75, traceTurnsKeep: 50, traceOthersActions: false, traceToolChoice: "none", traceToolResponse: true, traceThought: "text",
};

export type Step = string | { delayMs?: number; text: string; hang?: boolean; toolCalls?: unknown[]; finishReason?: string; fail?: Error };

export interface TraceRig {
  coord: TurnCoordinator;
  agent: Agent;
  A: Record<string, any>;
  game: FakeGame;
  /** decision calls: the messages sent and the options */
  calls: { turn: number; messages: ChatMessage[]; opts: ChatOptions }[];
  thinkCalls: { turn: number; messages: ChatMessage[]; opts: ChatOptions }[];
  lines: Record<string, any>[];
  events: { kind: string; text: string; data?: any }[];
  decisions: Step[];
  thinks: Step[];
  /** requests the simulated server refused as too long (RigOptions.server), and the largest prompt it accepted */
  refused: number;
  largest: number;
  /** run until `cond` (or the timeout), then stop the clock */
  until(cond: () => boolean, ms?: number): Promise<void>;
  /** the last message of call i (the world message being answered) */
  world(i: number): string;
}

export interface RigOptions {
  gd: GameData;
  /** the agent's own player first (id 1), then anyone else */
  players: FakePlayer[];
  tiles?: [number, number, string][];
  food?: number;
  decisions: Step[];
  thinks?: Step[];
  over?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
  /**
   * a model server with a context limit: it counts `tokensPerChar` prompt tokens a character, reports them, and refuses
   * a request whose prompt and reply budget do not fit `limit`, as vLLM does (the refusals are counted in `refused`)
   */
  server?: { limit: number; tokensPerChar: number };
  /** called once the game is set up, before the clock starts */
  setup?: (g: FakeGame) => void;
}

export function traceRig(o: RigOptions): TraceRig {
  const gd = o.gd;
  const cfg = { ...traceCfg, ...(o.over ?? {}) } as unknown as Config;
  const port = new FakeClockPort(500, 8);
  const agents: Agent[] = [];
  const coord = new TurnCoordinator(port, () => agents, { turnGameS: 2.4, timeScale: 1, decideTimeoutMs: 3000, babyIdleTurns: 10, pollMs: 2, idleMs: 5 });
  const g = new FakeGame(gd, o.players[0].id, 5, () => coord.now());
  for (const p of o.players) g.addPlayer(p);
  for (const [x, y, name] of o.tiles ?? []) {
    const id = gd.idByName(name);
    if (!id) throw new Error(`no object called ${name}`);
    g.setTile(x, y, id);
  }
  g.food = o.food ?? 15;
  o.setup?.(g);
  g.start();
  const decisions = o.decisions, thinks = o.thinks ?? [];
  const R = { coord, game: g, calls: [], thinkCalls: [], lines: [], events: [], decisions, thinks, refused: 0, largest: 0 } as unknown as TraceRig;
  /** the simulated server's count of a request, or its refusal */
  const counted = (m: ChatMessage[], opts: ChatOptions): number => {
    if (!o.server) return 0;
    const tokens = Math.round(requestChars(m, ((opts.extra as { tools?: ToolDef[] } | undefined)?.tools ?? [])) * o.server.tokensPerChar);
    if (tokens + (opts.maxTokens ?? 400) > o.server.limit) {
      R.refused++;
      throw new LlmHttpError(400, tokens >= o.server.limit ? "max_tokens must be at least 1, got 0. (parameter=max_tokens, value=0)" : `This model's maximum context length is ${o.server.limit} tokens. However, your prompt contains at least ${tokens} input tokens`);
    }
    R.largest = Math.max(R.largest, tokens);
    return tokens;
  };
  const run = (s: Step, signal?: AbortSignal) => {
    const r = typeof s === "string" ? { text: s } : s;
    return new Promise<any>((resolve, reject) => {
      if (r.fail) return reject(r.fail);
      const done = () => resolve({ text: r.text, promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: r.finishReason ?? "stop", ...(r.toolCalls ? { toolCalls: r.toolCalls } : {}) });
      const t = r.hang ? null : setTimeout(done, r.delayMs ?? 0);
      signal?.addEventListener("abort", () => {
        if (t) clearTimeout(t);
        reject(new LlmAbortedError(0));
      });
    });
  };
  const llm = {
    overBudget: false, cutHealth: {}, isolatedCalls: 0,
    chat: async (m: ChatMessage[], opts: ChatOptions = {}) => {
      if (opts.accounting === "summary") return run("a year line");
      if (opts.isolated) {
        R.thinkCalls.push({ turn: coord.n, messages: m, opts });
        const tokens = counted(m, opts);
        return run(thinks.shift() ?? '{"thought":"...","goal":"keep going"}', opts.signal).then((r) => ({ ...r, promptTokens: tokens }));
      }
      R.calls.push({ turn: coord.n, messages: m, opts });
      const tokens = counted(m, opts);
      return run(decisions.shift() ?? call("wait", { turns: 1 })).then((r) => ({ ...r, promptTokens: tokens }));
    },
  } as unknown as Llm;
  const log = {
    emitEvent: (kind: string, e: any) => void R.events.push({ kind, text: e.text, data: e.data }),
    write: (_f: string, line: any) => void R.lines.push(line),
    dir: null,
  } as unknown as EventLog;
  const gate = new ThinkGate(0);
  const a = new Agent("a1", cfg, gd, llm, log, undefined, {
    turns: coord.link(), thinkGate: gate, thinkingNow: (pid: number) => agents.some((x) => x.thinkingNow && x.world?.selfId === pid),
    ...(o.hooks ?? {}),
  });
  const A = a as unknown as Record<string, any>;
  A.world = g.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(g.conn, g.world, gd, coord.link());
  A.body.resultHints = true;
  A.body.turnMs = 2400;
  A.body.who = (id: number, fallback?: string) => shortRef(A.viewCtx(g.world), id, fallback ?? "someone");
  A.status = "alive";
  A.thinkCooldown.reset(o.players[0].id);
  A.acq.reset(o.players[0].id);
  A.acqLive = true;
  A.acq.sync(g.world);
  A.trace = emptyTrace();
  A.traceNew = true;
  agents.push(a);
  R.agent = a;
  R.A = A;
  R.until = async (cond, ms = 8000) => {
    coord.start();
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await sleep(5);
    await coord.stop();
  };
  R.world = (i) => String(R.calls[i].messages.at(-1)!.content);
  return R;
}
