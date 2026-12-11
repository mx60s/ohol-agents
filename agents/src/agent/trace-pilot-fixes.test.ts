// The trace format, fixes after the pilot on a fine-tuned model (pilot-trace-sft-r1: within about 12 turns most adults
// said one fixed sentence every turn, with no thought, for the rest of the run): a required thought, repeated speech
// as a repeat, no think straight after a think, a founder's naming that did not register, the model of the side calls,
// and three smaller things (the scheduled nudge on a first turn, go with a name and x,y, the adapters record).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { traceCallOptions, traceProbeRequest } from "./agent.ts";
import { traceRequest, traceResponseFormat, traceTools, TRACE_NO_THOUGHT } from "./trace.ts";
import { resultText } from "./traceview.ts";
import { traceProblems } from "../tools/mode-probe.ts";
import type { LlmResult } from "./llm.ts";
import { call, traceRig, type TraceRig } from "./trace-rig.ts";

const gd = new GameData();
const FLOWERS: Record<number, string> = { 1: "purple lily", 2: "orange iris", 3: "blue milkweed", 4: "white poppy", 5: "pink iris" };
type More = Partial<Parameters<typeof traceRig>[0]> & { names?: [number, string][] };

/** LENA (23) with her daughter LENA II (4, 8 east), her baby LENA III (1, on her tile) and a stranger 9 west */
function lena(decisions: Parameters<typeof traceRig>[0]["decisions"], over: Record<string, unknown> = {}, more: More = {}): TraceRig {
  const { names, hooks, ...rest } = more;
  const R = traceRig({
    gd,
    players: [{ id: 1, x: 0, y: 0, age: 23, held: 0, female: true }, { id: 2, x: 8, y: 0, age: 4, held: 0, female: true, motherId: 1 }, { id: 3, x: 0, y: 0, age: 1, held: 0, female: true, motherId: 1 }, { id: 4, x: -9, y: 0, age: 23, held: 0, female: true }],
    tiles: [[0, 1, "Stone"], [5, -5, "Big Hard Rock"], [4, 3, "Wild Onion"], [0, -2, "Maple Tree"]],
    food: 13, hooks: { flowerOf: (id: number) => FLOWERS[id] ?? null, ...(hooks ?? {}) }, decisions, over, ...rest,
  });
  const w = R.game.world;
  for (const [id, name] of names ?? ([[1, "LENA KRETZSCHMER"], [2, "LENA II KRETZSCHMER"], [3, "LENA III KRETZSCHMER"]] as [number, string][])) {
    w.players.get(id)!.name = name;
    w.names.set(id, name);
  }
  R.A.acq.sync(w);
  return R;
}
const body = (R: TraceRig, i: number) => R.world(i).replace(/^<tool_response>\n|\n<\/tool_response>$/g, "");
const res = (text: string): LlmResult => ({ text, finishReason: "stop", completionTokens: 20, promptTokens: 100, costUsd: 0, latencyMs: 1 }) as unknown as LlmResult;

// --- 1. a required thought

test("TRACE_THOUGHT=required: the grammar requires one line of thought that is not blank; text is unchanged", () => {
  const tools = traceTools({ age: 23, thinkTurns: 6 });
  const req = traceRequest(tools, { toolChoice: "none", thought: "required" }) as any;
  const pattern = req.response_format.format.elements[0].pattern;
  assert.equal(pattern, "[^<\\n \\t][^<\\n]{0,299}\\n");
  // the rest of the request is the text form's
  const text = traceRequest(tools, { toolChoice: "none", thought: "text" }) as any;
  assert.deepEqual([req.tool_choice, req.parallel_tool_calls, req.tools], ["none", false, tools]);
  assert.deepEqual(req.response_format.format.elements[1], text.response_format.format.elements[1]);
  assert.equal(text.response_format.format.elements[0].pattern, "([^<\\n]{1,300}\\n)?");
  assert.deepEqual(traceResponseFormat(tools, true), req.response_format);
  // what the pattern takes: a line of 1 to 300 characters that does not begin with a space or a tab
  const re = new RegExp(`^(?:${pattern})$`);
  for (const ok of ["The Stone is right there. I will pick it up.\n", "x\n", `${"a".repeat(300)}\n`]) assert.ok(re.test(ok), JSON.stringify(ok.slice(0, 30)));
  for (const bad of ["", "\n", " \n", "\t\n", "   \n", " A thought after a space.\n", "no newline", `${"a".repeat(301)}\n`, "two\nlines\n", "a < b\n"]) assert.ok(!re.test(bad), JSON.stringify(bad.slice(0, 30)));
  // the optional form took a blank line, which reads back as no thought
  assert.ok(new RegExp(`^(?:${text.response_format.format.elements[0].pattern})$`).test(" \n"));
  // the options the agent sends
  const o = traceCallOptions({ llmReplyMaxTokens: 400, llmReasoningStyle: "vllm", traceToolChoice: "none", traceThought: "required" }, tools);
  assert.equal((o.extra as any).response_format.format.elements[0].pattern, pattern);
  assert.equal((traceCallOptions({ traceThought: "text" }, tools).extra as any).response_format.format.elements[0].pattern, "([^<\\n]{1,300}\\n)?");
});

test("TRACE_THOUGHT=required: a call that comes without a thought all the same is not used and stays out of the conversation", async () => {
  const R = lena([call("look"), ` \n${call("look")}`, call("look", {}, "I will look around."), call("wait", { turns: 1 }, "Now I wait.")], { traceThought: "required" });
  await R.until(() => R.calls.length >= 4, 30_000);
  // the two bare replies were lost: the conversation is still at its opening when the third is asked
  assert.deepEqual(R.calls.slice(0, 3).map((c) => c.messages.length), [2, 2, 2]);
  assert.match(body(R, 1), /\nNothing happened: your reply had no thought\. Write one short thought, then call one tool\.\n/);
  assert.equal(body(R, 2).split("your reply had no thought").length - 1, 2);
  // the reply with a thought is kept, thought first
  assert.equal(R.calls[3].messages[2].content, 'I will look around.\n<tool_call>\n{"name": "look", "arguments": {}}\n</tool_call>');
  assert.ok(R.calls[3].messages.filter((m) => m.role === "assistant").every((m) => !m.content.startsWith("<tool_call>")));
  assert.equal(R.events.filter((e) => e.kind === "system" && e.data?.parseError && e.text.includes(TRACE_NO_THOUGHT)).length, 2);
  assert.equal(resultText("(unreadable reply)", `wasted turn: ${TRACE_NO_THOUGHT}`, {}), "Nothing happened: your reply had no thought. Write one short thought, then call one tool.");
  // with the default (text) the same bare reply is a turn like any other
  const T = lena([call("look"), call("wait", { turns: 1 })]);
  await T.until(() => T.calls.length >= 2, 30_000);
  assert.equal(T.calls[1].messages.length, 4);
  assert.doesNotMatch(body(T, 1), /no thought/);
});

test("TRACE_THOUGHT=required: the recovery probe and the launch's mode probe count a reply without a thought as a failure", () => {
  const bare = res(call("wait", { turns: 1 })), full = res(call("wait", { turns: 1 }, "Nothing to do yet."));
  const cfg = { llmReplyMaxTokens: 400, llmReasoningStyle: "vllm" as const, traceToolChoice: "none", thinkTurn: true, thinkTurns: 6, turnClock: true };
  assert.deepEqual([traceProbeRequest({ ...cfg, traceThought: "required" }).valid(bare), traceProbeRequest({ ...cfg, traceThought: "required" }).valid(full)], [false, true]);
  assert.deepEqual([traceProbeRequest({ ...cfg, traceThought: "text" }).valid(bare), traceProbeRequest({ ...cfg, traceThought: "text" }).valid(full)], [true, true]);
  const tools = traceTools({ age: 21, thinkTurns: 6 });
  assert.match(traceProblems(bare, { llmReplyMaxTokens: 400, traceThought: "required" }, tools).join("\n"), /TRACE_THOUGHT=required but the reply has no thought before its call/);
  assert.deepEqual(traceProblems(full, { llmReplyMaxTokens: 400, traceThought: "required" }, tools), []);
  assert.deepEqual(traceProblems(bare, { llmReplyMaxTokens: 400, traceThought: "text" }, tools), []);
});
