import assert from "node:assert/strict";
import { test } from "node:test";
import { canUse, previewUse } from "./interactions.ts";
import { gd, ReplayWorld, scenes } from "./scene.ts";

function setup(held: string, target: string, age = 20) {
  const w = new ReplayWorld({
    ...scenes[0],
    x: 0,
    y: 0,
    age,
    held,
    people: [],
    tiles: [{ x: 1, y: 0, name: target }],
  });
  return { w, t: w.things[0] };
}

test("use is directional, filters unsupported pairs and has no game side effects", () => {
  for (const [held, name, valid] of [
    ["Stone", "Clay", true],
    ["Clay", "Stone", false],
    ["Clay", "Gooseberry", false],
    ["Clay", "Cold Goose Egg", false],
    ["Clay", "Clay Pit", true],
    ["Clay", "Clay", true],
  ] as const) {
    const { w, t } = setup(held, name);
    const before = w.signature();
    assert.equal(canUse(w, t), valid, held + " on " + name);
    assert.equal(previewUse(w, t) !== null, valid, held + " on " + name);
    assert.equal(w.signature(), before);
    assert.deepEqual(w.game.sent, []);
  }
});

test("bare hands can gather, pick up loose items and respect pickup ages", () => {
  for (const [target, age, valid] of [
    ["Big Hard Rock", 20, false],
    ["Clay", 3, true],
    ["Clay", 2, false],
    ["Clay Deposit", 3, true],
    ["Clay Deposit", 2, false],
    ["Fruiting Milkweed", 20, true],
  ] as const) {
    const { w, t } = setup("nothing", target, age);
    assert.equal(canUse(w, t), valid, target + " at age " + age);
    assert.equal(previewUse(w, t) !== null, valid, target + " at age " + age);
  }
});

test("the exact clay pit transition predicts gathering and putting the clay back", async () => {
  const { w, t } = setup("nothing", "Clay Pit");
  assert.equal(previewUse(w, t), "get Clay, leave Clay Pit (3/4 left)");
  await w.apply({ move: { kind: "use", x: t.x, y: t.y, target: t.name }, text: "Gather clay" });
  const pit = w.things[0];
  assert.equal(w.held, "Clay");
  assert.equal(pit.name, "Clay Pit (3/4 left)");
  assert.equal(previewUse(w, t), null);
  const before = w.signature();
  const sent = [...w.game.sent];
  assert.equal(previewUse(w, pit), "put Clay back (4/4), hands empty");
  assert.equal(w.signature(), before);
  assert.deepEqual(w.game.sent, sent);
  await w.apply({ move: { kind: "use", x: pit.x, y: pit.y, target: pit.name }, text: "Return clay" });
  assert.equal(w.held, "nothing");
  assert.equal(w.things[0].id, t.id);
});

test("previews distinguish picking up, crafting with a tool, filling a bowl and gathering", () => {
  for (const [held, name, preview] of [
    ["nothing", "Gooseberry", "pick up Gooseberry"],
    ["Clay", "Clay Pit (1/4 left)", "put Clay back (2/4), hands empty"],
    ["Stone", "Clay", "keep Stone, leave Wet Clay Bowl"],
    ["Gooseberry", "Clay Bowl", "hands empty, leave Bowl of Gooseberries (1/6 left)"],
    ["nothing", "Fruiting Milkweed", "get Milkweed Stalk, leave Milkweed Debris"],
    ["nothing", "Juniper Tree", "get Juniper Tinder"],
  ]) {
    const { w, t } = setup(held, name);
    assert.equal(previewUse(w, t), preview);
    assert.deepEqual(w.game.sent, []);
  }
});

test("last use consumes the exact stage and removes the now-empty bush from eligible targets", async () => {
  const { w, t } = setup("nothing", "Wild Gooseberry Bush (1/6 left)");
  assert.equal(canUse(w, t), true);
  assert.equal(previewUse(w, t), "get Gooseberry, leave Empty Wild Gooseberry Bush");
  await w.apply({ move: { kind: "use", x: t.x, y: t.y, target: t.name }, text: "Pick the last berry" });
  assert.equal(w.held, "Gooseberry");
  assert.equal(canUse(w, t), false);
  await w.apply({ move: { kind: "drop" }, text: "Put the berry down" });
  const bush = w.things.find((a) => a.x === t.x && a.y === t.y)!;
  assert.equal(bush.name, "Empty Wild Gooseberry Bush");
  assert.equal(canUse(w, bush), false);
});

test("a container must have a free slot and accept the held item", () => {
  const { w, t } = setup("Gooseberry", "Basket");
  assert.equal(canUse(w, t), true);
  assert.equal(previewUse(w, t), "store Gooseberry in Basket, hands empty");
  assert.equal(w.game.contents.has("1,0"), false);
  w.game.contents.set("1,0", Array(gd.get(t.id)!.numSlots).fill(w.me.held));
  assert.equal(canUse(w, t), false);
  assert.equal(previewUse(w, t), null);
  const large = setup("Flat Rock", "Basket");
  assert.equal(canUse(large.w, large.t), false);
});

test("no empty ground, stale IDs, out-of-sight targets, occupied arms or identity transitions", (ctx) => {
  const { w, t } = setup("nothing", "Clay");
  assert.equal(canUse(w, { x: 0, y: 1, id: 0 }), false);
  assert.equal(canUse(w, { ...t, id: t.id + 1 }), false);
  w.me.x = -8;
  assert.equal(canUse(w, t), false);
  w.me.x = 0;
  w.me.held = -1;
  assert.equal(canUse(w, t), false);
  w.me.held = 0;
  ctx.mock.method(gd, "transition", (actor: number, target: number) => ({
    newActor: actor,
    newTarget: target,
  }));
  assert.equal(canUse(w, t), false);
  assert.equal(previewUse(w, t), null);
});
