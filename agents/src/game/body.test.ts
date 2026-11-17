// Body skills against the in-process fake server (real game data, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameData } from "./gameData.ts";
import { Body } from "./body.ts";
import { FakeGame } from "./fakeGame.ts";

const gd = new GameData();
const SHARP_STONE = gd.idByName("Sharp Stone")!;
const BUSH = gd.idByName("Wild Gooseberry Bush")!;

function setup(held: number, bushAt: [number, number]) {
  const g = new FakeGame(gd);
  g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held, female: true });
  g.setTile(bushAt[0], bushAt[1], BUSH);
  return g;
}

test("forage with a tool in hand: eats, then picks the tool back up", async () => {
  const g = setup(SHARP_STONE, [5, 0]);
  g.food = 8;
  g.start();
  const body = new Body(g.conn, g.world, gd);
  const r = await body.forage();
  assert.equal(g.world.self!.held.id, SHARP_STONE, `tool back in hand (${r})`);
  assert.ok(g.food > 8, "ate");
  assert.match(r, /ate .*Gooseberry/);
  assert.match(r, /picked Sharp Stone back up/);
  assert.equal([...g.tiles.values()].filter((id) => id === SHARP_STONE).length, 0, "no stone left on the ground");
  // the tool was set down next to the food, not back where we started
  const drop = g.sent.find((c) => c.startsWith("DROP"))!;
  const [, dx, dy] = drop.split(" ").map(Number);
  assert.ok(Math.max(Math.abs(dx - 5), Math.abs(dy)) <= 2, `dropped next to the bush, not at the start (${drop})`);
});

test("forage carrying a baby: takes it along, sets it down by the food only briefly, and re-picks it", async () => {
  const g = setup(-2, [8, 0]);
  g.addPlayer({ id: 2, x: 0, y: 0, age: 0.5, held: 0, female: false, motherId: 1 });
  g.food = 6;
  g.start();
  const body = new Body(g.conn, g.world, gd);
  const r = await body.forage();
  assert.equal(g.world.self!.held.id, -2, `baby back in arms (${r})`);
  assert.match(r, /picked up baby .* again/);
  const down = g.babyLog.find((e) => e[2] === "down")!;
  const up = g.babyLog.find((e) => e[2] === "up" && e[0] >= down[0])!;
  assert.ok(down && up, "baby was put down and picked up");
  assert.ok(up[0] - down[0] < 2000, `baby down only briefly (${up[0] - down[0]} ms)`);
  const baby = g.players.get(2)!;
  assert.ok(Math.max(Math.abs(baby.x - 8), Math.abs(baby.y)) <= 2, "baby was carried to the food");
  // the walk to the food happened with the baby in arms: the first MOVE precedes the DROP
  assert.ok(g.sent.findIndex((c) => c.startsWith("MOVE")) < g.sent.findIndex((c) => c.startsWith("DROP")));
});

test("forage reports a baby it could not pick back up, with where it is", async () => {
  const g = setup(-2, [3, 0]);
  g.addPlayer({ id: 2, x: 0, y: 0, age: 0.5, held: 0, female: false, motherId: 1 });
  g.start();
  // sabotage: the server ignores the pickup
  const conn = g.conn;
  const body = new Body({ send: (c: string) => (c.startsWith("BABY") ? undefined : conn.send(c)) }, g.world, gd);
  const r = await body.forage();
  assert.match(r, /COULDN'T PICK THE BABY BACK UP/);
  assert.match(r, /baby #2 is at/);
});

test("a long walk stops on an urgent interrupt between legs", async () => {
  const g = setup(0, [100, 100]);
  g.start(40);
  const body = new Body(g.conn, g.world, gd);
  let legs = 0;
  body.interrupt = () => (legs++ >= 1 ? "your baby says F" : null);
  const r = await body.walkTo([[40, 0]]);
  assert.match(r, /stopped walking at .*your baby says F/);
});

test("pick_up_baby with full hands says why instead of a silent 'nothing happened'", async () => {
  const g = setup(SHARP_STONE, [9, 9]);
  g.addPlayer({ id: 2, x: 1, y: 0, age: 0.5, held: 0, female: false, motherId: 1 });
  g.start();
  const body = new Body(g.conn, g.world, gd);
  const r = await body.pickUpBaby(2);
  assert.equal(r, "tried to pick up #2: your hands are full (holding Sharp Stone); drop it first");
  assert.equal(g.sent.filter((c) => c.startsWith("BABY")).length, 0, "nothing sent");
});

test("forage carrying a baby: a peel left in hand after eating is dropped so the baby can be picked back up", async () => {
  const g = setup(-2, [4, 0]);
  g.addPlayer({ id: 2, x: 0, y: 0, age: 0.5, held: 0, female: false, motherId: 1 });
  g.eatLeaves.set(gd.idByName("Gooseberry")!, gd.idByName("Banana Peel")!);
  g.food = 6;
  g.start();
  const body = new Body(g.conn, g.world, gd);
  const r = await body.forage();
  assert.match(r, /dropped the Banana Peel/);
  assert.equal(g.world.self!.held.id, -2, `baby back in arms (${r})`);
  assert.match(r, /picked up baby .* again/);
});

test("forage with a tool: a peel left in hand is dropped and the tool picked back up", async () => {
  const g = setup(SHARP_STONE, [4, 0]);
  g.eatLeaves.set(gd.idByName("Gooseberry")!, gd.idByName("Banana Peel")!);
  g.food = 6;
  g.start();
  const body = new Body(g.conn, g.world, gd);
  const r = await body.forage();
  assert.equal(g.world.self!.held.id, SHARP_STONE, r);
  assert.match(r, /dropped the Banana Peel.*picked Sharp Stone back up/);
});
