// The study's genome -> pole weight rule, a line-for-line port of ~/ohol-traits/serving/lora_mix/scaling.py (the one
// implementation; the spec file is ~/ohol-traits/adapters/scaling.json). The harness uses it to check, not to apply:
// the mixer applies the weights, and the launch probe (tools/mixed-probe.ts) and the router (agent/router.ts) compute
// them here from the spec text the mixer reports (its sha256 checked against the pin) and refuse any difference.
// scaling.test.ts checks this port against vectors written by `python -m lora_mix.scaling vectors`.
//
// Rules, poles in name order, total = sum_i cost_i * w_i:
//   "ohol-scaling/2" (the study's): w_i piecewise linear, floor_i * c_i / floor_at up to floor_at, then
//     floor_i + (m_i - floor_i) * (c_i - floor_at) / (1 - floor_at); above the cap only the part above each floor
//     shrinks (w_i = base_i + s * excess_i, base_i = min(w_i, floor_i)), unless the floors alone exceed the cap: then
//     every w_i *= total_cap / total (floor_fallback).
//   "ohol-scaling/1": w_i = min(clip_i, multiplier_i * c_i ** exponent_i); above the cap every w_i *= total_cap / total.

import { createHash } from "node:crypto";

export interface PoleScaling {
  multiplier: number;
  /** format 1 */
  exponent?: number;
  clip?: number | null;
  /** format 2 */
  floor?: number;
  cost: number;
}

export interface ScalingSpec {
  format: string;
  version: string;
  total_cap: number | null;
  /** format 2: the coefficient at which a pole's weight is its floor */
  floor_at?: number;
  set?: string;
  poles: Record<string, PoleScaling>;
  /** sha256 of the spec's text (utf-8 bytes) */
  sha256: string;
}

export interface ScalingResult {
  coefficients: Record<string, number>;
  weights: Record<string, number>;
  unscaled: Record<string, number>;
  clipped: string[];
  total_cost: number;
  total_cost_applied: number;
  total_weight: number;
  cap: number | null;
  cap_bound: boolean;
  scale: number;
  /** format 2: the floors alone exceeded the cap, so every weight was scaled */
  floor_fallback: boolean;
  /** format 3's floor fallback: the factor the floors were scaled by (1 otherwise) */
  floor_scale: number;
  version: string;
  sha256: string;
}

export const SCALING_FORMAT = "ohol-scaling/1";
export const SCALING_FORMAT_V2 = "ohol-scaling/2";
/** format 2 with a continuous floor fallback (scaling.py: excess dropped, floors scaled by cap / cost-weighted floors) */
export const SCALING_FORMAT_V3 = "ohol-scaling/3";

export const sha256Text = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Parse and check a spec from its text (as the mixer reports it, GET /health scaling.text). Throws on anything off. */
export function parseScalingSpec(text: string): ScalingSpec {
  const s = JSON.parse(text);
  if (!s || ![SCALING_FORMAT, SCALING_FORMAT_V2, SCALING_FORMAT_V3].includes(s.format)) throw new Error(`scaling spec must have "format" ${SCALING_FORMAT}, ${SCALING_FORMAT_V2} or ${SCALING_FORMAT_V3}`);
  const v2 = s.format === SCALING_FORMAT_V2 || s.format === SCALING_FORMAT_V3;
  if (v2 && !(num(s.floor_at) && s.floor_at > 0 && s.floor_at < 1)) throw new Error("an ohol-scaling/2 spec needs floor_at in (0, 1)");
  if (typeof s.version !== "string" || !s.version) throw new Error("scaling spec needs a version string");
  if (s.total_cap != null && !(num(s.total_cap) && s.total_cap > 0)) throw new Error("total_cap must be null or > 0");
  if (!s.poles || typeof s.poles !== "object" || !Object.keys(s.poles).length) throw new Error("scaling spec needs poles");
  for (const [p, v] of Object.entries(s.poles as Record<string, any>)) {
    if (!/^(.+)_(high|low)$/.test(p)) throw new Error(`pole name ${p} is not <trait>_high or <trait>_low`);
    if (v2) {
      if (!(num(v?.multiplier) && num(v.floor) && v.floor > 0 && v.floor <= v.multiplier && num(v.cost) && v.cost > 0)) throw new Error(`pole ${p}: needs 0 < floor <= multiplier and cost > 0`);
      continue;
    }
    if (!(num(v?.multiplier) && v.multiplier > 0 && num(v.exponent) && v.exponent > 0 && num(v.cost) && v.cost > 0)) throw new Error(`pole ${p}: multiplier, exponent and cost must be > 0`);
    if (v.clip !== null && !(num(v.clip) && v.clip > 0)) throw new Error(`pole ${p}: clip must be null or > 0`);
  }
  return { ...s, total_cap: s.total_cap ?? null, sha256: sha256Text(text) };
}

/** Pole coefficients {pole: c >= 0} -> the applied weights (the same arithmetic, in the same order, as scaling.py). */
export function scaleWeights(coefficients: Record<string, number>, spec: ScalingSpec): ScalingResult {
  if (spec.format === SCALING_FORMAT_V2 || spec.format === SCALING_FORMAT_V3) return scaleV2(coefficients, spec);
  const unscaled: Record<string, number> = {};
  const clipped: string[] = [];
  const coefs: Record<string, number> = {};
  for (const p of Object.keys(coefficients).sort()) {
    const c = coefficients[p];
    if (!num(c) || c < 0) throw new Error(`coefficient for ${p} must be a finite number >= 0, got ${c}`);
    if (c === 0) continue;
    coefs[p] = c;
    const e = spec.poles[p];
    if (!e) throw new Error(`pole ${p} is not in scaling spec ${spec.version}`);
    let w = e.multiplier * c ** e.exponent!;
    if (e.clip != null && w > e.clip) {
      w = e.clip;
      clipped.push(p);
    }
    unscaled[p] = w;
  }
  let total = 0;
  for (const p of Object.keys(unscaled)) total += spec.poles[p].cost * unscaled[p];
  const cap = spec.total_cap;
  const bound = cap !== null && total > cap;
  const s = bound ? cap! / total : 1;
  const weights: Record<string, number> = {};
  for (const [p, w] of Object.entries(unscaled)) weights[p] = bound ? w * s : w;
  let applied = 0, wsum = 0;
  for (const p of Object.keys(weights)) {
    applied += spec.poles[p].cost * weights[p];
    wsum += weights[p];
  }
  return { coefficients: coefs, weights, unscaled, clipped, total_cost: total, total_cost_applied: applied, total_weight: wsum, cap, cap_bound: bound, scale: s, floor_fallback: false, floor_scale: 1, version: spec.version, sha256: spec.sha256 };
}

function scaleV2(coefficients: Record<string, number>, spec: ScalingSpec): ScalingResult {
  const at = spec.floor_at!;
  const unscaled: Record<string, number> = {}, base: Record<string, number> = {}, coefs: Record<string, number> = {};
  for (const p of Object.keys(coefficients).sort()) {
    const c = coefficients[p];
    if (!num(c) || c < 0) throw new Error(`coefficient for ${p} must be a finite number >= 0, got ${c}`);
    if (c === 0) continue;
    coefs[p] = c;
    const e = spec.poles[p];
    if (!e) throw new Error(`pole ${p} is not in scaling spec ${spec.version}`);
    const f = e.floor!;
    const w = c <= at ? (f * c) / at : f + ((e.multiplier - f) * (c - at)) / (1 - at);
    unscaled[p] = w;
    base[p] = Math.min(w, f);
  }
  let total = 0, bases = 0, excess = 0;
  for (const p of Object.keys(unscaled)) {
    const k = spec.poles[p].cost;
    total += k * unscaled[p];
    bases += k * base[p];
    excess += k * (unscaled[p] - base[p]);
  }
  const cap = spec.total_cap;
  const bound = cap !== null && total > cap;
  let fallback = false, s = 1, floorScale = 1;
  const weights: Record<string, number> = {};
  if (!bound) Object.assign(weights, unscaled);
  else if (bases <= cap! && excess > 0) {
    s = (cap! - bases) / excess;
    for (const p of Object.keys(unscaled)) weights[p] = base[p] + s * (unscaled[p] - base[p]);
  } else if (spec.format === SCALING_FORMAT_V3) {
    fallback = true;
    s = 0;
    floorScale = cap! / bases;
    for (const p of Object.keys(unscaled)) weights[p] = base[p] * floorScale;
  } else {
    fallback = true;
    s = cap! / total;
    for (const [p, w] of Object.entries(unscaled)) weights[p] = w * s;
  }
  let applied = 0, wsum = 0;
  for (const p of Object.keys(weights)) {
    applied += spec.poles[p].cost * weights[p];
    wsum += weights[p];
  }
  return { coefficients: coefs, weights, unscaled, clipped: [], total_cost: total, total_cost_applied: applied, total_weight: wsum, cap, cap_bound: bound, scale: s, floor_fallback: fallback, floor_scale: floorScale, version: spec.version, sha256: spec.sha256 };
}

/** Differences between two weight maps beyond a relative tolerance (1e-12 by default; the two sides do the same arithmetic) */
export function weightDifferences(got: Record<string, unknown>, want: Record<string, number>, rel = 1e-12): string[] {
  const out: string[] = [];
  for (const p of new Set([...Object.keys(got ?? {}), ...Object.keys(want)])) {
    const a = Number((got ?? {})[p]), b = want[p];
    if (b === undefined) out.push(`${p}: mixer applies ${a}, the spec gives none`);
    else if (!Number.isFinite(a)) out.push(`${p}: mixer applies none, the spec gives ${b}`);
    else if (Math.abs(a - b) > rel * Math.max(1, Math.abs(b))) out.push(`${p}: mixer ${a} vs spec ${b}`);
  }
  return out;
}
