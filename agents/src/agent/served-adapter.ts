// Which build of the control arm's fixed adapter a pod serves (STUDY_ARM=control with CONTROL_ADAPTER; agent/pods.ts).
// ~/ohol-traits/serving/scripts/bake_adapter.py writes the served copy to a directory named
// "<manifest entry>_x<scale>_<sha256 of the published B>", and vLLM reports that path as the adapter's "root" in
// GET /v1/models. The launch probe (tools/adapter-probe.ts) and the run's pause recovery (population.ts) read it there
// and compare it with the pinned values (CONTROL_ADAPTER_EXPECT_B_SHA256, CONTROL_ADAPTER_EXPECT_SCALE).

import type { ControlAdapter } from "./pods.ts";

export interface ServedModel {
  id: string;
  root?: string | null;
  parent?: string | null;
}

/** an adapter directory bake_adapter.py wrote for manifest entry `source`: its scale and source B hash, else null */
export function parseServedDir(root: string, source: string): { scale: number; bSha256: string } | null {
  const entry = source.split("/").at(-1) ?? "";
  const dir = root.replace(/\/+$/, "").split("/").at(-1) ?? "";
  if (!dir.startsWith(`${entry}_x`)) return null;
  const r = /^_x([0-9.]+)_([0-9a-f]{64})$/.exec(dir.slice(entry.length));
  return r ? { scale: Number(r[1]), bSha256: r[2] } : null;
}

/**
 * What /v1/models says about the adapter `name`: its scale and B hash when it is served from a directory bake_adapter.py
 * wrote for `source`, and the problems (empty = fine): not listed, on another base, another entry, or a B hash or scale
 * other than `pin` (the values the run is pinned to).
 */
export function servedAdapter(
  models: ServedModel[],
  o: { name: string; source: string; base: string; pin: { bSha256: string; scale: number } },
): { served: { scale: number; bSha256: string } | null; problems: string[] } {
  const m = models.find((x) => x.id === o.name);
  if (!m) return { served: null, problems: [`/v1/models does not list ${o.name} (served: ${models.map((x) => x.id).join(", ") || "nothing"}): the pod was started without the adapter`] };
  const problems: string[] = [];
  if (m.parent != null && m.parent !== o.base) problems.push(`${o.name} is served on ${m.parent}, not on ${o.base}`);
  const served = parseServedDir(String(m.root ?? ""), o.source);
  if (!served) problems.push(`${o.name} is served from ${JSON.stringify(m.root ?? null)}, not from a directory bake_adapter.py wrote for CONTROL_ADAPTER_SOURCE ${o.source} (<entry>_x<scale>_<B sha256>)`);
  else {
    if (served.bSha256 !== o.pin.bSha256) problems.push(`${o.name} was built from B ${served.bSha256.slice(0, 12)}..., not the pinned CONTROL_ADAPTER_EXPECT_B_SHA256 ${o.pin.bSha256.slice(0, 12)}...`);
    if (Math.abs(served.scale - o.pin.scale) > 1e-9) problems.push(`${o.name} was built at scale ${served.scale}, not the pinned CONTROL_ADAPTER_EXPECT_SCALE ${o.pin.scale}`);
  }
  return { served, problems };
}

/**
 * Does every pod still serve the run's adapter build? null = yes; else what differs (or why it could not be read).
 * Used before a paused run resumes (population.ts), so a pod restarted with another build can't take over a run.
 */
export async function servedIdentityProblem(bases: string[], key: string, fixed: ControlAdapter, baseModel: string, fetchFn: typeof fetch = fetch, timeoutMs = 30_000): Promise<string | null> {
  for (const base of bases) {
    try {
      const res = await fetchFn(`${base.replace(/\/+$/, "")}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return `${base}: GET /models answered HTTP ${res.status}: the served adapter can't be confirmed`;
      const j = (await res.json()) as { data?: ServedModel[] };
      const { problems } = servedAdapter(j.data ?? [], { name: fixed.name, source: fixed.source, base: baseModel, pin: { bSha256: fixed.bSha256, scale: fixed.scale } });
      if (problems.length) return `${base}: ${problems.join("; ")}`;
    } catch (e) {
      return `${base}: GET /models failed (${String((e as Error)?.message ?? e).slice(0, 120)}): the served adapter can't be confirmed`;
    }
  }
  return null;
}
