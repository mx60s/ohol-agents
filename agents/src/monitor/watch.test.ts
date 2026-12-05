import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Tailer } from "./watch.ts";
import type { Monitor } from "./monitor.ts";
import type { TurnRecord, YearMark } from "./types.ts";

function line(i: number) {
  return JSON.stringify({ t: i, agentId: "a01", playerId: 2, lifeIndex: 1, observation: "== YOU ==\n#2 LUNA X (woman, 30)\n", reply: `{"thought":"t${i}","action":{"type":"go"}}` }) + "\n";
}

test("tailer: skips history at the first start, follows new lines across a rotation, resumes from its state", () => {
  const root = mkdtempSync(path.join(tmpdir(), "monitor-tail-"));
  try {
    const dir = path.join(root, "run1-2026-12-04T01-00-00-000Z");
    mkdirSync(dir);
    const live = path.join(dir, "llm.jsonl");
    appendFileSync(live, line(1) + line(2));
    const seen: number[] = [];
    const years: YearMark[] = [];
    const m = { turn: (r: TurnRecord) => seen.push(r.t), year: (y: YearMark) => years.push(y) } as unknown as Monitor;
    const state = path.join(root, "tail.json");
    const t = new Tailer(root, m, state);
    t.poll();
    assert.deepEqual(seen, [], "history is not replayed");
    appendFileSync(live, line(3) + line(4).slice(0, 20));
    t.poll();
    assert.deepEqual(seen, [3], "a torn last line waits");
    appendFileSync(live, line(4).slice(20));
    // rotation: the live file is renamed, a new one starts
    renameSync(live, path.join(dir, "llm.20261204T010500Z.jsonl"));
    appendFileSync(path.join(dir, "llm.20261204T010500Z.jsonl"), ""); // nothing after the rename
    appendFileSync(live, line(5) + JSON.stringify({ t: 6, kind: "yearline", agentId: "a01", playerId: 2, input: "x" }) + "\n");
    t.poll();
    assert.deepEqual(seen, [3, 4, 5]);
    assert.equal(years.length, 1);
    // a restart resumes from the saved positions
    appendFileSync(live, line(7));
    const t2 = new Tailer(root, m, state);
    t2.poll();
    assert.deepEqual(seen, [3, 4, 5, 7]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tailer: adapter problems in adapters.jsonl and outages.jsonl reach the monitor (failed, pod-problem, a serving pause), nothing else", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "monitor-adapters-"));
  try {
    const dir = path.join(root, "run1-2026-12-05T01-00-00-000Z");
    mkdirSync(dir);
    appendFileSync(path.join(dir, "adapters.jsonl"), JSON.stringify({ t: 1, kind: "failed", lifeId: "run1:3", error: "old" }) + "\n");
    const got: Record<string, unknown>[] = [];
    const m = { turn() {}, year() {}, adapterProblem: (d: Record<string, unknown>) => got.push(d) } as unknown as Monitor;
    const t = new Tailer(root, m, null);
    t.poll();
    assert.equal(got.length, 0, "history is not replayed");
    appendFileSync(path.join(dir, "adapters.jsonl"), [{ t: 2, kind: "registered", lifeId: "run1:4" }, { t: 3, kind: "failed", lifeId: "run1:5", error: "x" }, { t: 4, kind: "pod-problem", lifeId: "run1:6", pod: "p1", problem: "base adapters" }].map((x) => JSON.stringify(x)).join("\n") + "\n");
    appendFileSync(path.join(dir, "outages.jsonl"), [{ t: 5, event: "paused", kind: "serving", reason: "canary" }, { t: 6, event: "paused", kind: "cut" }].map((x) => JSON.stringify(x)).join("\n") + "\n");
    t.poll();
    assert.deepEqual(got.map((d) => d.t), [3, 4, 5]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("monitor: an adapter problem is raised at once as flag adapter, one slot per pod or life", async () => {
  const { Monitor } = await import("./monitor.ts");
  const { monitorSettings } = await import("./settings.ts");
  const raised: any[] = [];
  const mon = new Monitor(monitorSettings({}), { router: { raise: async (f: any) => (raised.push(f), "immediate"), fault: async () => {} } } as any);
  mon.adapterProblem({ t: 1, kind: "pod-problem", pod: "p1", problem: "base adapters must be none" }, "run1");
  mon.adapterProblem({ t: 2, kind: "failed", lifeId: "run1:5", error: "x" }, "run1");
  await mon.settle();
  assert.deepEqual(raised.map((f) => [f.flag, f.agentId]), [["adapter", "serving:p1"], ["adapter", "run1:5"]]);
  assert.match(raised[0].detail, /pod p1 does not serve the pinned adapters: base adapters/);
});
