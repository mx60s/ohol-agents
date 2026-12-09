// The run must not sit unnoticed with nobody alive (Population.checkEmptyWorld).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEAD_END_CONFIRM_MS, PAUSE_REMIND_MS } from "./population.ts";
import { rig } from "./alertrig.ts";

test("dead end: nobody alive and NO_NEW_EVES: one alert after the confirmation, then at the reminder rate, a record; the run goes on", () => {
  const { pop, P, open, alerts, rows, done } = rig({ noNewEves: true });
  try {
    const t0 = 1_800_000_000_000;
    // someone alive: nothing
    P.agents[0].status = "alive";
    open.add("a01");
    pop.checkEmptyWorld(t0);
    assert.equal(alerts.length, 0);
    // the last life ends: not yet (a death and its record can be a moment apart)
    P.agents[0].status = "dead";
    open.clear();
    pop.checkEmptyWorld(t0 + 5_000);
    pop.checkEmptyWorld(t0 + 5_000 + DEAD_END_CONFIRM_MS - 1);
    assert.equal(alerts.length, 0);
    pop.checkEmptyWorld(t0 + 5_000 + DEAD_END_CONFIRM_MS);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].subject, /^dead end: nobody alive, nobody can join$/);
    assert.match(alerts[0].body, /NO_NEW_EVES=1/);
    assert.match(alerts[0].body, /not ended automatically/);
    // every 5 s for an hour: one more at the reminder rate
    for (let s = 40; s <= 3600; s += 5) pop.checkEmptyWorld(t0 + s * 1000);
    assert.equal(alerts.length, 1 + Math.floor((3600 * 1000 - (5_000 + DEAD_END_CONFIRM_MS)) / PAUSE_REMIND_MS));
    assert.match(alerts[1].subject, /dead end: nobody alive, nobody can join \(\d+ min\)/);
    const dead = rows().filter((r) => r.event === "dead-end");
    assert.equal(dead.length, 1, "one record, however many reminders");
    assert.equal(dead[0].since, t0 + 5_000);
    assert.equal(dead[0].noNewEves, "NO_NEW_EVES=1");
    assert.equal(pop.halted, false, "nothing ends the run");
    // someone alive again (the owner lifted the rule): the record is closed and nothing more is said
    P.agents[1].status = "alive";
    pop.checkEmptyWorld(t0 + 3700 * 1000);
    assert.equal(rows().filter((r) => r.event === "empty-world-over").length, 1);
    const n = alerts.length;
    pop.checkEmptyWorld(t0 + 9000 * 1000);
    assert.equal(alerts.length, n);
  } finally {
    done();
  }
});

test("dead end: open lives (a game-server restart, a pause) and a run that never had a life are not a dead end", () => {
  const { pop, P, open, alerts, done } = rig({ noNewEves: true });
  try {
    const t0 = 1_800_000_000_000;
    // every slot out of the world, but two lives open (the server is down or the run paused)
    open.add("a01").add("a02");
    for (let s = 0; s <= 3600; s += 5) pop.checkEmptyWorld(t0 + s * 1000);
    assert.equal(alerts.length, 0);
    // a fresh run before its founders appeared
    open.clear();
    P.extras.lives = { book: { current: () => null }, runPopulation: () => ({ total: 0, living: 0 }) };
    for (let s = 0; s <= 3600; s += 5) pop.checkEmptyWorld(t0 + s * 1000);
    assert.equal(alerts.length, 0);
  } finally {
    done();
  }
});

test("empty world: nobody alive though a join is pending: an alert after EMPTY_WORLD_ALERT_S, then at the reminder rate", () => {
  const { pop, alerts, rows, done } = rig({ noNewEves: false, emptyWorldAlertMs: 600_000 });
  try {
    const t0 = 1_800_000_000_000;
    for (let s = 0; s < 600; s += 5) pop.checkEmptyWorld(t0 + s * 1000);
    assert.equal(alerts.length, 0, "no dead end: an Eve may still come in");
    pop.checkEmptyWorld(t0 + 600 * 1000);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].subject, /^world empty for 10 min$/);
    assert.match(alerts[0].body, /3 slots waiting/);
    for (let s = 605; s <= 600 + 1800; s += 5) pop.checkEmptyWorld(t0 + s * 1000);
    assert.equal(alerts.length, 2);
    assert.equal(rows().filter((r) => r.event === "empty-world").length, 1);
  } finally {
    done();
  }
  // EMPTY_WORLD_ALERT_S=0: off
  const off = rig({ noNewEves: false, emptyWorldAlertMs: 0 });
  try {
    for (let s = 0; s <= 7200; s += 5) off.pop.checkEmptyWorld(1_800_000_000_000 + s * 1000);
    assert.equal(off.alerts.length, 0);
  } finally {
    off.done();
  }
});
