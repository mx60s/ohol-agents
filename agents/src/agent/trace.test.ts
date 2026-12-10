// The trace format (TRACE_FORMAT=1; docs/trace-format.md): the fixed text against the written spec, the request that
// guarantees one call, the reply parser (malformed replies included), name targeting, results as sentences, what is new
// in view, notices told once, the window (drop and rebuild), resume, and scripted lives end to end: on the in-process
// FakeGame under the turn clock (trace-rig.ts), and through a real login to death on the fake TCP game server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GameData } from "../game/gameData.ts";
import { FakeOholServer } from "../game/fakeServer.ts";
import { TurnCoordinator } from "../turnclock.ts";
import { config, type Config } from "../config.ts";
import { Agent, describeAction, traceCallOptions } from "./agent.ts";
import { ThinkGate } from "./thinkturn.ts";
import { LlmHttpError, type ChatMessage, type ChatOptions, type Llm } from "./llm.ts";
import type { EventLog } from "../events.ts";
import { callText, commitTurn, cutWindow, emptyTrace, parseTraceReply, readTrace, spacedJson, traceAction, traceMessages, traceRequest, traceResponseFormat, traceTools, TRACE_SYSTEM, yearsText } from "./trace.ts";
import { chooseThing, compass, nameMatch, NOTICE, refusal, resultText, thingWhere, personWhere, type Thing } from "./traceview.ts";
import { call, sleep, traceCfg, traceRig, type TraceRig } from "./trace-rig.ts";

const gd = new GameData();
const doc = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../docs/trace-format.md"), "utf8");
const names = (age: number, thinkTurns: number | null = 6) => traceTools({ age, thinkTurns }).map((t) => t.function.name);
const ADULT = ["look", "recall", "remember", "set_goal", "think", "go", "use", "drop", "eat", "give", "pick_up_baby", "say", "emote", "wait"];

// --- the fixed text

test("the system prompt and the tool descriptions are the written spec's, word for word", () => {
  const block = /## 1\. System prompt[\s\S]*?```\n([\s\S]*?)\n```/.exec(doc)![1];
  assert.equal(TRACE_SYSTEM, block);
  assert.doesNotMatch(TRACE_SYSTEM, /—/);
  const tools = traceTools({ age: 23, thinkTurns: 6 });
  assert.deepEqual(tools.map((t) => t.function.name), ADULT);
  // each row of the spec's table: | `name` | arguments | description |
  for (const t of tools) {
    const row = new RegExp(`\\| \`${t.function.name}\` \\| [^|]* \\| (.*) \\|`).exec(doc);
    assert.ok(row, `${t.function.name} is in the spec`);
    assert.equal(t.function.description, row[1], t.function.name);
    assert.doesNotMatch(t.function.description, /—/);
  }
  assert.match(tools.find((t) => t.function.name === "say")!.function.description, /within 16 tiles/);
});

test("14 tools for an adult; jump only under 3, pick_up_baby from 10, think from 3 and only with thinking turns on", () => {
  assert.equal(names(23).length, 14);
  assert.deepEqual(names(1), ["look", "recall", "remember", "set_goal", "go", "use", "drop", "eat", "give", "say", "emote", "wait", "jump"]);
  assert.deepEqual(names(5), ADULT.filter((n) => n !== "pick_up_baby"));
  assert.deepEqual(names(10), ADULT);
  assert.deepEqual(names(23, null), ADULT.filter((n) => n !== "think"));
  const params = Object.fromEntries(traceTools({ age: 23, thinkTurns: 6 }).map((t) => [t.function.name, t.function.parameters]));
  assert.deepEqual(Object.keys(params.use.properties), ["target", "x", "y"]);
  assert.deepEqual(Object.keys(params.go.properties), ["target", "x", "y"]);
  assert.deepEqual(Object.keys(params.drop.properties), ["target", "x", "y"]);
  assert.deepEqual(Object.keys(params.eat.properties), ["target"]);
  assert.deepEqual([params.give.required, params.wait.required, params.remember.required], [["person"], ["turns"], ["text"]]);
  assert.equal(params.look.required, undefined);
  assert.match(traceTools({ age: 23, thinkTurns: 3 }).find((t) => t.function.name === "think")!.function.description, /stands still for 3 turns/);
});

// --- the request

test("the request: tools, tool_choice none, one call, and a structural tag that allows a thought, then exactly one call", () => {
  const tools = traceTools({ age: 23, thinkTurns: 6 });
  const req = traceRequest(tools, { toolChoice: "none", thought: "text" });
  assert.deepEqual([req.tool_choice, req.parallel_tool_calls], ["none", false]);
  assert.equal(req.tools, tools);
  const f = (req.response_format as any).format;
  assert.equal((req.response_format as any).type, "structural_tag");
  assert.deepEqual(f.elements[0], { type: "regex", pattern: "([^<\\n]{1,300}\\n)?" });
  const tags = f.elements[1];
  assert.deepEqual([tags.type, tags.at_least_one, tags.stop_after_first, tags.tags.length], ["tags_with_separator", true, true, 14]);
  assert.deepEqual(tags.tags[6], { type: "tag", begin: '<tool_call>\n{"name": "use", "arguments": ', content: { type: "json_schema", json_schema: tools[6].function.parameters }, end: "}\n</tool_call>" });
  assert.deepEqual(traceResponseFormat(tools), req.response_format);
  assert.equal(traceRequest(tools, { toolChoice: "auto", thought: "text" }).tool_choice, "auto");
  // the fallback: the server's own guarantee, the thought as the first argument of every tool
  const argTools = traceTools({ age: 23, thinkTurns: 6, thoughtArg: true });
  const arg = traceRequest(argTools, { toolChoice: "none", thought: "arg" }) as any;
  assert.deepEqual([arg.tool_choice, arg.parallel_tool_calls, arg.response_format], ["required", false, undefined]);
  assert.ok(arg.tools.every((t: any) => t.function.strict === true && Object.keys(t.function.parameters.properties)[0] === "thought"));
  // the options the agent sends: thinking off, a reply-sized budget, no JSON-object format, never a retry without the grammar
  const o = traceCallOptions({ llmReplyMaxTokens: 400, llmReasoningStyle: "vllm", traceToolChoice: "none", traceThought: "text" }, tools);
  assert.deepEqual([o.maxTokens, o.json, o.noFallback], [400, false, true]);
  assert.deepEqual((o.extra as any).chat_template_kwargs, { enable_thinking: false });
  assert.equal((o.extra as any).response_format.type, "structural_tag");
});

// --- the reply

test("a reply is read: thought and call as text, the server's tool_calls, a bare call; nothing malformed is guessed", () => {
  const ok = (r: ReturnType<typeof parseTraceReply>) => {
    assert.ok(r.ok, JSON.stringify(r));
    return r.ok ? r : (null as never);
  };
  const a = ok(parseTraceReply('The Stone is right there. I will pick it up.\n<tool_call>\n{"name": "use", "arguments": {"target": "Stone"}}\n</tool_call>'));
  assert.deepEqual(a.call, { thought: "The Stone is right there. I will pick it up.", name: "use", args: { target: "Stone" } });
  assert.equal(a.extra, 0);
  assert.deepEqual(ok(parseTraceReply('<tool_call>\n{"name": "drop", "arguments": {}}\n</tool_call>')).call, { thought: "", name: "drop", args: {} });
  // an empty think block (thinking off) is not a thought
  assert.equal(ok(parseTraceReply('<think>\n\n</think>\n\n<tool_call>{"name":"look","arguments":{}}</tool_call>')).call.thought, "");
  // the server parsed it (tool_choice auto): arguments as a JSON string, the thought in the content
  const b = ok(parseTraceReply("I am hungry.\n", [{ id: "c1", type: "function", function: { name: "eat", arguments: '{"target": "Wild Onion"}' } }]));
  assert.deepEqual(b.call, { thought: "I am hungry.", name: "eat", args: { target: "Wild Onion" } });
  // a thought given as an argument (TRACE_THOUGHT=arg)
  assert.deepEqual(ok(parseTraceReply("", [{ function: { name: "wait", arguments: { thought: "I will rest.", turns: 2 } } }])).call, { thought: "I will rest.", name: "wait", args: { turns: 2 } });
  assert.deepEqual(ok(parseTraceReply('{"name": "look", "arguments": {}}')).call, { thought: "", name: "look", args: {} });
  // a brace inside a string does not end the call
  assert.deepEqual(ok(parseTraceReply('<tool_call>\n{"name": "say", "arguments": {"text": "a } b"}}\n</tool_call>')).call.args, { text: "a } b" });
  // several calls: the first, and how many more
  const two = ok(parseTraceReply('<tool_call>\n{"name": "look", "arguments": {}}\n</tool_call>\n<tool_call>\n{"name": "eat", "arguments": {}}\n</tool_call>'));
  assert.deepEqual([two.call.name, two.extra], ["look", 1]);
  const bad = (text: string, tc?: unknown) => {
    const r = parseTraceReply(text, tc);
    assert.equal(r.ok, false, text);
    return r.ok ? "" : r.reason;
  };
  assert.equal(bad(""), "it was empty");
  assert.equal(bad("I would like to eat now."), "it held no tool call");
  assert.equal(bad('I will eat.\n<tool_call>\n{"name": "eat", "arguments": {"target": "Wild On'), "the tool call was cut off or not readable");
  assert.equal(bad("<tool_call>\n{name: eat}\n</tool_call>"), "the tool call was not readable");
  assert.equal(bad('<tool_call>\n{"arguments": {}}\n</tool_call>'), "the call named no tool");
  assert.equal(bad('<tool_call>\n{"name": "eat", "arguments": [1]}\n</tool_call>'), "the arguments of eat were not readable");
  assert.equal(bad("", [{ function: { name: "eat", arguments: "{not json" } }]), "the arguments of eat were not readable");
  assert.equal(bad('{"thought":"x","action":{"type":"eat"}}'), "it held no tool call", "the page's JSON is not a call");
});

test("a call becomes an action: arguments checked, coordinates read, an unknown tool refused", () => {
  const act = (name: string, args: Record<string, unknown> = {}, tools = ADULT) => traceAction({ thought: "", name, args }, tools);
  assert.deepEqual(act("use", { target: "Stone" }), { action: { type: "use", target: "Stone" } });
  // an "item" is not read (the model used it for the thing it holds)
  assert.deepEqual(act("use", { x: -3, y: "4", item: "Gooseberry" }), { action: { type: "use", x: -3, y: 4 } });
  assert.deepEqual(act("use", { target: "Flint Chip", item: "Sharp Stone" }), { action: { type: "use", target: "Flint Chip" } });
  // a name with coordinates: both kept (the name wins when the action runs, unless such a thing is there); a name that is coordinates is read as such
  assert.deepEqual(act("go", { target: "Stone", x: 1, y: 2 }), { action: { type: "go", target: "Stone", x: 1, y: 2 } });
  assert.deepEqual(act("go", { target: "(-297, 442)" }), { action: { type: "go", x: -297, y: 442 } });
  assert.deepEqual(act("drop"), { action: { type: "drop" } });
  assert.deepEqual(act("eat", { target: "Wild Onion" }), { action: { type: "eat", target: "Wild Onion" } });
  assert.deepEqual(act("recall", { topic: "Stone Hatchet" }), { action: { type: "recall", what: "Stone Hatchet" } });
  assert.deepEqual(act("recall"), { action: { type: "recall" } });
  assert.deepEqual(act("set_goal", { text: "Make a hatchet." }), { action: { type: "goal", text: "Make a hatchet." } });
  assert.deepEqual(act("remember", { text: " the pond is west " }), { action: { type: "remember", text: "the pond is west" } });
  assert.deepEqual(act("give", { person: "LENA II" }), { action: { type: "give", who: "LENA II" } });
  assert.deepEqual(act("wait", { turns: 9 }), { action: { type: "wait", turns: 4 } });
  assert.deepEqual(act("emote", { name: "/WAVE" }), { action: { type: "emote", name: "wave" } });
  const err = (name: string, args: Record<string, unknown> = {}, tools = ADULT) => (act(name, args, tools) as { error: string }).error;
  assert.equal(err("go"), "go needs a target, or x and y");
  assert.equal(err("use", { x: 3 }), "use needs both x and y, or a target");
  assert.equal(err("say", { text: "" }), "say needs the words to say");
  assert.equal(err("give"), "give needs a person, by name or flower");
  assert.match(err("emote", { name: "dance" }), /^emote needs one of: happy, mad/);
  assert.match(err("fly"), /^there is no tool called "fly"\. Your tools: look, recall/);
  // a tool not offered at this age is unknown
  assert.match(err("pick_up_baby", { person: "x" }, names(5)), /^there is no tool called "pick_up_baby"/);
  assert.match(err("jump", {}, ADULT), /^there is no tool called "jump"/);
  assert.equal(describeAction({ type: "use", target: "Stone" }), 'use "Stone"');
  assert.equal(describeAction({ type: "recall", what: "water" }), 'recall "water"');
  assert.equal(describeAction({ type: "use", x: 3, y: 4 }), "use (3, 4)", "the page's description is unchanged");
});

// --- names

const thing = (name: string, x: number, y: number): Thing => ({ name, x, y, id: 1, d: Math.max(Math.abs(x), Math.abs(y)) });

test("a name finds the nearest thing of that name; words that fit several names choose none; nothing fits nothing", () => {
  assert.equal(nameMatch("Stone", "Stone"), 2);
  assert.equal(nameMatch("the stones", "Stone"), 2);
  assert.equal(nameMatch("Maple Tree", "Maple Tree with a branch"), 1);
  assert.equal(nameMatch("Maple Tree with a branch", "Maple Tree (with branch)"), 2);
  assert.equal(nameMatch("Maple Tree", "Maple Tree (with branch)"), 2);
  assert.equal(nameMatch("basket", "Basket containing 3 Gooseberry"), 2);
  assert.equal(nameMatch("stone", "Sharp Stone"), 1);
  assert.equal(nameMatch("rock", "Big Hard Rock"), 1);
  assert.equal(nameMatch("onion", "Wild Onion (plant)"), 1);
  assert.equal(nameMatch("Wild Onion", "Wild Onion (plant)"), 2);
  assert.equal(nameMatch("unicorn", "Stone"), 0);
  assert.equal(nameMatch("", "Stone"), 0);
  const view = [thing("Sharp Stone", 1, 0), thing("Stone", 3, 0), thing("Stone", 5, 0), thing("Big Hard Rock", 6, 1), thing("Stone Hatchet", 7, 0)];
  // its name: the nearest Stone, not the nearer Sharp Stone
  assert.deepEqual(chooseThing("stone", view), { kind: "one", thing: view[1] });
  assert.deepEqual(chooseThing("rock", view), { kind: "one", thing: view[3] });
  const amb = chooseThing("stone", [view[0], view[4]]);
  assert.equal(amb.kind, "several");
  assert.deepEqual(amb.kind === "several" && amb.things.map((t) => t.name), ["Sharp Stone", "Stone Hatchet"]);
  assert.deepEqual(chooseThing("unicorn", view), { kind: "none" });
  assert.equal(compass([0, 0], [3, 3]), "north-east");
  assert.equal(compass([0, 0], [-5, 1]), "west");
  assert.equal(thingWhere([0, 0], [0, 1]), "1 north");
  assert.equal(thingWhere([0, 0], [0, 0]), "here");
  assert.equal(personWhere([0, 0], [8, 0]), "8 tiles east");
  assert.equal(personWhere([0, 0], [1, 1]), "beside you");
});

// --- results as sentences

test("results read as plain sentences: the walk, what changed, and refusals as 'Nothing happened: ...'", () => {
  const use = { action: { type: "use" } };
  assert.equal(resultText('use "Stone"', "use: tile (0,1) Stone -> nothing; holding nothing -> Stone", { ...use, from: [0, 0], to: [0, 0] }), "You picked up the Stone.");
  assert.equal(resultText('use "Stone"', "use: tile (0,2) Stone -> nothing; holding nothing -> Stone", { ...use, from: [0, 0], to: [0, 1] }), "You walked 1 tile and picked up the Stone.");
  assert.equal(resultText('use "Big Hard Rock"', "use: holding Stone -> Sharp Stone", { ...use, from: [-300, 436], to: [-297, 441], targetName: "Big Hard Rock" }),
    "You walked 5 tiles to (-297, 441) and used the Stone on the Big Hard Rock. It became a Sharp Stone.");
  assert.equal(resultText("use", "use: tile (0,-2) Maple Tree (with branch) -> Maple Tree; holding nothing -> Straight Branch", use), "You took a Straight Branch from the Maple Tree (with branch).");
  assert.equal(resultText("use", "use: tile (2,2) Straight Branch -> Long Straight Shaft", { ...use, heldBefore: "Sharp Stone" }), "You used the Sharp Stone on the Straight Branch. It became a Long Straight Shaft.");
  assert.equal(resultText("use", "use: tile (2,-1) Basket -> Basket containing Stone; holding Stone -> nothing", use), "You put the Stone into the Basket.");
  assert.equal(resultText("use", "take out: tile (2,-1) Basket containing Stone -> Basket; holding nothing -> Stone", use), "You took the Stone out of the Basket.");
  assert.equal(resultText("drop", "drop: tile (-297,440) nothing -> Sharp Stone; holding Sharp Stone -> nothing", { action: { type: "drop" } }), "You put the Sharp Stone down at (-297, 440).");
  assert.equal(resultText("drop", "drop: holding LENA III -> nothing", { action: { type: "drop" }, to: [-300, 438], pronoun: "she" }), "You set LENA III down at (-300, 438).");
  assert.equal(resultText("drop", "not holding anything", { action: { type: "drop" } }), "Nothing happened: your hands are already empty.");
  assert.equal(resultText('eat "Wild Onion"', "ate Wild Onion; food 13 -> 19/20; picked Stone back up", { action: { type: "eat" }, from: [-300, 438], to: [-298, 435] }),
    "You walked 3 tiles to (-298, 435) and ate a Wild Onion. You set the Stone down to eat and picked it back up.");
  assert.equal(resultText("pick_up_baby", "picked up LENA III: it was hungry and fed, and is full now. On the ground it stays full for about 6 turns. The pick-up cost you 1 food.", { action: { type: "pick_up_baby" }, from: [-297, 440], to: [-300, 438], pronoun: "she" }),
    "You walked 3 tiles to (-300, 438) and picked up LENA III. She was hungry and fed, and is full now. On the ground she stays full for about 6 turns. The pick-up cost you 1 food.");
  assert.equal(resultText("go (3, 4)", "arrived", { action: { type: "go" }, from: [0, 0], to: [3, 4] }), "You walked 4 tiles to (3, 4).");
  assert.equal(resultText("go (3, 4)", "arrived", { action: { type: "go" }, from: [3, 4], to: [3, 4] }), "You are already there.");
  assert.equal(resultText("go", "stopped walking at (2,2): your baby LENA III says \"F\"", { action: { type: "go" }, from: [0, 0], to: [2, 2], goal: [9, 2] }), 'You walked 2 tiles toward (9, 2) and stopped. Your baby LENA III says "F". 7 tiles to go.');
  assert.equal(resultText('say "HELLO"', 'said "HELLO"', { action: { type: "say" } }), 'You said "HELLO".');
  assert.equal(resultText("say", 'said "MEET ME AT THE POND" (numbers can\'t be spoken: they were left out)', { action: { type: "say" }, numbersTold: false }), 'You said "MEET ME AT THE POND".');
  assert.equal(resultText("say", 'said "MEET ME AT THE POND" (numbers can\'t be spoken: they were left out)', { action: { type: "say" }, numbersTold: true }), 'You said "MEET ME AT THE POND". The numbers were left out.');
  // speech cut to the length her age allows: exactly what was said and the limit, every time
  const cutSay = 'said "ELARA, WOULD YOU LIKE TO COLLECT MORE CLAY OR EXPLORE THE F" (cut off: at your age you can only say 59 letters)';
  assert.equal(resultText("say", cutSay, { action: { type: "say" } }), 'You said: "ELARA, WOULD YOU LIKE TO COLLECT MORE CLAY OR EXPLORE THE F". You can say about 59 letters at a time at your age.');
  assert.equal(NOTICE.speech(14.2, 59), "At 14 you can say about 59 letters at a time. The length grows as you grow up.");
  assert.equal(NOTICE.hungry(10, 20, false), "You are getting hungry: your food is down to 10 of 20. eat picks and eats the nearest food.");
  assert.equal(NOTICE.veryHungry(5, 20, false), "You are very hungry: 5 of 20. Eat now.");
  assert.equal(resultText("wait 2 turns", "waited 2 turns", { action: { type: "wait" } }), "You waited 2 turns.");
  assert.equal(resultText("wait 3 turns", "waited 1 of 3 turns; woken: LENA II said your name", { action: { type: "wait" } }), "You waited 1 of 3 turns and were woken.");
  assert.equal(resultText("use (3, 4)", "use at (3,4): nothing happened (a Sharp Stone does nothing on a Maple Tree)", use), "Nothing happened: a Sharp Stone does nothing on a Maple Tree.");
  assert.equal(resultText("use", "use at (3,4): nothing happened (your arms are full: you're carrying LENA III; put the baby down first)", { ...use, from: [0, 0], to: [2, 3] }),
    "You walked 3 tiles to (2, 3). Nothing happened: your arms are full: you are carrying LENA III; put the baby down first.");
  assert.equal(resultText("pick_up_baby", "tried to pick up LENA II: LENA II is 4, and only someone under 3 can be carried", { action: { type: "pick_up_baby" } }), "Nothing happened: LENA II is 4, and only someone under 3 can be carried.");
  assert.equal(resultText('remember "x"', "kept"), "Saved.");
  assert.equal(resultText('remember "x"', "you already had a note like this; it was updated"), "You already had a note like this. It was replaced.");
  assert.equal(resultText('goal "x"', "goal set"), "Your goal is set.");
  assert.equal(resultText("(unreadable reply)", "wasted turn: it held no tool call"), "Nothing happened: your reply could not be used (it held no tool call). Call one tool.");
  assert.equal(resultText("(no valid action)", "go needs a target, or x and y"), "Nothing happened: go needs a target, or x and y.");
  assert.equal(resultText("think", "you are too hungry to settle into thought (your food is at a quarter or less); eat first"), "Nothing happened: you are too hungry to settle into thought (your food is at a quarter or less); eat first.");
  assert.match(resultText("forage (reflex: starving)", "ate Gooseberry; food 2 -> 5/20", { from: [0, 0], to: [2, 0] }), /^You were starving, so your body went for food at once\. You walked 2 tiles to \(2, 0\) and ate a Gooseberry\.$/);
  assert.equal(resultText("(could not act)", "the world went on for 2 turns without you: you could not act meanwhile; look again at where you are and what you hold"), "The world went on for 2 turns without you: you could not act meanwhile. look again at where you are and what you hold.");
  assert.equal(refusal("not holding anything"), "Nothing happened: your hands are already empty.");
  assert.equal(resultText("eat", "you're full (food 18/18), so you can't eat; to pick food to carry, empty your hands and forage or use bare hands on the plant", { action: { type: "eat" } }), "Nothing happened: you are full, so you cannot eat. To pick food to carry, empty your hands first.");
  // a result with no wording of its own is passed on as a sentence, never dropped
  assert.equal(resultText("use", "something the body has never said before"), "Something the body has never said before.");
  for (const n of Object.values(NOTICE)) assert.doesNotMatch(typeof n === "string" ? n : "", /—/);
  // birthdays: the plain line, and the ages at which something changes (40 for a woman: server.cpp isFertileAge)
  assert.equal(NOTICE.birthday(7, true), "You are now 7.");
  assert.equal(NOTICE.birthday(14, true), "You are now 14, and can give birth to children.");
  assert.equal(NOTICE.birthday(14, false), "You are now 14.");
  assert.equal(NOTICE.birthday(40, true), "You are now 40. You can no longer give birth or nurse a baby.");
  assert.equal(NOTICE.birthday(40, false), "You are now 40.");
});

// --- the conversation and its window

test("the conversation is append-only; past the limit the oldest turns go in one step and the opening is rebuilt", () => {
  const t = emptyTrace();
  const o = { max: 6, keep: 4, years: "" };
  assert.deepEqual(traceMessages("SYS", t, "opening", { toolResponse: true }).map((m) => m.role), ["system", "user"]);
  assert.equal(commitTurn(t, "opening", "snap0", { thought: "first", name: "look", args: {} }, o), 0);
  assert.equal(t.opening, "opening");
  const m1 = traceMessages("SYS", t, "world 1", { toolResponse: true });
  assert.deepEqual(m1.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.equal(m1[2].content, 'first\n<tool_call>\n{"name": "look", "arguments": {}}\n</tool_call>');
  assert.equal(m1[3].content, "<tool_response>\nworld 1\n</tool_response>");
  assert.equal(traceMessages("SYS", t, "world 1", { toolResponse: false })[3].content, "world 1");
  const sent: string[] = [JSON.stringify(m1)];
  let dropped = 0;
  for (let i = 1; i <= 6; i++) {
    dropped = commitTurn(t, `world ${i}`, `snap ${i}`, { thought: "", name: "wait", args: { turns: i } }, o);
    if (i < 6) {
      assert.equal(dropped, 0, `turn ${i}`);
      // each request is the one before plus two messages: a prefix the server's cache reuses
      const now = traceMessages("SYS", t, `world ${i + 1}`, { toolResponse: true });
      const before = JSON.parse(sent.at(-1)!) as ChatMessage[];
      assert.deepEqual(now.slice(0, before.length), before);
      assert.equal(now.length, before.length + 2);
      sent.push(JSON.stringify(now));
    }
  }
  // 6 finished turns were within the limit; the 7th finished turn takes it past 6: 3 go at once, 4 remain
  assert.equal(dropped, 0);
  assert.equal(commitTurn(t, "world 7", "snap 7", { thought: "", name: "look", args: {} }, { ...o, years: yearsText([{ from: 14, to: 18, text: "You founded a family." }]) }), 3);
  assert.equal(t.turns.filter((x) => x.world != null).length, 4);
  assert.deepEqual([t.dropped, t.cuts], [3, 1]);
  // the opening: her earlier years, then who she was and what she saw at the last dropped turn
  assert.equal(t.opening, "Your earlier years:\n- Ages 14 to 18: You founded a family.\n\nsnap 3");
  assert.deepEqual(t.turns.map((x) => x.world), ["world 4", "world 5", "world 6", "world 7", null]);
  assert.equal(cutWindow(t, o), 0, "nothing more to drop");
  // saved and read back unchanged
  assert.deepEqual(readTrace(JSON.parse(JSON.stringify(t))), t);
  assert.equal(readTrace({ v: 1, opening: null, turns: [{ name: "x" }] }), null);
  assert.equal(readTrace(null), null);
  assert.equal(spacedJson({ target: "Stone", x: -3, list: [1, "a"], o: { k: true } }), '{"target": "Stone", "x": -3, "list": [1, "a"], "o": {"k": true}}');
  assert.equal(callText({ thought: "", name: "drop", args: {} }), '<tool_call>\n{"name": "drop", "arguments": {}}\n</tool_call>');
  assert.equal(callText({ thought: "Hm.", name: "wait", args: { turns: 1 } }, true), '<tool_call>\n{"name": "wait", "arguments": {"thought": "Hm.", "turns": 1}}\n</tool_call>');
});

test("the pilot's window (75 turns, cut to 50): one cut is one step, cheap, and leaves a coherent conversation", () => {
  const t = emptyTrace();
  const o = { max: 75, keep: 50, years: yearsText([{ from: 14, to: 18, text: "x".repeat(400) }, { from: 18, to: 23, text: "y".repeat(400) }]) };
  // messages of a real size: a result of about 400 characters, a look and closing line of about 900
  const world = (i: number) => `world ${i} ${"w".repeat(400)}`, snap = (i: number) => `snap ${i} ${"s".repeat(900)}`;
  commitTurn(t, "opening", "snap 0", { thought: "a short thought of ordinary length", name: "use", args: { target: "Stone" } }, o);
  const cuts: number[] = [];
  let slowest = 0;
  for (let i = 1; i <= 260; i++) {
    const t0 = performance.now();
    const n = commitTurn(t, world(i), snap(i), { thought: "a short thought of ordinary length", name: "use", args: { target: "Stone" } }, o);
    slowest = Math.max(slowest, performance.now() - t0);
    if (n) {
      cuts.push(i);
      assert.equal(n, 26, "76 finished turns: 26 go at once");
      assert.equal(t.turns.length, 51, "50 finished turns and the call just made");
      // the opening is the moment the window now begins at: the last dropped turn's snapshot, after her earlier years
      assert.equal(t.opening, `${o.years}\n\n${snap(i - 50)}`);
      assert.equal(t.turns[0].world, world(i - 49));
      assert.equal(t.turns.at(-1)!.world, null);
    } else assert.ok(t.turns.length <= 76);
    // every request alternates: system, opening, then call and result pairs, ending with the message being answered
    const m = traceMessages("SYS", t, "draft", { toolResponse: true });
    assert.equal(m.length, 2 + 2 * t.turns.length);
    assert.ok(m.every((x, k) => x.role === (k === 0 ? "system" : k % 2 ? "user" : "assistant")));
  }
  // a cut every 25 turns (one game year), never one per turn
  assert.deepEqual(cuts, [76, 102, 128, 154, 180, 206, 232, 258]);
  assert.deepEqual([t.dropped, t.cuts], [208, 8]);
  assert.ok(slowest < 20, `a commit with a cut took ${slowest.toFixed(2)} ms`);
  // what is saved with the life each turn stays small enough to write every round
  const bytes = JSON.stringify(t).length;
  assert.ok(bytes < 400_000, `${bytes} bytes saved at a full window`);
});

// --- scripted lives on the FakeGame

const FLOWERS: Record<number, string> = { 1: "purple lily", 2: "orange iris", 3: "blue milkweed", 4: "white poppy" };

/** Lena at 23 with her daughter, her baby and a stranger, by a pond (the scene of the spec's example) */
function lena(decisions: Parameters<typeof traceRig>[0]["decisions"], over: Record<string, unknown> = {}, more: Partial<Parameters<typeof traceRig>[0]> = {}): TraceRig {
  const R = traceRig({
    gd,
    players: [{ id: 1, x: 0, y: 0, age: 23, held: 0, female: true }, { id: 2, x: 8, y: 0, age: 4, held: 0, female: true, motherId: 1 }, { id: 3, x: 0, y: 0, age: 1, held: 0, female: true, motherId: 1 }, { id: 4, x: -9, y: 0, age: 23, held: 0, female: true }],
    tiles: [[0, 1, "Stone"], [5, -5, "Big Hard Rock"], [4, 3, "Wild Onion"], [6, 6, "Wild Onion"], [0, -2, "Maple Tree"], [-2, 2, "Tule Reeds"], [-2, 3, "Canada Goose Pond"], [13, -5, "Milkweed"]],
    food: 13, hooks: { flowerOf: (id: number) => FLOWERS[id] ?? null }, decisions, over, ...more,
  });
  const w = R.game.world;
  for (const [id, name] of [[1, "LENA KRETZSCHMER"], [2, "LENA II KRETZSCHMER"], [3, "LENA III KRETZSCHMER"]] as const) {
    w.players.get(id)!.name = name;
    w.names.set(id, name);
  }
  R.A.acq.sync(w);
  (w as unknown as { heat: number }).heat = 0.1;
  return R;
}
const body = (R: TraceRig, i: number) => R.world(i).replace(/^<tool_response>\n|\n<\/tool_response>$/g, "");

test("a scripted life: the opening, each result, the closing line on every message, notices once, name targeting", async () => {
  const R = lena([
    call("use", { target: "Stone" }, "The Stone is right there. I will pick it up."),
    call("eat", { target: "Wild Onion" }, "I am getting hungry. The Wild Onion is close."),
    call("use", { target: "Big Hard Rock" }, "Stone on the Big Hard Rock first."),
    call("drop", {}, "I will leave the Sharp Stone here and go to her."),
    call("pick_up_baby", { person: "LENA III" }),
    call("drop", {}, "She is fed. I will set her down."),
    call("drop", {}, "I need to set my daughter down to free my hands."),
    call("look", {}, "Who is near her?"),
    call("go", { target: "Unicorn" }),
    call("say", { text: "meet me at 5 by the pond" }),
    call("say", { text: "come at 6" }),
    call("remember", { text: "Bare hands get the branch from a Maple Tree." }),
    call("set_goal", { text: "Make a Stone Hatchet." }),
    call("recall", { topic: "Stone Hatchet" }),
    call("recall"),
    call("pick_up_baby", { person: "LENA III" }),
  ]);
  await R.until(() => R.calls.length >= 17, 30_000);
  const first = R.calls[0];
  // the first request: the system prompt and one message that opens the window
  assert.deepEqual(first.messages.map((m) => m.role), ["system", "user"]);
  assert.equal(first.messages[0].content, TRACE_SYSTEM);
  assert.equal(first.messages[1].content, [
    "You are LENA KRETZSCHMER, 23, the first of the Kretzschmer family. You wear a purple lily in your hair.",
    "You are at (0, 0) on grassland.",
    "People: LENA III (your baby, 1, blue milkweed in hair) on the ground beside you. LENA II (your daughter, 4, orange iris in hair) 8 tiles east. A woman, 23, with a white poppy, 9 tiles west.",
    "Close by: Stone 1 north. Maple Tree 2 south. Tule Reeds 2 north-west. Canada Goose Pond 3 north-west. 2 Wild Onion (plant), nearest 4 north-east. Big Hard Rock 5 south-east.",
    "Water: Canada Goose Pond 3 north-west.",
    "You are cold. You will get hungrier a little faster until you're not anymore. You will remember this.",
    "",
    "Hands: empty. Food: 13 of 20. Heat: very cold.",
  ].join("\n"));
  assert.equal((first.opts.extra as any).tools.length, 14);
  assert.equal((first.opts.extra as any).tool_choice, "none");
  // every world message ends with the line of hands, food and heat, and results are wrapped as tool responses
  for (let i = 0; i < R.calls.length; i++) assert.match(body(R, i), /(^|\n\n)Hands: .+\. Food: \d+ of \d+\. Heat: [a-z ]+\.$/, `message ${i}`);
  for (let i = 1; i < R.calls.length; i++) assert.match(R.world(i), /^<tool_response>\n[\s\S]*\n<\/tool_response>$/);
  assert.equal(body(R, 1), "You picked up the Stone.\n\nHands: Stone. Food: 13 of 20. Heat: very cold.");
  // the conversation grows by two messages a turn, the earlier ones unchanged (the prefix cache)
  for (let i = 1; i < R.calls.length; i++) {
    assert.equal(R.calls[i].messages.length, R.calls[i - 1].messages.length + 2);
    assert.deepEqual(R.calls[i].messages.slice(0, R.calls[i - 1].messages.length - 1), R.calls[i - 1].messages.slice(0, -1));
  }
  assert.equal(R.calls[1].messages[2].content, 'The Stone is right there. I will pick it up.\n<tool_call>\n{"name": "use", "arguments": {"target": "Stone"}}\n</tool_call>');
  assert.match(body(R, 2), /^You walked 3 tiles to \(3, [23]\) and ate a Wild Onion\. You set the Stone down to eat and picked it back up\.\n\nHands: Stone\. Food: 17 of 20\. Heat: very cold\.$/);
  assert.match(body(R, 3), /^You walked \d+ tiles to \(\d+, -\d+\) and used the Stone on the Big Hard Rock\. It became a Sharp Stone\.\n(Now in view: Milkweed \d+ [a-z-]+\.\n)?\nHands: Sharp Stone\. Food: 17 of 20\. Heat: very cold\.$/);
  assert.match(body(R, 4), /^You put the Sharp Stone down at \(\d+, -\d+\)\.\n\nHands: empty\./);
  assert.doesNotMatch(body(R, 4), /Now in view/, "a thing she put down herself is not new in view");
  // the baby: picked up by her own name (LENA II's name begins the same way), the carrying notice once, then set down
  assert.match(body(R, 5), /^You walked \d+ tiles to \(\d+, -?\d+\) and picked up LENA III\. She was hungry and fed, and is full now\..* The pick-up cost you 1 food\.\nYour arms are full while you carry her\. Put her down to pick up or use anything else\. You will remember this\.\n(Now in view: .*\n)?\nHands: LENA III \(your baby\)\. Food: 16 of 20\./);
  assert.match(body(R, 6), /^You set LENA III down at \(\d+, -?\d+\)\.\n\nHands: empty\./);
  assert.equal(body(R, 7), "Nothing happened: your hands are already empty.\n\nHands: empty. Food: 16 of 20. Heat: very cold.");
  // look: the whole picture again, and nothing "new in view" after it
  assert.match(body(R, 8), /^You are at \(\d+, -?\d+\) on grassland\.\nPeople: LENA III \(your baby, 1, blue milkweed in hair\) on the ground beside you\..*\nClose by: .*Sharp Stone \d+ [a-z-]+\..*\nWater: Canada Goose Pond \d+ [a-z-]+\.\n\nHands: empty\./);
  // a name that fits nothing: refused, with what is near instead
  assert.match(body(R, 9), /^Nothing happened: you see nothing called "Unicorn" here and remember none; close by: .+\.\n\nHands: empty\./);
  assert.doesNotMatch(body(R, 9), /Now in view/);
  // the numbers notice: once, with the words as they came out; the second time one short sentence
  assert.equal(body(R, 10), 'You said "MEET ME AT BY THE POND".\nNumbers cannot be spoken. Your words came out as "MEET ME AT BY THE POND". Use landmarks. You will remember this.\n\nHands: empty. Food: 16 of 20. Heat: very cold.');
  assert.equal(body(R, 11), 'You said "COME AT". The numbers were left out.\n\nHands: empty. Food: 16 of 20. Heat: very cold.');
  assert.match(body(R, 12), /^Saved\.\n\nHands/);
  assert.match(body(R, 13), /^Your goal is set\.\n\nHands/);
  assert.doesNotMatch(R.calls.map((_, i) => body(R, i)).slice(13).join("\n"), /Make a Stone Hatchet[\s\S]*Make a Stone Hatchet[\s\S]*Make a Stone Hatchet/, "the goal is not shown each turn");
  // recall a thing: how it is made, her notes on it, where she has seen the parts
  const hatchet = body(R, 14);
  assert.match(hatchet, /^Stone Hatchet\. You have not made one\.\nHow it is made:\n- /);
  assert.match(hatchet, /- Stone on Big Hard Rock: you get Sharp Stone\n/);
  assert.match(hatchet, /- Sharp Stone on Tied Short Shaft: .*it becomes Stone Hatchet\n/);
  assert.match(hatchet, /\nWhere you have seen the parts: .*Big Hard Rock at \(5, -5\)\..*Milkweed at \(13, -5\)\./);
  // recall everything: her note, what she has learned (each notice once), her goal
  assert.equal(body(R, 15), [
    "What you saved:", "1. Bare hands get the branch from a Maple Tree.", "",
    "What you have learned:",
    "- You are cold. You will get hungrier a little faster until you're not anymore.",
    "- Your arms are full while you carry her. Put her down to pick up or use anything else.",
    '- Numbers cannot be spoken. Your words came out as "MEET ME AT BY THE POND". Use landmarks.', "",
    "Your goal: Make a Stone Hatchet.", "",
    "Hands: empty. Food: 16 of 20. Heat: very cold.",
  ].join("\n"));
  // a notice is told once: the second pick-up says nothing about full arms, and "cold" was said only in the opening
  assert.doesNotMatch(body(R, 16), /Your arms are full/);
  const all = R.calls.at(-1)!.messages.map((m) => m.content).join("\n");
  assert.equal(all.split("You are cold. You will get hungrier").length - 1, 2, "once when told, once in the recall");
  // records: the life log's events keep their shapes (thought, action with the raw result), llm.jsonl has the messages
  assert.deepEqual(R.events.slice(0, 2).map((e) => [e.kind, e.text]), [["thought", "The Stone is right there. I will pick it up."], ["action", 'use "Stone" -> use: tile (0,1) Stone -> nothing; holding nothing -> Stone']]);
  assert.deepEqual(R.events[1].data.action, { type: "use", target: "Stone", x: 0, y: 1 });
  assert.deepEqual([R.events[1].data.heldBefore, R.events[1].data.heldAfter], ["nothing", "Stone"]);
  const line = R.lines.find((l) => l.observation && l.round != null)!;
  assert.equal(line.observation, first.messages[1].content);
  assert.match(line.reply, /^The Stone is right there[\s\S]*<tool_call>/);
  assert.deepEqual(line.messages, first.messages);
  assert.deepEqual(line.trace, { turns: 0, dropped: 0, cuts: 0 });
  assert.equal(R.agent.goal, "Make a Stone Hatchet.");
  assert.deepEqual(R.agent.kept.texts, ["Bare hands get the branch from a Maple Tree."]);
  assert.ok(R.events.some((e) => e.kind === "action" && e.text.startsWith('pick_up_baby "LENA III" -> picked up ')));
});

test("what is new in view is told once: what she walks to, what arrives, what others put down; speech and her children under Meanwhile", async () => {
  const R = lena([call("wait", { turns: 1 }), call("wait", { turns: 1 }), call("go", { x: 12, y: -5 }), call("wait", { turns: 1 }), call("go", { target: "Milkweed" }), call("go", { target: "pond" })]);
  const g = R.game, w = g.world;
  R.coord.start();
  const waitCalls = async (n: number) => {
    const end = Date.now() + 10_000;
    while (R.calls.length < n && Date.now() < end) await sleep(5);
  };
  await waitCalls(2);
  // the stranger puts a Basket down in view, and her daughter speaks
  g.setTile(-3, 0, gd.idByName("Basket")!);
  w.handle({ type: "MX", changes: [{ x: -3, y: 0, floor: 0, obj: { id: gd.idByName("Basket")!, contained: [] }, responsibleId: 4 }] });
  w.handle({ type: "PS", says: [{ id: 2, isCurse: false, text: "MAMA" }] } as never);
  await waitCalls(7);
  await R.coord.stop();
  assert.doesNotMatch(body(R, 1), /Now in view|Meanwhile/, "nothing new, nothing happened");
  assert.match(body(R, 2), /^You waited 1 turn\.\nNow in view: Basket 3 west\.\nMeanwhile: LENA II said "MAMA", 8 tiles east\.\n\nHands: empty\./);
  // walking: what comes into view is listed; what she already had in view is not
  assert.match(body(R, 3), /^You walked 12 tiles to \(12, -5\)\.\nNow in view: Milkweed 1 east\.\n\nHands/);
  assert.doesNotMatch(body(R, 4), /Now in view/, "told once");
  assert.doesNotMatch(R.calls.at(-1)!.messages.map((m) => m.content).join("\n"), /Basket 3 west[\s\S]*Basket 3 west/);
  // go by name to a thing in view, then to a thing out of view that she has seen ("pond": the Canada Goose Pond)
  assert.equal(body(R, 5).split("\n")[0], "You walked 1 tile to the Milkweed at (13, -5).", "a go by name says what it reached");
  assert.match(body(R, 6), /^You walked \d+ tiles to the Canada Goose Pond\. You are next to it, at \(-?\d+, \d+\)\.\nNow in view: /);
  assert.match(body(R, 6), /Now in view: LENA III \(your baby, 1, blue milkweed in hair\) on the ground /);
  assert.doesNotMatch(body(R, 6), /Now in view: .*Stone \d/, "a kind she was told of at the start is not listed again");
});

test("TRACE_OTHERS_ACTIONS: off, a stranger's doings are not told; on, one short clause each", async () => {
  const run = async (on: boolean) => {
    const R = lena([call("wait", { turns: 1 }), call("wait", { turns: 1 })], { traceOthersActions: on });
    const w = R.game.world;
    R.coord.start();
    const end = Date.now() + 10_000;
    while (R.calls.length < 2 && Date.now() < end) await sleep(5);
    w.handle({ type: "MX", changes: [{ x: -8, y: 0, floor: 0, obj: { id: gd.idByName("Basket")!, contained: [] }, responsibleId: 4 }] });
    while (R.calls.length < 3 && Date.now() < end) await sleep(5);
    await R.coord.stop();
    return body(R, 2);
  };
  assert.doesNotMatch(await run(false), /Meanwhile/);
  assert.match(await run(true), /\nMeanwhile: The woman with the white poppy put down a Basket 8 tiles west\.\n/);
});

test("birthdays, a change of food capacity and a baby's tools arrive when they happen; malformed replies cost the turn and stay out of the conversation", async () => {
  const R = traceRig({
    gd, players: [{ id: 1, x: 0, y: 0, age: 2.97, held: 0, female: true, motherId: 2 }, { id: 2, x: 1, y: 0, age: 25, held: 0, female: true }],
    food: 5, decisions: [call("wait", { turns: 1 }), "I would like to eat now.", call("wait", { turns: 1 }), call("think"), call("wait", { turns: 1 })],
  });
  const g = R.game, w = g.world;
  w.players.get(2)!.name = "LENA KRETZSCHMER";
  w.names.set(2, "LENA KRETZSCHMER");
  R.A.acq.sync(w);
  R.coord.start();
  const end = Date.now() + 15_000;
  while (R.calls.length < 2 && Date.now() < end) await sleep(5);
  // she turns 3 and can hold more
  g.cap = 7;
  w.handle({ type: "PU", updates: [{ ...(g as any).pu(g.players.get(1)!), age: 3.01 }] });
  w.handle((g as any).fx());
  while (R.calls.length < 6 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  // a new life that is born: the birth notice, and a baby's tool list (jump, no think, no pick_up_baby)
  assert.match(body(R, 0), /^You are a baby girl, 2, of the Kretzschmer family\. You have no first name yet\.\nYou are at \(0, 0\) on grassland\.\n[\s\S]*\nYou were born to LENA of the Kretzschmer family, and you take its name\. You are a baby\. Until you are 3 you need someone to feed you\. Cry F when you are hungry\. You will remember this\.\n\nHands: empty\. Food: 5 of 20\./);
  assert.deepEqual((R.calls[0].opts.extra as any).tools.map((t: any) => t.function.name), names(1));
  // the malformed reply: not in the conversation; the next message says the turn was lost, after the last real result
  assert.equal(R.calls[2].messages.length, R.calls[1].messages.length);
  assert.match(body(R, 2), /^You waited 1 turn\.\nNothing happened: your reply could not be used \(it held no tool call\)\. Call one tool\.\nYou are now 3\. You can feed yourself\. You will walk slowly until you are 10\.\nYou can now hold 7 food, down from 20\. You will remember these\.\n\nHands: empty\. Food: 5 of 7\./);
  assert.ok(!R.calls.at(-1)!.messages.some((m) => m.content === "I would like to eat now."));
  assert.ok(R.events.some((e) => e.kind === "system" && e.data?.parseError));
  // at 3 the tool list changes (no jump, think is offered); the birthday is told once
  assert.deepEqual((R.calls[3].opts.extra as any).tools.map((t: any) => t.function.name), names(5));
  assert.doesNotMatch(body(R, 3), /You are now 3/);
  assert.equal(R.agent.trace!.mem.learned.find((l) => l.key === "age:3")!.text, "You are now 3. You can feed yourself. You will walk slowly until you are 10.");
});

test("think: the thinking call continues the conversation, and its conclusion is that turn's result", async () => {
  const R = lena([call("set_goal", { text: "Find food." }), call("think", {}, "I need a plan."), call("wait", { turns: 1 })], {}, { thinks: ['{"thought":"Water first, then the hatchet","goal":"Make a Stone Hatchet near the pond."}'] });
  await R.until(() => R.calls.length >= 3, 30_000);
  assert.equal(R.thinkCalls.length, 1);
  const tm = R.thinkCalls[0].messages;
  // the same system prompt and history, then the think call and its message: all she remembers, a look, the question
  assert.deepEqual(tm.slice(0, 4), R.calls[1].messages);
  assert.equal(tm[4].content, 'I need a plan.\n<tool_call>\n{"name": "think", "arguments": {}}\n</tool_call>');
  assert.match(tm[5].content, /^<tool_response>\nYou are thinking\. Your body stands still\.\n\nYou have saved nothing yet\.[\s\S]*Your goal: Find food\.\n\nYou are at \(0, 0\) on grassland\.[\s\S]*\n\nHands: empty\. Food: 13 of 20\. Heat: very cold\.\n\nWhat matters most to you now[\s\S]*"goal":"[^"]+"\}\n<\/tool_response>$/);
  const o = R.thinkCalls[0].opts;
  assert.deepEqual([o.maxTokens, o.stream, o.isolated], [1900, true, true]);
  assert.deepEqual([(o.extra as any).chat_template_kwargs, (o.extra as any).tool_choice, (o.extra as any).tools.length, (o.extra as any).response_format], [{ enable_thinking: true }, "none", 14, undefined]);
  // she stood still for THINK_TURNS rounds; the conclusion is the result of the think call, and the message is not kept
  assert.equal(R.calls[2].turn - R.calls[1].turn, 6);
  assert.equal(body(R, 2), "You thought for 6 turns. Water first, then the hatchet. Your goal is now: Make a Stone Hatchet near the pond.\n\nHands: empty. Food: 13 of 20. Heat: very cold.");
  assert.ok(!R.calls[2].messages.some((m) => /You are thinking/.test(m.content)));
  assert.equal(R.agent.goal, "Make a Stone Hatchet near the pond.");
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "kept");
});

test("nudges, an urgent interruption and the starvation reflex arrive as part of the next message", async () => {
  // the repeat nudge: three decisions that changed nothing
  const R = lena([call("drop"), call("drop"), call("drop"), call("wait", { turns: 4 }), call("wait", { turns: 1 })], { thinkNudgeOnRepeat: 3, thinkNudgeRepeatWording: "b", thinkNudgeRepeatGap: 15 });
  const g = R.game, w = g.world;
  R.coord.start();
  const end = Date.now() + 15_000;
  while (R.calls.length < 4 && Date.now() < end) await sleep(5);
  assert.equal(body(R, 3), 'Nothing happened: your hands are already empty.\nYou have done the same thing (drop) 3 times in a row and nothing has changed. You could stop and think it over ("think").\n\nHands: empty. Food: 13 of 20. Heat: very cold.');
  while (!R.lines.some((l) => /same thing/.test(l.observation ?? "")) && Date.now() < end) await sleep(5);
  assert.equal(R.lines.find((l) => /same thing/.test(l.observation ?? ""))!.repeatNudge, true);
  // her baby cries while she waits: the wait ends early, and the cry is in the next message
  await sleep(30);
  g.players.get(3)!.x = 5;
  w.handle({ type: "PU", updates: [(g as any).pu(g.players.get(3)!)] });
  w.handle({ type: "PS", says: [{ id: 3, isCurse: false, text: "F" }] } as never);
  while (R.calls.length < 5 && Date.now() < end) await sleep(5);
  assert.match(body(R, 4), /^You waited (4 turns|\d of 4 turns and were woken)\.\nMeanwhile: Your baby LENA III is crying for food, 5 tiles east\. Pick her up to feed her\.\n\nHands/);
  // starving: the reflex eats without a model call, and its result opens the next message
  g.food = 2;
  w.handle((g as any).fx());
  while (R.calls.length < 6 && Date.now() < end) await sleep(5);
  await R.coord.stop();
  assert.match(body(R, 5), /^You waited 1 turn\.\nYou were starving, so your body went for food at once\. You walked \d+ tiles to \(\d+, \d+\) and ate a Wild Onion\.\n/);
  assert.match(body(R, 5), /\n\nHands: empty\. Food: 6 of 20\. Heat: very cold\.$/);
  assert.ok(R.events.some((e) => e.kind === "action" && e.data?.reflex));
});

test("the window in play: past TRACE_TURNS_MAX the oldest turns are dropped at once and the opening rebuilt from that moment", async () => {
  const steps = [call("use", { target: "Stone" }), call("go", { x: 3, y: 0 }), call("drop"), call("go", { x: 0, y: 0 }), ...Array.from({ length: 8 }, () => call("wait", { turns: 1 }))];
  const R = lena(steps, { traceTurnsMax: 6, traceTurnsKeep: 3 });
  R.A.mem.blocks = [{ from: 14, to: 18, text: "You founded the Kretzschmer family near the Canada Goose Pond.", years: 4 }, { from: 18, to: 23, text: "You had a daughter, LENA II, and a baby, LENA III.", years: 5 }];
  R.A.cfg.memoryYears = true;
  R.A.cfg.memoryYearBlocks = true;
  await R.until(() => R.calls.length >= 11, 30_000);
  const sizes = R.calls.map((c) => c.messages.length);
  // 2, 4, ... grows by two; with 7 finished turns it is cut to 3 in one step (not one per turn), then grows again
  assert.deepEqual(sizes.slice(0, 11), [2, 4, 6, 8, 10, 12, 14, 16, 10, 12, 14]);
  const cut = R.calls[8].messages;
  // the opening after the cut: her earlier years, who she is, and the look and closing line of the moment the window
  // now starts at (she held nothing and stood at (0, 0) again by then), not of the present
  assert.match(cut[1].content, /^Your earlier years:\n- Ages 14 to 18: You founded the Kretzschmer family near the Canada Goose Pond\.\n- Ages 18 to 23: You had a daughter, LENA II, and a baby, LENA III\.\n\nYou are LENA KRETZSCHMER, 23, the first of the Kretzschmer family\. You wear a purple lily in your hair\.\nYou are at \(0, 0\) on grassland\.\nPeople: [\s\S]*\nClose by: .*Stone 3 east\..*\nWater: .*\n\nHands: empty\. Food: 13 of 20\. Heat: very cold\.$/);
  // the turns kept are the latest ones, unchanged
  assert.deepEqual(cut.slice(2, 8), R.calls[7].messages.slice(10));
  assert.equal(cut.length, 10);
  assert.deepEqual(R.lines.filter((l) => l.observation && l.trace).map((l) => l.trace.cuts).slice(0, 11), [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1]);
  assert.equal(R.agent.trace!.dropped, 4);
});

test("a request refused as too long: the window is cut at once and the same message asked again", async () => {
  const tooLong = new LlmHttpError(400, "This model's maximum context length is 16384 tokens. However, you requested 17000 tokens");
  const R = lena([call("wait", { turns: 1 }), call("wait", { turns: 1 }), call("wait", { turns: 1 }), call("wait", { turns: 1 }), { fail: tooLong, text: "" }, call("look")], { traceTurnsMax: 40, traceTurnsKeep: 2 });
  await R.until(() => R.calls.length >= 7, 30_000);
  assert.equal(R.calls[4].messages.length, 10);
  // asked again within the same decision: half of its 3 finished turns kept (1), the same last message
  assert.equal(R.calls[5].messages.length, 6);
  assert.equal(R.calls[5].messages.at(-1)!.content, R.calls[4].messages.at(-1)!.content);
  assert.equal(R.calls[5].turn, R.calls[4].turn);
  assert.ok(R.lines.some((l) => l.contextTrimmed && l.trace?.cuts === 1));
});

test("resume: the conversation, pending results and what she was told are saved with the life and continue after a restart", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "trace-resume-"));
  // the third decision is slow, so the save below falls while it is being made: the drop's result is in, its message not answered
  const steps = [call("pick_up_baby", { person: "LENA III" }, "She needs me."), call("drop"), { delayMs: 500, text: call("wait", { turns: 1 }) }];
  const R = lena(steps, { logDir: dir });
  // saved at the moment the third call's result is in and its message not yet built (as a stop between two rounds)
  const file = path.join(dir, "research", "agent-state", "t-a1.json");
  let text = "";
  await R.until(() => {
    if (!text && R.calls.length >= 3 && R.agent.trace!.results.length > 0) {
      R.A.saveState(true);
      text = readFileSync(file, "utf8");
    }
    return !!text;
  }, 30_000);
  const saved = JSON.parse(text);
  const before = R.calls[1].messages;
  assert.equal(saved.trace.v, 1);
  assert.equal(saved.trace.turns.length, 2);
  assert.equal(saved.trace.turns.at(-1).world, null, "the last call's message is still to be built");
  assert.match(saved.trace.results[0], /^You set LENA III down at/);
  assert.deepEqual(saved.trace.mem.told.sort(), ["carrying", "cold"]);
  // a new process: the same body, a new Agent
  const R2 = lena([call("wait", { turns: 1 }), call("pick_up_baby", { person: "LENA III" })], { logDir: dir });
  writeFileSync(file, text);
  R2.A.trace = null;
  const restored = R2.A.restoreState(R2.game.world, 1);
  assert.ok(restored.st);
  assert.equal(R2.agent.trace!.turns.length, 2);
  await R2.until(() => R2.calls.length >= 2, 30_000);
  const m = R2.calls[0].messages;
  // the first request after the restart: the same opening and turns, then the pending result and the closing line
  assert.deepEqual(m.slice(0, 4), before);
  assert.equal(m[4].content, '<tool_call>\n{"name": "drop", "arguments": {}}\n</tool_call>');
  assert.match(m[5].content, /^<tool_response>\nYou set LENA III down at \(\d+, -?\d+\)\.\n(?:[\s\S]*\n)?\nHands: empty\. Food: \d+ of 20\. Heat: [a-z ]+\.\n<\/tool_response>$/);
  // what she was told before the restart is not told again
  assert.doesNotMatch(R2.calls.at(-1)!.messages.slice(4).map((x) => x.content).join("\n"), /Your arms are full while you carry her/);
  assert.doesNotMatch(m[5].content, /You were born|You are the first of/);
});

// --- a whole short life on the fake TCP game server: login, play, death

test("end to end: a founder's whole short life in trace mode on the fake game server, from login to death", async () => {
  const srv = new FakeOholServer({ speed: 24, food: 20, foodS: 600, age: 14, maxWaitMs: 0 });
  const port = await srv.start();
  const cfg = { ...config, ...traceCfg, runId: "tr", logDir: null, oholHost: "127.0.0.1", oholPort: port, memorySummary: false, memoryYears: false, thinkTurn: false, lifeStages: true, assignedFounderSurnames: false } as unknown as Config;
  const agents: Agent[] = [];
  const coord = new TurnCoordinator(srv, () => agents, { turnGameS: 2.4, timeScale: 1, decideTimeoutMs: 3000, babyIdleTurns: 1, pollMs: 5, idleMs: 10 });
  const script = [call("say", { text: "I AM LENA STONE" }, "I need a name."), call("look"), call("go", { x: 5, y: 2 }), call("eat"), call("remember", { text: "Nothing grows near where I started." }), call("use", { target: "Stone" }), call("recall")];
  const calls: { messages: ChatMessage[]; opts: ChatOptions }[] = [];
  const lines: Record<string, any>[] = [];
  const events: { kind: string; text: string; data?: any }[] = [];
  const llm = {
    overBudget: false, cutHealth: {}, isolatedCalls: 0,
    chat: async (m: ChatMessage[], o: ChatOptions = {}) => {
      calls.push({ messages: m, opts: o });
      return { text: script.shift() ?? call("wait", { turns: 1 }), promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "fake", finishReason: "stop" };
    },
  } as unknown as Llm;
  const log = { emitEvent: (kind: string, e: any) => void events.push({ kind, text: e.text, data: e.data }), write: (_f: string, l: any) => void lines.push(l), dir: null } as unknown as EventLog;
  const a = new Agent("a1", cfg, gd, llm, log, undefined, { turns: coord.link(), thinkGate: new ThinkGate(0) });
  agents.push(a);
  coord.start();
  void a.run();
  try {
    const until = async (pred: () => boolean, what: string) => {
      const end = Date.now() + 20_000;
      while (!pred()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(10);
      }
    };
    await until(() => calls.length >= 9, "nine decisions");
    const world = (i: number) => calls[i].messages.at(-1)!.content.replace(/^<tool_response>\n|\n<\/tool_response>$/g, "");
    // birth: who she is, a look, the founder's notice, the closing line
    assert.match(world(0), /^You are a woman, 14, the first of your family\. You have no first name yet\.\nYou are at \(3, 0\) on grassland\.\nPeople: nobody in view\.\nClose by: nothing\.\nWater: none in view\.\nYou are the first of your family\. Name yourself and your family by saying "I AM" and two words: your first name, then a family name\. You will remember this\.\n\nHands: empty\. Food: 20 of 20\. Heat: comfortable\.$/);
    assert.match(world(1), /^You said "I AM LENA STONE"\./);
    assert.match(world(2), /^You are at \(3, 0\) on grassland\.\nPeople: nobody in view\./);
    assert.match(world(3), /^You walked 2 tiles to \(5, 2\)\.\n\nHands/);
    assert.match(world(4), /^Nothing happened: no food you can pick by hand within 20 tiles\./);
    assert.match(world(5), /^Saved\./);
    assert.match(world(6), /^Nothing happened: you see nothing called "Stone" here; close by: |^Nothing happened: you see nothing called "Stone" here\./);
    assert.match(world(7), /^What you saved:\n1\. Nothing grows near where I started\.\n\nWhat you have learned:\n- You are the first of your family\./);
    for (let i = 0; i < 9; i++) assert.match(world(i), /Hands: empty\. Food: \d+ of 20\. Heat: comfortable\.$/);
    // one conversation for the whole life
    assert.equal(calls[8].messages.length, 18);
    assert.deepEqual(calls[8].messages.slice(0, 2), calls[0].messages);
    // death ends it; the life's records are as on the page
    const id = a.world!.selfId!;
    srv.kill(id);
    await until(() => events.some((e) => e.kind === "death"), "the death");
    assert.ok(events.some((e) => e.kind === "birth" && e.data.eve));
    assert.deepEqual(events.filter((e) => e.kind === "thought").map((e) => e.text), ["I need a name."]);
    assert.ok(events.some((e) => e.kind === "action" && /^say "I AM LENA STONE" -> said "I AM LENA STONE"/.test(e.text)));
    assert.ok(lines.filter((l) => l.observation && l.trace).length >= 9);
  } finally {
    a.stop();
    await coord.stop(100);
    await srv.crash();
  }
});

// --- through the real client: the request on the wire, and both reply shapes from the fake model server

test("on the wire: the client sends the tools and the grammar, and reads a call as text (tool_choice none) or as tool_calls (auto)", async () => {
  const { startFakeLlm } = await import("../tools/fake-llm.ts");
  const { Llm } = await import("./llm.ts");
  const fake = startFakeLlm({ vllm: true, random: () => 0.1 });
  const port = await fake.ready;
  try {
    const tools = traceTools({ age: 23, thinkTurns: 6 });
    const llm = new Llm({ ...config, llmBaseUrl: `http://127.0.0.1:${port}/v1`, llmApiKey: "x", llmModel: "base", llmStream: false, llmReasoningStyle: "vllm" } as Config);
    const messages: ChatMessage[] = [{ role: "system", content: TRACE_SYSTEM }, { role: "user", content: "You are at (0, 0) on grassland.\n\nHands: empty. Food: 9 of 20. Heat: comfortable." }];
    for (const toolChoice of ["none", "auto"] as const) {
      const r = await llm.chat(messages, traceCallOptions({ llmReplyMaxTokens: 400, llmReasoningStyle: "vllm", traceToolChoice: toolChoice, traceThought: "text" }, tools));
      const body = fake.bodies.at(-1);
      assert.deepEqual([body.tool_choice, body.parallel_tool_calls, body.max_tokens, body.chat_template_kwargs, body.response_format.type], [toolChoice, false, 400, { enable_thinking: false }, "structural_tag"]);
      assert.equal(body.tools.length, 14);
      assert.deepEqual(body.messages, messages.map((m) => ({ role: m.role, content: m.content })));
      assert.equal(Array.isArray(r.toolCalls), toolChoice === "auto");
      const p = parseTraceReply(r.text, r.toolCalls);
      assert.ok(p.ok);
      if (p.ok) assert.deepEqual([p.call.thought, p.call.name, p.call.args], ["fake model: keep eating", "eat", {}]);
      // the replay record has the request as sent (tools and grammar) and the messages
      assert.equal((r.request as any).response_format.type, "structural_tag");
      assert.equal(r.sentMessages!.length, 2);
    }
  } finally {
    fake.close();
  }
});

// --- TRACE_WIRE=native: the same conversation for a model with tool calling of its own (Claude through OpenRouter)

test("TRACE_WIRE=native: native tool messages with stable ids and cache breakpoints go on the wire; the canonical text is what is kept and logged", async () => {
  const { traceNativeMessages, traceNativeRequest } = await import("./trace.ts");
  const R = lena([
    { text: "The Stone is right there.", toolCalls: [{ id: "toolu_1", type: "function", function: { name: "use", arguments: '{"target": "Stone"}' } }], finishReason: "tool_calls" },
    { text: "", toolCalls: [{ id: "toolu_2", type: "function", function: { name: "drop", arguments: "{}" } }], finishReason: "tool_calls" },
    // words and no call: asked once more within the same decision, and that reply (a look) is the turn's call
    { text: "I have made good progress so far.", finishReason: "stop" },
    { text: "", toolCalls: [{ id: "toolu_2b", type: "function", function: { name: "look", arguments: "{}" } }], finishReason: "tool_calls" },
    // words twice: the turn is lost
    { text: "I will just look around without calling anything.", finishReason: "stop" },
    { text: "Still only words.", finishReason: "stop" },
    { text: "", toolCalls: [{ id: "toolu_3", type: "function", function: { name: "think", arguments: "{}" } }], finishReason: "tool_calls" },
  ], { traceWire: "native", llmReasoningStyle: "openrouter" });
  await R.until(() => R.calls.length >= 8 && R.thinkCalls.length >= 1, 30_000);
  const o0 = R.calls[0].opts, o2 = R.calls[2].opts;
  // the second ask: the same request plus her words and one line; in the same round; not kept in the conversation
  const ask = R.calls[3].opts.wire as any[];
  assert.equal(R.calls[3].turn, R.calls[2].turn);
  assert.deepEqual(ask.slice(-2), [{ role: "assistant", content: "I have made good progress so far." }, { role: "user", content: "You act only by calling a tool. Call one tool now." }]);
  assert.deepEqual(ask.slice(0, -2), o2.wire);
  assert.match(String(R.calls[4].messages.at(-1)!.content), /^<tool_response>\nYou are at /, "the look ran as that turn's action");
  assert.ok(!R.calls.at(-1)!.messages.some((m) => /good progress|only by calling/.test(m.content)));
  const retried = R.lines.find((l) => l.noCallRetry)!;
  assert.deepEqual([retried.firstReply, retried.canonicalReply], ["I have made good progress so far.", '<tool_call>\n{"name": "look", "arguments": {}}\n</tool_call>']);
  // the request: the same 14 tools as native definitions, one call, no grammar, no vLLM fields
  assert.deepEqual([(o0.extra as any).tool_choice, (o0.extra as any).parallel_tool_calls, (o0.extra as any).response_format, (o0.extra as any).chat_template_kwargs], ["auto", false, undefined, undefined]);
  assert.deepEqual((o0.extra as any).tools, traceTools({ age: 23, thinkTurns: 6 }));
  assert.deepEqual([o0.json, o0.noFallback, o0.maxTokens], [false, true, 400]);
  assert.deepEqual(traceNativeRequest([]), { tools: [], tool_choice: "auto", parallel_tool_calls: false });
  // the first request: the system prompt and the opening, each with a cache breakpoint
  const w0 = o0.wire as any[];
  assert.deepEqual(w0.map((m) => m.role), ["system", "user"]);
  assert.deepEqual(w0[0].content, [{ type: "text", text: TRACE_SYSTEM, cache_control: { type: "ephemeral" } }]);
  assert.equal(w0[1].content[0].text, R.calls[0].messages[1].content);
  // with history: assistant messages with one tool call each (the thought as content), tool messages with the results
  const w2 = o2.wire as any[];
  assert.deepEqual(w2.map((m) => m.role), ["system", "user", "assistant", "tool", "assistant", "tool"]);
  assert.deepEqual(w2[2], { role: "assistant", content: "The Stone is right there.", tool_calls: [{ id: "call_1", type: "function", function: { name: "use", arguments: '{"target":"Stone"}' } }] });
  assert.deepEqual([w2[3].role, w2[3].tool_call_id, w2[3].content], ["tool", "call_1", "You picked up the Stone.\n\nHands: Stone. Food: 13 of 20. Heat: very cold."]);
  assert.deepEqual([w2[4].content, w2[4].tool_calls[0].id, w2[4].tool_calls[0].function.name], [null, "call_2", "drop"]);
  // only the system prompt and the last message carry a breakpoint; what came before is the previous request, unchanged
  assert.equal(JSON.stringify(w2).split("cache_control").length - 1, 2);
  assert.match(w2[5].content[0].text, /^You put the Stone down at /);
  assert.deepEqual(w2.slice(1, 3), [...(R.calls[1].opts.wire as any[]).slice(1, 3)]);
  // the canonical conversation (what is kept, saved and logged) is the same text the vLLM route sends
  assert.deepEqual(R.calls[2].messages.map((m) => m.role), ["system", "user", "assistant", "user", "assistant", "user"]);
  assert.equal(R.calls[2].messages[2].content, 'The Stone is right there.\n<tool_call>\n{"name": "use", "arguments": {"target": "Stone"}}\n</tool_call>');
  assert.match(R.calls[2].messages[3].content, /^<tool_response>\nYou picked up the Stone\./);
  const line = R.lines.filter((l) => l.observation && l.trace)[1];
  assert.deepEqual(line.canonical, R.calls[1].messages.slice(1));
  assert.equal(line.canonicalReply, '<tool_call>\n{"name": "drop", "arguments": {}}\n</tool_call>');
  // a reply with text and no call costs the turn, as any unreadable reply does
  assert.match(String(R.calls[6].messages.at(-1)!.content), /Nothing happened: your reply could not be used \(it held no tool call\)\. Call one tool\./);
  // after a cut the ids of the turns kept do not change
  const t = emptyTrace();
  for (let i = 0; i < 8; i++) commitTurn(t, `w${i}`, `s${i}`, { thought: "", name: "look", args: {} }, { max: 4, keep: 2, years: "" });
  assert.deepEqual((traceNativeMessages("S", t, "d", { cache: false }) as any[]).filter((m) => m.role === "tool").map((m) => m.tool_call_id), t.turns.map((_, i) => `call_${t.dropped + i + 1}`));
  assert.ok(t.dropped > 0 && t.dropped + t.turns.length === 8, "the last turn is the eighth of the life");
  // the thinking turn: the canonical text conversation, no tools, the model's own extended thinking
  const th = R.thinkCalls[0];
  assert.deepEqual([(th.opts.extra as any).tools, (th.opts.extra as any).reasoning, th.opts.wire], [undefined, { max_tokens: 1400 }, undefined]);
  assert.match(String(th.messages.at(-1)!.content), /You are thinking\. Your body stands still\./);
});

// --- the token budget

test("the token budget: the window is cut before a request would not fit the model's context; the server never refuses one, ordinary or thinking", async () => {
  const { TokenGauge, fitWindow } = await import("./trace.ts");
  const g = new TokenGauge();
  assert.equal(g.estimate(10_000), Math.ceil(10_000 * 0.32 * 1.03) + 64);
  g.observe(10_000, 2_700);
  assert.equal(g.ratio, 0.27);
  g.observe(0, 5);
  assert.equal(g.ratio, 0.27, "nothing learned from a request without counts");
  // fitWindow: nothing without a limit; with one, the oldest third goes at a time until the request fits
  const t = emptyTrace();
  for (let i = 0; i < 31; i++) commitTurn(t, `w${i}`, `s${i}`, { thought: "", name: "look", args: {} }, { max: 75, keep: 50, years: "" });
  const size = () => 1000 + t.turns.length * 100;
  assert.equal(fitWindow(t, { limit: 0, budget: 400, estimate: size, years: "" }), 0);
  assert.equal(fitWindow(t, { limit: 5000, budget: 400, estimate: size, years: "" }), 0, "it fits: nothing is cut");
  assert.equal(fitWindow(t, { limit: 3500, budget: 400, estimate: size, years: "" }), 10, "30 finished turns: 10 go at once, and then it fits");
  assert.equal(t.turns.length, 21);
  assert.equal(fitWindow(t, { limit: 3500, budget: 1900, estimate: size, years: "" }), 15, "a thinking turn needs more room: cut again, a third at a time, until it fits");
  // in play: a server that holds 5,200 tokens and counts 0.27 tokens a character
  const steps = Array.from({ length: 60 }, (_, i) => (i === 40 ? call("think") : i % 3 === 0 ? call("look") : i % 3 === 1 ? call("go", { x: (i % 5) - 2, y: (i % 7) - 3 }) : call("wait", { turns: 1 })));
  const R = lena(steps, { llmMaxModelLen: 5200 }, { server: { limit: 5200, tokensPerChar: 0.27 } });
  await R.until(() => R.calls.length >= 55, 60_000);
  assert.equal(R.refused, 0, "no request was refused as too long");
  assert.ok(R.largest + 400 <= 5200, `the largest prompt was ${R.largest}`);
  assert.equal(R.thinkCalls.length, 1);
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "kept");
  // it was the budget that cut, well before TRACE_TURNS_MAX, several turns at a time
  assert.ok(R.agent.trace!.cuts >= 2 && R.agent.trace!.dropped / R.agent.trace!.cuts >= 2, JSON.stringify([R.agent.trace!.cuts, R.agent.trace!.dropped]));
  assert.ok(R.calls.every((c) => c.messages.length < 2 + 2 * 75), "never as long as TRACE_TURNS_MAX allows");
  assert.ok(!R.lines.some((l) => l.error || l.contextTrimmed));
});

test("a thinking call refused as too long is made once more on a shorter window", async () => {
  // the agent believes the model holds far more than the server does, so only the refusal can tell it
  const R = lena([...Array.from({ length: 12 }, () => call("look")), call("think"), call("wait", { turns: 1 })], { llmMaxModelLen: 100_000 }, { server: { limit: 5400, tokensPerChar: 0.27 } });
  await R.until(() => R.calls.length >= 14, 60_000);
  assert.equal(R.thinkCalls.length, 2, "refused once, then asked again");
  assert.ok(R.thinkCalls[1].messages.length < R.thinkCalls[0].messages.length);
  assert.equal(R.lines.find((l) => l.kind === "think")!.outcome, "kept");
  assert.match(String(R.calls.at(-1)!.messages.at(-1)!.content) + String(R.calls.at(-2)!.messages.at(-1)!.content), /You thought for 6 turns\./);
});

test("use: a name sent with coordinates means the name, unless such a thing is at the coordinates; an item is ignored", async () => {
  // the Stone is at (0, 1); she stands at (0, 0)
  const R = lena([call("use", { target: "Stone", x: 0, y: 0, item: "Stone" }), call("drop"), call("use", { target: "Onion", x: 6, y: 6 }), call("wait", { turns: 1 })]);
  await R.until(() => R.calls.length >= 4, 30_000);
  assert.equal(body(R, 1).split("\n")[0], "You picked up the Stone.", "her own tile was sent with the name: the name wins");
  assert.match(body(R, 3), /^You walked \d+ tiles to \(\d, \d\) and ate|^You walked \d+ tiles to \(\d, \d\) and picked up the Wild Onion/, "the coordinates point at a Wild Onion: that one, not the nearer one");
  assert.deepEqual([R.events.find((e) => e.kind === "action")!.data.action.x, R.events.find((e) => e.kind === "action")!.data.action.y], [0, 1]);
  const third = R.events.filter((e) => e.kind === "action")[2];
  assert.deepEqual([third.data.action.x, third.data.action.y], [6, 6]);
});

test("hunger is told when it happens: at half and at a quarter of her food, each time it falls there; the reflex's meal is reported as it went", async () => {
  const R = lena([call("wait", { turns: 1 }), call("wait", { turns: 1 }), call("wait", { turns: 1 }), call("eat"), call("wait", { turns: 1 }), call("wait", { turns: 1 }), call("wait", { turns: 1 })]);
  const g = R.game, w = g.world;
  // (the rig has no connection: the agent's check after each server message is called by hand)
  const food = (n: number) => {
    g.food = n;
    w.handle((g as any).fx());
    R.A.checkWorld(w);
  };
  R.A.checkWorld(w);
  R.coord.start();
  const upTo = async (n: number) => {
    const end = Date.now() + 15_000;
    while (R.calls.length < n && Date.now() < end) await sleep(5);
  };
  await upTo(1);
  food(10);
  await upTo(2);
  assert.match(body(R, 1), /^You waited 1 turn\.\nYou are getting hungry: your food is down to 10 of 20\. eat picks and eats the nearest food\.\n\nHands: empty\. Food: 10 of 20\./);
  assert.doesNotMatch(body(R, 1), /Meanwhile|fell to half/);
  food(5);
  await upTo(3);
  assert.match(body(R, 2), /^(You waited 1 turn\.|You waited 0 of 1 turn and were woken\.|Nothing happened: you did not wait: something had just happened\.)\nYou are very hungry: 5 of 20\. Eat now\.\n\nHands: empty\. Food: 5 of 20\./);
  await upTo(4);
  assert.doesNotMatch(body(R, 3), /hungry/, "told when it happens, not every turn");
  // she eats, goes above half, and falls to half again: told again
  await upTo(5);
  assert.match(body(R, 4), /ate a Wild Onion/);
  food(20);
  await upTo(6);
  food(9);
  await upTo(7);
  assert.match(R.calls.slice(5, 7).map((_, k) => body(R, 5 + k)).join("\n"), /You are getting hungry: your food is down to 9 of 20\./);
  await R.coord.stop();
});

// --- from the review of 58f97af

test("a carried baby reads that she is carried: her mother is 'carrying you', and a move in her arms is not 'You walked'", async () => {
  const R = traceRig({
    gd, players: [{ id: 1, x: 0, y: 0, age: 1.5, held: 0, female: true, motherId: 2 }, { id: 2, x: 0, y: 0, age: 25, held: -1, female: true }],
    food: 5, decisions: [call("wait", { turns: 1 }), call("look"), call("wait", { turns: 1 })],
  });
  const g = R.game, w = g.world;
  w.players.get(2)!.name = "LENA KRETZSCHMER";
  w.names.set(2, "LENA KRETZSCHMER");
  R.A.acq.sync(w);
  R.coord.start();
  const upTo = async (n: number) => {
    const end = Date.now() + 15_000;
    while (R.calls.length < n && Date.now() < end) await sleep(5);
  };
  await upTo(1);
  assert.match(body(R, 0), /\nYou are at \(0, 0\) on grassland, in the arms of LENA\.\nPeople: LENA \(your mother, 25\) beside you, carrying you\.\n/);
  assert.doesNotMatch(body(R, 0), /sister|carrying a baby|carrying LENA/);
  await upTo(3);
  await R.coord.stop();
  void g;
  // the look lists nobody twice
  assert.equal(body(R, 2).split("LENA (your mother").length - 1, 1);
  // a move while in her arms (her mother walked during the baby's own turn) is being carried, not walking
  assert.equal(resultText('say "F"', 'said "F"', { action: { type: "say" }, from: [0, 0], to: [6, 0], carriedBy: "LENA" }), 'LENA carried you 6 tiles to (6, 0). You said "F".');
  assert.equal(resultText("wait 2 turns", "waited 2 turns", { action: { type: "wait" }, from: [0, 0], to: [6, 0], carriedBy: "the woman with the white poppy" }), "The woman with the white poppy carried you 6 tiles to (6, 0). You waited 2 turns.");
  assert.equal(resultText("wait 2 turns", "waited 2 turns", { action: { type: "wait" }, from: [0, 0], to: [0, 0], carriedBy: "LENA" }), "You waited 2 turns.");
});

test("go by name: a thing of that name before a person wearing that flower; the result says what was reached", async () => {
  // LENA III wears a blue milkweed and lies on her tile; a Milkweed grows 6 tiles east
  const R = lena([call("go", { target: "Milkweed" }), call("go", { target: "blue milkweed" }), call("go", { target: "LENA II" }), call("go", { target: "Maple Tree" }), call("go", { target: "Maple Tree" }), call("wait", { turns: 1 })], {}, { tiles: [[6, 0, "Milkweed"], [0, -2, "Maple Tree"], [0, 1, "Stone"]] });
  await R.until(() => R.calls.length >= 6, 30_000);
  assert.equal(body(R, 1).split("\n")[0], "You walked 6 tiles to the Milkweed at (6, 0).");
  assert.equal(body(R, 2).split("\n")[0], "You walked 6 tiles to LENA III at (0, 0).", "written as a flower, it is the person");
  assert.equal(body(R, 3).split("\n")[0], "You walked 8 tiles to LENA II at (8, 0).");
  assert.match(body(R, 4), /^You walked \d+ tiles? to the Maple Tree\. You are next to it, at \(-?\d, -?\d\)\./);
  assert.match(body(R, 5), /^You are already next to the Maple Tree\.|^You are already at the Maple Tree/);
});

test("the goal is in every opening message: after a cut she still reads it, without recall", async () => {
  const steps = [call("set_goal", { text: "Make a Stone Hatchet." }), ...Array.from({ length: 9 }, () => call("wait", { turns: 1 }))];
  const R = lena(steps, { traceTurnsMax: 4, traceTurnsKeep: 2 });
  await R.until(() => R.calls.length >= 9, 30_000);
  const cutCall = R.calls.find((c, i) => i > 0 && c.messages.length < R.calls[i - 1].messages.length)!;
  assert.match(cutCall.messages[1].content, /^You are LENA KRETZSCHMER, 23, the first of the Kretzschmer family\. You wear a purple lily in your hair\.\nYour goal, set at 23: Make a Stone Hatchet\.\nYou are at /);
  // not every turn: the goal text is in the opening and nowhere else once the set_goal call has left the window
  assert.equal(cutCall.messages.map((m) => m.content).join("\n").split("Make a Stone Hatchet.").length - 1, 1);
  assert.doesNotMatch(R.calls[0].messages[1].content, /Your goal/, "no goal yet: no line");
});

test("review wordings: who was picked up, kinds of thing, names ending in a bracket, long hints, notes fading at 3, baskets, the weapon notice", async () => {
  const { seenClause, noticesDue, emptyMemory, thingsText } = await import("./traceview.ts");
  // a change whose new name ends in a bracket is still read as a change (no raw arrows)
  assert.equal(resultText("use", "use: tile (3,4) Sapling -> Maple Tree (with branch)", { action: { type: "use" }, heldBefore: "Bowl of Water" }), "You used the Bowl of Water on the Sapling. It became a Maple Tree (with branch).");
  assert.doesNotMatch(resultText("use", "use: tile (3,4) Sapling -> Maple Tree (with branch); holding Shovel -> Shovel (2/3 left)", { action: { type: "use" } }), /->|tile \(/);
  assert.equal(resultText("wait 3 turns", "waited 1 of 3 turns before play was interrupted", { action: { type: "wait" } }), "You waited 1 of 3 turns.");
  assert.equal(resultText("think", "your thoughts did not come together (expected one complete JSON object); nothing was kept"), "Your thoughts did not come together. Nothing was kept.");
  // the hint after a use that did nothing: the first two things that work, without the long notes
  assert.equal(resultText("use", "use at (0,-2): nothing happened (a Leaf does nothing on a Maple Tree; what works on it: bare hands (you get Leaf); a Steel Axe (not found in the wild: it is made; you get Steel Axe (4/5 left), it becomes Chopped Tree - Hungry Work); a Shears (not found in the wild: it is made; you get Shears with Maple Cutting))", { action: { type: "use" } }),
    "Nothing happened: a Leaf does nothing on a Maple Tree. What works on it: bare hands (you get Leaf); a Steel Axe (you get Steel Axe, it becomes Chopped Tree - Hungry Work).");
  assert.match(thingsText([0, 0], [thing("A", 1, 0), thing("B", 2, 0)], 1), /And 1 more kind of thing: look shows them all\.$/);
  assert.match(thingsText([0, 0], [thing("A", 1, 0), thing("B", 2, 0), thing("C", 3, 0)], 1), /And 2 more kinds of thing/);
  // "Basket" is a Basket, not a Basket of Soil; a grave is still found by its kind
  assert.deepEqual(chooseThing("Basket", [thing("Basket of Soil", 1, 0), thing("Basket", 3, 0)]), { kind: "one", thing: thing("Basket", 3, 0) });
  assert.equal(nameMatch("Basket", "Basket of Soil"), 1);
  assert.equal(nameMatch("Fresh Grave", "Fresh Grave of LENA STONE - your mother"), 2);
  assert.equal(NOTICE.babyYearsFade, "What you saved and the goal you set in your baby years have faded.");
  // in play: a mother picks her up (told as "picked you up"); a Snowball is no weapon, a Knife is
  const R = traceRig({ gd, players: [{ id: 1, x: 0, y: 0, age: 20, held: 0, female: true }, { id: 2, x: 1, y: 0, age: 30, held: 0, female: true }], tiles: [[0, 1, "Snowball"], [1, 1, "Knife"]], decisions: [] });
  const c = R.A.viewCtx(R.game.world);
  assert.equal(seenClause(c, { t: 0, kind: "baby", text: "{0} picked up {1}", people: [{ id: 2 }, { id: 1 }] }), "The woman beside you picked you up.");
  assert.equal(seenClause(c, { t: 0, kind: "baby", text: "{0} put down {1}", people: [{ id: 2 }, { id: 1 }] }), "The woman beside you put you down.");
  const due = (held: string) => {
    R.game.world.self!.held = { id: gd.idByName(held)!, contained: [] };
    return noticesDue(c, emptyMemory(), { newLife: false, alerts: [], heard: [], foreign: () => false, assignedSurnames: false }).notices.map((n) => n.key);
  };
  assert.deepEqual(due("Snowball"), []);
  assert.deepEqual(due("Knife"), ["weapon"]);
});

test("Now in view stays short: kinds she has not been told of, a few of them, and her own things when she comes back to them", async () => {
  const names = ["Stone", "Sharp Stone", "Basket", "Flint", "Wild Onion", "Milkweed", "Sapling", "Burdock", "Clay", "Round Stone"];
  const far: [number, number, string][] = names.filter((n) => gd.idByName(n)).map((n, i) => [18 + (i % 4), -2 + Math.floor(i / 4), n]);
  const R = lena([call("use", { target: "Stone" }), call("go", { x: 3, y: 0 }), call("drop"), call("go", { x: 16, y: 0 }), call("go", { x: 3, y: 2 }), call("go", { x: 16, y: 0 }), call("wait", { turns: 1 })], {}, { tiles: [[0, 1, "Stone"], ...far] });
  await R.until(() => R.calls.length >= 7, 30_000);
  assert.doesNotMatch(body(R, 3), /Now in view: .*Stone .*where you left it/, "just put down: not news");
  // walking east: many kinds at once, five named and the rest counted
  const east = body(R, 4).split("\n").find((l) => l.startsWith("Now in view:"))!;
  assert.ok(east, body(R, 4));
  assert.equal(east.split(". ").filter((x) => /\d+ (north|south|east|west)/.test(x)).length, 5, east);
  assert.match(east, /And \d more kinds? of thing: look shows them all\.$/);
  // back to where she left the Stone: said, as hers
  assert.match(body(R, 5), /Now in view: .*Stone \d [a-z-]+, where you left it\./);
  // east again: the kinds she was told of are not listed a second time
  const again = body(R, 6).split("\n").find((l) => l.startsWith("Now in view:")) ?? "";
  for (const k of east.match(/[A-Z][A-Za-z ]+(?= \d)/g) ?? []) assert.ok(!again.includes(`${k} `) || /where you left it/.test(again), `${k} told twice: ${again}`);
});

test("the recovery probe in trace mode is a trace decision, valid when the reply is one tool call", async () => {
  const { traceProbeRequest } = await import("./agent.ts");
  const p = traceProbeRequest({ ...traceCfg } as never);
  assert.equal(p.messages[0].content, TRACE_SYSTEM);
  assert.equal((p.opts.extra as any).response_format.type, "structural_tag");
  assert.ok((p.opts.extra as any).tools.some((t: any) => t.function.name === "jump") && (p.opts.extra as any).tools.some((t: any) => t.function.name === "pick_up_baby"));
  const res = (text: string) => ({ text, promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 1, model: "m", finishReason: "stop" });
  assert.equal(p.valid(res(call("eat", {}, "I am hungry."))), true);
  assert.equal(p.valid(res('{"thought":"x","action":{"type":"forage"}}')), false, "the page's JSON is not a trace reply");
  assert.equal(p.valid(res(call("fly"))), false);
  // the latest real conversation is used when there is one; the native wire sends native tool definitions
  const sample: ChatMessage[] = [{ role: "system", content: TRACE_SYSTEM }, { role: "user", content: "opening" }];
  assert.equal(traceProbeRequest({ ...traceCfg } as never, sample).messages, sample);
  assert.deepEqual([(traceProbeRequest({ ...traceCfg, traceWire: "native" } as never).opts.extra as any).tool_choice, (traceProbeRequest({ ...traceCfg, traceWire: "native" } as never).opts.extra as any).response_format], ["auto", undefined]);
});

test("a look in a dense place: the eight nearest kinds with their place, the rest by name; nobody is 'standing still'", async () => {
  const kinds = ["Stone", "Sharp Stone", "Basket", "Flint", "Wild Onion", "Milkweed", "Sapling", "Burdock", "Clay", "Round Stone", "Big Hard Rock", "Tule Reeds"].filter((n) => gd.idByName(n));
  const R = lena([call("look"), call("go", { target: kinds.at(-1)! })], {}, { tiles: kinds.map((n, i) => [1 + (i % 6), 1 + Math.floor(i / 6), n] as [number, number, string]) });
  await R.until(() => R.calls.length >= 3, 30_000);
  const look = body(R, 1);
  const close = look.split("\n").find((l) => l.startsWith("Close by: "))!;
  const far = look.split("\n").find((l) => l.startsWith("Farther off: "))!;
  assert.equal(close.split(/\d (?:north|south|east|west)/).length - 1, 8, close);
  assert.equal(far.replace(/^Farther off: |\.$/g, "").split(", ").length, kinds.length - 8, far);
  assert.doesNotMatch(look, /standing still/);
  // a kind named only as farther off can be walked to by name
  assert.match(body(R, 2), new RegExp(`^You walked \\d+ tiles? to the ${kinds.at(-1)}( at \\(|\\. You are next to it)`));
});

test("TRACE_NATIVE_TOOL_CHOICE=required: the first request requires a call; refused, it is asked again with auto; ignored, the second ask follows", async () => {
  const { traceNativeRequest } = await import("./trace.ts");
  assert.deepEqual(traceNativeRequest([], "required"), { tools: [], tool_choice: "required", parallel_tool_calls: false });
  const toolCall = (id: string, name: string, args = "{}") => ({ text: "", toolCalls: [{ id, type: "function", function: { name, arguments: args } }], finishReason: "tool_calls" });
  // a provider that takes it, then ignores it once (words alone): the second ask, still within the same decision
  const R = lena([toolCall("t1", "look"), { text: "All is well here.", finishReason: "stop" }, toolCall("t2", "drop"), toolCall("t3", "look")], { traceWire: "native", traceNativeToolChoice: "required", llmReasoningStyle: "openrouter" });
  await R.until(() => R.calls.length >= 5, 30_000);
  assert.deepEqual(R.calls.slice(0, 4).map((x) => (x.opts.extra as any).tool_choice), ["required", "required", "required", "required"]);
  assert.equal(R.calls[2].turn, R.calls[1].turn);
  assert.deepEqual((R.calls[2].opts.wire as any[]).slice(-2), [{ role: "assistant", content: "All is well here." }, { role: "user", content: "You act only by calling a tool. Call one tool now." }]);
  assert.equal(R.lines.filter((l) => l.noCallRetry).length, 1);
  assert.ok(!R.lines.some((l) => l.toolChoiceRefused));
  // a provider that refuses it (Anthropic's answer for Claude Sonnet 5.5): the same request with auto, in the same
  // round, and auto from then on; the turn is not lost
  const refusal = new LlmHttpError(400, "tool_choice: type tool and any are not supported for this model");
  const S = lena([{ text: "", fail: refusal }, toolCall("t1", "look"), { text: "Only words.", finishReason: "stop" }, toolCall("t2", "drop"), toolCall("t3", "look")], { traceWire: "native", traceNativeToolChoice: "required", llmReasoningStyle: "openrouter" });
  await S.until(() => S.calls.length >= 6, 30_000);
  assert.deepEqual(S.calls.slice(0, 5).map((x) => (x.opts.extra as any).tool_choice), ["required", "auto", "auto", "auto", "auto"]);
  assert.equal(S.calls[1].turn, S.calls[0].turn);
  assert.deepEqual(S.calls[1].opts.wire, S.calls[0].opts.wire, "the same messages");
  const first = S.lines.find((l) => l.observation)!;
  assert.match(first.toolChoiceRefused, /^HTTP 400: .*not supported for this model/);
  assert.equal(first.canonicalReply, '<tool_call>\n{"name": "look", "arguments": {}}\n</tool_call>');
  assert.equal(S.lines.filter((l) => l.error).length, 0, "no failed decision");
  assert.equal(S.lines.filter((l) => l.toolChoiceRefused).length, 1);
  // the second ask is still the fallback after the refusal
  assert.equal(S.calls[3].turn, S.calls[2].turn);
  assert.equal((S.calls[3].opts.wire as any[]).at(-1).content, "You act only by calling a tool. Call one tool now.");
});
