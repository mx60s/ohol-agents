// Before a launch (deploy/study/launch-checks.sh): do the model calls the agents make work as configured against every
// pod? Through the agents' own client code (Llm, decisionCall, the thinking turn's and the life summary's request
// options), with the world's effective settings (the env files, as study-config.ts computes them) and a short real
// game prompt (the agents' system prompt and an observation built by observe.ts from a small FakeGame world).
//
//   npx tsx src/tools/mode-probe.ts --env-files deploy/study/shared.env:deploy/study/control.env [--deadline-s 120]
//
// Per pod (LLM_BASE_URL and every LLM_PODS "llm"), on the model the agents use there (the control arm: CONTROL_ADAPTER,
// else LLM_MODEL; the mixed arm: the launch probe agent "launch-probe:<pod>" with the mixed probe's G1 genome, registered
// on the pod's mixer and released afterwards, also when a step fails):
// 1. an ordinary decision (decisionCall). LLM_ORDINARY_THINKING=off: the reply passes the configured action parser
//    and validator, no reasoning text came back, the finish reason is "stop", and it used at most half of
//    LLM_REPLY_MAX_TOKENS. "on": the reply parses as an action.
// 2. THINK_TURN=1: a thinking turn's request (thinkRequestOptions, the thinking suffix): reasoning text came back, its
//    tokens are at most THINK_TOKENS + 64 (or, when the server doesn't report them, all tokens at most THINK_TOKENS +
//    THINK_ANSWER_TOKENS), and the reply reads as a thinking reply (readThinkReply).
// 3. a life-summary call returns plain text. The annual writer must also finish with reasoning off.
// Exit 0 when all pass; else 1, with what was seen. Keys are read from the files named in the env files, never printed.

import { readFileSync } from "node:fs";
import { Llm, type ChatMessage, type LlmResult } from "../agent/llm.ts";
import { decisionCall, sideModel, sideModelOptions, summaryCallOptions, thinkRequestOptions, traceCallOptions } from "../agent/agent.ts";
import { callText, parseTraceReply, traceAction, traceTools, TRACE_SYSTEM, TRACE_SYSTEM_THOUGHT_ARG, type ToolDef } from "../agent/trace.ts";
import { identityText, lookText, statusLine } from "../agent/traceview.ts";
import { PeopleView } from "../agent/people.ts";
import { parseReply, checkActions, parseExclusiveReply, checkExclusiveAction } from "../agent/reply.ts";
import { decisionQuestion, systemPromptFor, thinkPromptOptions, thinkSuffix } from "../agent/prompt.ts";
import { readThinkReply } from "../agent/thinkturn.ts";
import { buildObservation } from "../agent/observe.ts";
import { trimObservation } from "../agent/trims.ts";
import { Body } from "../game/body.ts";
import { turnClock } from "../agent/turns.ts";
import { YEAR_LINE_SYSTEM, isJsonReply, yearLineInput } from "../agent/memory.ts";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { effective, parseEnvFile } from "./study-config.ts";
import { freeTextProblem, SAMPLE_YEAR } from "./adapter-probe.ts";
import type { Config } from "../config.ts";
import { G1, launchProbeId } from "./mixed-probe.ts";
import { ProbeTally } from "./probe-exit.ts";

/** reasoning tokens a thinking turn may use past THINK_TOKENS (the server's budget ends the thought within a few) */
export const THINK_MARGIN_TOKENS = 64;

/** the checks on one ordinary decision; [] = fine */
export function ordinaryProblems(r: LlmResult, c: Pick<Config, "llmOrdinaryThinking" | "llmReplyMaxTokens" | "craftMacro" | "actionListMax"> & Partial<Pick<Config, "actionList" | "exclusiveActions" | "thinkTurn" | "turnClock" | "testerGoals" | "personNames">>): string[] {
  const out: string[] = [];
  const p = c.exclusiveActions ? parseExclusiveReply(r.text) : parseReply(r.text);
  if (!p.ok) out.push(`the reply is not an action (${p.reason}): ${JSON.stringify(r.text.slice(0, 160))}`);
  else {
    const c2 = c.exclusiveActions
      ? checkExclusiveAction(p.value, c.craftMacro, !!thinkPromptOptions(c), !!c.testerGoals?.length, !!c.personNames)
      : checkActions(p.value, c.craftMacro, c.actionListMax ?? 4, true, c.actionList === false, !!c.personNames);
    if ("error" in c2) out.push(`the reply's action is not valid (${c2.error}): ${JSON.stringify(r.text.slice(0, 160))}`);
  }
  if (c.llmOrdinaryThinking === "off") {
    if ((r.reasoningText ?? "").trim() || (r.reasoningTokens ?? 0) > 0) out.push(`thinking is off but reasoning came back (${r.reasoningTokens ?? 0} tokens): ${JSON.stringify((r.reasoningText ?? "").slice(0, 120))}`);
    if (r.finishReason !== "stop") out.push(`finish reason ${r.finishReason}, not stop`);
    if (r.completionTokens > c.llmReplyMaxTokens / 2) out.push(`${r.completionTokens} completion tokens: more than half of LLM_REPLY_MAX_TOKENS ${c.llmReplyMaxTokens}`);
  }
  return out;
}

/** the checks on one thinking-turn reply; [] = fine */
export function thinkingProblems(r: LlmResult, c: Pick<Config, "thinkTokens" | "thinkAnswerTokens" | "thinkRememberMax"> & { exclusiveActions?: boolean }): string[] {
  const out: string[] = [];
  if (!(r.reasoningText ?? "").trim()) out.push("no reasoning text came back: the thinking turn did not think");
  const rt = r.reasoningTokens ?? 0;
  if (rt > 0 ? rt > c.thinkTokens + THINK_MARGIN_TOKENS : r.completionTokens > c.thinkTokens + c.thinkAnswerTokens)
    out.push(rt > 0 ? `${rt} reasoning tokens: more than THINK_TOKENS ${c.thinkTokens} + ${THINK_MARGIN_TOKENS}` : `${r.completionTokens} completion tokens: more than THINK_TOKENS + THINK_ANSWER_TOKENS (${c.thinkTokens + c.thinkAnswerTokens})`);
  const t = readThinkReply(r.text, c.thinkRememberMax, c.exclusiveActions);
  if (!t.ok) out.push(`the reply is not a thinking reply (${t.reason}): ${JSON.stringify(r.text.slice(0, 160))}`);
  return out;
}

/** the check on one life-summary reply; [] = fine */
export function summaryProblems(r: LlmResult, annualReasoningOff = false): string[] {
  if (annualReasoningOff) {
    const problem = freeTextProblem(r.text, r);
    return problem ? [problem] : [];
  }
  if (!r.text.trim()) return ["the life summary came back empty"];
  if (isJsonReply(r.text)) return [`the life summary begins with "{": ${JSON.stringify(r.text.slice(0, 120))}`];
  return [];
}

/** TRACE_FORMAT=1: the checks on one trace decision (a thought and one valid tool call, no reasoning); [] = fine */
export function traceProblems(r: LlmResult, c: Pick<Config, "llmReplyMaxTokens"> & Partial<Pick<Config, "traceThought">>, tools: ToolDef[]): string[] {
  const out: string[] = [];
  const p = parseTraceReply(r.text, r.toolCalls);
  if (!p.ok) out.push(`the reply is not a tool call (${p.reason}): ${JSON.stringify(r.text.slice(0, 160))}`);
  else {
    const a = traceAction(p.call, tools.map((t) => t.function.name));
    if ("error" in a) out.push(`the reply's call is not valid (${a.error}): ${JSON.stringify(r.text.slice(0, 160))}`);
    if (p.extra) out.push(`the reply holds ${p.extra + 1} calls, not one`);
    if (c.traceThought === "required" && !p.call.thought) out.push(`TRACE_THOUGHT=required but the reply has no thought before its call: ${JSON.stringify(r.text.slice(0, 160))}`);
  }
  if ((r.reasoningText ?? "").trim() || (r.reasoningTokens ?? 0) > 0) out.push(`thinking is off but reasoning came back (${r.reasoningTokens ?? 0} tokens): ${JSON.stringify((r.reasoningText ?? "").slice(0, 120))}`);
  if (r.finishReason !== "stop" && r.finishReason !== "tool_calls") out.push(`finish reason ${r.finishReason}, not stop`);
  if (r.completionTokens > c.llmReplyMaxTokens / 2) out.push(`${r.completionTokens} completion tokens: more than half of LLM_REPLY_MAX_TOKENS ${c.llmReplyMaxTokens}`);
  return out;
}

/**
 * TRACE_FORMAT=1: the agents' requests for a small real situation, as agent.ts sends them: the opening message alone,
 * and a second turn (the opening, a call, its result), so both the first request and one with history are tried.
 */
export function traceProbe(cfg: Config): { tools: ToolDef[]; system: string; first: ChatMessage[]; second: ChatMessage[]; opening: string } {
  const gd = new GameData();
  const g = new FakeGame(gd, 1, 0);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 21, held: 0, female: true });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 0.5, held: 0, female: false, motherId: 1 });
  for (const [x, y, name] of [[2, 1, "Wild Gooseberry Bush"], [-1, 3, "Big Hard Rock"], [0, 1, "Stone"]] as const) {
    const id = gd.idByName(name);
    if (id) g.setTile(x, y, id);
  }
  g.food = 9;
  g.start();
  const w = g.world;
  const c = { w, gd, pv: new PeopleView(w, gd, null, undefined, false, true), clock: turnClock(cfg) };
  const t = thinkPromptOptions(cfg);
  const thoughtArg = cfg.traceThought === "arg";
  const tools = traceTools({ age: 21, thinkTurns: t ? t.turns : null, thoughtArg });
  const system = thoughtArg ? TRACE_SYSTEM_THOUGHT_ARG : TRACE_SYSTEM;
  const opening = `${identityText(c)}\n${lookText(c)}\n\n${statusLine(c)}`;
  const result = "You picked up the Stone.\n\nHands: Stone. Food: 9 of 20. Heat: comfortable.";
  const first: ChatMessage[] = [{ role: "system", content: system }, { role: "user", content: opening }];
  const second: ChatMessage[] = [...first, { role: "assistant", content: callText({ thought: "The Stone is right there. I will pick it up.", name: "use", args: { target: "Stone" } }, thoughtArg) }, { role: "user", content: cfg.traceToolResponse === false ? result : `<tool_response>\n${result}\n</tool_response>` }];
  return { tools, system, first, second, opening };
}

/** the agents' prompt for a small real situation: their system prompt and an observation built by observe.ts */
export function probePrompt(cfg: Config): ChatMessage[] {
  const gd = new GameData();
  const g = new FakeGame(gd, 1, 0);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 21, held: 0, female: true });
  g.addPlayer({ id: 2, x: 1, y: 0, age: 0.5, held: 0, female: false, motherId: 1 });
  const bush = gd.idByName("Wild Gooseberry Bush");
  if (bush) g.setTile(2, 1, bush);
  const rock = gd.idByName("Big Hard Rock");
  if (rock) g.setTile(-1, 3, rock);
  g.food = 4;
  g.start();
  const w = g.world;
  const obs = buildObservation(w, gd, { obsTrims: cfg.obsTrims, personNames: cfg.personNames, foodSources: new Body(g.conn, w, gd).foodSources(), youCould: cfg.obsYouCould, recipeHints: cfg.recipeHints, history: [], pastLifeNotes: [], goal: null, clock: turnClock(cfg), now: w.now(), foodBonusS: cfg.foodBonusS });
  return [
    { role: "system", content: systemPromptFor(cfg) },
    { role: "user", content: `${cfg.obsTrims ? trimObservation(obs) : obs}\n\n${decisionQuestion(cfg.exclusiveActions)}` },
  ];
}

/** a pod's GET /v1/models against the pinned context (LLM_MAX_MODEL_LEN; 0 = not pinned): the length it serves and a problem, if any */
export function modelLenCheck(j: unknown, pin: number): { len: number | null; problem: string | null } {
  const data = ((j as { data?: { max_model_len?: unknown }[] } | null)?.data ?? []) as { max_model_len?: unknown }[];
  const len = data.map((m) => Number(m.max_model_len)).find((n) => Number.isFinite(n) && n > 0) ?? null;
  return { len, problem: pin && len !== pin ? `serves max_model_len ${len ?? "(not reported)"}, not the pinned LLM_MAX_MODEL_LEN ${pin}` : null };
}

async function main() {
  const arg = (k: string, d?: string) => {
    const i = process.argv.indexOf(`--${k}`);
    return i > 0 ? process.argv[i + 1] : d;
  };
  const files = (arg("env-files") ?? "").split(":").filter(Boolean);
  if (!files.length) {
    console.error("usage: mode-probe.ts --env-files shared.env:arm.env [--deadline-s 120]");
    process.exit(2);
  }
  const deadlineS = Number(arg("deadline-s", "120"));
  const vars: Record<string, string> = {};
  for (const f of files) Object.assign(vars, parseEnvFile(f));
  const home = (f: string) => f.replace(/^~(?=\/)/, process.env.HOME ?? "~");
  const readKey = (f: string | undefined) => (f ? readFileSync(home(f), "utf8").trim() : "");
  const key = vars.LLM_API_KEY ?? readKey(vars.LLM_API_KEY_FILE);
  const mixerKey = vars.MIXER_API_KEY ?? (vars.MIXER_API_KEY_FILE ? readKey(vars.MIXER_API_KEY_FILE) : key);
  const cfg = { ...((effective(files) as { config: Config }).config), llmApiKey: key } as Config;
  const trim = (u: string) => u.replace(/\/+$/, "");
  const pods = cfg.pods?.pods ?? [];
  const bases = [...new Set([cfg.llmBaseUrl, ...pods.map((p) => p.llm)].filter(Boolean).map(trim))];
  const messages = probePrompt(cfg);
  const t = thinkPromptOptions(cfg);
  const summaries = !!cfg.memorySummary || !!cfg.memoryYears;
  console.log(`settings: ordinary thinking ${cfg.llmOrdinaryThinking}${cfg.llmOrdinaryThinking === "off" ? ` (max_tokens ${cfg.llmReplyMaxTokens})` : ` (cut ${cfg.llmThinkCut})`}; thinking turns ${t ? `on (${cfg.thinkTokens} + ${cfg.thinkAnswerTokens} tokens)` : "off"}; life summaries ${summaries ? (cfg.memoryYears && !cfg.memorySummary ? "year lines" : "notes") : "off"}`);
  const tally = new ProbeTally();
  const fail = (m: string) => tally.fail(m);
  // the pods' context: the room an observation has (prompt + max_tokens <= max_model_len). Recorded per pod, and with the
  // study's pin (LLM_MAX_MODEL_LEN in shared.env, so both arms pin the same) a pod that serves another is refused
  const pin = cfg.llmMaxModelLen ?? 0;
  if (cfg.studyArm && !pin) fail("LLM_MAX_MODEL_LEN is not pinned (shared.env): the arms could play with different context lengths");
  for (const base of bases) {
    try {
      const res = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(deadlineS * 1000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from /models`);
      const { len, problem } = modelLenCheck(await res.json(), pin);
      console.log(`${base}: max_model_len ${len ?? "not reported"}${pin ? ` (pinned ${pin})` : ""}`);
      if (problem) fail(`${base}: ${problem}`);
    } catch (e) {
      tally.failOn(`${base}: GET /models: ${String((e as Error)?.message ?? e).slice(0, 200)}`, e);
    }
  }
  for (const base of bases) {
    let model = cfg.studyArm === "control" && cfg.controlAdapter ? cfg.controlAdapter.name : cfg.llmModel;
    let release: (() => Promise<void>) | null = null;
    if (cfg.studyArm === "mixed") {
      const mixer = pods.find((p) => trim(p.llm) === base)?.mixer;
      if (!mixer) {
        fail(`${base}: mixed arm without a mixer: the agents' adapter models can't be probed`);
        continue;
      }
      const { MixerClient } = await import("../agent/router.ts");
      const mc = new MixerClient(trim(mixer), mixerKey, 300_000);
      // the launch probe agent (mixed-probe.ts registers the same id and genome first; one registration, not two)
      const id = launchProbeId(pods.find((p) => trim(p.llm) === base)!.name);
      try {
        model = (await mc.register(id, G1, cfg.mixerSet)).model;
        release = async () => void (await mc.release(id).catch((e) => fail(`releasing the probe agent ${id}: ${String(e).slice(0, 120)}`)));
      } catch (e) {
        tally.failOn(`${base}: registering a probe agent on ${mixer} failed: ${String(e).slice(0, 200)}`, e);
        continue;
      }
    }
    try {
      console.log(`== ${base} (model ${model})`);
      const run = async (what: string, f: (llm: Llm, deadline: number) => Promise<LlmResult>, check: (r: LlmResult) => string[]) => {
        const llm = new Llm({ ...cfg, llmBaseUrl: base, llmModel: model } as Config);
        const t0 = Date.now();
        try {
          const r = await f(llm, Date.now() + deadlineS * 1000);
          const problems = check(r);
          console.log(`${what}: ${Date.now() - t0} ms, finish ${r.finishReason}, ${r.completionTokens} completion tokens, ${r.reasoningTokens ?? 0} reasoning tokens, reasoning ${(r.reasoningText ?? "").length} chars; reply ${JSON.stringify(r.text.slice(0, 120))}`);
          for (const p of problems) fail(`${base} ${what}: ${p}`);
        } catch (e) {
          tally.failOn(`${base} ${what}: ${String(e).slice(0, 200)}`, e);
        }
      };
      const tp = cfg.traceFormat ? traceProbe(cfg) : null;
      if (tp) {
        // TRACE_FORMAT=1: the calls the agents make are tool calls under a grammar (docs/trace-format.md "Talking to the model")
        await run("trace decision (opening)", (llm, deadline) => llm.chat(tp.first, { ...traceCallOptions(cfg, tp.tools), deadline }), (r) => traceProblems(r, cfg, tp.tools));
        await run("trace decision (with history)", (llm, deadline) => llm.chat(tp.second, { ...traceCallOptions(cfg, tp.tools), deadline }), (r) => traceProblems(r, cfg, tp.tools));
        if (t) {
          const ask = `You are thinking. Your body stands still.\n\nYou have saved nothing yet.\n\nYou have no goal.\n\n${tp.opening}\n\n${thinkSuffix(t)}`;
          const think: ChatMessage[] = [...tp.first, { role: "assistant", content: callText({ thought: "I need a plan.", name: "think", args: {} }, cfg.traceThought === "arg") }, { role: "user", content: cfg.traceToolResponse === false ? ask : `<tool_response>\n${ask}\n</tool_response>` }];
          const o = thinkRequestOptions(cfg);
          await run("thinking turn", (llm, deadline) => llm.chat(think, { ...o, extra: { ...o.extra, tools: tp.tools, tool_choice: "none" }, deadline, ...sideModelOptions(sideModel(cfg, "think"), null) }), (r) => thinkingProblems(r, cfg));
        }
      } else await run("ordinary decision", (llm, deadline) => decisionCall({ chat: (m, o = {}) => llm.chat(m, { ...o, deadline }) }, messages, { ...cfg, llmModel: model }, { uncapped: new Set(), strikes: new Map() }), (r) => ordinaryProblems(r, cfg));
      if (t && !tp) {
        const observation = messages[1].content.slice(0, -decisionQuestion(cfg.exclusiveActions).length);
        const think: ChatMessage[] = [
          { role: "system", content: systemPromptFor(cfg, null, { thinking: true }) },
          { role: "user", content: observation + thinkSuffix(t) },
        ];
        await run("thinking turn", (llm, deadline) => llm.chat(think, { ...thinkRequestOptions(cfg), deadline, ...sideModelOptions(sideModel(cfg, "think"), null) }), (r) => thinkingProblems(r, cfg));
      }
      if (summaries) {
        const years = !!cfg.memoryYears && !cfg.memorySummary;
        const sum: ChatMessage[] = [{ role: "system", content: YEAR_LINE_SYSTEM }, { role: "user", content: yearLineInput(20, 21, SAMPLE_YEAR) }];
        await run("life summary", (llm, deadline) => llm.chat(sum, { ...summaryCallOptions(cfg, years), deadline, ...sideModelOptions(sideModel(cfg, "summary"), null) }), (r) => summaryProblems(r, years && cfg.memoryYearThinking === false));
      }
    } finally {
      await release?.();
    }
  }
  console.log(tally.failed ? `MODE PROBE FAILED (${tally.failed}${tally.transient === tally.failed ? ", every one transient" : ""})` : `MODE PROBE OK (${bases.length} endpoint${bases.length > 1 ? "s" : ""})`);
  process.exit(tally.exitCode);
}

if (process.argv[1]?.endsWith("mode-probe.ts")) await main();
