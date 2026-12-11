// The trace format (TRACE_FORMAT=1; docs/trace-format.md): an agent's life as one running conversation.
// A short system prompt, a tool list, then alternating messages: the agent's tool call, then what it did and
// what else happened around it. This file holds the fixed text (system prompt, tool definitions), the request
// shape that guarantees one well-formed call, the reply parser, and the conversation itself (append-only, with
// a window). What the world messages say is in traceview.ts; agent.ts runs the calls with the existing Body.

import { cleanText } from "../safety.ts";
import { cleanGoal, EMOTES, REMEMBER_CHARS, type Action } from "./reply.ts";
import { SPEECH_RADIUS_TILES } from "./prompt.ts";
import type { ChatMessage } from "./llm.ts";
import { emptyMemory, readMemory, type TraceMemory } from "./traceview.ts";

/** The whole system prompt (docs/trace-format.md section 1). Sent unchanged every turn. */
export const TRACE_SYSTEM = `You are a person in a world. Everyone else is an independent mind like you. How you spend your life is up to you.

You hold one thing at a time. The world goes on far past what you can see; walking there reveals it. Everything else about this world is yours to discover.

Each turn you take one action by calling one tool. You may write one short thought before the call. After each action you are told what it did and anything else that happened around you, including anything new that has come into view, then what is in your hands, your food and the heat.

Call look to see everything around you again. look and recall each take your turn.

Over many years, you'll begin to forget things. If something can be useful for years to come, save it with remember. Call recall to bring to mind all of your memories.`;

/** TRACE_THOUGHT=arg: the system prompt's sentence about the thought, when the thought is an argument of every tool */
export const TRACE_SYSTEM_THOUGHT_ARG = TRACE_SYSTEM.replace("You may write one short thought before the call.", 'You may give one short thought in the call\'s "thought".');

/**
 * TRACE_THOUGHT=required: the system prompt without the sentence that makes the thought optional (the grammar requires
 * the thought, so "You may" would be untrue). The sentences around it are unchanged, one space between them.
 */
export const TRACE_SYSTEM_THOUGHT_REQUIRED = TRACE_SYSTEM.replace(" You may write one short thought before the call.", "");

/** the system prompt for a TRACE_THOUGHT value: text (the default) = TRACE_SYSTEM, unchanged */
export function traceSystem(thought: string | undefined): string {
  return thought === "arg" ? TRACE_SYSTEM_THOUGHT_ARG : thought === "required" ? TRACE_SYSTEM_THOUGHT_REQUIRED : TRACE_SYSTEM;
}

export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: { type: "object"; properties: Record<string, Record<string, unknown>>; required?: string[] } };
}

/** longest thought kept (the grammar allows no more) */
export const TRACE_THOUGHT_CHARS = 300;

export interface ToolOptions {
  /** the character's age in years */
  age: number;
  /** rounds a thinking turn lasts (THINK_TURNS); null = thinking turns are off: no think tool */
  thinkTurns: number | null;
  /** TRACE_THOUGHT=arg: every tool takes a leading "thought" */
  thoughtArg?: boolean;
}

/**
 * The tool list (docs/trace-format.md section 2): 14 tools for an adult. jump is listed only for babies under 3,
 * pick_up_baby only from age 10, think only from age 3 and with thinking turns on (a younger child is refused it).
 * The order is fixed: the list sits in the system block, and a change invalidates the server's prefix cache.
 */
export function traceTools(o: ToolOptions): ToolDef[] {
  const str = { type: "string" }, int = { type: "integer" };
  const tool = (name: string, description: string, properties: Record<string, Record<string, unknown>> = {}, required?: string[]): ToolDef => ({
    type: "function",
    function: {
      name, description,
      parameters: {
        type: "object",
        properties: o.thoughtArg ? { thought: { type: "string", maxLength: TRACE_THOUGHT_CHARS }, ...properties } : properties,
        ...(required?.length ? { required } : {}),
      },
    },
  });
  const out: ToolDef[] = [
    tool("look", "See the people and things around you, and where you are."),
    tool("recall", 'Look up how a thing is made, and bring back what you know: give the name of a thing as the topic for how it is made and where you have seen one, or a person, or a kind of place such as "water". With no topic, bring to mind all of your memories: what you saved, what you have learned about yourself and the world, your goal and your earlier years.', { topic: str }),
    tool("remember", "Save one thing you have found out, in your own words, for the rest of your life: a lesson, a location, a promise. Saving something close to a note you already have replaces that note. Plans belong in your goal.", { text: str }, ["text"]),
    tool("set_goal", "Set a goal in your own words. It can hold one goal or several, why they matter to you, and what success would look like. Set one when you have none, reach it, or decide it no longer fits.", { text: str }, ["text"]),
  ];
  if (o.thinkTurns != null && o.age >= 3) {
    out.push(tool("think", `Spend this turn thinking, when you need a new goal or face a complicated situation. Your body stands still for ${o.thinkTurns} turn${o.thinkTurns === 1 ? "" : "s"} while the world goes on, and you can think far longer than usual. Urgent things pull you out at once. End by setting a goal; you can keep your current one if it still fits.`));
  }
  out.push(
    tool("go", "Walk to a thing or person by name, or to x,y. x,y is a place on the map, not a number of steps. You can walk to places you cannot see yet.", { target: str, x: int, y: int }),
    tool("use", "Use what you hold, or your bare hands, on a thing: name it and the nearest one is used, or give x,y. You walk to it first. Empty hands pick up a small thing, or take the top item out of a container.", { target: str, x: int, y: int }),
    tool("drop", "Put down what you hold, next to you. Call it with no arguments for that. To put it somewhere else, give a target or x,y: the target is the container or place it goes to, not the thing you hold. On a tile that already holds a small thing, you swap with it.", { target: str, x: int, y: int }),
    tool("eat", "Eat the food you hold. With no food in hand, pick and eat the nearest food, or the food you name. When you are full you only pick the food, and you need empty hands for that.", { target: str }),
    tool("give", "Give what you hold to another person, by name or flower. A starving baby is fed. Anything else is set down beside them to pick up.", { person: str }, ["person"]),
  );
  if (o.age >= 10) out.push(tool("pick_up_baby", "Pick up and carry a baby or small child, by name or flower.", { person: str }, ["person"]));
  out.push(
    tool("say", `Say these words aloud. People within ${SPEECH_RADIUS_TILES} tiles hear you.`, { text: str }, ["text"]),
    tool("emote", `Show a face or gesture to people near you: ${Object.keys(EMOTES).join(", ")}.`, { name: str }, ["name"]),
    tool("wait", "Do nothing for 1 to 4 turns. You are woken early if something important happens. After you speak to someone, waiting gives them a turn to answer.", { turns: int }, ["turns"]),
  );
  if (o.age < 3) out.push(tool("jump", "Wriggle out of the arms of the person carrying you."));
  return out;
}

/** the ages at which the tool list changes (the conversation's prefix changes with it) */
export function toolStage(age: number): number {
  return age < 3 ? 0 : age < 10 ? 3 : 10;
}

// --- the request: how one well-formed call is guaranteed (docs/trace-format.md "Talking to the model")

/**
 * The structural tag that constrains a reply to: an optional thought of one line, then exactly one
 * <tool_call> block naming one of the tools with arguments that fit its schema, then the end of the turn.
 * thoughtRequired (TRACE_THOUGHT=required): the line of thought must be there, and must begin with something other
 * than a space or a tab, so it cannot be blank.
 * vLLM 0.34.0 compiles it with xgrammar (response_format type "structural_tag"). The call's text is exactly what
 * Qwen3's chat template writes for an assistant tool call, so history re-renders to the same tokens.
 */
export function traceResponseFormat(tools: ToolDef[], thoughtRequired = false): Record<string, unknown> {
  return {
    type: "structural_tag",
    format: {
      type: "sequence",
      elements: [
        { type: "regex", pattern: thoughtRequired ? `[^<\\n \\t][^<\\n]{0,${TRACE_THOUGHT_CHARS - 1}}\\n` : `([^<\\n]{1,${TRACE_THOUGHT_CHARS}}\\n)?` },
        {
          type: "tags_with_separator", separator: "", at_least_one: true, stop_after_first: true,
          tags: tools.map((t) => ({
            type: "tag",
            begin: `<tool_call>\n{"name": "${t.function.name}", "arguments": `,
            content: { type: "json_schema", json_schema: t.function.parameters },
            end: "}\n</tool_call>",
          })),
        },
      ],
    },
  };
}

/**
 * The request fields of a trace decision, beside messages, model and max_tokens.
 * - text (default): tools are sent so the chat template renders them; tool_choice "none" (the server neither
 *   constrains nor parses: it needs no tool flags) or "auto" (the hermes parser splits the reply into content and
 *   tool_calls); the structural tag guarantees the single call and allows the thought before it.
 * - required (TRACE_THOUGHT=required): as text, but the grammar requires the line of thought before every call.
 * - arg (TRACE_THOUGHT=arg): the server's own guarantee, tool_choice "required" with one call; no free text can come
 *   before the call, so the thought is the first argument of every tool. Needs the server's tool flags.
 */
export function traceRequest(tools: ToolDef[], o: { toolChoice: "none" | "auto"; thought: "text" | "arg" | "required" }): Record<string, unknown> {
  if (o.thought === "arg") {
    return {
      tools: tools.map((t) => ({ ...t, function: { ...t.function, strict: true, parameters: { ...t.function.parameters, additionalProperties: false } } })),
      tool_choice: "required", parallel_tool_calls: false,
    };
  }
  return { tools, tool_choice: o.toolChoice, parallel_tool_calls: false, response_format: traceResponseFormat(tools, o.thought === "required") };
}

/** TRACE_THOUGHT=required: why a reply whose call came without a thought is not used (the turn is lost, as for any unreadable reply) */
export const TRACE_NO_THOUGHT = "it had no thought before the call";

// --- the reply

export interface TraceCall {
  thought: string;
  name: string;
  args: Record<string, unknown>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** the first balanced {...} in `s` from index `from` (strings and escapes respected), or null */
function firstObject(s: string, from = 0): string | null {
  const start = s.indexOf("{", from);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

/**
 * Read a reply: a thought (optional) and one tool call. Accepted shapes: the server's parsed tool_calls (with the
 * thought in the content), or text holding a <tool_call> block with {"name", "arguments"} inside (the thought is the
 * text before it). Nothing is guessed: no call, a call that is not JSON, or one without a name is refused with the
 * reason. Of several calls the first is taken (`extra` counts the rest; the result says they were not done).
 */
export function parseTraceReply(text: string, toolCalls?: unknown): { ok: true; call: TraceCall; extra: number } | { ok: false; reason: string } {
  const raw = (text ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "");
  const thoughtOf = (s: string) => cleanText(s.replace(/<\/?tool_call>/g, " "), TRACE_THOUGHT_CHARS + 100);
  const finish = (name: unknown, args: unknown, thought: string, extra: number): ReturnType<typeof parseTraceReply> => {
    if (typeof name !== "string" || !name.trim()) return { ok: false, reason: "the call named no tool" };
    let a = args;
    if (typeof a === "string") {
      try {
        a = a.trim() ? JSON.parse(a) : {};
      } catch {
        return { ok: false, reason: `the arguments of ${name.trim()} were not readable` };
      }
    }
    if (a == null) a = {};
    if (!isObj(a)) return { ok: false, reason: `the arguments of ${name.trim()} were not readable` };
    let th = thought;
    // TRACE_THOUGHT=arg: the thought came as an argument
    if (typeof a.thought === "string") {
      if (!th) th = cleanText(a.thought, TRACE_THOUGHT_CHARS + 100);
      const { thought: _t, ...rest } = a;
      a = rest;
    }
    return { ok: true, call: { thought: th, name: name.trim(), args: a as Record<string, unknown> }, extra };
  };
  if (Array.isArray(toolCalls) && toolCalls.length) {
    const c = toolCalls[0] as { function?: { name?: unknown; arguments?: unknown } };
    return finish(c?.function?.name, c?.function?.arguments, thoughtOf(raw), toolCalls.length - 1);
  }
  const at = raw.indexOf("<tool_call>");
  if (at < 0) {
    // a bare {"name": ..., "arguments": ...} with nothing else is a call written without its tags
    const t = raw.trim();
    if (t.startsWith("{")) {
      try {
        const j = JSON.parse(t);
        if (isObj(j) && typeof j.name === "string" && (j.arguments === undefined || isObj(j.arguments))) return finish(j.name, j.arguments ?? {}, "", 0);
      } catch {
        // not a call
      }
    }
    return { ok: false, reason: t ? "it held no tool call" : "it was empty" };
  }
  const body = firstObject(raw, at);
  if (!body) return { ok: false, reason: "the tool call was cut off or not readable" };
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    return { ok: false, reason: "the tool call was not readable" };
  }
  if (!isObj(j)) return { ok: false, reason: "the tool call was not readable" };
  const extra = raw.slice(at + 1).split("<tool_call>").length - 1;
  return finish(j.name, j.arguments ?? j.parameters ?? {}, thoughtOf(raw.slice(0, at)), extra);
}

/** a spoken line for comparing it with an earlier one: case, spacing and punctuation at its end are ignored */
export function sayKey(text: unknown): string {
  return typeof text === "string" ? text.toUpperCase().replace(/\s+/g, " ").trim().replace(/[\s.,!?;:'"\-]+$/, "") : "";
}

/**
 * Is the say just called (the last turn of the conversation) the same line as her previous say? `adjacent`: that say
 * was her call of the turn before, so the two came in a row.
 */
export function saidAgain(t: TraceSaved, text: unknown): { again: boolean; adjacent: boolean } {
  const key = sayKey(text);
  const isSay = (x: TraceTurn | undefined) => !!x && x.name.toLowerCase() === "say";
  for (let i = t.turns.length - 2; key && i >= 0; i--) {
    if (!isSay(t.turns[i])) continue;
    return sayKey(t.turns[i].args.text) === key ? { again: true, adjacent: i === t.turns.length - 2 } : { again: false, adjacent: false };
  }
  return { again: false, adjacent: false };
}

/**
 * Has she just thought? True when the unbroken run of think calls that ends the conversation holds a thinking turn that
 * ran (its result is not a refusal). `current`: the last turn is the call being run now and is left out (when a
 * decision is being prepared the last turn is her previous call, whose result is still in `results`).
 */
export function thoughtJustNow(t: TraceSaved, current: boolean): boolean {
  const last = t.turns.length - 1;
  for (let i = current ? last - 1 : last; i >= 0; i--) {
    const x = t.turns[i];
    if (x.name.toLowerCase() !== "think") return false;
    const told = x.world ?? (i === last ? t.results[0] ?? null : null);
    if (told != null && !/^Nothing happened/.test(told)) return true;
  }
  return false;
}

/** told to a founder with no first name when a line of hers began with I AM and she still has none afterwards */
export const TRACE_NOT_NAMED = 'That did not name you. Say "I AM" and one word.';

/** the result of a think called straight after a thinking turn (it is refused; no turns are spent) */
export const THINK_AFTER_THINK = "you have just thought; act on what you concluded before you think again";

/** JSON with a space after each comma and colon, as Qwen3's template (Python's json) writes a call's arguments */
export function spacedJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(spacedJson).join(", ")}]`;
  if (isObj(v)) return `{${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${JSON.stringify(k)}: ${spacedJson(x)}`).join(", ")}}`;
  return JSON.stringify(v) ?? "null";
}

/**
 * The reply as it is kept in the conversation: the thought, then the call in the form Qwen3's template writes one.
 * Always rebuilt from the parsed call, never the raw reply, so a turn reads the same in every later request.
 */
export function callText(c: TraceCall, thoughtArg = false): string {
  const args = thoughtArg && c.thought ? { thought: c.thought, ...c.args } : c.args;
  const call = `<tool_call>\n{"name": "${c.name}", "arguments": ${spacedJson(args)}}\n</tool_call>`;
  return c.thought && !thoughtArg ? `${c.thought}\n${call}` : call;
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n) : undefined;
};
const name60 = (v: unknown) => (typeof v === "string" ? cleanText(v, 60).replace(/[^A-Za-z0-9 ,.'()\-/]/g, " ").replace(/\s+/g, " ").trim() : "");

/**
 * A parsed call as an action the agent can run, or why not (a plain sentence that ends "Nothing happened: ...").
 * `tools`: the names offered this turn. A target written as coordinates ("(3, 4)") is read as x,y. A name and
 * coordinates together are both kept, for the agent to settle when the action runs.
 */
export function traceAction(call: TraceCall, tools: readonly string[]): { action: Action } | { error: string } {
  const a = call.args;
  const n = call.name.toLowerCase().replace(/[\s-]+/g, "_");
  if (!tools.includes(n)) return { error: `there is no tool called "${cleanText(call.name, 40)}". Your tools: ${tools.join(", ")}` };
  const out: Action = { type: n };
  const x = num(a.x), y = num(a.y);
  let target = name60(a.target);
  const xyIn = /^\(?\s*(-?\d{1,6})\s*,\s*(-?\d{1,6})\s*\)?$/.exec(target);
  if (x !== undefined && y !== undefined) [out.x, out.y] = [x, y];
  else if (xyIn) {
    [out.x, out.y] = [Number(xyIn[1]), Number(xyIn[2])];
    target = "";
  }
  if ((x === undefined) !== (y === undefined) && !xyIn) return { error: `${n} needs both x and y, or a target` };
  // a name given with coordinates is kept: the name wins unless a thing of that name is at the coordinates (agent.ts)
  if (target) out.target = target;
  switch (n) {
    case "look":
    case "think":
    case "jump":
      return { action: { type: n } };
    case "recall": {
      const topic = name60(a.topic);
      return { action: { type: "recall", ...(topic ? { what: topic } : {}) } };
    }
    case "remember": {
      const text = cleanText(a.text, REMEMBER_CHARS);
      return text ? { action: { type: "remember", text } } : { error: "remember needs the text to save" };
    }
    case "set_goal": {
      const text = cleanGoal(a.text);
      return text ? { action: { type: "goal", text } } : { error: "set_goal needs the text of the goal" };
    }
    case "go":
      return out.target || out.x !== undefined ? { action: out } : { error: "go needs a target, or x and y" };
    case "use":
      // (an "item" is not read: the first real-model run used it for the thing in hand, which is used anyway)
      return out.target || out.x !== undefined ? { action: out } : { error: "use needs a target, or x and y" };
    case "drop":
    case "eat":
      if (n === "eat") {
        delete out.x;
        delete out.y;
      }
      return { action: out };
    case "give":
    case "pick_up_baby": {
      const who = name60(a.person);
      return who ? { action: { type: n, who } } : { error: `${n} needs a person, by name or flower` };
    }
    case "say": {
      const text = cleanText(a.text, 200);
      return text ? { action: { type: "say", text } } : { error: "say needs the words to say" };
    }
    case "emote": {
      const w = typeof a.name === "string" ? a.name.trim().replace(/^\//, "").replace(/[^A-Za-z]/g, "").toLowerCase() : "";
      return w in EMOTES ? { action: { type: "emote", name: w } } : { error: `emote needs one of: ${Object.keys(EMOTES).join(", ")}` };
    }
    case "wait":
      return { action: { type: "wait", turns: Math.min(Math.max(num(a.turns) ?? 1, 1), 4) } };
    default:
      return { error: `there is no tool called "${cleanText(call.name, 40)}"` };
  }
}

// --- the conversation

/** One turn: the agent's call, then the world's message about it (null until that message is built and answered). */
export interface TraceTurn {
  thought: string;
  name: string;
  args: Record<string, unknown>;
  world: string | null;
  /** who she is and one look as of that world message, with its closing line: the opening if the window is cut here */
  snap: string | null;
}

/** What is saved with the life (resumestate.ts) so a restart continues the same conversation. */
export interface TraceSaved {
  v: 1;
  opening: string | null;
  turns: TraceTurn[];
  /** turns dropped from the window so far, and how many times it was cut */
  dropped: number;
  cuts: number;
  /** what her actions did since her last message, as sentences: the start of the next one */
  results: string[];
  /** what she has seen and been told (traceview.ts) */
  mem: TraceMemory;
  /** the token gauge as of her last answered message (TokenGauge), so a restart goes on from it */
  gauge?: { ratio: number; margin: number };
}

export const emptyTrace = (): TraceSaved => ({ v: 1, opening: null, turns: [], dropped: 0, cuts: 0, results: [], mem: emptyMemory() });

/** a saved conversation read back: null unless it has the shape this build writes */
export function readTrace(v: unknown): TraceSaved | null {
  if (!isObj(v) || v.v !== 1 || !Array.isArray(v.turns) || !(v.opening === null || typeof v.opening === "string")) return null;
  const turns: TraceTurn[] = [];
  for (const t of v.turns) {
    if (!isObj(t) || typeof t.name !== "string" || !isObj(t.args)) return null;
    turns.push({ thought: typeof t.thought === "string" ? t.thought : "", name: t.name, args: t.args, world: typeof t.world === "string" ? t.world : null, snap: typeof t.snap === "string" ? t.snap : null });
  }
  // only the last turn may still wait for its world message
  if (turns.slice(0, -1).some((t) => t.world == null)) return null;
  const results = Array.isArray(v.results) ? v.results.filter((x): x is string => typeof x === "string") : [];
  const g = isObj(v.gauge) && Number(v.gauge.ratio) > 0 && Number(v.gauge.margin) > 0 ? { gauge: { ratio: Math.min(0.6, Math.max(0.15, Number(v.gauge.ratio))), margin: Math.min(1.5, Math.max(1.03, Number(v.gauge.margin))) } } : {};
  return { v: 1, opening: v.opening as string | null, turns, dropped: Number(v.dropped) || 0, cuts: Number(v.cuts) || 0, results, mem: readMemory(v.mem), ...g };
}

/** "Your earlier years:" as the opening and recall show it ("" when there are none) */
export function yearsText(years: readonly { from: number; to: number; text: string }[]): string {
  if (!years.length) return "";
  return `Your earlier years:\n${years.map((y) => `- ${y.to > y.from ? `Ages ${y.from} to ${y.to}` : `Age ${y.from}`}: ${y.text}`).join("\n")}`;
}

/**
 * The messages of one request: the system prompt, the opening, then each call and its result, then `draft`, the world
 * message being answered now. toolResponse: results go inside <tool_response> tags in a user turn, exactly what
 * Qwen3's template writes for a tool message (the opening is a plain user message either way).
 */
export function traceMessages(system: string, t: TraceSaved, draft: string, o: { toolResponse: boolean; thoughtArg?: boolean }): ChatMessage[] {
  const result = (s: string) => (o.toolResponse ? `<tool_response>\n${s}\n</tool_response>` : s);
  const out: ChatMessage[] = [{ role: "system", content: system }];
  if (t.opening == null) return [...out, { role: "user", content: draft }];
  out.push({ role: "user", content: t.opening });
  for (const turn of t.turns) {
    out.push({ role: "assistant", content: callText(turn, o.thoughtArg) });
    out.push({ role: "user", content: result(turn.world ?? draft) });
  }
  return out;
}

/**
 * TRACE_WIRE=native: the same conversation as native tool messages, for a model served with tool calling of its own
 * (Claude through OpenRouter): each call is an assistant message with one tool_calls entry (the thought as its
 * content), each result a tool message. The call ids are the turns' numbers in the life, so a turn has the same id
 * in every request and after a cut. cache: the system prompt and the last message carry a cache breakpoint
 * (cache_control ephemeral, OpenRouter's format for Anthropic), so each request reads the conversation up to the
 * previous turn from the provider's cache and writes only the new turn.
 */
export function traceNativeMessages(system: string, t: TraceSaved, draft: string, o: { cache: boolean }): unknown[] {
  const mark = (text: string) => (o.cache ? [{ type: "text", text, cache_control: { type: "ephemeral" } }] : text);
  const out: Record<string, unknown>[] = [{ role: "system", content: mark(system) }];
  if (t.opening == null) return [...out, { role: "user", content: mark(draft) }];
  out.push({ role: "user", content: t.opening });
  t.turns.forEach((turn, i) => {
    const id = `call_${t.dropped + i + 1}`;
    out.push({ role: "assistant", content: turn.thought || null, tool_calls: [{ id, type: "function", function: { name: turn.name, arguments: JSON.stringify(turn.args) } }] });
    const last = i === t.turns.length - 1;
    out.push({ role: "tool", tool_call_id: id, content: last ? mark(turn.world ?? draft) : turn.world ?? draft });
  });
  return out;
}

/**
 * TRACE_WIRE=native: the request fields beside the messages. The tools are the same list as native definitions. The
 * model may write a short thought as text and must then call one tool; a forced tool choice ("required") would allow
 * no text before the call (Anthropic prefills the call), so the choice is "auto" with parallel calls off, and a reply
 * without a call costs the turn like any unreadable reply. TRACE_NATIVE_TOOL_CHOICE=required asks for a forced call
 * all the same (OpenAI-style tool_choice "required"), for a model and provider that take it.
 */
export function traceNativeRequest(tools: ToolDef[], toolChoice: "auto" | "required" = "auto"): Record<string, unknown> {
  return { tools, tool_choice: toolChoice, parallel_tool_calls: false };
}

/** TRACE_WIRE=native: said once, within the same decision, to a model that answered with words and no tool call */
export const TRACE_CALL_REMINDER = "You act only by calling a tool. Call one tool now.";

/**
 * The model answered `draft` with `call`: both join the conversation. Past `max` finished turns the oldest are dropped
 * in one step so `keep` remain, and the opening becomes `years` plus who she was and what she saw at the last dropped
 * turn (its snap). Returns how many turns were dropped (0 = none).
 */
export function commitTurn(t: TraceSaved, draft: string, snap: string, call: TraceCall, o: { max: number; keep: number; years: string }): number {
  if (t.opening == null) t.opening = draft;
  else {
    const last = t.turns.at(-1);
    if (last && last.world == null) {
      last.world = draft;
      last.snap = snap;
    }
  }
  t.turns.push({ thought: call.thought, name: call.name, args: call.args, world: null, snap: null });
  return cutWindow(t, o);
}

// --- the token budget: the window is cut before a request would not fit the model's context

/** the characters a request sends: its messages and its tool list */
export function requestChars(messages: readonly { content: string }[], tools: readonly ToolDef[]): number {
  return messages.reduce((n, m) => n + m.content.length + 12, 0) + JSON.stringify(tools).length;
}

/**
 * Prompt tokens from characters, learned from what the server reports for each request (usage.prompt_tokens over the
 * characters sent). Starts on the high side (0.32 tokens a character; Qwen3 measured 0.25 to 0.29 on these
 * conversations) and adds a margin, so a request judged to fit does fit.
 */
export class TokenGauge {
  ratio = 0.32;
  /** the margin on top of the ratio: widened each time the server refuses a request the gauge judged to fit */
  margin = 1.03;
  observe(chars: number, promptTokens: number) {
    if (chars > 0 && promptTokens > 0) this.ratio = Math.min(0.6, Math.max(0.15, promptTokens / chars));
  }
  /** the server refused a request as too long: the estimate was too low. Kept when later replies set the ratio again */
  refused() {
    this.margin = Math.min(1.5, this.margin * 1.1);
  }
  estimate(chars: number): number {
    return Math.ceil(chars * this.ratio * this.margin) + 64;
  }
}

/**
 * Cut the window until the request fits: `estimate()` is the prompt tokens of the request as it would go out now,
 * `budget` the room its reply needs (400 for an ordinary turn, the full thinking budget for a thinking turn), `limit` the
 * model's context (LLM_MAX_MODEL_LEN; 0 = unknown: nothing is cut here). Each cut drops the oldest third of the turns in
 * one step, so cuts stay rare and the server's prefix cache is rebuilt once. Returns the turns dropped.
 */
export function fitWindow(t: TraceSaved, o: { limit: number; budget: number; estimate: () => number; years: string }): number {
  if (!(o.limit > 0)) return 0;
  let dropped = 0;
  for (let i = 0; i < 12 && o.estimate() + o.budget > o.limit; i++) {
    const done = t.turns.filter((x) => x.world != null).length;
    if (done < 1) break;
    const keep = Math.floor((done * 2) / 3);
    const n = cutWindow(t, { max: keep, keep, years: o.years });
    if (!n) break;
    dropped += n;
  }
  return dropped;
}

/** Drop the oldest finished turns in one step when there are more than `max`; `keep` remain. Returns how many went. */
export function cutWindow(t: TraceSaved, o: { max: number; keep: number; years: string }): number {
  const done = t.turns.filter((x) => x.world != null).length;
  if (done <= o.max) return 0;
  const n = done - Math.max(0, Math.min(o.keep, o.max));
  const gone = t.turns.splice(0, n);
  const snap = gone.at(-1)!.snap ?? gone.at(-1)!.world ?? "";
  t.opening = o.years ? `${o.years}\n\n${snap}` : snap;
  t.dropped += n;
  t.cuts++;
  return n;
}
