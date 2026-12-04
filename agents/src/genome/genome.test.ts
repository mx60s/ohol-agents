// The genome model against NumPy and the study's reference implementation (compbench/genome.py in
// ~/ohol-traits/bench). fixture/reference.json is made by fixture/make_fixture.py; with
// GENOME_REFERENCE_PYTHON=<python with numpy> the script is also run fresh and compared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NpRandom, seedWords } from "./nprandom.ts";
import { drawGenome, genomeParamsFromEnv, householderQr, lifeSeed, meanGenome, poleCoefficients, simplexFounder, simplexFounders, type GenomeParams } from "../traits.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const ref = JSON.parse(readFileSync(path.join(here, "fixture", "reference.json"), "utf8"));
const TOL = 1e-12;

function close(a: number[], b: number[], tol = TOL, what = "") {
  assert.equal(a.length, b.length, what);
  a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) <= tol * Math.max(1, Math.abs(b[i])), `${what}[${i}]: ${x} vs ${b[i]}`));
}

test("NpRandom: raw uint64, random() and standard normals equal numpy.random.default_rng draw for draw", () => {
  for (const r of ref.raw) {
    const g = new NpRandom(r.seed);
    assert.deepEqual(Array.from({ length: 5 }, () => g.nextUint64().toString()), r.uint64, `uint64 seed ${JSON.stringify(r.seed)}`);
    assert.deepEqual(Array.from({ length: 5 }, () => g.random()), r.random, "random()");
    const z = g.normals(100_000);
    // the body of the ziggurat is exact arithmetic; only the tail (log1p / exp) could differ in the last bit
    close(z.slice(0, 50), r.normal_first, TOL, "first normals");
    for (const [i, v] of Object.entries(r.normal_at)) close([z[Number(i)]], [v as number], TOL, `normal ${i}`);
    let s = 0;
    for (const x of z) s += x;
    assert.ok(Math.abs(s - r.normal_sum) < 1e-9, `sum ${s} vs ${r.normal_sum}`);
    assert.ok(Math.abs(Math.max(...z.map(Math.abs)) - r.normal_abs_max) < 1e-12);
  }
});

test("seed words follow numpy's _coerce_to_uint32_array", () => {
  assert.deepEqual(seedWords(0), [0]);
  assert.deepEqual(seedWords(2 ** 32 + 5), [5, 1]);
  assert.deepEqual(seedWords([7, 123456789012]), [7, 123456789012 % 2 ** 32, Math.floor(123456789012 / 2 ** 32)]);
});

test("simplex founders equal compbench.genome.simplex_founders on the same seeds", () => {
  for (const f of ref.founders) {
    const pts = simplexFounders(new NpRandom(f.seed), 5, f.sd);
    pts.forEach((row, i) => close(row, f.points[i], 1e-12, `seed ${JSON.stringify(f.seed)} vertex ${i}`));
  }
});

test("simplex founders: regular, centred, per-trait SD 0.3, span all 5 traits", () => {
  const pts = simplexFounders(new NpRandom(20261204), 5, 0.3);
  assert.equal(pts.length, 6);
  for (let j = 0; j < 5; j++) {
    const col = pts.map((r) => r[j]);
    const m = col.reduce((a, b) => a + b, 0) / 6;
    assert.ok(Math.abs(m) < 1e-12);
    assert.ok(Math.abs(Math.sqrt(col.reduce((a, b) => a + (b - m) ** 2, 0) / 6) - 0.3) < 1e-12);
  }
  const dist: number[] = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) dist.push(Math.hypot(...pts[i].map((x, k) => x - pts[j][k])));
  for (const x of dist) assert.ok(Math.abs(x - dist[0]) < 1e-12);
  // rank 5: QR of the 5 x 5 differences from vertex 5 has no zero on R's diagonal
  const { rdiag } = householderQr(pts.slice(0, 5).map((r) => r.map((x, k) => x - pts[5][k])));
  assert.ok(rdiag.every((x) => Math.abs(x) > 1e-6));
});

test("founder k: vertex k of the run's rotation; founders 6+ use a second rotation", () => {
  const params = genomeParamsFromEnv({ TRAIT_SEED: "20261204" });
  const pts = ref.founders[0].points;
  for (let k = 0; k < 6; k++) close(simplexFounder(params, k).g, pts[k], 1e-12);
  const b1 = ref.founders.find((f: any) => JSON.stringify(f.seed) === "[20261204,1]").points;
  const f7 = simplexFounder(params, 7);
  assert.equal(f7.block, 1);
  assert.equal(f7.vertex, 1);
  close(f7.g, b1[1], 1e-12);
});

test("a child's genome equals the reference rule (0.90 mother + 0.05 civ mean + 0.05 * 0 + mutation; noise; clip)", () => {
  assert.deepEqual(ref.rules.new, [0.9, 0.05]);
  const params = genomeParamsFromEnv({});
  for (const c of ref.children) {
    const d = drawGenome(params, { kind: "child", motherG: c.mother, civMean: c.civ }, c.seed);
    close(d.g, c.g, 1e-12, "g");
    close(d.e, c.e, 1e-12, "e");
    close(d.p, c.p, 1e-12, "p");
  }
});

/** compbench.genome.simulate_civ, line for line, on NpRandom, with the harness's drawGenome for each birth */
function simulateCiv(seed: number, years: number, burnIn: number) {
  const P = { target: 35, adult: 14, fertile: [14, 40], maxAge: 60, baseBirth: 0.18, childDeath: 0.04, adultDeath: 0.015 };
  const params: GenomeParams = genomeParamsFromEnv({});
  const d = params.traits.length;
  const rng = new NpRandom(seed);
  const founders = simplexFounders(rng, d, params.founderSd);
  let extinctions = 0;
  for (;;) {
    type A = { id: number; g: number[]; age: number; female: boolean; gen: number };
    let alive: A[] = founders.map((g, i) => ({ id: i, g: [...g], age: P.adult, female: true, gen: 0 }));
    let nextId = founders.length;
    const born: any[] = [];
    let last = -1;
    for (let year = 0; year < years; year++) {
      last = year;
      const adults = alive.filter((a) => a.age >= P.adult);
      const meanAdult = meanGenome(adults.map((a) => a.g), d);
      const n = alive.length;
      const pBirth = Math.min(0.5, P.baseBirth * (P.target / Math.max(n, 1)) ** 2);
      const babies: A[] = [];
      for (const m of alive) {
        if (m.female && P.fertile[0] <= m.age && m.age <= P.fertile[1] && rng.random() < pBirth) {
          // the reference draws each birth from the civ's one generator; the harness's drawGenome takes it too
          const dr = drawGenome(params, { kind: "child", motherG: m.g, civMean: meanAdult }, rng);
          const child: A = { id: nextId, g: dr.g, age: 0, female: rng.random() < 0.5, gen: m.gen + 1 };
          nextId++;
          babies.push(child);
          if (year >= burnIn) born.push({ id: child.id, year, mother: m.id, gen: child.gen, g: dr.g, e: dr.e, p: dr.p });
        }
      }
      const survivors: A[] = [];
      for (const a of alive) {
        a.age += 1;
        const q = a.age < P.adult ? P.childDeath : P.adultDeath;
        if (a.age < P.maxAge && rng.random() >= q) survivors.push(a);
      }
      alive = [...survivors, ...babies];
      if (!alive.some((a) => a.female && a.age < P.fertile[1])) break;
    }
    if (born.length && last === years - 1) return { founders, born, extinctions };
    extinctions++;
    if (extinctions > 50) throw new Error("kept dying out");
  }
}

test("a whole neutral civ replays the reference simulate_civ draw for draw (founders, every birth's g, e, p)", () => {
  for (const c of ref.civs) {
    const sim = simulateCiv(c.seed, c.years, 0);
    assert.equal(sim.extinctions, c.extinctions);
    sim.founders.forEach((row, i) => close(row, c.founders[i], 1e-12, "founder"));
    assert.equal(sim.born.length, c.born.length, `births, seed ${c.seed}`);
    sim.born.forEach((b, i) => {
      const r = c.born[i];
      assert.deepEqual([b.id, b.year, b.mother, b.gen], [r.id, r.year, r.mother, r.gen]);
      close(b.g, r.g, 1e-9, `g of ${b.id}`);
      close(b.e, r.e, 1e-12, `e of ${b.id}`);
      close(b.p, r.p, 1e-9, `p of ${b.id}`);
    });
  }
});

test("pole coefficients: sign picks the pole, |p| the coefficient, zero gives none (as adapters_for)", () => {
  for (const a of ref.adapters) {
    const names = Object.keys(a.p);
    const got = poleCoefficients(names, names.map((n) => a.p[n]));
    const want = Object.fromEntries(a.adapters.map((x: any) => [x.adapter, x.scale]));
    assert.deepEqual(Object.keys(got), Object.keys(want));
    for (const k of Object.keys(want)) assert.ok(Math.abs(got[k] - want[k]) < 1e-4, k);
  }
  assert.deepEqual(poleCoefficients(["O", "C"], [0.31, -0.12]), { O_high: 0.31, C_low: 0.12 });
});

test("settings: study defaults, legacy preset, overrides, and bad values refused", () => {
  const s = genomeParamsFromEnv({});
  assert.deepEqual(
    { ...s },
    { model: "study", traits: ["O", "C", "E", "A", "N"], founders: "simplex", founderSd: 0.3, wMother: 0.9, wCiv: 0.05, mutationSd: 0.13, noiseSd: 0.25, clip: 1, clipGenotype: false, adultAge: 14, seed: 20261204 },
  );
  const l = genomeParamsFromEnv({ TRAIT_MODEL: "legacy" });
  assert.deepEqual([l.founders, l.founderSd, l.wMother, l.wCiv, l.mutationSd, l.noiseSd, l.clip, l.clipGenotype], ["normal", 1, 1, 0, 0.15, 0, 2.5, true]);
  assert.deepEqual(l.traits, ["openness", "conscientiousness", "extraversion", "agreeableness", "neuroticism"]);
  const o = genomeParamsFromEnv({ TRAIT_DIMS: "O,C,E,A,N,HH", TRAIT_NOISE_SD: "0.1", TRAIT_SEED: "7" });
  assert.deepEqual([o.traits.length, o.noiseSd, o.seed], [6, 0.1, 7]);
  assert.throws(() => genomeParamsFromEnv({ TRAIT_MODEL: "nope" }));
  assert.throws(() => genomeParamsFromEnv({ TRAIT_W_MOTHER: "0.9", TRAIT_W_CIV: "0.2" }));
  assert.throws(() => genomeParamsFromEnv({ TRAIT_SEED: "-1" }));
  assert.throws(() => genomeParamsFromEnv({ TRAIT_NOISE_SD: "x" }));
});

test("a life is reproducible from its logged seed; different lives draw independently; |p| <= clip", () => {
  const params = genomeParamsFromEnv({});
  const seed = lifeSeed(params.seed, "study-r1-abc:17");
  assert.equal(seed.length, 3);
  assert.equal(seed[0], params.seed);
  const a = drawGenome(params, { kind: "child", motherG: [0.1, 0.2, 0.3, -0.4, 0], civMean: [0, 0, 0, 0, 0] }, seed);
  const b = drawGenome(params, { kind: "child", motherG: [0.1, 0.2, 0.3, -0.4, 0], civMean: [0, 0, 0, 0, 0] }, JSON.parse(JSON.stringify(seed)));
  assert.deepEqual(a, b);
  const c = drawGenome(params, { kind: "child", motherG: [0.1, 0.2, 0.3, -0.4, 0], civMean: [0, 0, 0, 0, 0] }, lifeSeed(params.seed, "study-r1-abc:18"));
  assert.notDeepEqual(a.e, c.e);
  for (let i = 0; i < 300; i++) {
    const d = drawGenome(params, { kind: "child", motherG: [0.95, -0.95, 0, 0, 0], civMean: [0, 0, 0, 0, 0] }, [1, i]);
    assert.ok(d.p.every((x) => Math.abs(x) <= 1));
    d.p.forEach((x, k) => assert.equal(x, Math.max(-1, Math.min(1, d.g[k] + d.e[k]))));
  }
  // founders: g is the vertex, e is still drawn
  const f = drawGenome(params, { kind: "founder", founderIndex: 2 }, lifeSeed(params.seed, "x:1"));
  close(f.g, ref.founders[0].points[2], 1e-12);
  assert.ok(f.e.some((x) => x !== 0));
});

test("legacy preset: Eve ~ N(0, 1) clipped to 2.5, child = mother + N(0, 0.15), no noise term", () => {
  const params = genomeParamsFromEnv({ TRAIT_MODEL: "legacy" });
  const eves: number[] = [];
  const diffs: number[] = [];
  const mother = [0.3, -1.1, 0, 1.2, -0.4];
  for (let i = 0; i < 4000; i++) {
    const e = drawGenome(params, { kind: "founder", founderIndex: i }, [5, i]);
    assert.deepEqual(e.e, [0, 0, 0, 0, 0]);
    assert.deepEqual(e.p, e.g);
    eves.push(...e.g);
    const c = drawGenome(params, { kind: "child", motherG: mother, civMean: [9, 9, 9, 9, 9] }, [6, i]);
    c.g.forEach((x, k) => diffs.push(x - mother[k]));
  }
  const sd = (xs: number[]) => Math.sqrt(xs.reduce((a, b) => a + b * b, 0) / xs.length);
  assert.ok(Math.abs(sd(eves) - 1) < 0.03 && eves.every((x) => Math.abs(x) <= 2.5));
  assert.ok(Math.abs(sd(diffs) - 0.15) < 0.005, "civ mean has no weight in legacy");
});

test("fresh reference run (GENOME_REFERENCE_PYTHON set and the bench present) matches the stored fixture", { skip: !process.env.GENOME_REFERENCE_PYTHON }, () => {
  const bench = process.env.GENOME_REFERENCE_BENCH ?? path.join(os.homedir(), "ohol-traits", "bench");
  assert.ok(existsSync(path.join(bench, "compbench", "genome.py")), `no reference at ${bench}`);
  const outJson = execFileSync(process.env.GENOME_REFERENCE_PYTHON!, ["-I", path.join(here, "fixture", "make_fixture.py"), bench], {
    env: { ...process.env, GENOME_FIXTURE_STDOUT: "1" }, maxBuffer: 64 << 20,
  }).toString();
  const fresh = JSON.parse(outJson);
  delete fresh.numpy;
  const stored = { ...ref };
  delete stored.numpy;
  assert.deepEqual(fresh, stored);
});
