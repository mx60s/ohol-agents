// The pilot report (pilot-report.ts) on a small synthetic run: it reads the life records, llm.jsonl, events.jsonl and
// positions.jsonl, counts thinking turns by trigger, measures the windows around a completed thinking turn, compares the
// nudge groups and lists what thinking turns wrote.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
});

test("windows and intervals: the statistics behave", () => {
  const w = windowStats([{ t: 1, round: 1, nudge: null, goal: "a", types: ["go"], steps: 1, food: null, cap: null, ok: true }, { t: 2, round: 2, nudge: null, goal: "b", types: ["use", "go"], steps: 2, food: null, cap: null, ok: true }], [], 0, 10, "a", new Set());
  assert.deepEqual([w.goalChange, w.multiStep, w.distinctTypes], [0.5, 0.5, 2]);
  const c = bootstrap([[1], [1], [1]], (x) => x.reduce((a, b) => a + b, 0) / x.length, 100, 1);
  assert.deepEqual(c, [1, 1]);
  const dd = diffCI([1, 1, 1, 1], [0, 0, 0, 0], 100, 1);
  assert.deepEqual([dd.diff, dd.ci[0], dd.ci[1]], [1, 1, 1]);
});
