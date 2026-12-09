// THINK_NUDGE_ON_REPEAT, short cycles (agent.ts cycleOf): two or three different steps that go round and undo each
// other trigger the repeat nudge too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cycleOf, stateSig } from "./agent.ts";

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

test("cycleOf: forage (nearest) alternating with wait while eating is progress; with nothing eaten it is a cycle", () => {
  const f = (food: number) => ({ key: "forage", desc: "forage", sig: "none|0,0|2,2=bush", food });
  const w = (food: number) => ({ key: "wait", desc: "wait", sig: "none|0,0|", food });
  assert.equal(cycleOf([f(3), w(3), f(5), w(5), f(7), w(7)], 5), null, "food went up each round");
  assert.ok(cycleOf([f(5), w(5), f(5), w(4), f(4), w(4)], 5), "food only drained: no progress");
});

test("stateSig: a forage without x,y records the tile it chose", async () => {
  const { GameData } = await import("../game/gameData.ts");
  const { FakeGame } = await import("../game/fakeGame.ts");
  const gd = new GameData();
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
  g.setTile(2, 2, gd.idByName("Wild Gooseberry Bush")!);
  g.start();
  const a = { type: "forage" } as const;
  const before = stateSig(g.world, a, [2, 2]);
  assert.match(before, /\|2,2=/);
  g.setTile(2, 2, gd.idByName("Empty Wild Gooseberry Bush") ?? 0);
  g.world.handle({ type: "MC", chunk: { x: 2, y: 2, w: 1, h: 1, cells: [{ biome: 0, floor: 0, obj: { id: gd.idByName("Empty Wild Gooseberry Bush") ?? 0, contained: [] } }] } });
  assert.notEqual(stateSig(g.world, a, [2, 2]), before, "the bush picked down shows");
  assert.equal(stateSig(g.world, a), stateSig(g.world, { type: "wait" } as never).replace(/\|$/, "|"));
});
