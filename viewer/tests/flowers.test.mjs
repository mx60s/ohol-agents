// Per-person flowers: shared catalogue, viewer fallback assignment, palette vs hair colours, placement.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { FLOWER_COLORS, FLOWER_SHAPES, FLOWER_VARIANTS, pickFlower } from "../src/flowers.ts";
import { FLOWER_ART, flowerFor, flowersForLives, flowerSizeAtAge, recolorFlowerPixels } from "../src/ohol/flower.ts";
import { ELDER_HAIR, appearanceFor, hairGreyAmount, hexToRgb, mixHex, oklchToHex, SPAWNABLE_PEOPLE, FEMALE_POOL, MALE_HAIR_POOL } from "../src/ohol/appearance.ts";
import { composePerson } from "../src/ohol/compose.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIMS = ["openness", "conscientiousness", "extraversion", "agreeableness", "neuroticism"];
const key = (f) => `${f.shape}|${f.color}`;

test("the catalogue is shared verbatim with the agents service", { skip: !fs.existsSync(path.join(HERE, "../../agents/src/flowers.ts")) }, () => {
  assert.equal(fs.readFileSync(path.join(HERE, "../src/flowers.ts"), "utf8"), fs.readFileSync(path.join(HERE, "../../agents/src/flowers.ts"), "utf8"));
});

test("every shape has art; 6-10 shapes x ~8 colours", () => {
  for (const s of FLOWER_SHAPES) assert.ok(FLOWER_ART[s.id], s.id);
  assert.ok(FLOWER_SHAPES.length >= 6 && FLOWER_SHAPES.length <= 10);
  assert.ok(FLOWER_COLORS.length >= 7 && FLOWER_COLORS.length <= 9);
  assert.equal(FLOWER_VARIANTS, FLOWER_SHAPES.length * FLOWER_COLORS.length);
});

test("flowerFor: deterministic from lifeId; the record's flower wins", () => {
  const a = flowerFor({ lifeId: "r1:15", lineageId: "r1:3" });
  assert.deepEqual(flowerFor({ lifeId: "r1:15", lineageId: "r1:3" }), a);
  const ids = Array.from({ length: 40 }, (_, i) => `r1:${100 + i}`);
  assert.ok(new Set(ids.map((id) => key(flowerFor({ lifeId: id })))).size > 20, "different lives, different flowers");
  const rec = { shape: "tulip", color: "blue", label: "blue tulip" };
  assert.deepEqual(flowerFor({ lifeId: "r1:15", flower: rec }), rec);
  // unknown ids (a newer catalogue) fall back instead of drawing nothing
  assert.ok(FLOWER_ART[flowerFor({ lifeId: "r1:15", flower: { shape: "orchid", color: "teal", label: "x" } }).shape]);
});

test("flowerFor: living family members never share a variant (6, 30, 56 members)", () => {
  for (const n of [6, 30, 56]) {
    const fam = Array.from({ length: n }, (_, i) => `run7:${10 + i * 3}`);
    const fl = fam.map((id) => flowerFor({ lifeId: id, lineageId: "run7:10", livingFamilyLifeIds: fam }));
    assert.equal(new Set(fl.map(key)).size, n, `${n} members`);
    if (n <= Math.min(FLOWER_SHAPES.length, FLOWER_COLORS.length)) {
      assert.equal(new Set(fl.map((f) => f.shape)).size, n, "small families: all shapes differ");
      assert.equal(new Set(fl.map((f) => f.color)).size, n, "small families: all colours differ");
    }
  }
});

test("flowerFor: a newcomer never changes an older member's flower; oldest keep theirs", () => {
  const fam = ["run7:10", "run7:14", "run7:20", "run7:31"];
  const before = fam.map((id) => flowerFor({ lifeId: id, livingFamilyLifeIds: fam }));
  const joined = [...fam, "run7:40", "run7:41"];
  const after = fam.map((id) => flowerFor({ lifeId: id, livingFamilyLifeIds: joined }));
  assert.deepEqual(after, before);
  // order of the list doesn't matter (oldest = smallest player id)
  assert.deepEqual(fam.map((id) => flowerFor({ lifeId: id, livingFamilyLifeIds: [...joined].reverse() })), before);
  // the eldest is unaffected by anyone
  assert.deepEqual(before[0], flowerFor({ lifeId: "run7:10" }));
});

test("flowersForLives (records without flowers): unique among contemporaries, stable when others die or join", () => {
  const L = (pid, bornAt, diedAt = null) => ({ lifeId: `r:${pid}`, lineageId: "r:1", bornAt, diedAt });
  const lives = [L(1, 0, 500), L(2, 100), L(3, 150), L(4, 200), L(5, 260), L(6, 300), L(7, 320), L(8, 400)];
  const a = flowersForLives(lives);
  // everyone alive at the same time differs
  const alive = (t) => lives.filter((l) => l.bornAt <= t && (l.diedAt ?? Infinity) > t).map((l) => key(a.get(l.lifeId)));
  for (const t of [120, 330, 450, 600]) assert.equal(new Set(alive(t)).size, alive(t).length);
  // a death recorded later, and later births, change nobody's flower
  const b = flowersForLives([...lives.slice(0, 3), { ...lives[3], diedAt: 700 }, ...lives.slice(4), L(9, 800), L(10, 810)]);
  for (const l of lives) assert.deepEqual(b.get(l.lifeId), a.get(l.lifeId), l.lifeId);
  // record flowers are kept and avoided
  const rec = { shape: "daisy", color: "white", label: "white daisy" };
  const c = flowersForLives([{ ...L(1, 0), flower: rec }, L(2, 10)]);
  assert.deepEqual(c.get("r:1"), rec);
  assert.notEqual(key(c.get("r:2")), key(rec));
  // other lineages don't constrain
  assert.deepEqual(flowersForLives([L(2, 100), { ...L(99, 50), lineageId: "r:2" }]).get("r:2"), flowersForLives([L(2, 100)]).get("r:2"));
});

test("pickFlower with more living relatives than variants still returns a flower", () => {
  const taken = Array.from({ length: FLOWER_VARIANTS }, (_, v) => ({ shape: FLOWER_SHAPES[Math.floor(v / FLOWER_COLORS.length)].id, color: FLOWER_COLORS[v % FLOWER_COLORS.length].id }));
  assert.ok(pickFlower("x:1", taken).label);
});

// ------------------------------------------------------------------ palette vs hair colours

const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
function oklab(hex) {
  const [r, g, b] = hexToRgb(hex).map(lin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

test("flower colours sit >= 0.07 OKLab away from every hair tint (any personality, any age)", () => {
  // the hair space: OKLCH L 0.66, chroma 0..0.17, every hue, greyed for elders (hairColorForTraits, hairTintAtAge)
  const hair = [];
  for (let h = 0; h < 360; h += 4)
    for (let c = 0; c <= 0.17; c += 0.01) {
      const x = oklchToHex(0.66, c, h);
      for (const age of [25, 40, 45, 50, 55, 60]) hair.push(oklab(mixHex(x, ELDER_HAIR, hairGreyAmount(age))));
    }
  for (const col of FLOWER_COLORS) {
    const p = oklab(col.hex);
    const d = Math.min(...hair.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])));
    assert.ok(d >= 0.07, `${col.name} ${col.hex}: ${d.toFixed(3)}`);
  }
  // and the colours are distinct from each other
  for (const a of FLOWER_COLORS)
    for (const b of FLOWER_COLORS) {
      if (a === b) continue;
      const p = oklab(a.hex);
      const q = oklab(b.hex);
      assert.ok(Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > 0.1, `${a.name} vs ${b.name}`);
    }
});

test("recolorFlowerPixels: ink stays, petals take the tint, alpha unchanged", () => {
  // 3 px: black outline, pink petal, yellow centre
  const d = new Uint8ClampedArray([10, 10, 10, 255, 240, 120, 180, 255, 250, 220, 30, 200]);
  recolorFlowerPixels(d, 3, 1, [0, 0, 1], { keepCentre: true });
  assert.deepEqual([...d.slice(0, 4)], [10, 10, 10, 255]);
  assert.ok(d[6] > 100 && d[4] === 0 && d[5] === 0, "petal is blue");
  assert.deepEqual([...d.slice(8, 12)], [250, 220, 30, 200], "centre kept");
});

test("flower size: smaller for babies, full from 10", () => {
  assert.ok(flowerSizeAtAge(0.5) < flowerSizeAtAge(5));
  assert.ok(flowerSizeAtAge(5) < flowerSizeAtAge(10));
  assert.equal(flowerSizeAtAge(10), flowerSizeAtAge(60));
});

// ------------------------------------------------------------------ placement (needs generated assets)

const manifestPath = path.join(HERE, "..", "public", "ohol", "objects.json");
const haveAssets = fs.existsSync(manifestPath);
const M = haveAssets ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;

test("the flower is drawn last-but-held, on the head, at every age, facing and hairstyle", { skip: !haveAssets && "run npm run assets" }, () => {
  for (const s of FLOWER_SHAPES) if (FLOWER_ART[s.id].sprite !== undefined) assert.ok(M.sprites[FLOWER_ART[s.id].sprite], `sprite for ${s.id}`);
  const people = [...FEMALE_POOL.map((p) => [p.id, true]), ...MALE_HAIR_POOL.map((p) => [p.id, false]), [19, true], [347, false]];
  for (const [displayId, female] of people)
    for (const age of [0.5, 2, 5, 10, 15, 25, 45, 60])
      for (const facingLeft of [false, true]) {
        const ap = { ...appearanceFor({ displayId, female, lineageId: displayId, traits: {}, traitDims: DIMS, lifeId: `t:${displayId}` }), hairDonorId: displayId };
        const ops = composePerson(M, { displayId, age, facingLeft, appearance: ap });
        const fi = ops.findIndex((o) => o.flower);
        assert.ok(fi >= 0, "has a flower");
        assert.equal(fi, ops.length - 1, "drawn after hair, face and hat");
        const f = ops[fi];
        // the head sprite: the flower centre lies inside its visible box (sits on the head, never floats)
        const head = ops.find((o) => /^Head/.test(M.sprites[o.sprite]?.n ?? ""));
        const hs = M.sprites[head.sprite];
        const sx = head.flip ? -1 : 1;
        const cx = head.x + sx * (-hs.ax + hs.cx);
        const cy = head.y + hs.ay - hs.cy;
        assert.ok(Math.abs(f.x - cx) < hs.vw / 2 && Math.abs(f.y - cy) < hs.vh / 2, `${displayId} age ${age} ${facingLeft}`);
        // behind the face: toward the back of the head
        assert.ok(facingLeft ? f.x > cx : f.x < cx);
        assert.equal(f.flip, facingLeft);
      }
  // no lifeId and no flower -> none drawn (a family's generic look)
  const ap = appearanceFor({ displayId: 19, female: true, lineageId: 5, traits: {}, traitDims: DIMS });
  assert.ok(!composePerson(M, { displayId: 19, age: 25, appearance: ap }).some((o) => o.flower));
  assert.ok(SPAWNABLE_PEOPLE.length);
});
