// traits.ts helpers. The genome model itself (founders, inheritance, noise, the legacy preset, agreement
// with the reference implementation) is tested in genome/genome.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEGACY_TRAIT_DIMS, STUDY_TRAIT_DIMS, parseTraitDims, seededRng } from "./traits.ts";

test("parseTraitDims: default, custom, dedupe, invalid", () => {
  assert.deepEqual(parseTraitDims(undefined), STUDY_TRAIT_DIMS);
  assert.deepEqual(parseTraitDims("  ", LEGACY_TRAIT_DIMS), LEGACY_TRAIT_DIMS);
  assert.deepEqual(parseTraitDims("curiosity, caution ,curiosity,risk_taking"), ["curiosity", "caution", "risk_taking"]);
  assert.throws(() => parseTraitDims("ok,bad name"));
  assert.throws(() => parseTraitDims("__proto__x,1abc"));
});

test("seededRng is reproducible and uniform on [0, 1)", () => {
  const a = seededRng(3), b = seededRng(3);
  const xs = Array.from({ length: 10000 }, () => a());
  assert.deepEqual(xs.slice(0, 5), Array.from({ length: 5 }, () => b()));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  assert.ok(Math.abs(xs.reduce((s, x) => s + x, 0) / xs.length - 0.5) < 0.02);
});
