// THINK_NUDGE_ON_REPEAT, short cycles (agent.ts cycleOf): two or three different steps that go round and undo each
// other trigger the repeat nudge too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cycleOf } from "./agent.ts";

const s = (key: string, sig: string) => ({ key, desc: key, sig });

test("cycleOf: a pick-up undone by a drop, three rounds (N=5: six steps)", () => {
  const use = s("use (3, 4)", "stone|0,0|empty");
  const drop = s("drop (3, 4)", "none|0,0|stone");
  assert.deepEqual(cycleOf([use, drop, use, drop, use, drop], 5), { desc: "use (3, 4), then drop (3, 4)", n: 3 });
  assert.equal(cycleOf([use, drop, use, drop, use], 5), null, "five steps are not enough");
  // older steps before the cycle don't matter
  assert.ok(cycleOf([s("go (1, 1)", "x"), s("eat", "y"), use, drop, use, drop, use, drop], 5));
});

test("cycleOf: three steps, two rounds; a walk there and back", () => {
  const a = s("go (5, 5)", "none|5,5|"), b = s("go (0, 0)", "none|0,0|"), c = s("wait", "none|0,0|");
  assert.deepEqual(cycleOf([a, b, c, a, b, c], 5), { desc: "go (5, 5), then go (0, 0), then wait", n: 2 });
  assert.deepEqual(cycleOf([a, b, a, b, a, b], 5), { desc: "go (5, 5), then go (0, 0)", n: 3 });
});

test("cycleOf: progress breaks it; identical steps are the plain repeat rule's; off at 0", () => {
  // the bush loses a berry each round: the state differs, so the cycle got somewhere
  const trail = [0, 1, 2].flatMap((i) => [s("forage (2, 2)", `none|0,0|bush${5 - i}`), s("drop (1, 1)", `none|0,0|`)]);
  assert.equal(cycleOf(trail, 5), null);
  const same = s("use (3, 3)", "a");
  assert.equal(cycleOf([same, same, same, same, same, same], 5), null);
  assert.equal(cycleOf([s("a", "1"), s("b", "2"), s("a", "1"), s("b", "2"), s("a", "1"), s("b", "2")], 0), null);
  // a broken pattern
  assert.equal(cycleOf([s("a", "1"), s("b", "2"), s("a", "1"), s("c", "3"), s("a", "1"), s("b", "2")], 5), null);
});
