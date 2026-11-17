import { test } from "node:test";
import assert from "node:assert/strict";
import { FLOWER_COLORS, FLOWER_SHAPES, FLOWER_VARIANTS, isKnownFlower, pickFlower, type Flower } from "./flowers.ts";

const key = (f: Flower) => `${f.shape}|${f.color}`;

test("pickFlower is deterministic per lifeId and taken set", () => {
  assert.deepEqual(pickFlower("run1:10"), pickFlower("run1:10"));
  const taken = [pickFlower("run1:1"), pickFlower("run1:2")];
  assert.deepEqual(pickFlower("run1:10", taken), pickFlower("run1:10", taken));
  assert.ok(isKnownFlower(pickFlower("run1:10")));
  assert.equal(FLOWER_VARIANTS, 56);
  const f = pickFlower("x");
  assert.equal(f.label, `${FLOWER_COLORS.find((c) => c.id === f.color)!.name} ${FLOWER_SHAPES.find((s) => s.id === f.shape)!.name}`);
});

test("pickFlower stays unique with many living relatives (30, then all 56)", () => {
  for (const n of [30, 56]) {
    const taken: Flower[] = [];
    for (let i = 0; i < n; i++) taken.push(pickFlower(`run1:${i}`, taken));
    assert.equal(new Set(taken.map(key)).size, n, `${n} distinct`);
  }
});

test("the first few relatives differ in both shape and colour", () => {
  const taken: Flower[] = [];
  for (let i = 0; i < 7; i++) taken.push(pickFlower(`run2:${i}`, taken));
  assert.equal(new Set(taken.map((f) => f.shape)).size, 7);
  assert.equal(new Set(taken.map((f) => f.color)).size, 7);
});

test("isKnownFlower rejects unknown ids and non-objects", () => {
  assert.equal(isKnownFlower(null), false);
  assert.equal(isKnownFlower({ shape: "orchid", color: "red", label: "red orchid" }), false);
  assert.equal(isKnownFlower({ shape: "rose", color: "teal", label: "teal rose" }), false);
});
