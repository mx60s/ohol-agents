import assert from "node:assert/strict";
import test from "node:test";
import { goalCheckRequest, makeGoalReviewer } from "./goal-review.ts";
import type { DecisionsResult } from "../jev.ts";
import type { Heard, SeenEvent } from "../game/world.ts";

function sample(round: number, canNudge = true, goal = "Feed my family by bringing back a berry") {
  return { agentId: "a1", playerId: 4, lifeIndex: 1, round, goal, goalSetAt: 12, worldTime: 18, canNudge,
    history: [{ t: 11, action: "go", result: "before goal" }, { t: 12, action: "use", result: "ambiguous instant" },
      { t: 13, action: "use", result: "picked berry" }, { t: 15, action: "remember", result: "private memory" },
      { t: 16, action: "(feeling)", result: "private thought" }, { t: 17, action: "think", result: "goal set" },
      { t: 19, action: "say", result: "after observation" }] };
}
function response(choice: string): DecisionsResult {
  return { answers: { status: { type: "choice", choice, probabilities: { achieved: +(choice === "achieved"), failed: +(choice === "failed"), ongoing: +(choice === "ongoing") } } },
    model: "test", usage: { inputTokens: 300, outputTokens: 0, costUsd: 0 }, latencyMs: 12 };
}

test("only the goal and observed activities strictly after it was set reach Jev", () => {
  const heard = (t: number, speakerId: number | null, text: string): Heard => ({ t, speakerId, x: 1, y: 2, text });
  const seen = (t: number, text: string): SeenEvent => ({ t, kind: "did", text, people: [{ id: 5 }], more: 2 });
  const input = { ...sample(2),
    observation: "A private thought. A world snapshot.",
    nearbyActivity: () => ({
      seen: [seen(11, "before goal"), seen(12, "ambiguous instant"), seen(14, "Mother fed a child"),
        { ...seen(17, "animal"), people: [] }],
      heard: [heard(12, 5, "early"), heard(14, 4, "own echo"), { ...heard(15, null, "notice"), notice: true },
        { ...heard(18, 5, "wrong transcript tag"), spoken: "Thank you" }, heard(19, 5, "after observation")],
      describeSeen: (e: SeenEvent) => { assert.equal(e.more, undefined); return e.text; },
      speaker: () => "Mother",
    }),
  };
  const req = goalCheckRequest(input);
  assert.deepEqual(req.state, { goal: input.goal, recentActivitySinceGoal: [
    { action: "use", result: "picked berry" }, { saw: "Mother fed a child" }, { heard: 'Mother said "Thank you"' },
  ] });
  assert.equal(req.questions.status.type, "choice");
  assert.deepEqual(Object.keys(req.questions.status.criteria!), ["achieved", "failed", "ongoing"]);
});

test("activity is bounded separately for the person and their neighbours", () => {
  const input = sample(2);
  const times = Array.from({ length: 30 }, (_, i) => 13 + i);
  const req = goalCheckRequest({
    ...input, worldTime: 42,
    history: times.map((t) => ({ t, action: "go", result: String(t) })),
    nearbyActivity: () => ({
      seen: [], heard: times.map((t) => ({ t, speakerId: 5, x: 0, y: 0, text: String(t) })),
      describeSeen: () => "", speaker: () => "Mother",
    }),
  });
  const expected = [
    ...times.slice(-12).map((t) => ({ t, entry: { action: "go", result: String(t) } })),
    ...times.slice(-6).map((t) => ({ t, entry: { heard: `Mother said "${t}"` } })),
  ].sort((a, b) => a.t - b.t).map((r) => r.entry);
  assert.deepEqual(req.state, { goal: input.goal, recentActivitySinceGoal: expected });
});

test("a five-decision interval skips retries and resets for each new goal and life", async () => {
  const seen: any[] = [];
  const sent: unknown[] = [];
  const review = makeGoalReviewer(async (req) => { sent.push(req); return response("achieved"); }, (e) => seen.push(e));
  for (const t of [1, 1, 3, 8, 9, 10]) assert.equal(await review(sample(t)), false);
  assert.equal(await review(sample(11)), true);
  assert.equal(await review(sample(11)), false);
  for (let t = 12; t <= 15; t++) await review(sample(t));
  for (let t = 16; t <= 20; t++) assert.equal(await review(sample(t, true, "another")), false);
  for (let t = 21; t <= 26; t++) await review({ ...sample(t, true, "another"), lifeIndex: 2 });
  assert.deepEqual(seen.map((e) => e.round), [11, 26]);
  assert.deepEqual(seen.map((e) => e.request), sent);
});

test("inconclusive, failed requests and blocked reviews never nudge or leave a delayed suggestion", async () => {
  const reports: any[] = [];
  const sequence = ["failed","ongoing","refusal","network","failed"];
  const review = makeGoalReviewer(async () => {
    const k = sequence.shift()!;
    if (k === "network") throw Error("connection");
    return response(k);
  }, (e) => reports.push(e));
  for (let t = 0; t <= 25; t++) assert.equal(await review(sample(t, t !== 5)), t === 25);
  assert.equal(reports.length, 5);
  assert.equal(reports.filter((e) => e.error).length, 2);
  assert.deepEqual(reports.map((e) => e.suggest), [false,false,false,false,true]);
});

test("retrying the same frozen window cannot bring forward a goal review", async () => {
  const rounds: unknown[] = [];
  const review = makeGoalReviewer(async () => response("achieved"), (e) => rounds.push(e.round));
  for (let round = 1; round <= 12; round++) {
    await review({ ...sample(round), committedWindows: Math.max(0, round - 7) });
  }
  assert.deepEqual(rounds, [12]);
});
