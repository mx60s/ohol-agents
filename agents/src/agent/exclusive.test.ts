// EXCLUSIVE_ACTIONS: exercise the complete decision boundary, including the model's next observation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { Body } from "../game/body.ts";
import { Agent } from "./agent.ts";
import { checkExclusiveAction, parseExclusiveReply, parseReply } from "./reply.ts";
import { decisionQuestion } from "./prompt.ts";
import { NUDGED_REPLY_FORMAT } from "./thinknudge.ts";
import { GOAL_REMINDER_TEXT } from "../tools/goal-reminder.ts";
import { readThinkReply } from "./thinkturn.ts";
import { ReplyQuality } from "./replyquality.ts";
import type { Config } from "../config.ts";
import type { EventLog } from "../events.ts";
import type { Llm, ChatMessage, ChatOptions } from "./llm.ts";

test("one complete JSON object, with no silent recovery of a second choice or duplicate keys", () => {
  const go = '{"action":{"type":"go","x":3,"y":4}}';
  const wait = '{"action":{"type":"wait"}}';
  for (const raw of [
    go + wait, "[" + go + "]", "[" + go + "," + wait + "]", go.slice(0, -1),
    '{"action":{"type":"wait"},"action":{"type":"eat"}}',
    '{"action":{"type":"eat","t\\u0079pe":"wait"}}',
  ]) assert.equal(parseExclusiveReply(raw).ok, false, raw);
  assert.equal(parseReply(go + wait).ok, true, "old parser still tolerates drafts");
  const words = { thought: 'I saw "action": { and }', action: { type: "say", text: "Try <think> now" } };
  assert.deepEqual(parseExclusiveReply("<think>draft " + go + "</think>" + JSON.stringify(words)), { ok: true, value: words });
});

test("one choice, optional thought, with the same availability checks as game actions", () => {
  const go = { type: "go", x: 3, y: 4 };
  const think = { type: "think" };
  const say = { type: "say", text: "HELLO" };
  for (const action of [go, think, say, { type: "goal", text: "Cook" }, { type: "remember", text: "Lily is my sister" },
    { type: "forget", number: 1 }, { type: "search", what: "" }, { type: "use", x: 1, y: 0, item: "Clay" },
    { type: "drop", worn: 2 }, { type: "feed", person: 3 }, { type: "forage" }]) {
    assert.deepEqual(checkExclusiveAction({ action }, false, true), { action });
    assert.deepEqual(checkExclusiveAction({ ...action }, false, true), { action });
    assert.deepEqual(checkExclusiveAction({ ...action, thought: "One thing" }, false, true), { action });
    assert.deepEqual(checkExclusiveAction({ thought: "I can do this.", action }, false, true), { action });
  }
  assert.ok("error" in checkExclusiveAction({ action: think }, false, false));
  assert.ok("error" in checkExclusiveAction(think, false, false));
  assert.ok("error" in checkExclusiveAction({ action: { type: "craft", item: "Thread" } }, false));
  assert.ok("action" in checkExclusiveAction({ issue: "No way out", action: go }, false, false, true));
  for (const bad of [
    {}, { thought: "I should move" }, { action: "eat" }, { type: "eat", say: "hi" }, { type: "think", goal: "build" }, { ...go, action: say }, { action: go, issue: "hidden" },
    { action: go, thought: [1] }, { action: go, say: "HELLO" }, { action: go, goal: "Cook" },
    { action: go, remember: ["food"] }, { action: go, forget: 1 }, { action: [go] }, { actions: [go] },
    { action: go, actions: [go] }, { action: { type: "actions", steps: [go, say] } },
    { action: { ...go, say: "HELLO" } }, { action: { ...think, goal: "Cook" } },
    { action: { ...say, text: "  " } }, { action: { type: "goal", text: "\u200B" } },
    { action: { type: "remember", text: ["a", "b"] } }, { action: { type: "forget", number: [1, 2] } },
    { action: { type: "forget", number: 1.5 } }, { action: { type: "forget", number: 0 } },
    { action: { type: "drop", x: 2, y: 1, worn: 2 } }, { action: { type: "give", person: 1, x: 2, y: 1 } },
    { action: { type: "forage", x: 2 } }, { action: { type: "use", x: 1, y: { say: "x" } } },
  ]) assert.ok("error" in checkExclusiveAction(bad, false, true), JSON.stringify(bad));
});

test("when memory saves are enabled, a thinking reply may combine a thought, a goal and memories", () => {
  for (const reply of [{ thought: "Talk with Lily" }, { goal: "Cook" }, { remember: "Lily is my sister" }, { goal: "Cook", remember: "Lily is hungry" }]) {
    const r = readThinkReply(JSON.stringify(reply), 1, true);
    assert.ok(r.ok);
    assert.equal(r.thought, reply.thought ?? null);
    assert.equal(r.goal, reply.goal ?? null);
    assert.deepEqual(r.remember, reply.remember ? [reply.remember] : []);
  }
  const capped = readThinkReply('{"remember":["east","west","north"]}', 2, true);
  assert.ok(capped.ok);
  assert.deepEqual(capped.remember, ["east", "west"]);
  assert.equal(capped.rememberDropped, 1);
  for (const limit of [0, -1]) {
    const goalOnly = readThinkReply('{"goal":"Cook"}', limit, true);
    assert.ok(goalOnly.ok);
    assert.equal(goalOnly.rememberDropped, 0);
    assert.equal(readThinkReply('{"remember":"Lily is hungry"}', limit, true).ok, false);
  }
});

test("the pilot requires a nonempty text goal after cleaning, even when a thought is present", () => {
  for (const goal of [undefined, null, "", "  \n\t ", " \u200b\u2060", 12, ["Cook"], { text: "Cook" }]) {
    const text = JSON.stringify({ thought: "We need food.", goal });
    const result = readThinkReply(text, 0, true);
    assert.ok(!result.ok, text);
    assert.match(result.reason, /goal/);
  }
  const cleaned = readThinkReply('{"goal":"  Cook\\nfood  "}', 0, true);
  assert.ok(cleaned.ok);
  assert.equal(cleaned.goal, "Cook food");
  assert.equal(cleaned.thought, null);
  assert.ok(readThinkReply('{"thought":"We need food."}', 0, false).ok);
});

test("a malformed thinking reply or a second action invalidates the entire reply", () => {
  for (const extra of [
    { action: { type: "wait" } }, { actions: [] }, { type: "go" }, { say: "Hi" }, { forget: 1 },
    { goal: { text: "Cook" } }, { thought: 7 }, { remember: { text: "Cook", say: "Hi" } },
    { remember: ["Lily is hungry", { action: { type: "eat" } }] },
  ]) {
    const text = JSON.stringify({ thought: "Talk with Lily", goal: "Cook", ...extra });
    assert.equal(readThinkReply(text, 1, true).ok, false, text);
  }
  for (const text of ['{}', '{"thought":"  ","goal":"\\u200b","remember":[]}', '{"goal":"Cook","goal":"Sleep"}', '{"goal":"Cook"}{"thought":"Rest"}']) {
    assert.equal(readThinkReply(text, 1, true).ok, false, text);
  }
});

const gd = new GameData();
function rig(thinkReply?: string, thinkRememberMax = 0, thinkCooldownTurns = 25) {
  const game = new FakeGame(gd);
  game.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  game.setTile(1, 0, gd.idByName("Stone")!);
  game.start();
  const events: { kind: string; data?: Record<string, unknown> }[] = [];
  const calls: string[] = [], logged: Record<string, unknown>[] = [];
  const log = {
    emitEvent: (kind: string, e: { data?: Record<string, unknown> }) => events.push({ kind, data: e.data }),
    write: (file: string, line: Record<string, unknown>) => { if (file === "llm.jsonl") logged.push(line); },
  } as unknown as EventLog;
  let text = "";
  const replyQuality = new ReplyQuality();
  const llm = {
    overBudget: false, replyQuality, chat: async (messages: ChatMessage[], opts: ChatOptions = {}) => {
      calls.push(String(messages.at(-1)!.content));
      return { text: opts.isolated ? thinkReply : text, promptTokens: 0, completionTokens: 0, latencyMs: 1, model: "fake", costUsd: 0, finishReason: "stop" };
    },
  } as unknown as Llm;
  const cfg = {
    runId: "exclusive", llmModel: "fake", llmReasoningCap: false, llmDecisionMaxTokens: 800,
    decisionCycleMs: 300, memoryMode: "per-life", exclusiveActions: true, actionList: false, craftMacro: false,
    turnClock: !!thinkReply, turnGameS: 2.4, timeScale: 1, thinkTurn: !!thinkReply, thinkTurns: 6, thinkCooldownTurns,
    thinkTokens: 1800, thinkAnswerTokens: 500, thinkModel: "route", thinkDeadlineMs: 5000, thinkRememberMax,
  } as unknown as Config;
  let round = 1;
  const turns = thinkReply ? {
    now: Date.now, n: () => round, acts: () => round, actWindow: async () => {}, turns: async (n: number) => n,
    actWindows: async (n: number) => { round += n; return n; },
  } : undefined;
  const agent = new Agent("a1", cfg, gd, llm, log, undefined, { turns });
  const A = agent as unknown as Record<string, any>;
  A.world = game.world;
  A.conn = { closed: false, close() {} };
  A.body = new Body(game.conn, game.world, gd);
  const turn = async (reply: string | object) => {
    text = typeof reply === "string" ? reply : JSON.stringify(reply);
    const plan = await agent.decideTurn();
    assert.ok(plan);
    await agent.actTurn(plan);
  };
  return { A, agent, game, logged, calls, events, turn, replyQuality };
}

test("long pilot goals survive both return paths and the next prompt, while speech and memories stay bounded", async () => {
  const goal = "Gather food and keep my family warm. ".repeat(10).trim();
  const capped = goal.slice(0, 199) + "…";
  const ordinary = rig();
  await ordinary.turn({ action: { type: "goal", text: goal } });
  await ordinary.turn({ action: { type: "remember", text: goal } });
  assert.equal(ordinary.agent.goal, goal);
  assert.ok(ordinary.calls[1].split("\n").some((s) => s.startsWith("Your current goal") && s.endsWith(goal)));
  assert.equal(ordinary.A.kept.entries[0].text, capped);
  assert.deepEqual(checkExclusiveAction({ action: { type: "say", text: goal } }, false), { action: { type: "say", text: capped } });

  const reply = JSON.stringify({ goal, remember: goal });
  const thinking = rig(reply, 1);
  await thinking.turn({ action: { type: "think" } });
  await thinking.agent.awaitReturn();
  await thinking.turn({ action: { type: "wait", turns: 1 } });
  assert.equal(thinking.agent.goal, goal);
  assert.ok(thinking.calls[2].split("\n").some((s) => s.startsWith("Your current goal") && s.endsWith(goal)));
  assert.equal(thinking.A.kept.entries[0].text, capped);
  const control = readThinkReply(reply, 1, false);
  assert.ok(control.ok);
  assert.equal(control.goal, capped);
});

test("completed pilot thinking requires a goal on either return path and only a separate action saves a note", async () => {
  const oldGoal = "Find a place to settle.";
  const thought = "The pond is near fruit trees.";
  const goal = "Make a home where my family can eat reliably. First check the berry bushes near the pond. If there is enough fruit for everyone, bring my sister there and show her the route. Otherwise check the meadow to the east before we move.";
  const remember = "The pond is north of the meadow.";
  assert.ok(goal.length > 200);
  for (const interrupted of [false, true]) for (const reply of [
    { goal }, { thought, goal }, { thought, goal: oldGoal }, { thought }, { thought, goal: "\u200b" }, { thought, goal, remember },
  ]) {
    const r = rig(JSON.stringify(reply));
    await r.turn({ action: { type: "goal", text: oldGoal } });
    r.A.goalSetAt -= 6000; // make an unwanted timestamp reset visible even when the fake clock has not ticked
    const stamp = r.A.goalSetAt;
    await r.turn({ action: { type: "think" } });
    await r.A.thinkJob.promise;
    if (interrupted) r.agent.noteSalient({ reason: "a baby is born", t: Date.now(), urgent: true });
    await r.agent.awaitReturn();
    const changed = reply.goal === goal && !reply.remember;
    const valid = changed || reply.goal === oldGoal;
    assert.equal(r.agent.goal, changed ? goal : oldGoal);
    if (changed) assert.ok(r.A.goalSetAt > stamp);
    else assert.equal(r.A.goalSetAt, stamp);
    assert.equal(r.A.lastThought, valid && reply.thought ? thought : null);
    assert.equal(r.A.kept.entries.length, 0);
    const result = r.logged.find((row) => row.kind === "think")!;
    assert.equal(result.outcome, interrupted ? (valid ? "interrupted-kept" : "interrupted") : (valid ? "kept" : "unreadable"));
    if (!valid) assert.equal(result.set, undefined);
    else assert.deepEqual(result.set, { thought: reply.thought ?? null, goal: changed ? goal : null, remember: [] });
    await r.turn({ action: { type: "remember", text: remember } });
    assert.ok(r.calls.at(-1)!.includes(changed ? goal : oldGoal));
    assert.deepEqual(r.A.kept.entries.map((e: { text: string }) => e.text), [remember]);
  }
});

test("when enabled, a finished thinking response can set a goal and a memory on return or early interruption", async () => {
  for (const interrupted of [false, true]) for (const extraAction of [false, true]) {
    const thought = "I should collect berries to feed my sister.";
    const goal = "Get berries", remember = "My sister needs food";
    const r = rig(JSON.stringify({ thought, goal, remember, ...(extraAction ? { action: { type: "say", text: "Hi" } } : {}) }), 1);
    r.A.cfg.obsTrims = true;
    await r.turn({ action: { type: "think" } });
    assert.equal(r.agent.returning(), true);
    await r.A.thinkJob.promise; // the call finished before the return (or an urgent event)
    r.A.thinkJob.obsWorldT -= 6000; // distinguish the starting observation from the time of the return
    assert.equal(r.A.lastThought, null);
    assert.equal(r.A.goal, null);
    assert.equal(r.A.kept.entries.length, 0);
    if (interrupted) r.agent.noteSalient({ reason: "a baby is born", t: Date.now(), urgent: true });
    await r.agent.awaitReturn();
    assert.equal(r.agent.returning(), false);
    assert.equal(r.A.goal, extraAction ? null : goal);
    assert.deepEqual(r.A.kept.entries.map((e: { text: string }) => e.text), extraAction ? [] : [remember]);
    assert.equal(r.A.lastThought, extraAction ? null : thought);
    const finished = r.logged.find((x) => x.kind === "think")!;
    assert.equal(finished.roundsOut, 6);
    assert.equal(finished.outcome, interrupted ? (extraAction ? "interrupted" : "interrupted-kept") : (extraAction ? "unreadable" : "kept"));
    assert.deepEqual(finished.set, extraAction ? undefined : { thought, goal, remember: [remember] });
    await r.turn({ action: { type: "wait", turns: 1 } });
    assert.equal(r.calls.length, 3);
    for (const s of [thought, goal, remember]) assert.equal(r.calls[2].includes(s), !extraAction);
    if (!extraAction) {
      assert.equal(r.A.kept.entries[0].t, r.A.goalSetAt);
      assert.equal(r.A.recentThoughts.at(-1).t, r.A.goalSetAt);
      assert.equal(r.calls[2].split(remember).length - 1, 1);
      assert.match(r.calls[2], /remember \(see memory 1\) -> kept/);
      assert.equal(r.A.history.at(-2).action, `remember "${remember}"`);
    }
    assert.equal(r.game.sent.length, 0);
  }
});

test("each goal, note, speech and body action spends one turn, produces one result, and is visible next turn", async () => {
  const { A, game, logged, calls, events, turn } = rig();
  A.repeatRun = { key: "wait", desc: "waiting", n: 4 };
  const goal = { type: "goal", text: "Start a fire" };
  await turn({ thought: "We need warmth.", action: goal });
  assert.equal(A.goal, goal.text);
  assert.equal(A.repeatRun, null);
  assert.equal(A.history.length, 1);
  assert.equal(A.lastThought, "We need warmth.");
  const stamp = A.goalSetAt;
  await turn({ action: goal });
  assert.equal(A.goalSetAt, stamp);
  assert.match(calls[1], /Your current goal.*Start a fire/);
  assert.deepEqual(events.filter((e) => e.kind === "action").map((e) => e.data?.goalChanged), [true, false]);
  await turn({ action: { type: "remember", text: "Fire needs fuel" } });
  assert.equal(A.kept.entries.length, 1);
  await turn({ action: { type: "forget", number: 1 } });
  assert.match(calls[3], /Fire needs fuel/);
  assert.equal(A.kept.entries.length, 0);
  assert.equal(game.sent.length, 0);
  await turn({ action: { type: "say", text: "HELLO" } });
  assert.equal(game.sent.filter((s) => s.startsWith("SAY")).length, 1);
  await turn({ action: { type: "use", x: 1, y: 0 } });
  assert.equal(game.world.self!.held.id, gd.idByName("Stone"));
  assert.equal(A.history.length, 6);
  assert.equal(events.filter((e) => e.kind === "action").length, 6);
  assert.equal(events.filter((e) => e.kind === "thought").length, 1);
  assert.equal(logged.length, 6);
  assert.ok(logged.every((x) => x.exclusiveActions === true));
  assert.ok(calls.every((c) => c.endsWith(decisionQuestion(true))));
});

test("an invalid combination is rejected before any effect, including a thought or a deferred utterance", async () => {
  const { A, game, turn, events, calls, replyQuality } = rig();
  await turn({ action: { type: "remember", text: "Keep this" } });
  const use = { type: "use", x: 1, y: 0 };
  await turn({ thought: "Hidden", goal: "Cook", say: "YOU ARE IVY", forget: 1, remember: "New", action: use });
  await turn({ action: [use, { type: "drop" }] });
  await turn('{"action":{"type":"say","text":"HELLO"}}{"action":{"type":"eat"}}');
  assert.equal(A.goal, null);
  assert.equal(A.lastThought, null);
  assert.deepEqual(A.kept.entries.map((e: { text: string }) => e.text), ["Keep this"]);
  assert.equal(game.sent.length, 0);
  assert.equal(events.filter((e) => e.kind === "action").length, 1);
  assert.equal(events.filter((e) => e.data?.invalidAction || e.data?.parseError).length, 3);
  assert.match(calls[2], /choose one action/);
  // what is watched (stats.replies, the lost-turns alert): the two read-but-invalid replies too, per agent and overall
  assert.deepEqual(replyQuality.totals, { replies: 4, unreadable: 1, cutOff: 0, invalid: 2 });
  assert.deepEqual(replyQuality.byAgent.a1, { replies: 4, unreadable: 1, cutOff: 0, invalid: 2 });
  assert.deepEqual(replyQuality.window(), { replies: 4, unreadable: 1, invalid: 2, lostShare: 0.75 });
  assert.equal(replyQuality.status().invalidShare, 0.5);
});

test("thinking quietly remains available on the menu, and a blocked request is measured without a countdown", async () => {
  const r = rig('{"goal":"Look east for fruit trees."}');
  await r.turn({ action: { type: "think" } });
  await r.agent.awaitReturn();
  await r.turn({ action: { type: "think" } });
  await r.turn({ action: { type: "wait", turns: 1 } });
  const choices = r.logged.filter((row) => row.kind == null);
  assert.deepEqual(choices.map((row) => row.thinkContext), ["open", "blocked", "blocked"]);
  assert.equal(r.logged.filter((row) => row.kind === "think").length, 1);
  assert.equal(r.calls.length, 4, "only one long call");
  for (const i of [0, 2, 3]) assert.doesNotMatch(r.calls[i], /Thinking at length|possible again in|You could spend this turn thinking/);
  assert.match(r.calls[3], /couldn't settle into thought again so soon/);
});

test("THINK_COOLDOWN_TURNS=0: a second think right after the first is not refused", async () => {
  const r = rig('{"goal":"Look east for fruit trees."}', 0, 0);
  await r.turn({ action: { type: "think" } });
  await r.agent.awaitReturn();
  await r.turn({ action: { type: "think" } });
  await r.agent.awaitReturn();
  await r.turn({ action: { type: "wait", turns: 1 } });
  assert.equal(r.logged.filter((row) => row.kind === "think").length, 2, "both thinking turns ran");
  assert.deepEqual(r.logged.filter((row) => row.kind == null).map((row) => row.thinkContext), ["open", "open", "open"]);
  for (const c of r.calls) assert.doesNotMatch(c, /so soon|possible again in|not now: you thought deeply/);
});

test("people without a visible ID can be targeted by tile, and nesting the tile gives an actionable correction", () => {
  for (const type of ["give", "feed", "pick_up_baby"]) {
    const action = { type, x: -298, y: 471 };
    const answer = checkExclusiveAction({ action }, false);
    assert.ok("action" in answer);
    assert.equal(answer.action.x, action.x);
    assert.equal(answer.action.y, action.y);
    const bad = checkExclusiveAction({ action: { type, person: { x: -298, y: 471 } } }, false);
    assert.ok("error" in bad && bad.error.includes(`{"type":"${type}","x":X,"y":Y}`));
  }
});

test("optional goal reviews prompt a choice, respect cooldown, and stay distinct from scheduled thinking", async () => {
  const r = rig('{"goal":"Find the pond"}');
  const seen: boolean[] = [];
  r.A.hooks.reviewGoal = async (input: { canNudge: boolean }) => (seen.push(input.canNudge), true);
  await r.turn({ action: { type: "goal", text: "Bring a berry home" } });
  await r.turn({ action: { type: "think" } });
  await r.agent.awaitReturn();
  await r.turn({ action: { type: "wait", turns: 1 } });
  assert.deepEqual(seen, [true, false]);
  assert.match(r.calls[1], /You can choose "think" to review your goals/);
  assert.ok(r.calls[1].endsWith(NUDGED_REPLY_FORMAT));
  assert.ok(!r.calls[1].includes(decisionQuestion(true)));
  assert.doesNotMatch(r.calls.join(" "), /Jev|goal review status/);
  assert.doesNotMatch(r.calls[3], /You can choose "think" to review your goals/);
  assert.deepEqual(r.logged.filter((x) => !x.kind).map((x) => x.thinkContext), ["open", "goal", "blocked"]);
  assert.equal(r.logged.find((x) => x.kind === "think")!.trigger, "goal");
});

test("a goal timer can supply its own invitation and leave the choice to the agent", async () => {
  const r = rig('{"goal":"Find the pond"}');
  const hint = GOAL_REMINDER_TEXT;
  r.A.hooks.goalReviewHint = hint;
  r.A.hooks.reviewGoal = async () => true;
  await r.turn({ action: { type: "goal", text: "Find the pond" } });
  await r.turn({ action: { type: "wait", turns: 1 } });
  assert.ok(r.calls[1].endsWith(hint + " " + NUDGED_REPLY_FORMAT));
  assert.ok(!r.calls[1].includes(decisionQuestion(true)));
  assert.equal(r.logged[1].thinkContext, "goal");
  assert.equal(r.logged.some((x) => x.kind === "think"), false);
});

test("an invented action type: the message names it, points at the listed action, lists the valid types, and nothing is done", () => {
  const ex = (a: Record<string, unknown>, think = true) => checkExclusiveAction({ action: a }, false, think);
  const pick = ex({ type: "pick_up", x: -285, y: 471 });
  assert.ok("error" in pick);
  assert.equal(pick.error, `"pick_up" is not an action you can choose, so you did nothing. To pick up a thing, use "use" with empty hands on its tile: {"type":"use","x":X,"y":Y}. The action types are: say, goal, remember, forget, use, drop, swap, take_out, eat, forage, undress, go, pick_up_baby, feed, give, jump, emote, command, wait, think, search`);
  for (const t of ["pickup", "take", "grab", "Pick Up"]) {
    const r = ex({ type: t, x: 1, y: 2 });
    assert.ok("error" in r && r.error.includes(`To pick up a thing, use "use" with empty hands`), t);
  }
  const baby = ex({ type: "pick_up", person: "red poppy" });
  assert.ok("error" in baby && baby.error.includes(`To pick up a baby, use "pick_up_baby"`));
  const walk = ex({ type: "walk", x: 1, y: 2 });
  assert.ok("error" in walk && walk.error.includes(`To walk, use "go"`));
  const craft = ex({ type: "craft", item: "Sharp Stone" });
  assert.ok("error" in craft && craft.error.includes("There is no crafting action") && !/types are: .*craft/.test(craft.error));
  // no obvious mapping: just the name and the list
  const odd = ex({ type: "dance" });
  assert.ok("error" in odd && /^"dance" is not an action you can choose, so you did nothing\. The action types are: /.test(odd.error));
  // think when it isn't offered is not listed
  const t = ex({ type: "think" }, false);
  assert.ok("error" in t && /^"think" is not an action/.test(t.error) && !/, think,/.test(t.error));
  // never silently accepted
  assert.ok("error" in ex({ type: "take", x: 1, y: 2 }));
});
