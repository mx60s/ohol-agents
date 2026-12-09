import assert from "node:assert/strict";
import { test } from "node:test";
import { makeTimedGoalReminder } from "./goal-reminder.ts";

test("a goal reminder follows game time, defers until available and resets for each goal", async () => {
  const shown: number[] = [];
  const check = makeTimedGoalReminder({ cycleMs: 800, timeScale: 1 }, row => shown.push(row.round));
  const ask = (round: number, options = {}) => check({ agentId: "a", playerId: 2, lifeIndex: 1, round,
    goal: "Bring food home", goalSetAt: 800, worldTime: round * 800, canNudge: true, history: [], ...options });
  assert.equal(await ask(10), false);
  assert.equal(await ask(11, { canNudge: false }), false);
  assert.equal(await ask(12), true);
  assert.equal(await ask(12), false);
  assert.equal(await ask(21), false);
  assert.equal(await ask(22), true);
  assert.equal(await ask(30, { goal: "Find shelter", goalSetAt: 24 * 800 }), false);
  assert.equal(await ask(34, { goal: "Find shelter", goalSetAt: 24 * 800 }), true);
  assert.equal(await ask(35, { playerId: 4, lifeIndex: 2, goalSetAt: 34 * 800 }), false);
  assert.deepEqual(shown, [12, 22, 34]);
});

test("a saved reminder keeps its spacing after a process restart", async () => {
  const check = makeTimedGoalReminder({ cycleMs: 800, timeScale: 1 }, () => {});
  const before = { agentId: "a", playerId: 2, lifeIndex: 1, goal: "Find shelter", goalSetAt: 800,
    lastGoalReminderAt: 12 * 800, canNudge: true, history: [] };
  assert.equal(await check({ ...before, round: 21, worldTime: 21 * 800 }), false);
  assert.equal(await check({ ...before, round: 22, worldTime: 22 * 800 }), true);
});
