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
