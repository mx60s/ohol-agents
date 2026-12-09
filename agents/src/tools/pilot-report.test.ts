// The pilot report (pilot-report.ts) on a small synthetic run: it reads the life records, llm.jsonl, events.jsonl and
// positions.jsonl, counts thinking turns by trigger, measures the windows around a completed thinking turn, compares the
// nudge groups and lists what thinking turns wrote.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bootstrap, diffCI, readRun, report, thinkEffects, windowStats } from "./pilot-report.ts";

const RUN = "pilot-nudge-r1-x";

function synth() {
  const logDir = mkdtempSync(path.join(tmpdir(), "pilotrep-"));
  const dir = path.join(logDir, `${RUN}-2026-12-05T10-00-00-000Z`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(logDir, "research"), { recursive: true });
  const t0 = Date.UTC(2026, 11, 5, 10);
  const life = (pid: number, group: string, extra: Record<string, unknown> = {}) => ({
    lifeId: `${RUN}:${pid}`, runId: RUN, agentId: `a${pid}`, playerId: pid, bornAt: t0, ageAtBirth: 14, diedAt: null, ageAtDeath: null, deathReason: null, lostAt: null,
    motherLifeId: null, motherPlayerId: null, childLifeIds: [], generation: 1, activity: { actions: 10, failedActions: 2, craft: 3 }, thinkNudge: { group, offset: 1, every: 50, share: 0.5 }, ...extra,
  });
  writeFileSync(path.join(logDir, "research", "lives.snapshot.json"), JSON.stringify([
    life(1, "nudged"), life(2, "control", { diedAt: t0 + 3_000_000, ageAtDeath: 31, deathReason: "hunger" }),
    life(3, "nudged", { motherPlayerId: 1, motherLifeId: `${RUN}:1`, ageAtBirth: 0, bornAt: t0 + 100_000, diedAt: t0 + 2_000_000, ageAtDeath: 20, deathReason: "killed_418" }),
  ]));
  writeFileSync(path.join(logDir, "research", "current-run.json"), JSON.stringify({ runId: RUN }));
  const llm: string[] = [];
  const ev: string[] = [];
  const pos: string[] = [];
  // life 1: 12 decisions that fail, a think (nudge), 12 that work
  for (let i = 0; i < 25; i++) {
    const t = t0 + i * 10_000;
    if (i === 12) {
      llm.push(JSON.stringify({ t, agentId: "a1", playerId: 1, round: i, nudge: true, observation: "== YOU ==\nFood: 10/20", reply: '{"action":{"type":"think"}}' }));
      llm.push(JSON.stringify({ t: t + 5000, kind: "think", playerId: 1, startRound: i, endRound: i + 6, outcome: "kept", trigger: "nudge", nudgeGroup: "nudged", reasoningTokens: 900, set: { goal: "build a fire", remember: ["water is east"], thought: "plan" } }));
      continue;
    }
    const failing = i < 12;
    llm.push(JSON.stringify({ t, agentId: "a1", playerId: 1, round: i, nudge: false, observation: `== YOU ==\nFood: ${failing ? 4 : 15}/20`, reply: failing ? '{"action":{"type":"use","x":1,"y":1}}' : '{"goal":"build a fire","actions":[{"type":"go","x":2,"y":2},{"type":"pick_up","x":2,"y":2}]}' }));
    ev.push(JSON.stringify({ t: t + 100, kind: "action", playerId: 1, text: failing ? "use (1, 1) -> nothing happened" : "go (2, 2) -> arrived", data: { action: { type: failing ? "use" : "go" }, from: [0, 0], to: failing ? [0, 0] : [2, 2], heldAfter: failing ? null : `Thing ${i}` } }));
    pos.push(JSON.stringify({ t, turn: i, players: [[1, 0, 0, 20 + i / 25, 0, 0], [2, 5, 5, 30, 0, 0]] }));
  }
  // life 2: a voluntary think
  llm.push(JSON.stringify({ t: t0 + 50_000, kind: "think", playerId: 2, outcome: "interrupted", trigger: "voluntary", nudgeGroup: "control", partialTokens: 40, interruptedBy: "a wolf" }));
  llm.push(JSON.stringify({ t: t0 + 60_000, kind: "nudge", outcome: "skipped", playerId: 1, dueRound: 3, nudgeRound: 30 }));
  writeFileSync(path.join(dir, "llm.jsonl"), llm.join("\n") + "\n");
  writeFileSync(path.join(dir, "events.jsonl"), ev.join("\n") + "\n");
  writeFileSync(path.join(dir, "positions.jsonl"), pos.join("\n") + "\n");
  writeFileSync(path.join(logDir, "inventions.jsonl"), JSON.stringify({ item: "Sharp Stone", t: t0 + 1000, runId: RUN, lifeId: null, name: null }) + "\n");
  return logDir;
}

test("pilot report: reads a run, counts thinking turns by trigger, nudges followed and skipped, the windows, the groups, the notes", async () => {
  const d = await readRun(synth(), RUN);
  assert.equal(d.lives.size, 3);
  assert.equal(d.skipped, 1);
  const eff = thinkEffects(d).filter((e) => !e.placebo);
  assert.equal(eff.length, 1);
  const e = eff[0];
  assert.equal(e.trigger, "nudge");
  assert.equal(e.before.failedShare, 1);
  assert.equal(e.after.failedShare, 0);
  assert.equal(e.before.repeatedFailed, 9, "the same failed use, again and again");
  assert.equal(e.after.multiStep, 1);
  assert.equal(e.after.goalChange, 0, "the think set the goal; the replies after keep it");
  assert.ok(e.after.distance > 0 && e.before.distance === 0);
  assert.equal(e.after.itemsGained, 10);
  const r = report(d, { boot: 200, seed: 1 });
  for (const s of ["== SURVIVAL ==", "== BIRTHS ==", "== FOOD ==", "== TECHNOLOGY ==", "== THINKING TURNS ==", "EFFECT (a)", "EFFECT (b)", "EFFECT (c)", "CAN AND CANNOT SHOW"]) assert.ok(r.text.includes(s), s);
  assert.match(r.text, /thinking turns: 2 \(voluntary 1, after a nudge 1\)/);
  assert.match(r.text, /nudges shown 1, followed 1 \(100\.0%\), skipped 1/);
  assert.match(r.text, /hunger 1/);
  assert.match(r.text, /goal: build a fire/);
  assert.match(r.text, /remember: water is east/);
  assert.match(r.text, /Sharp Stone/);
  assert.equal((r.json.thinking as { interruptedShare: number }).interruptedShare, 0.5);
  assert.equal(r.json.exclusiveActions, undefined);
  assert.equal(r.json.thinkSelections, undefined);
  assert.deepEqual(r.json.goalProposalLengths, {
    unit: "UTF-16 code units", includesRepeats: true,
    ordinary: { count: 12, median: 12, p95: 12, max: 12, over200: 0 },
    thinking: { count: 0, median: null, p95: null, max: null, over200: 0 },
  }, "a stored goal without a model reply is not a proposal");
  assert.match(r.text, /Long thinking turns  count 0, median n\/a, P95 n\/a, max n\/a, over 200 characters 0/);
});

test("goal lengths come from ordinary and thinking replies before clipping or deduplication", async (t) => {
  const logDir = synth();
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const file = path.join(logDir, `${RUN}-2026-12-05T10-00-00-000Z`, "llm.jsonl");
  const goal = (n: number) => ({ type: "goal", text: "a".repeat(n) });
  const decision = { observation: "Food: 10/20", exclusiveActions: true };
  const think = { kind: "think", outcome: "kept" };
  const big = "b".repeat(201);
  const rows = [
    { observation: "Food: 10/20", reply: { goal: "  A\n \tB ", action: { type: "think" } } },
    { ...decision, reply: { action: { type: "goal", text: "A B" } } },
    { ...decision, reply: { thought: "still hungry", action: goal(200) } },
    { ...decision, bareAction: true, reply: goal(220) },
    { ...decision, reply: goal(240) }, // early builds rejected this but the model still proposed it
    { ...think, reply: { goal: "abcde", action: { type: "wait" } } }, // a legacy thinking turn kept the goal
    { ...think, reply: { goal: big }, set: { goal: "shortened" } },
    { ...think, reply: { thought: "same", goal: big }, set: { goal: null } },
    { ...think, outcome: "interrupted-kept", reply: { goal: "c".repeat(401), remember: ["the pond"] } },
    { ...think, reply: { thought: "think", remember: [big] } },
    { ...think, reply: { goal: "   " } }, { ...think, reply: { goal: false } },
    { ...think, outcome: "unreadable", reply: { goal: "mixed", action: { type: "wait" } } },
    { ...think, reply: '{"goal":"duplicate","goal":"other"}' },
    { ...decision, reply: { action: goal(250), say: "mixed" } },
    { ...decision, reply: { action: { type: "say", text: big } } },
    { observation: "Food: 10/20", reply: '{"goal":"incomplete"' },
    { kind: "yearline", reply: { goal: "summary" } },
  ];
  writeFileSync(file, rows.map((r, i) => JSON.stringify({
    t: Date.UTC(2026, 11, 5, 10) + i, playerId: 1, ...r, reply: typeof r.reply === "string" ? r.reply : JSON.stringify(r.reply),
  })).join("\n"));
  const result = report(await readRun(logDir, RUN), { boot: 10, seed: 1 });
  assert.deepEqual(result.json.goalProposalLengths, {
    unit: "UTF-16 code units", includesRepeats: true,
    ordinary: { count: 5, median: 200, p95: 236, max: 240, over200: 2 },
    thinking: { count: 4, median: 201, p95: 371, max: 401, over200: 3 },
  });
  assert.match(result.text, /Ordinary turns  count 5, median 200, P95 236\.0, max 240, over 200 characters 2/);
  assert.match(result.text, /Long thinking turns  count 4, median 201, P95 371\.0, max 401, over 200 characters 3/);
});

test("single choices count valid nested goals, separate applied changes and reject mixed replies", async (t) => {
  const logDir = synth();
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const dir = path.join(logDir, `${RUN}-2026-12-05T11-00-00-000Z`);
  mkdirSync(dir);
  const t0 = Date.UTC(2026, 11, 5, 11);
  const goal = { type: "goal", text: "find food" };
  const replies = [
    { thought: "I need to eat.", action: goal }, { action: goal },
    { action: { type: "say", text: "HELLO" } }, { action: { type: "remember", text: "a pond" } },
    { action: { type: "forget", number: 1 } }, { action: { type: "think" } },
    { action: { type: "use", x: 1, y: 2 }, goal: "mixed" }, { action: goal, say: "mixed" },
    { action: { ...goal, remember: "mixed" } }, { actions: [goal] }, { action: { type: "goal", text: "" } },
    '{"action":{"type":"go","x":1,"y":2},"action":{"type":"goal","text":"duplicate"}}',
  ];
  const rows = replies.map((r, i) => JSON.stringify({ t: t0 + i, playerId: 1, exclusiveActions: true, observation: "Food: 10/20", reply: typeof r === "string" ? r : JSON.stringify(r) }));
  rows.push(JSON.stringify({ t: t0 + 30, playerId: 1, exclusiveActions: true, error: "provider refused" }));
  for (const bareAction of [false, true]) rows.push(JSON.stringify({ t: t0 + 31, playerId: 2, exclusiveActions: true, bareAction, observation: "Food: 10/20", reply: '{"type":"think"}' }));
  rows.push(JSON.stringify({ t: t0 + 40, playerId: 1, kind: "think", trigger: "repeat", outcome: "kept" }));
  writeFileSync(path.join(dir, "llm.jsonl"), rows.join("\n"));
  const events = [true, false].map((goalChanged, i) => JSON.stringify({ t: t0 + i, kind: "action", playerId: 1, data: { action: goal, goalChanged } }));
  writeFileSync(path.join(dir, "events.jsonl"), events.join("\n"));
  const d = await readRun(logDir, RUN);
  const ds = d.decisions.get(`${RUN}:1`)!.filter((x) => x.exclusiveActions);
  assert.deepEqual(ds.filter((x) => x.goal).map((x) => x.goal), ["find food", "find food"]);
  assert.ok(ds.slice(6).every((x) => !x.ok && !x.steps && !x.types.length));
  assert.equal(windowStats(ds, [], t0, t0 + 100, null, new Set()).goalChange, 1 / replies.length);
  assert.ok(!d.acts.get(`${RUN}:1`)!.some((a) => a.type === "goal"));
  const r = report(d, { boot: 10, seed: 1 });
  assert.equal(r.json.failedDecisionRequests, 1);
  assert.equal((r.json.thinking as { repeat: number }).repeat, 1);
  assert.deepEqual(r.json.exclusiveActions, {
    decisions: 14, invalid: 7, choices: { goal: 2, say: 1, remember: 1, forget: 1, think: 2 },
    goalEvents: { changed: 1, unchanged: 1 },
  });
  assert.match(r.text, /1 changed the goal, 1 repeated it/);
  assert.match(r.text, /unknown  2\/7 \(28\.6%\)/);
  assert.match(r.text, /unprompted \(open \+ blocked\)  0\/0 \(n\/a\)/);
});

test("think selections use valid ordinary decisions within each logged context, separately from thinking starts", async (t) => {
  const logDir = synth();
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const file = path.join(logDir, `${RUN}-2026-12-05T10-00-00-000Z`, "llm.jsonl");
  const choice = (thinkContext: string | undefined, type: string) => ({
    exclusiveActions: true, thinkContext, observation: "Food: 10/20", reply: JSON.stringify({ action: { type } }),
  });
  const rows = [
    choice("open", "think"), choice("open", "wait"), choice("open", "eat"),
    { ...choice("blocked", "think"), bareAction: true, reply: '{"type":"think"}' },
    choice("scheduled", "wait"), choice("repeat", "think"), choice("hint", "wait"),
    choice("goal", "think"), choice("goal", "wait"),
    { ...choice(undefined, "think"), nudge: false }, choice("unrecognized", "eat"),
    { ...choice("open", "think"), reply: '{"action":{"type":"think"},"goal":"mixed"}' },
    { ...choice("blocked", "think"), error: "failed call" },
    { ...choice("open", "think"), exclusiveActions: false },
    { kind: "think", outcome: "kept", trigger: "repeat", reply: '{"thought":"eat first"}' },
    { kind: "think", outcome: "kept", trigger: "goal", reply: '{"thought":"the goal is done"}' },
  ];
  writeFileSync(file, rows.map((row, i) => JSON.stringify({
    t: Date.UTC(2026, 11, 5, 10) + i, playerId: 1, ...row,
  })).join("\n"));
  const result = report(await readRun(logDir, RUN), { boot: 10, seed: 1 });
  assert.deepEqual(result.json.thinkSelections, {
    open: { validDecisions: 3, thinkSelections: 1, share: 1 / 3 },
    blocked: { validDecisions: 1, thinkSelections: 1, share: 1 },
    unprompted: { validDecisions: 4, thinkSelections: 2, share: 0.5 },
    scheduled: { validDecisions: 1, thinkSelections: 0, share: 0 },
    repeat: { validDecisions: 1, thinkSelections: 1, share: 1 },
    goal: { validDecisions: 2, thinkSelections: 1, share: 0.5 },
    hint: { validDecisions: 1, thinkSelections: 0, share: 0 },
    unknown: { validDecisions: 2, thinkSelections: 1, share: 0.5 },
  });
  const { total, voluntary, nudge, repeat, goal } = result.json.thinking as Record<string, number>;
  assert.deepEqual({ total, voluntary, nudge, repeat, goal }, { total: 2, voluntary: 0, nudge: 0, repeat: 1, goal: 1 });
  assert.match(result.text, /goal  1\/2 \(50\.0%\)/);
  assert.match(result.text, /Thinking turns after a goal review  1/);
  assert.match(result.text, /open  1\/3 \(33\.3%\)/);
  assert.match(result.text, /unprompted \(open \+ blocked\)  2\/4 \(50\.0%\)/);
});

test("windows and intervals: the statistics behave", () => {
  const w = windowStats([{ t: 1, round: 1, nudge: null, goal: "a", types: ["go"], steps: 1, food: null, cap: null, ok: true }, { t: 2, round: 2, nudge: null, goal: "b", types: ["use", "go"], steps: 2, food: null, cap: null, ok: true }], [], 0, 10, "a", new Set());
  assert.deepEqual([w.goalChange, w.multiStep, w.distinctTypes], [0.5, 0.5, 2]);
  const c = bootstrap([[1], [1], [1]], (x) => x.reduce((a, b) => a + b, 0) / x.length, 100, 1);
  assert.deepEqual(c, [1, 1]);
  const dd = diffCI([1, 1, 1, 1], [0, 0, 0, 0], 100, 1);
  assert.deepEqual([dd.diff, dd.ci[0], dd.ci[1]], [1, 1, 1]);
});

test("reply quality: unreadable and invalid-action replies, as the run judged them, per agent and overall", async (t) => {
  const logDir = mkdtempSync(path.join(tmpdir(), "pilotrep-q-"));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const dir = path.join(logDir, `${RUN}-2026-12-05T12-00-00-000Z`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(logDir, "research"), { recursive: true });
  const t0 = Date.UTC(2026, 11, 5, 12);
  writeFileSync(path.join(logDir, "research", "lives.snapshot.json"), JSON.stringify([1, 2].map((pid) => ({
    lifeId: `${RUN}:${pid}`, runId: RUN, agentId: `a0${pid}`, playerId: pid, bornAt: t0, ageAtBirth: 14, diedAt: null, ageAtDeath: null, deathReason: null, lostAt: null,
    motherLifeId: null, motherPlayerId: null, childLifeIds: [], generation: 1, activity: { actions: 0, failedActions: 0, craft: 0 },
  }))));
  const llm: string[] = [];
  const ev: string[] = [];
  // a01: 10 replies, 1 unreadable, 2 without a valid action; a02: 5 replies, all fine; a failed request counts nowhere
  for (let i = 0; i < 10; i++) llm.push(JSON.stringify({ t: t0 + i, agentId: "a01", playerId: 1, exclusiveActions: true, observation: "o", reply: '{"action":{"type":"wait"}}' }));
  for (let i = 0; i < 5; i++) llm.push(JSON.stringify({ t: t0 + 20 + i, agentId: "a02", playerId: 2, exclusiveActions: true, observation: "o", reply: '{"action":{"type":"wait"}}' }));
  llm.push(JSON.stringify({ t: t0 + 30, agentId: "a02", playerId: 2, error: "timed out" }));
  ev.push(JSON.stringify({ t: t0 + 1, kind: "system", agentId: "a01", playerId: 1, text: "unparseable reply: expected one complete JSON object", data: { parseError: true } }));
  for (const k of [2, 3]) ev.push(JSON.stringify({ t: t0 + k, kind: "system", agentId: "a01", playerId: 1, text: "invalid action: one action", data: { invalidAction: true } }));
  writeFileSync(path.join(dir, "llm.jsonl"), llm.join("\n") + "\n");
  writeFileSync(path.join(dir, "events.jsonl"), ev.join("\n") + "\n");
  const r = report(await readRun(logDir, RUN), { boot: 10, seed: 1 });
  const q = r.json.replyQuality as { overall: Record<string, number>; byAgent: Record<string, Record<string, number>> };
  assert.deepEqual(q.overall, { replies: 15, unreadable: 1, invalid: 2, unreadableRate: 0.0667, invalidRate: 0.1333, lostRate: 0.2 });
  assert.deepEqual(q.byAgent.a01, { replies: 10, unreadable: 1, invalid: 2, unreadableRate: 0.1, invalidRate: 0.2, lostRate: 0.3 });
  assert.deepEqual(q.byAgent.a02, { replies: 5, unreadable: 0, invalid: 0, unreadableRate: 0, invalidRate: 0, lostRate: 0 });
  assert.match(r.text, /== REPLY QUALITY ==\nAll agents  replies 15, unreadable 1 \(6\.7%\), without a valid action 2 \(13\.3%\), turns lost 20\.0%\n  a01  replies 10/);
});
