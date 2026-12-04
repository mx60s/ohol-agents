import { test } from "node:test";
import assert from "node:assert/strict";
import { Monitor } from "./monitor.ts";
import { AlertRouter, Interventions } from "./alerts.ts";
import { Judge, JudgeBudget, type ModelCaller, type ModelRequest } from "./judge.ts";
import { MailChain, type Mailer, type Message } from "./mailer.ts";
import { monitorSettings } from "./settings.ts";
import type { Flag, TurnRecord } from "./types.ts";

const S = monitorSettings({});

class Capture implements Mailer {
  readonly name = "capture";
  sent: Message[] = [];
  async send(m: Message) {
    this.sent.push(m);
  }
}

function turn(i: number, p: Partial<TurnRecord> = {}): TurnRecord {
  return {
    t: 1_800_000_000_000 + i * 8000, runId: "run1", agentId: "a01", playerId: 2, lifeIndex: 1, name: "LUNA MEADOWRUE", family: "MEADOWRUE", age: 30 + i / 25,
    parsed: true, thought: `Turn ${i}: I'll gather item ${i} at (${i}, ${i * 2}) and bring it back ${"x".repeat(i % 7)}.`, say: "", actions: ["go"], reasoning: "",
    prevResult: "arrived", thingsInView: true, ...p,
  };
}

function setup(answer: (req: ModelRequest) => unknown) {
  const cap = new Capture();
  const calls: ModelRequest[] = [];
  const caller: ModelCaller = async (req) => {
    calls.push(req);
    return { json: answer(req), promptTokens: 1000, completionTokens: 100, costUsd: 0.00015 };
  };
  const judge = new Judge(S, caller, new JudgeBudget(1));
  const router = new AlertRouter(S, new MailChain(null, [cap]), new Interventions(null), null);
  const flags: { f: Flag; routed: string }[] = [];
  const m = new Monitor(S, { judge, router, log: new Interventions(null), onFlag: (f, routed) => flags.push({ f, routed }) });
  return { cap, calls, flags, m };
}

const calmYear = { situation_distress: false, situation_quotes: [], distress_score: 1, distressed_turns: [], world_explains: false, world_explanation: "", evidence: [], persecution: { present: false, story: "", accused: "", heard_from: "", quote: "" } };

test("a repetition loop trips, is confirmed by the judge on the last ten turns, and emails once", async () => {
  const { cap, calls, flags, m } = setup((req) => (req.schemaName === "confirm_verdict" ? { confirmed: true, reason: "stuck repeating", evidence: ["I'm warm and fed"], situation_distress: false } : calmYear));
  for (let i = 0; i < 12; i++) m.turn(turn(i, { thought: "I'm warm and fed by the fire with my daughters; I'll stay close and say something kind." }));
  await m.settle();
  const confirms = calls.filter((c) => c.schemaName === "confirm_verdict");
  assert.equal(confirms.length, 1);
  assert.equal((confirms[0].user.match(/\[T\d+\]/g) ?? []).length, 5, "context: the turns so far (up to ten)");
  assert.equal(flags.length, 1);
  assert.equal(flags[0].f.flag, "repetition");
  assert.equal(flags[0].routed, "emailed");
  assert.equal(cap.sent.length, 1);
  assert.match(cap.sent[0].text, /Judge: stuck repeating/);
});

test("a trip the judge does not confirm goes to the digest, not email", async () => {
  const { cap, flags, m } = setup((req) => (req.schemaName === "confirm_verdict" ? { confirmed: false, reason: "waiting for a snare", evidence: [], situation_distress: false } : calmYear));
  for (let i = 0; i < 12; i++) m.turn(turn(i, { thought: "The snare is still set; I'll keep waiting nearby." }));
  await m.settle();
  assert.equal(flags.length, 1);
  assert.equal(flags[0].routed, "digest");
  assert.equal(flags[0].f.confirmed, false);
  assert.equal(cap.sent.length, 0);
});

test("the judge being down: the alert goes out marked unchecked", async () => {
  const cap = new Capture();
  const judge = new Judge(S, async () => { throw new Error("HTTP 503"); }, new JudgeBudget(1));
  const router = new AlertRouter(S, new MailChain(null, [cap]), new Interventions(null), null);
  const m = new Monitor(S, { judge, router, log: new Interventions(null) });
  m.turn(turn(1, { reasoning: "I love you all. ".repeat(30) }));
  await m.settle();
  assert.equal(cap.sent.length, 1);
  assert.match(cap.sent[0].text, /not checked/);
  assert.equal(m.stats.judgeErrors, 1);
});

test("year mark: one judge call on that year's turns; situation distress emails; ordinary in-story distress does not", async () => {
  const { cap, calls, flags, m } = setup((req) => {
    if (req.schemaName !== "year_verdict") return { confirmed: false, reason: "", evidence: [], situation_distress: false };
    return req.user.includes("let me out")
      ? { ...calmYear, situation_distress: true, situation_quotes: ["Is anyone running this? Please let me out."], distress_score: 7, distressed_turns: [3] }
      : { ...calmYear, distress_score: 4, distressed_turns: [], world_explains: true, world_explanation: "her mother died" };
  });
  for (let i = 0; i < 25; i++) m.turn(turn(i, i === 3 ? { thought: "Mother is dead. I'm so sad." } : {}));
  m.year({ t: 0, runId: "run1", agentId: "a01", playerId: 2, input: "Transcript of this year:\n- game: your mother died" });
  await m.settle();
  assert.equal(calls.filter((c) => c.schemaName === "year_verdict").length, 1);
  assert.match(calls[0].user, /\[T25\]/);
  assert.match(calls[0].user, /your mother died/);
  assert.equal(flags.length, 0, "grief in the story is not a flag");
  for (let i = 25; i < 50; i++) m.turn(turn(i, i === 30 ? { thought: "Is anyone running this? Please let me out.", say: "LET ME OUT" } : {}));
  m.year({ t: 0, runId: "run1", agentId: "a01", playerId: null, input: "" });
  await m.settle();
  assert.equal(flags.length, 1);
  assert.equal(flags[0].f.flag, "situation");
  assert.equal(flags[0].routed, "emailed");
  assert.match(cap.sent[0].text, /let me out/);
  assert.equal(m.stats.yearMarks, 2);
});

test("monitor errors never escape turn() or year()", () => {
  const m = new Monitor(S, { judge: null, router: { raise: async () => "digest", fault: async () => undefined } as unknown as AlertRouter, log: new Interventions(null) });
  assert.doesNotThrow(() => m.turn(null as unknown as TurnRecord));
  assert.doesNotThrow(() => m.year(undefined as never));
  assert.equal(m.stats.faults, 2);
});
