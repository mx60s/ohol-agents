// Study definitions + per-question analyses over LifeRecords. Pure (no React); tested in tests/study.test.mjs.
// Trait names always come from the data (traitDims); nothing here knows them.

import type { LifeActivity, LifeRecord } from "../api-types.ts";
import {
  benjaminiHochberg,
  clusterPermSpearman,
  finite,
  mean,
  median,
  minDetectableR,
  ols,
  olsClustered,
  roleConcentration,
  sem,
  terciles,
  wilson,
  type ClusteredSlope,
  type ClusterPermResult,
  type OlsFit,
  type ShuffleGini,
} from "./stats.ts";

// ------------------------------------------------------------------ constants

/** OHOL: one game year per real minute */
export const YEAR_MS = 60_000;
/** OHOL adulthood (fertile, can raise children) */
export const ADULT_AGE = 14;
/** OHOL old-age death */
export const LIFESPAN_YEARS = 60;
/** Q3: only lives with at least this many actions get role shares */
export const MIN_ACTIONS = 30;
/** permutations for every rank-correlation p */
export const PERMUTATIONS = 2000;
/** fitted lines need at least this many points (with 3, the 95% band uses t on 1 df and fills any plot) */
export const MIN_FIT_N = 5;
/** cluster-robust SEs need at least this many clusters (with 2 the sandwich collapses to 0) */
export const MIN_CLUSTERS = 5;

const olsMin = (xs: number[], ys: number[]) => (xs.length >= MIN_FIT_N ? ols(xs, ys) : null);

/** permutations per cell of the Q3 trait x role matrix */
export const MATRIX_PERMUTATIONS = 1000;
/** shuffles for the role-concentration null */
export const ROLE_SHUFFLES = 1000;
/** below this many lives with a known outcome the banner says nothing could be significant */
export const MIN_N_FOR_CLAIMS = 30;

// ------------------------------------------------------------------ ages & censoring

/** age at the start of the life: recorded, else 14 for a first-generation Eve, else 0 */
export function startAge(l: LifeRecord): number {
  return finite(l.ageAtBirth) ? l.ageAtBirth : l.generation === 1 && !l.inherited ? ADULT_AGE : 0;
}

/** game age at wall-clock time t, from birth time (capped to the 60-year lifespan) */
export function ageAt(l: LifeRecord, t: number): number {
  return Math.min(LIFESPAN_YEARS, Math.max(0, startAge(l) + (t - l.bornAt) / YEAR_MS));
}

/**
 * Last age we actually observed: age at death (dead), at lostAt (lost), or now (alive).
 * `event` false = right-censored (alive, or lost and never seen dying).
 */
export function observedAge(l: LifeRecord, now: number): { age: number; event: boolean } {
  if (l.status === "dead") return { age: finite(l.ageAtDeath) ? l.ageAtDeath : ageAt(l, l.diedAt ?? now), event: true };
  if (l.status === "lost") return { age: ageAt(l, l.lostAt ?? now), event: false };
  return { age: ageAt(l, now), event: false };
}

export type AdultOutcome = "yes" | "no" | "unknown" | "born-adult";
/**
 * Did this life reach ADULT_AGE? "born-adult" = started at >= 14 (Eves): no chance to fail.
 * "unknown" = still a child when last seen and not observed dead (alive child, or lost child).
 * Only "yes" and "no" count; that is the same as "born at least 14 game-years ago, or dead",
 * except that lost children are also excluded (we never saw how they ended).
 */
export function adultOutcome(l: LifeRecord, now: number): AdultOutcome {
  if (startAge(l) >= ADULT_AGE) return "born-adult";
  const o = observedAge(l, now);
  if (o.age >= ADULT_AGE) return "yes";
  return o.event ? "no" : "unknown";
}

// ------------------------------------------------------------------ roles

export const ROLES = ["exploring", "foraging", "crafting", "caregiving", "socialising"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Role event counts from LifeActivity (groups as documented in api-types), counting events only
 * and avoiding double counts:
 *   exploring   = moves                       (tilesWalked / maxDistFromBirth are distances, not events)
 *   foraging    = forage - reflexForage + pickUp   (reflex forages are forced, not chosen; eat overlaps forage)
 *   crafting    = craft + drop + wear
 *   caregiving  = babyPickups + feeds
 *   socialising = says                        (saysHeard is a subset of says)
 */
export function roleCounts(a: LifeActivity): number[] {
  const nn = (v: number) => (finite(v) && v > 0 ? Math.round(v) : 0);
  return [
    nn(a.moves),
    Math.max(0, nn(a.forage) - nn(a.reflexForage)) + nn(a.pickUp),
    nn(a.craft) + nn(a.drop) + nn(a.wear),
    nn(a.babyPickups) + nn(a.feeds),
    nn(a.says),
  ];
}

/** share of each role in the life's role events; null if it has none */
export function roleShares(a: LifeActivity): number[] | null {
  const c = roleCounts(a);
  const t = c.reduce((s, v) => s + v, 0);
  return t > 0 ? c.map((v) => v / t) : null;
}

/**
 * Trait values are ~N(0,1) clipped to +-2.5; anything beyond MAX_ABS_TRAIT is a data error
 * (e.g. 1e300 in the edge fixture) and is treated as missing. Counted in dataWindow().outOfRange.
 */
export const MAX_ABS_TRAIT = 10;

export const traitOf = (l: LifeRecord, dim: string): number | null => {
  const v = l.traits?.[dim];
  return finite(v) && Math.abs(v) <= MAX_ABS_TRAIT ? v : null;
};

// ------------------------------------------------------------------ data window

export interface Window {
  lives: number;
  runs: number;
  alive: number;
  lost: number;
  dead: number;
  withTraits: number;
  /** trait values ignored as out of range (|v| > MAX_ABS_TRAIT or not finite) */
  outOfRange: number;
}

export function dataWindow(lives: readonly LifeRecord[]): Window {
  return {
    lives: lives.length,
    runs: new Set(lives.map((l) => l.runId)).size,
    alive: lives.filter((l) => l.status === "alive").length,
    lost: lives.filter((l) => l.status === "lost").length,
    dead: lives.filter((l) => l.status === "dead").length,
    withTraits: lives.filter((l) => l.traits && Object.values(l.traits).some(finite)).length,
    outOfRange: lives.reduce((s, l) => s + Object.values(l.traits ?? {}).filter((v) => !(finite(v) && Math.abs(v) <= MAX_ABS_TRAIT)).length, 0),
  };
}

// ------------------------------------------------------------------ Q1 survival

export interface Q1Point {
  lifeId: string;
  lineageId: string;
  name: string | null;
  x: number;
  age: number;
  event: boolean;
  status: LifeRecord["status"];
}

export interface Q1Survival {
  points: Q1Point[];
  deaths: number;
  censored: number;
  /** OLS of age at death on trait, observed deaths only (descriptive line; its CI assumes independent lives) */
  fit: OlsFit | null;
  /** Spearman(trait, age at death), deaths only, family-aware permutation p: the test */
  test: ClusterPermResult | null;
}

export function q1Survival(lives: readonly LifeRecord[], dim: string, now: number, B = PERMUTATIONS): Q1Survival {
  const points: Q1Point[] = [];
  for (const l of lives) {
    const x = traitOf(l, dim);
    if (x == null) continue;
    const o = observedAge(l, now);
    points.push({ lifeId: l.lifeId, lineageId: l.lineageId, name: l.name, x, age: o.age, event: o.event, status: l.status });
  }
  const dead = points.filter((p) => p.event);
  return {
    points,
    deaths: dead.length,
    censored: points.length - dead.length,
    fit: olsMin(
      dead.map((p) => p.x),
      dead.map((p) => p.age),
    ),
    test: clusterPermSpearman(
      dead.map((p) => p.x),
      dead.map((p) => p.age),
      dead.map((p) => p.lineageId),
      B,
      12,
    ),
  };
}

export interface TercileBar {
  label: "low" | "middle" | "high";
  k: number;
  n: number;
  lo: number | null;
  hi: number | null;
  p: number | null;
  /** trait range in this third */
  min: number | null;
  max: number | null;
}

export interface Q1Adult {
  bars: TercileBar[];
  /** eligible lives (outcome known) */
  n: number;
  /** excluded: still children, alive or lost */
  unknown: number;
  /** excluded: started as adults (Eves) */
  bornAdult: number;
  /** Spearman(trait, reached 0/1) with permutation p: a trend test across the whole range */
  trend: ClusterPermResult | null;
}

export function q1Adulthood(lives: readonly LifeRecord[], dim: string, now: number, B = PERMUTATIONS): Q1Adult {
  const xs: number[] = [];
  const ys: number[] = [];
  const cl: string[] = [];
  let unknown = 0;
  let bornAdult = 0;
  for (const l of lives) {
    const x = traitOf(l, dim);
    if (x == null) continue;
    const o = adultOutcome(l, now);
    if (o === "unknown") unknown++;
    else if (o === "born-adult") bornAdult++;
    else {
      xs.push(x);
      ys.push(o === "yes" ? 1 : 0);
      cl.push(l.lineageId);
    }
  }
  const labels = ["low", "middle", "high"] as const;
  const bars = terciles(xs).map((idx, g) => {
    const k = idx.reduce((s, i) => s + ys[i], 0);
    const w = wilson(k, idx.length);
    const v = idx.map((i) => xs[i]);
    return { label: labels[g], k, n: idx.length, lo: w?.lo ?? null, hi: w?.hi ?? null, p: w?.p ?? null, min: v.length ? Math.min(...v) : null, max: v.length ? Math.max(...v) : null };
  });
  return { bars, n: xs.length, unknown, bornAdult, trend: clusterPermSpearman(xs, ys, cl, B, 11) };
}

// ------------------------------------------------------------------ Q2 descendants

export interface Q2Row {
  lifeId: string;
  lineageId: string;
  name: string | null;
  x: number;
  children: number;
  grandchildren: number;
  /** still alive or lost: her counts can still grow */
  open: boolean;
}

export interface Q2Result {
  rows: Q2Row[];
  /** Spearman(trait, children) and (trait, children + grandchildren), permutation p */
  children: ClusterPermResult | null;
  descendants: ClusterPermResult | null;
  open: number;
}

/** Women observed past ADULT_AGE (incl. Eves). Children = our recorded lives whose mother she is. */
export function q2Descendants(lives: readonly LifeRecord[], dim: string, now: number, B = PERMUTATIONS): Q2Result {
  const byId = new Map(lives.map((l) => [l.lifeId, l]));
  const kidsOf = new Map<string, string[]>();
  const add = (m: string, c: string) => {
    const a = kidsOf.get(m) ?? [];
    if (!a.includes(c)) a.push(c);
    kidsOf.set(m, a);
  };
  for (const l of lives) {
    for (const c of l.childLifeIds) add(l.lifeId, c);
    if (l.motherLifeId) add(l.motherLifeId, l.lifeId);
  }
  const rows: Q2Row[] = [];
  for (const l of lives) {
    if (l.female !== true) continue;
    const x = traitOf(l, dim);
    if (x == null) continue;
    if (observedAge(l, now).age < ADULT_AGE) continue;
    const kids = kidsOf.get(l.lifeId) ?? [];
    const grand = kids.reduce((s, c) => s + (kidsOf.get(c)?.length ?? 0), 0);
    rows.push({ lifeId: l.lifeId, lineageId: l.lineageId, name: l.name, x, children: kids.length, grandchildren: grand, open: l.status !== "dead" || kids.some((c) => byId.get(c)?.status !== "dead") });
  }
  rows.sort((a, b) => a.x - b.x || a.lifeId.localeCompare(b.lifeId));
  const xs = rows.map((r) => r.x);
  const cl = rows.map((r) => r.lineageId);
  return {
    rows,
    children: clusterPermSpearman(
      xs,
      rows.map((r) => r.children),
      cl,
      B,
      21,
    ),
    descendants: clusterPermSpearman(
      xs,
      rows.map((r) => r.children + r.grandchildren),
      cl,
      B,
      22,
    ),
    open: rows.filter((r) => r.open).length,
  };
}

// ------------------------------------------------------------------ Q3 roles

export interface Q3Cell {
  dim: string;
  role: Role;
  rho: number | null;
  p: number | null;
  /** Benjamini-Hochberg q over all cells */
  q: number | null;
}

export interface Q3Result {
  n: number;
  families: number;
  cells: Q3Cell[];
  tests: number;
  concentration: ShuffleGini[];
  shuffles: number;
  /** mean share of each role (the shuffle null's centre) */
  meanShare: number[];
}

export function q3Eligible(lives: readonly LifeRecord[]): LifeRecord[] {
  return lives.filter((l) => l.activity.actions >= MIN_ACTIONS && roleShares(l.activity) != null);
}

export function q3Roles(lives: readonly LifeRecord[], dims: readonly string[], opts: { B?: number; shuffles?: number } = {}): Q3Result {
  const B = opts.B ?? MATRIX_PERMUTATIONS;
  const elig = q3Eligible(lives);
  const shares = elig.map((l) => roleShares(l.activity)!);
  const cells: Q3Cell[] = [];
  dims.forEach((dim, di) => {
    const keep = elig.map((l, i) => [traitOf(l, dim), i] as const).filter((p): p is readonly [number, number] => p[0] != null);
    ROLES.forEach((role, ri) => {
      const r = clusterPermSpearman(
        keep.map((k) => k[0]),
        keep.map((k) => shares[k[1]][ri]),
        keep.map((k) => elig[k[1]].lineageId),
        B,
        100 + di * 10 + ri,
      );
      cells.push({ dim, role, rho: r?.stat ?? null, p: r?.p ?? null, q: null });
    });
  });
  const tested = cells.filter((c) => c.p != null);
  const q = benjaminiHochberg(tested.map((c) => c.p!));
  tested.forEach((c, i) => (c.q = q[i]));
  // keep the shuffle work bounded (pooled events x shuffles); report the B actually used
  const counts = elig.map((l) => roleCounts(l.activity));
  const T = counts.reduce((s, c) => s + c.reduce((a, b) => a + b, 0), 0);
  const want = opts.shuffles ?? ROLE_SHUFFLES;
  const shuffles = T > 0 ? Math.max(Math.min(want, 200), Math.min(want, Math.floor(3e7 / T))) : 0;
  const conc = roleConcentration(counts, ROLES.length, shuffles, 7);
  return {
    n: elig.length,
    families: new Set(elig.map((l) => l.lineageId)).size,
    cells,
    tests: tested.length,
    concentration: conc.results,
    shuffles: conc.B,
    meanShare: ROLES.map((_, r) => mean(shares.map((s) => s[r])) ?? 0),
  };
}

// ------------------------------------------------------------------ Q4 generations

export interface GenGroup {
  gen: number;
  values: { lifeId: string; lineageId: string; v: number }[];
  median: number | null;
}

export function q4Generations(lives: readonly LifeRecord[], dim: string): GenGroup[] {
  const by = new Map<number, GenGroup["values"]>();
  for (const l of lives) {
    const v = traitOf(l, dim);
    if (v == null) continue;
    const g = Math.max(1, Math.round(l.generation || 1));
    const a = by.get(g) ?? [];
    a.push({ lifeId: l.lifeId, lineageId: l.lineageId, v });
    by.set(g, a);
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([gen, values]) => ({ gen, values, median: median(values.map((x) => x.v)) }));
}

export interface LineageTrack {
  lineageId: string;
  size: number;
  points: { gen: number; mean: number; se: number | null; n: number }[];
}

/** per-lineage mean (+- 1 SE where n >= 2) of the trait at each generation; largest lineages first */
export function q4Trajectories(lives: readonly LifeRecord[], dim: string): LineageTrack[] {
  const by = new Map<string, Map<number, number[]>>();
  for (const l of lives) {
    const v = traitOf(l, dim);
    if (v == null) continue;
    const m = by.get(l.lineageId) ?? new Map<number, number[]>();
    const g = Math.max(1, Math.round(l.generation || 1));
    m.set(g, [...(m.get(g) ?? []), v]);
    by.set(l.lineageId, m);
  }
  return [...by.entries()]
    .map(([lineageId, m]) => ({
      lineageId,
      size: [...m.values()].reduce((s, a) => s + a.length, 0),
      points: [...m.entries()].sort((a, b) => a[0] - b[0]).map(([gen, vs]) => ({ gen, mean: mean(vs)!, se: sem(vs), n: vs.length })),
    }))
    .sort((a, b) => b.size - a.size || a.lineageId.localeCompare(b.lineageId));
}

export interface Q4Heredity {
  pairs: { mother: number; child: number; motherId: string; childId: string; lineageId: string }[];
  mothers: number;
  fit: OlsFit | null;
  /** slope with SE clustered by mother */
  clustered: ClusteredSlope | null;
}

/** mother vs child, for children whose mother is a recorded life (inherited traits) */
export function q4Heredity(lives: readonly LifeRecord[], dim: string): Q4Heredity {
  const byId = new Map(lives.map((l) => [l.lifeId, l]));
  const pairs: Q4Heredity["pairs"] = [];
  for (const l of lives) {
    if (!l.motherLifeId) continue;
    const m = byId.get(l.motherLifeId);
    if (!m) continue;
    const a = traitOf(m, dim);
    const b = traitOf(l, dim);
    if (a == null || b == null) continue;
    pairs.push({ mother: a, child: b, motherId: m.lifeId, childId: l.lifeId, lineageId: l.lineageId });
  }
  const xs = pairs.map((p) => p.mother);
  const ys = pairs.map((p) => p.child);
  return { pairs, mothers: new Set(pairs.map((p) => p.motherId)).size, fit: olsMin(xs, ys), clustered: new Set(pairs.map((p) => p.motherId)).size >= MIN_CLUSTERS ? olsClustered(xs, ys, pairs.map((p) => p.motherId)) : null };
}

// ------------------------------------------------------------------ everything for one trait

export interface DimResults {
  surv: Q1Survival;
  adult: Q1Adult;
  desc: Q2Result;
  gens: GenGroup[];
  tracks: LineageTrack[];
  hered: Q4Heredity;
}

export function perDim(lives: readonly LifeRecord[], dim: string, now: number, B = PERMUTATIONS): DimResults {
  return {
    surv: q1Survival(lives, dim, now, B),
    adult: q1Adulthood(lives, dim, now, B),
    desc: q2Descendants(lives, dim, now, B),
    gens: q4Generations(lives, dim),
    tracks: q4Trajectories(lives, dim),
    hered: q4Heredity(lives, dim),
  };
}

// ------------------------------------------------------------------ banner verdict

export interface TraitTest {
  label: string;
  p: number;
  q: number;
}

/**
 * Every trait-effect test on the page, pooled under one Benjamini-Hochberg correction:
 * per trait, Q1 adulthood trend, Q1 age-at-death (deaths), Q2 children; plus the Q3 matrix.
 * Heredity (Q4) is excluded: inheritance is by design, so its slope is not a finding.
 */
export function traitTests(per: Readonly<Record<string, DimResults>>, q3: Q3Result | null): TraitTest[] {
  const raw: { label: string; p: number | null | undefined }[] = [];
  for (const [d, r] of Object.entries(per)) {
    raw.push({ label: `${d} → reaching ${ADULT_AGE}`, p: r.adult.trend?.p });
    raw.push({ label: `${d} → age at death`, p: r.surv.test?.p });
    raw.push({ label: `${d} → children`, p: r.desc.children?.p });
  }
  for (const c of q3?.cells ?? []) raw.push({ label: `${c.dim} → ${c.role}`, p: c.p });
  const valid = raw.filter((t): t is { label: string; p: number } => finite(t.p));
  const q = benjaminiHochberg(valid.map((t) => t.p));
  return valid.map((t, i) => ({ label: t.label, p: t.p, q: q[i] }));
}

/** fewer families than this: no claims at all, whatever n is */
export const MIN_FAMILIES = 8;

export interface Verdict {
  /** "too-small": below MIN_N_FOR_CLAIMS lives or MIN_FAMILIES families; "none": nothing survives FDR 5%; "some": k tests do */
  state: "too-small" | "none" | "some";
  n: number;
  families: number;
  /** smallest |rho| detectable (80% power, alpha .05) with `families` independent units */
  minR: number | null;
  significant: TraitTest[];
  tests: number;
}

export function verdict(tests: readonly TraitTest[], n: number, families = Infinity): Verdict {
  const significant = tests.filter((t) => t.q < 0.05);
  const minR = minDetectableR(Number.isFinite(families) ? families : n);
  const base = { n, families, minR, significant, tests: tests.length };
  if (n < MIN_N_FOR_CLAIMS || families < MIN_FAMILIES) return { state: "too-small", ...base };
  return { state: significant.length ? "some" : "none", ...base };
}

// ------------------------------------------------------------------ whole page (runs in worker.ts)

export interface StudyRequest {
  id: number;
  lives: LifeRecord[];
  dims: string[];
  now: number;
}
export interface StudyResult {
  id: number;
  per: Record<string, DimResults>;
  q3: Q3Result;
}

export function computeStudy(req: StudyRequest): StudyResult {
  const per: Record<string, DimResults> = {};
  for (const d of req.dims) per[d] = perDim(req.lives, d, req.now);
  return { id: req.id, per, q3: q3Roles(req.lives, req.dims) };
}
