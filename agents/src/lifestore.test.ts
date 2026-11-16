import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LifeStore } from "./lifestore.ts";
import { seededRng } from "./traits.ts";
import { FakeEvents } from "./test-helpers.ts";

const DIMS = ["openness", "neuroticism"];

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "lifestore-"));
  const f = new FakeEvents();
  const mk = (seed = 1) => new LifeStore({ logDir: dir, dims: DIMS, mutationSd: 0.15, traitSource: "mock", rng: seededRng(seed), now: () => f.t });
  return { dir, f, mk, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("rebuild from disk after a simulated crash (journal only) and a clean restart (snapshot)", () => {
  const { dir, f, mk, cleanup } = setup();
  try {
    const runDir = path.join(dir, "runA-2026");
    const a = mk();
    a.load();
    a.handle("runA", runDir, f.eve("a01", 10));
    a.handle("runA", runDir, f.ev("thought", "a01", 10, undefined, { name: "EVE HOPE", text: "find berries" }));
    a.snapshot(); // part of the history in the snapshot...
    a.handle("runA", runDir, f.child("a02", 11, 10));
    a.handle("runA", runDir, f.ev("say", "a01", 10, { playerId: 10, heardBy: ["a02"] }));
    a.handle("runA", runDir, f.death("a01", 10));
    a.flush(); // ...the rest only in the journal; no close() = crash
    const before = a.get("runA:10")!;
    const kidBefore = a.get("runA:11")!;
    // torn last line from the crash
    appendFileSync(path.join(dir, "research", "lives.journal.jsonl"), '{"lifeId":"runA:1');

    f.wait(1000);
    const b = mk(2);
    assert.equal(b.load(), 2);
    const eve = b.get("runA:10")!;
    assert.equal(eve.name, "EVE HOPE");
    assert.deepEqual(eve.traits, before.traits);
    assert.equal(eve.status, "dead");
    assert.deepEqual(eve.childLifeIds, ["runA:11"]);
    assert.equal(eve.activity.says, 1);
    assert.equal(eve.activity.thoughts, 1);
    // the child was alive when the process died: now lost, but presumed alive for a while
    const kid = b.get("runA:11")!;
    assert.equal(kid.status, "lost");
    assert.deepEqual(kid.traits, kidBefore.traits);
    assert.equal(b.lineages()[0].extinctAt, null);
    assert.equal(b.lineages()[0].living, 1);
    // per-life log survives
    const log = b.readLog("runA:10", null, 10)!;
    assert.deepEqual(log.events.map((e) => e.kind), ["death", "say", "thought", "birth"]);
    assert.equal(b.deaths(10)[0].lifeId, "runA:10");

    // a new run continues the lineage through the lost child
    const runDir2 = path.join(dir, "runB-2026");
    f.wait(20 * 60_000);
    b.handle("runB", runDir2, f.child("a01", 12, 11, 3));
    const g = b.get("runB:12")!;
    assert.equal(g.inherited, true);
    assert.equal(g.lineageId, "runA:10");
    b.close();

    // clean restart: snapshot only
    const c = mk(3);
    assert.equal(c.load(), 3);
    assert.equal(c.get("runB:12")!.motherLifeId, "runA:11");
    assert.equal(c.lineages()[0].maxGeneration, 3);
    assert.equal(readFileSync(path.join(dir, "research", "lives.journal.jsonl"), "utf8"), "");
  } finally {
    cleanup();
  }
});

test("livesSince pages by updatedAt without splitting ties", () => {
  const { dir, f, mk, cleanup } = setup();
  try {
    const s = mk();
    const runDir = path.join(dir, "r");
    for (let i = 1; i <= 5; i++) s.handle("r", runDir, f.eve(`a0${i}`, i));
    const p1 = s.livesSince(0, 2);
    assert.equal(p1.lives.length, 2);
    assert.equal(p1.more, true);
    const p2 = s.livesSince(p1.lives[1].updatedAt, 10);
    assert.equal(p2.lives.length, 3);
    assert.equal(p2.more, false);
    // ties: same timestamp for several records
    const t = f.t + 5000;
    for (const id of ["r:1", "r:2", "r:3"]) s.book.get(id)!.updatedAt = t;
    const tie = s.livesSince(f.t, 1);
    assert.equal(tie.lives.length, 3);
  } finally {
    cleanup();
  }
});

test("readLog paginates newest first", () => {
  const { dir, f, mk, cleanup } = setup();
  try {
    const s = mk();
    const runDir = path.join(dir, "r");
    s.handle("r", runDir, f.eve("a01", 1));
    for (let i = 0; i < 30; i++) s.handle("r", runDir, f.ev("thought", "a01", 1));
    s.handle("r", runDir, f.ev("system", "a01", 1)); // not logged
    const p1 = s.readLog("r:1", null, 20)!;
    assert.equal(p1.events.length, 20);
    assert.ok(p1.events[0].seq > p1.events[19].seq);
    const p2 = s.readLog("r:1", p1.nextBefore, 20)!;
    assert.equal(p2.events.length, 11);
    assert.equal(p2.nextBefore, null);
    assert.equal(p2.events.at(-1)!.kind, "birth");
    assert.equal(s.readLog("r:999", null, 5), null);
  } finally {
    cleanup();
  }
});
