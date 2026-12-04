// A NumPy-compatible random generator: numpy.random.default_rng(seed) (SeedSequence -> PCG64) with
// .random() and .standard_normal() / .normal(), reproducing NumPy's draws exactly, so a genome drawn
// here can be recomputed in Python from the logged seed:
//
//   rng = np.random.default_rng(entropy)        # entropy: an int or a list of ints, as logged
//   rng.normal(0, sd, d)                        # == new NpRandom(entropy).normals(d, sd)
//
// Sources (NumPy 2.1.2): numpy/random/bit_generator.pyx (SeedSequence), numpy/random/src/pcg64/pcg64.h
// (PCG64 = XSL-RR 128/64), numpy/random/_common.pxd (uint64 -> double), numpy/random/src/distributions/
// distributions.c (random_standard_normal, the ziggurat), ziggurat.ts (its tables). Checked against
// NumPy itself in genome.test.ts (fixture made by agents/scripts/genome_fixture.py).
// Speed: BigInt arithmetic, a few hundred thousand draws a second; this draws a handful per life.

import { FI_DOUBLE, KI_DOUBLE, WI_DOUBLE, ZIGGURAT_NOR_INV_R, ZIGGURAT_NOR_R } from "./ziggurat.ts";

const M64 = (1n << 64n) - 1n;
const M128 = (1n << 128n) - 1n;
const PCG_MULT = (2549297995355413924n << 64n) | 4865540595714422341n;

const INIT_A = 0x43b0d7e5;
const MULT_A = 0x931e8875;
const INIT_B = 0x8b51f9dd;
const MULT_B = 0x58f38ded;
const MIX_MULT_L = 0xca01f9dd;
const MIX_MULT_R = 0x4973f715;
const POOL_SIZE = 4;

/** A seed as NumPy accepts it: a non-negative integer, or a list of them (concatenated as uint32 words). */
export type NpSeed = number | bigint | readonly (number | bigint)[];

/** numpy.random.bit_generator._coerce_to_uint32_array for ints and lists of ints */
export function seedWords(seed: NpSeed): number[] {
  if (Array.isArray(seed)) return (seed as (number | bigint)[]).flatMap((s) => seedWords(s));
  let n = typeof seed === "bigint" ? seed : BigInt(seed as number);
  if (typeof seed === "number" && !Number.isSafeInteger(seed)) throw new Error(`seed ${seed} is not a safe integer`);
  if (n < 0n) throw new Error("expected non-negative integer seed");
  if (n === 0n) return [0];
  const out: number[] = [];
  while (n > 0n) {
    out.push(Number(n & 0xffffffffn));
    n >>= 32n;
  }
  return out;
}

const mul32 = (a: number, b: number) => Math.imul(a, b) >>> 0;

function hashmix(value: number, h: { c: number }): number {
  value = (value ^ h.c) >>> 0;
  h.c = mul32(h.c, MULT_A);
  value = mul32(value, h.c);
  value = (value ^ (value >>> 16)) >>> 0;
  return value;
}

function mix(x: number, y: number): number {
  let r = (mul32(MIX_MULT_L, x) - mul32(MIX_MULT_R, y)) >>> 0;
  r = (r ^ (r >>> 16)) >>> 0;
  return r;
}

/** SeedSequence(entropy).generate_state(n32) as uint32 words (no spawn key, pool size 4). */
export function seedSequenceState(seed: NpSeed, n32: number): number[] {
  const entropy = seedWords(seed);
  const pool = new Array<number>(POOL_SIZE).fill(0);
  const h = { c: INIT_A };
  for (let i = 0; i < POOL_SIZE; i++) pool[i] = hashmix(i < entropy.length ? entropy[i] : 0, h);
  for (let src = 0; src < POOL_SIZE; src++)
    for (let dst = 0; dst < POOL_SIZE; dst++) if (src !== dst) pool[dst] = mix(pool[dst], hashmix(pool[src], h));
  for (let src = POOL_SIZE; src < entropy.length; src++)
    for (let dst = 0; dst < POOL_SIZE; dst++) pool[dst] = mix(pool[dst], hashmix(entropy[src], h));
  const out: number[] = [];
  let hc = INIT_B;
  for (let i = 0; i < n32; i++) {
    let v = pool[i % POOL_SIZE];
    v = (v ^ hc) >>> 0;
    hc = mul32(hc, MULT_B);
    v = mul32(v, hc);
    v = (v ^ (v >>> 16)) >>> 0;
    out.push(v >>> 0);
  }
  return out;
}

/** numpy.random.Generator(PCG64(seed)), the draws used here. */
export class NpRandom {
  private state: bigint;
  private readonly inc: bigint;

  constructor(readonly seed: NpSeed) {
    const w = seedSequenceState(seed, 8);
    // generate_state(4, uint64): little-endian pairs of uint32 words
    const u64 = (i: number) => (BigInt(w[2 * i + 1]) << 32n) | BigInt(w[2 * i]);
    const initstate = (u64(0) << 64n) | u64(1);
    const initseq = (u64(2) << 64n) | u64(3);
    this.inc = ((initseq << 1n) | 1n) & M128;
    this.state = 0n;
    this.step();
    this.state = (this.state + initstate) & M128;
    this.step();
  }

  private step() {
    this.state = (this.state * PCG_MULT + this.inc) & M128;
  }

  /** next raw uint64 (pcg_setseq_128_xsl_rr_64_random_r) */
  nextUint64(): bigint {
    this.step();
    const s = this.state;
    const x = ((s >> 64n) ^ s) & M64;
    const rot = s >> 122n;
    return ((x >> rot) | (x << ((64n - rot) & 63n))) & M64;
  }

  /** rng.random(): uniform [0, 1) with 53 bits */
  random(): number {
    return Number(this.nextUint64() >> 11n) * (1.0 / 9007199254740992.0);
  }

  /** rng.standard_normal() (NumPy's ziggurat) */
  standardNormal(): number {
    for (;;) {
      let r = this.nextUint64();
      const idx = Number(r & 0xffn);
      r >>= 8n;
      const sign = Number(r & 1n);
      const rabs = Number((r >> 1n) & 0x000fffffffffffffn);
      let x = rabs * WI_DOUBLE[idx];
      if (sign & 1) x = -x;
      if (rabs < KI_DOUBLE[idx]) return x;
      if (idx === 0) {
        for (;;) {
          const xx = -ZIGGURAT_NOR_INV_R * Math.log1p(-this.random());
          const yy = -Math.log1p(-this.random());
          if (yy + yy > xx * xx) return Math.floor(rabs / 256) % 2 === 1 ? -(ZIGGURAT_NOR_R + xx) : ZIGGURAT_NOR_R + xx;
        }
      } else if ((FI_DOUBLE[idx - 1] - FI_DOUBLE[idx]) * this.random() + FI_DOUBLE[idx] < Math.exp(-0.5 * x * x)) {
        return x;
      }
    }
  }

  /** rng.normal(0, sd, n): sd * standard normal, n times */
  normals(n: number, sd = 1): number[] {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(0 + sd * this.standardNormal());
    return out;
  }
}
