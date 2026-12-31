import assert from "node:assert/strict";
import test from "node:test";
import { GameData } from "../../agents/src/game/gameData.ts";
import { branches, inventionIndex } from "../src/site/tech.ts";

test("Every milestone is a real non-food base object and related paths resolve", () => {
  const gd = new GameData();
  const names = new Set(branches.map(b => b.name));
  assert.equal(names.size, branches.length);
  for (const b of branches) {
    for (const name of b.related) assert.ok(names.has(name), name);
    assert.equal(new Set(b.steps.map(s => s.id)).size, b.steps.length);
    for (const s of b.steps) {
      if (s.cropIcon) assert.ok(gd.get(s.cropIcon));
      for (const id of [s.id, s.relatedFirst].filter(Boolean)) {
        assert.equal(gd.get(id)?.food, 0, b.name + " / " + gd.name(id));
        assert.equal(gd.base(id), id);
      }
    }
  }
});

test("Cold iron, an unrelated item of the same name and a later knife cannot fill in missing steel steps", () => {
  const knife = { t: 7, item: "Knife", objectId: 560, lifeId: "first" };
  const index = inventionIndex([
    { ...knife, t: 20, lifeId: "second" }, knife, { t: 2, item: "Cold Iron Bloom", objectId: 310 },
    { t: 2, item: "Steel Ingot" }, { t: 3, objectId: 902, item: "Steel Ingot" },
  ]);
  assert.equal(index.get(560), knife);
  assert.equal(index.has(313), false);
  assert.equal(index.has(326), false);
});

test("Dry beans in a bowl cannot register as planted or harvested green beans", () => {
  const index = inventionIndex([{ t: 1, item: "Bowl of Dry Beans", objectId: 1176 }]);
  const beans = branches.find(b => b.name === "Green beans");
  assert.ok(beans.steps.some(s => s.id === 1162));
  assert.ok(beans.steps.some(s => s.id === 4788));
  assert.equal(beans.steps.filter(s => index.has(s.id)).length, 0);
});

test("The scrolling catalog uses actual base IDs with unique paths and items", async () => {
  const {catalog} = await import("../src/site/techCatalog.ts");
  const gd = new GameData();
  const paths = catalog.flatMap(s => s.paths);
  assert.ok(paths.length >= 100);
  assert.equal(new Set(paths.map(p=>p.name)).size, paths.length);
  for(const p of paths) {
    assert.ok(p.name && p.group && p.steps.length);
    assert.equal(new Set(p.steps.map(([id])=>id)).size, p.steps.length, p.name);
    for(const [id,label] of p.steps) {
      assert.ok(label && gd.get(id), p.name + " / " + label);
      assert.equal(gd.get(id).food,0,label);
      assert.equal(gd.base(id),id,label);
    }
  }
});

test("Future tech is a stable category, independent of which items were made", async () => {
  const { catalog, categories } = await import("../src/site/techCatalog.ts");
  const section = catalog.find(s => s.slug === "future-tech");
  assert.equal(section.title, "Future tech");
  assert.equal(categories[0], section);
  assert.deepEqual(new Set(categories), new Set(catalog));
  const all = section.paths.flatMap(p => p.steps.map(([id]) => id));
  for (const id of [5000, 4986, 4977, 4974, 4969, 5002, 4961, 4959, 2703, 2671]) assert.ok(all.includes(id));
  assert.equal(all.length, new Set(all).size);
  const firsts = inventionIndex([{t:1, objectId:5000, item:"Launch Pad"}]);
  assert.deepEqual(all.filter(id => firsts.has(id)),[5000]);
});
