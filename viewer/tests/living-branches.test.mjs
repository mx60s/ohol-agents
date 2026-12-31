import assert from "node:assert/strict";
import test from "node:test";
import { livingBranches } from "../src/site/logic.ts";

const person = (i, mother = i - 1, status = "dead") => ({
  lifeId: String(i), motherLifeId: mother == null ? null : String(mother), bornAt: i, status,
});
const flatten = (roots) => roots.flatMap(n => [n.life.lifeId, ...flatten(n.children)]);

test("living branches include young and old survivors beyond the folded generations", () => {
  const lives = Array.from({length: 84}, (_, i) => person(i + 1));
  lives[81].status = "alive";
  lives[83].status = "alive";
  lives.push(person(85, 83, "alive"), person(86, 83), person(87, 83, "lost"));
  const roots = livingBranches(lives.reverse());
  assert.deepEqual(flatten(roots), ["80", "81", "82", "83", "84", "85"]);
  assert.deepEqual(roots[0].children[0].children[0].children[0].children.map(n => n.life.lifeId), ["84", "85"]);
  assert.deepEqual(flatten(livingBranches([...lives, person(88, 20, "alive")])), ["19", "20", "88", "80", "81", "82", "83", "84", "85"]);
});

test("births, deaths, missing mothers and extinct families are reflected at each refresh", () => {
  const first = person(1, null, "alive");
  const orphan = person(3, 2, "alive");
  assert.deepEqual(flatten(livingBranches([first, orphan])), ["1", "3"]);
  const baby = person(4, 3, "alive");
  orphan.status = "dead";
  first.status = "dead";
  assert.deepEqual(flatten(livingBranches([first, orphan, baby])), ["3", "4"]);
  baby.status = "dead";
  assert.deepEqual(livingBranches([first, orphan, baby]), []);
  assert.deepEqual(livingBranches([]), []);
});
