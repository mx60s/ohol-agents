// Trait genomes (study design §6.4-6.5). Pure logic, no I/O.
//
// Every life gets a genotype g (heritable), a per-life noise term e and a trait setting
// p = clip(g + e). One model with settings (genomeParamsFromEnv); two presets:
//
//   TRAIT_MODEL=study (default)  Big Five O,C,E,A,N. Founders: the vertices of a randomly rotated regular
//                                simplex (rotation fixed by TRAIT_SEED), per-trait spread 0.3. Child:
//                                g = 0.90 g_mother + 0.05 mean(g of the civ's living adults) + 0.05 * 0
//                                    + N(0, 0.13^2) per trait; e ~ N(0, 0.25^2); |p| <= 1.
//   TRAIT_MODEL=legacy           the older mock mechanism: an Eve gets N(0, 1) per dimension, a child its
//                                mother's value + N(0, TRAIT_MUTATION_SD=0.15); no noise term; clipped to
//                                +-2.5 (the genotype itself, as before).
//
// Every draw comes from a NumPy-compatible generator (genome/nprandom.ts) seeded per life with
// lifeSeed(TRAIT_SEED, lifeId), logged with the life, so in Python
//   rng = np.random.default_rng(seed); z1 = rng.standard_normal(d); z2 = rng.standard_normal(d)
// gives the same numbers. A child's g = wMother * g_mother + wCiv * civMean + mutationSd * z1,
// e = noiseSd * z2. The simplex founders are compbench.genome.simplex_founders(default_rng(TRAIT_SEED)),
// checked against that reference implementation in genome.test.ts.
//
// Facets later: they are extra named traits (TRAIT_DIMS), each with its own pole adapters.

import { createHash } from "node:crypto";
import type { Traits } from "./api-types.ts";
import { NpRandom, type NpSeed } from "./genome/nprandom.ts";

export const STUDY_TRAIT_DIMS = ["O", "C", "E", "A", "N"];
/** the older mock mechanism's dimension names (TRAIT_MODEL=legacy) */
export const LEGACY_TRAIT_DIMS = ["openness", "conscientiousness", "extraversion", "agreeableness", "neuroticism"];
/** @deprecated name kept for older imports: the legacy dimension names */
export const DEFAULT_TRAIT_DIMS = LEGACY_TRAIT_DIMS;

export interface GenomeParams {
  /** "study" | "legacy": which preset the defaults came from (logged) */
  model: string;
  /** trait names, in order (TRAIT_DIMS); adapter poles are `<name>_high` / `<name>_low` */
  traits: string[];
  /** founders' genotypes: "simplex" (rotated regular simplex vertices) or "normal" (iid N(0, founderSd^2)) */
  founders: "simplex" | "normal";
  /** per-trait spread of the founders (TRAIT_FOUNDER_SD) */
  founderSd: number;
  /** weight on the mother's genotype (TRAIT_W_MOTHER) */
  wMother: number;
  /** weight on the mean genotype of the civ's living adults (TRAIT_W_CIV); the rest, 1 - wMother - wCiv, pulls to 0 */
  wCiv: number;
  /** mutation SD per trait per generation (TRAIT_MUTATION_SD) */
  mutationSd: number;
  /** per-life noise SD per trait (TRAIT_NOISE_SD) */
  noiseSd: number;
  /** |p| <= clip (TRAIT_CLIP) */
  clip: number;
  /** also clip the genotype g itself (TRAIT_CLIP_GENOTYPE; the legacy mechanism did) */
  clipGenotype: boolean;
  /** age from which a living life counts toward the civ mean (TRAIT_ADULT_AGE) */
  adultAge: number;
  /** run seed (TRAIT_SEED): fixes the simplex rotation and, with the life id, each life's draws */
  seed: number;
}

const PRESETS: Record<string, Omit<GenomeParams, "seed" | "model">> = {
  study: {
    traits: STUDY_TRAIT_DIMS, founders: "simplex", founderSd: 0.3, wMother: 0.9, wCiv: 0.05, mutationSd: 0.13, noiseSd: 0.25,
    clip: 1, clipGenotype: false, adultAge: 14,
  },
  legacy: {
    traits: LEGACY_TRAIT_DIMS, founders: "normal", founderSd: 1, wMother: 1, wCiv: 0, mutationSd: 0.15, noiseSd: 0,
    clip: 2.5, clipGenotype: true, adultAge: 14,
  },
};

/** the default run seed (TRAIT_SEED unset) */
export const DEFAULT_TRAIT_SEED = 20261204;

/**
 * Parse TRAIT_DIMS ("a,b,c"). Names must be identifier-like (letters, digits,
 * _ or -, max 40 chars); duplicates are dropped. Empty -> `fallback`.
 */
export function parseTraitDims(raw: string | undefined, fallback: string[] = STUDY_TRAIT_DIMS): string[] {
  if (!raw || !raw.trim()) return [...fallback];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const d = part.trim();
    if (!d) continue;
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(d)) throw new Error(`TRAIT_DIMS: invalid dimension name "${d}"`);
    if (!out.includes(d)) out.push(d);
  }
  return out.length ? out : [...fallback];
}

/** Genome settings from env: TRAIT_MODEL picks the preset, each TRAIT_* variable overrides one value. */
export function genomeParamsFromEnv(env: Record<string, string | undefined>): GenomeParams {
  const model = env.TRAIT_MODEL?.trim() || "study";
  const base = PRESETS[model];
  if (!base) throw new Error(`TRAIT_MODEL=${model}: expected "study" or "legacy"`);
  const num = (k: string, d: number) => {
    const raw = env[k];
    if (raw == null || raw.trim() === "") return d;
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new Error(`${k}=${raw} is not a number`);
    return v;
  };
  const founders = env.TRAIT_FOUNDERS?.trim() || base.founders;
  if (founders !== "simplex" && founders !== "normal") throw new Error(`TRAIT_FOUNDERS=${founders}: expected "simplex" or "normal"`);
  const seed = num("TRAIT_SEED", DEFAULT_TRAIT_SEED);
  if (!Number.isSafeInteger(seed) || seed < 0) throw new Error(`TRAIT_SEED=${env.TRAIT_SEED}: expected a non-negative integer`);
  const p: GenomeParams = {
    model,
    traits: parseTraitDims(env.TRAIT_DIMS, base.traits),
    founders,
    founderSd: num("TRAIT_FOUNDER_SD", base.founderSd),
    wMother: num("TRAIT_W_MOTHER", base.wMother),
    wCiv: num("TRAIT_W_CIV", base.wCiv),
    mutationSd: num("TRAIT_MUTATION_SD", base.mutationSd),
    noiseSd: num("TRAIT_NOISE_SD", base.noiseSd),
    clip: num("TRAIT_CLIP", base.clip),
    clipGenotype: env.TRAIT_CLIP_GENOTYPE ? env.TRAIT_CLIP_GENOTYPE === "1" : base.clipGenotype,
    adultAge: num("TRAIT_ADULT_AGE", base.adultAge),
    seed,
  };
  if (p.clip <= 0 || p.founderSd < 0 || p.mutationSd < 0 || p.noiseSd < 0) throw new Error("TRAIT_CLIP must be > 0 and the SDs >= 0");
  if (p.wMother < 0 || p.wCiv < 0 || p.wMother + p.wCiv > 1 + 1e-12) throw new Error("TRAIT_W_MOTHER and TRAIT_W_CIV must be >= 0 and sum to at most 1");
  return p;
}

// ---------------------------------------------------------------------------
// linear algebra for the simplex (small dense matrices, row-major number[][])

/**
 * QR by Householder reflections with LAPACK's conventions (dgeqrf/dlarfg: R[k][k] = -sign(alpha) * norm,
 * no reflection when the column below the diagonal is already zero), so Q matches numpy.linalg.qr's.
 * Returns Q (n x n) and the diagonal of R.
 */
export function householderQr(a: number[][]): { q: number[][]; rdiag: number[] } {
  const n = a.length;
  const r = a.map((row) => [...row]);
  const vs: { v: number[]; tau: number; k: number }[] = [];
  const rdiag: number[] = [];
  for (let k = 0; k < n; k++) {
    const alpha = r[k][k];
    let xnorm = 0;
    for (let i = k + 1; i < n; i++) xnorm = Math.hypot(xnorm, r[i][k]);
    if (xnorm === 0) {
      vs.push({ v: [], tau: 0, k });
      rdiag.push(alpha);
      continue;
    }
    const beta = -Math.sign(alpha || 1) * Math.hypot(alpha, xnorm);
    const tau = (beta - alpha) / beta;
    const scal = 1 / (alpha - beta);
    const v = [1];
    for (let i = k + 1; i < n; i++) v.push(r[i][k] * scal);
    // apply H = I - tau v v^T to the trailing columns
    for (let j = k; j < n; j++) {
      let s = 0;
      for (let i = k; i < n; i++) s += v[i - k] * r[i][j];
      s *= tau;
      for (let i = k; i < n; i++) r[i][j] -= s * v[i - k];
    }
    vs.push({ v, tau, k });
    rdiag.push(beta);
  }
  // Q = H_0 H_1 ... H_{n-1} applied to I (backwards accumulation, as dorg2r)
  const q = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let h = vs.length - 1; h >= 0; h--) {
    const { v, tau, k } = vs[h];
    if (tau === 0) continue;
    for (let j = 0; j < n; j++) {
      let s = 0;
      for (let i = k; i < n; i++) s += v[i - k] * q[i][j];
      s *= tau;
      for (let i = k; i < n; i++) q[i][j] -= s * v[i - k];
    }
  }
  return { q, rdiag };
}

const matmul = (a: number[][], b: number[][]) => a.map((row) => b[0].map((_, j) => row.reduce((s, x, k) => s + x * b[k][j], 0)));
const transpose = (a: number[][]) => a[0].map((_, j) => a.map((row) => row[j]));

/**
 * The (d+1) x d vertices of a regular d-simplex centred at 0, rotated by a Haar-random rotation drawn
 * from `rng`, scaled so each coordinate's population SD over the vertices is `sd`.
 * Same as compbench.genome.simplex_founders(rng, d, sd) for the same NumPy generator state.
 */
export function simplexFounders(rng: NpRandom, d: number, sd: number): number[][] {
  const n = d + 1;
  // centred standard basis of R^n, in the plane orthogonal to the ones vector
  const v = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0) - 1 / n));
  // basis of that plane: QR of [1, e_0, ..., e_{n-2}] (as columns), minus the first column
  const m = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (j === 0 ? 1 : i === j - 1 ? 1 : 0)));
  const { q } = householderQr(m);
  const basis = q.map((row) => row.slice(1));
  let pts = matmul(v, basis);
  const r0 = Math.hypot(...pts[0]);
  pts = pts.map((row) => row.map((x) => x / r0));
  // Haar rotation: QR of a standard normal matrix, columns' signs fixed by diag(R)
  const a: number[][] = [];
  for (let i = 0; i < d; i++) a.push(rng.normals(d));
  const { q: qa, rdiag } = householderQr(a);
  const rot = qa.map((row) => row.map((x, j) => x * Math.sign(rdiag[j])));
  pts = matmul(pts, transpose(rot));
  const scale = sd * Math.sqrt(d);
  return pts.map((row) => row.map((x) => x * scale));
}

/** founder k's genotype under the simplex rule: vertex k mod (d+1) of rotation block floor(k / (d+1)) */
export function simplexFounder(params: Pick<GenomeParams, "traits" | "founderSd" | "seed">, k: number): { g: number[]; block: number; vertex: number; blockSeed: NpSeed } {
  const d = params.traits.length;
  const block = Math.floor(k / (d + 1));
  const vertex = k % (d + 1);
  // block 0 is default_rng(TRAIT_SEED) exactly; later blocks (more founders than vertices) get their own rotation
  const blockSeed: NpSeed = block === 0 ? params.seed : [params.seed, block];
  const pts = simplexFounders(new NpRandom(blockSeed), d, params.founderSd);
  return { g: pts[vertex], block, vertex, blockSeed };
}

/**
 * A life's seed for default_rng: [TRAIT_SEED, h0, h1] with h0, h1 the first 8 bytes of sha256(lifeId) as two
 * little-endian uint32 words. Independent of the order lives are born in; logged with the life.
 */
export function lifeSeed(seed: number, lifeId: string): number[] {
  const h = createHash("sha256").update(lifeId).digest();
  return [seed, h.readUInt32LE(0), h.readUInt32LE(4)];
}

export type GenomeKind = "founder" | "child" | "no-mother";

export interface GenomeDraw {
  kind: GenomeKind;
  /** genotype, per trait in params.traits order */
  g: number[];
  /** per-life noise */
  e: number[];
  /** trait setting clip(g + e) */
  p: number[];
}

export interface DrawContext {
  kind: GenomeKind;
  /** founders: the founding position in the run (0 = first Eve) */
  founderIndex?: number;
  /** children: the mother's genotype (same trait order) */
  motherG?: number[];
  /** children: mean genotype of the civ's living adults (same trait order); zeros when none */
  civMean?: number[];
}

const clipTo = (v: number, c: number) => Math.max(-c, Math.min(c, v));

/**
 * Draw one life. The stream from default_rng(seed): z1 = d standard normals, then z2 = d standard normals.
 * - child:       g = wMother * motherG + wCiv * civMean + mutationSd * z1
 * - founder:     g = the simplex vertex (founders "simplex"; z1 is drawn and unused) or founderSd * z1 ("normal")
 * - no-mother:   (a child whose mother is not one of our lives) g = founderSd * z1
 * then g clipped if clipGenotype, e = noiseSd * z2, p = clip(g + e).
 */
export function drawGenome(params: GenomeParams, ctx: DrawContext, seed: NpSeed | NpRandom): GenomeDraw {
  const d = params.traits.length;
  // (a generator instead of a seed: the reference civ simulation, which draws every life from one stream)
  const rng = seed instanceof NpRandom ? seed : new NpRandom(seed);
  const mut = rng.normals(d, ctx.kind === "child" ? params.mutationSd : params.founderSd);
  const e = rng.normals(d, params.noiseSd);
  let g: number[];
  if (ctx.kind === "child") {
    const m = ctx.motherG, c = ctx.civMean ?? new Array(d).fill(0);
    if (!m || m.length !== d || c.length !== d) throw new Error("child genome needs the mother's genotype and the civ mean");
    g = m.map((mi, i) => params.wMother * mi + params.wCiv * c[i] + mut[i]);
  } else if (ctx.kind === "founder" && params.founders === "simplex") {
    g = simplexFounder(params, ctx.founderIndex ?? 0).g;
  } else {
    g = mut;
  }
  if (params.clipGenotype) g = g.map((x) => clipTo(x, params.clip));
  const p = g.map((gi, i) => clipTo(gi + e[i], params.clip));
  return { kind: ctx.kind, g, e, p };
}

/** element-wise mean of genotypes (sequential sum, then divide); zeros when there are none */
export function meanGenome(gs: number[][], d: number): number[] {
  const out = new Array(d).fill(0);
  if (!gs.length) return out;
  for (const g of gs) for (let i = 0; i < d; i++) out[i] += g[i];
  return out.map((s) => s / gs.length);
}

/** trait name -> value */
export function asTraits(names: string[], v: number[]): Traits {
  const t: Traits = {};
  names.forEach((n, i) => (t[n] = v[i]));
  return t;
}

/**
 * Pole-adapter coefficients for a trait setting (§6.3): a positive p uses `<trait>_high` at p, a negative p
 * uses `<trait>_low` at |p| (never the high pole negated); a zero uses neither.
 */
export function poleCoefficients(names: string[], p: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  names.forEach((n, i) => {
    // never drop a broken value silently (a NaN would make the trait vanish from the adapter): the mixer refuses it too
    if (!Number.isFinite(p[i])) throw new Error(`genome value for ${n} is not a finite number: ${p[i]}`);
    if (p[i] > 0) out[`${n}_high`] = p[i];
    else if (p[i] < 0) out[`${n}_low`] = -p[i];
  });
  return out;
}

// ---------------------------------------------------------------------------
// small seedable PRNG for tests elsewhere (not used for genomes)

/** uniform [0, 1) */
export type Rng = () => number;

/** Small seedable PRNG (mulberry32), for reproducible tests. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
