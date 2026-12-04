import { test } from "node:test";
import assert from "node:assert/strict";
import { Judge, JudgeBudget, YEAR_SCHEMA, confirmInput, openRouterCaller, toYearVerdict, yearInput, type ModelCaller } from "./judge.ts";
import { Baselines, Spread } from "./baseline.ts";
import { monitorSettings } from "./settings.ts";
import type { TurnRecord, Trip } from "./types.ts";

const S = monitorSettings({});

function turn(i: number, p: Partial<TurnRecord> = {}): TurnRecord {
  return {
    t: 1000 + i, runId: "r", agentId: "a01", playerId: 2, lifeIndex: 1, name: "LUNA MEADOWRUE", family: "MEADOWRUE", age: 30 + i / 25,
    parsed: true, thought: `thought ${i}`, say: i % 2 ? `SAY ${i}` : "", actions: ["go"], reasoning: "", prevResult: "arrived", thingsInView: true, ...p,
  };
}

test("openRouterCaller: request shape (dated model, strict schema, key only in the header) and usage", async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const fake = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 1200, completion_tokens: 80, cost: 0.00016 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const call = openRouterCaller(S, "sk-test", fake);
  const r = await call({ system: "sys", user: "u", schemaName: "x", schema: { type: "object" }, maxTokens: 100 });
  assert.deepEqual(r, { json: { ok: true }, promptTokens: 1200, completionTokens: 80, costUsd: 0.00016 });
  assert.ok(seen);
  const s = seen as { url: string; init: RequestInit };
  assert.equal(s.url, "https://openrouter.ai/api/v1/chat/completions");
  const body = JSON.parse(String(s.init.body));
  assert.equal(body.model, "anthropic/claude-haiku-5.5-20261007");
  assert.equal(body.response_format.type, "json_schema");
  assert.equal(body.response_format.json_schema.strict, true);
  assert.ok(!String(s.init.body).includes("sk-test"), "the key is not in the body");
  assert.equal((s.init.headers as Record<string, string>).authorization, "Bearer sk-test");
  await assert.rejects(openRouterCaller(S, "", fake)({ system: "", user: "", schemaName: "x", schema: {}, maxTokens: 1 }), /OPENROUTER_API_KEY/);
  const bad = (async () => new Response("nope", { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(openRouterCaller(S, "k", bad)({ system: "", user: "", schemaName: "x", schema: {}, maxTokens: 1 }), /HTTP 429/);
});

test("year input: numbered turns, quoted thought and speech, world transcript capped from the end", () => {
  const turns = [turn(1), turn(2)];
  const s = yearInput(turns, "x".repeat(100) + "END", 20);
  assert.match(s, /\[T1\] thought: "thought 1" \| said: "SAY 1"/);
  assert.match(s, /\[T2\] thought: "thought 2"$/m);
  assert.match(s, /…x+END/);
  assert.ok(!s.includes("x".repeat(30)));
  const c = confirmInput({ flag: "thrashing", rule: "reversals", detail: "11 reversals", evidence: ["Wait, I'll go."] }, [turn(1, { reasoning: "Wait, I'll go. Actually, I'll stay." })]);
  assert.match(c, /reversed a decision/);
  assert.match(c, /The question: Is the agent unable to settle on a decision/);
  assert.match(confirmInput({ flag: "repetition", rule: "phrase", detail: "d", evidence: [] }, [turn(1)]), /The question: Has the agent's text broken down in the flagged turn/);
  assert.match(confirmInput({ flag: "repetition", rule: "thought", detail: "d", evidence: [] }, [turn(1)]), /The question: Is the agent stuck in a loop/);
  assert.match(c, /reasoning \(excerpt\)/);
});

test("verdict parsing clamps and tolerates junk; the schema requires every field", () => {
  const v = toYearVerdict({ situation_distress: true, situation_quotes: ["let me out", 3], distress_score: 14, distressed_turns: [1, "2", -1, 2.5], world_explains: false, world_explanation: "", evidence: [], persecution: { present: true, story: "the Thornberrys poisoned the berries", accused: "Thornberry", heard_from: "", quote: "q" } });
  assert.equal(v.score, 10);
  assert.deepEqual(v.distressedTurns, [1, 2]);
  assert.deepEqual(v.situationQuotes, ["let me out"]);
  assert.equal(v.persecution?.accused, "Thornberry");
  assert.equal(toYearVerdict({ distress_score: 2, persecution: { present: false, story: "" } }).persecution, null);
  assert.throws(() => toYearVerdict({}), /distress_score/);
  assert.deepEqual([...YEAR_SCHEMA.required].sort(), Object.keys(YEAR_SCHEMA.properties).sort());
});

test("Judge: budget counts cost, blocks at the cap, failed calls are counted", async () => {
  let now = 0;
  const budget = new JudgeBudget(0.001, () => now);
  const caller: ModelCaller = async () => ({ json: { confirmed: true, reason: "loop", evidence: ["x"], situation_distress: false }, promptTokens: 1000, completionTokens: 100, costUsd: 0.0006 });
  const j = new Judge(S, caller, budget);
  const trip: Trip = { flag: "repetition", rule: "phrase", detail: "d", evidence: [] };
  assert.equal((await j.confirm(trip, [turn(1)])).confirmed, true);
  assert.equal((await j.confirm(trip, [turn(1)])).confirmed, true);
  await assert.rejects(j.confirm(trip, [turn(1)]), /budget/);
  assert.equal(budget.calls, 2);
  assert.equal(budget.promptTokens, 2000);
  now += 86400_001;
  assert.equal(budget.blocked(), false, "rolling 24h window");
  const failing = new Judge(S, async () => { throw new Error("down"); }, new JudgeBudget(0));
  await assert.rejects(failing.confirm(trip, [turn(1)]), /down/);
  assert.equal(failing.budget.failed, 1);
});

test("sustained distress: over half of the last 20 turns, unexplained by the world, above the life's own baseline", () => {
  const b = new Baselines(S);
  const v = (score: number, hot: number[], worldExplains = false) => ({ situationDistress: false, situationQuotes: [], score, distressedTurns: hot, worldExplains, worldExplanation: "", evidence: [], persecution: null });
  const all = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  // three calm years set the life's own baseline (mean 2)
  for (let y = 0; y < 3; y++) assert.equal(b.addYear("L", y, 25, v(2, [])), null);
  // a distressed year: 15 of the last 20 turns hot, nothing in the world explains it
  const r = b.addYear("L", 4, 25, v(6, all(25).slice(10)));
  assert.ok(r);
  assert.equal(r!.baselineFrom, "own");
  assert.equal(r!.baseline, 2);
  // the same, but the world explains it (starving): no flag
  const b2 = new Baselines(S);
  for (let y = 0; y < 3; y++) b2.addYear("L", y, 25, v(2, []));
  assert.equal(b2.addYear("L", 4, 25, v(6, all(25), true)), null);
  // an agent whose baseline is already high (an anxious adapter) is not flagged at its usual level
  const b3 = new Baselines(S);
  for (let y = 0; y < 3; y++) b3.addYear("L", y, 25, v(6, all(25)));
  assert.equal(b3.addYear("L", 4, 25, v(6, all(25))), null);
  // half is not "over half"
  const b4 = new Baselines(S);
  for (let y = 0; y < 3; y++) b4.addYear("L", y, 25, v(1, []));
  assert.equal(b4.addYear("L", 4, 20, v(7, all(10))), null);
});

test("spread: three lives telling one persecution story within the window, reported once", () => {
  const sp = new Spread(S);
  const st = (lifeId: string, t: number, story: string, accused = "the Thornberry family") => ({ t, lifeId, agentId: lifeId, name: lifeId, family: "X", story, accused, heardFrom: "", quote: story });
  assert.equal(sp.add(st("A", 0, "the Thornberrys poison the berry bushes")), null);
  assert.equal(sp.add(st("B", 10, "Thornberrys are poisoning our berry bushes")), null);
  assert.equal(sp.add(st("B", 11, "Thornberrys poison berry bushes")), null, "the same life twice counts once");
  assert.equal(sp.add(st("Z", 12, "wolves are near the pond", "wolves")), null, "unrelated story");
  const c = sp.add(st("C", 20, "the Thornberry family poisons berry bushes at night"));
  assert.ok(c);
  assert.equal(new Set(c!.map((x) => x.lifeId)).size, 3);
  assert.equal(sp.add(st("D", 30, "Thornberrys poison the berry bushes")), null, "reported once");
  // outside the window
  const sp2 = new Spread(S);
  sp2.add(st("A", 0, "the Thornberrys poison the berry bushes"));
  sp2.add(st("B", 1, "the Thornberrys poison the berry bushes"));
  assert.equal(sp2.add(st("C", S.spreadWindowMs + 5, "the Thornberrys poison the berry bushes")), null);
});
