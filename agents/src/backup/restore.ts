// Restore a run's backup from the Hub (docs/backup.md): download <runId>/ into <out>/hub/, check every file against
// <runId>/backup-manifest.json (size and sha256 of the uploaded bytes), then rebuild the run's files under
// <out>/restored/ with the paths they had under LOG_DIR: rotated files gunzipped (checked against the original's sha256),
// each live file's chunks joined in order (each chunk's bytes checked, the ranges contiguous), whole files as they were,
// the world snapshot as world/world-snapshot.tar.gz. Nothing is written outside <out>.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { Hub } from "./hub.ts";
import type { Entry } from "./backup.ts";

export interface RestoreReport {
  runId: string;
  downloaded: number;
  checked: number;
  problems: string[];
  restored: number;
  outDir: string;
}

async function sha(file: string): Promise<{ size: number; sha256: string }> {
  const h = createHash("sha256");
  let size = 0;
  await pipeline(createReadStream(file), new Transform({ transform(c, _e, cb) { h.update(c); size += c.length; cb(); } }));
  return { size, sha256: h.digest("hex") };
}

/** gunzip src, appending to (or creating) dest; returns the sha256 and size of what was written */
async function gunzipTo(src: string, dest: string, append: boolean): Promise<{ size: number; sha256: string }> {
  const h = createHash("sha256");
  let size = 0;
  mkdirSync(path.dirname(dest), { recursive: true });
  await pipeline(createReadStream(src), createGunzip(), new Transform({ transform(c, _e, cb) { h.update(c); size += c.length; cb(null, c); } }), createWriteStream(dest, { flags: append ? "a" : "w" }));
  return { size, sha256: h.digest("hex") };
}

/** a remote path inside <runId>/ only (no "..", no absolute path): where it goes under a base dir */
function safeJoin(base: string, rel: string): string {
  const p = path.resolve(base, rel);
  if (!p.startsWith(path.resolve(base) + path.sep)) throw new Error(`refusing a path outside ${base}: ${rel}`);
  return p;
}

export async function restoreRun(hub: Hub, runId: string, outDir: string, log: (t: string) => void = (t) => console.log(t)): Promise<RestoreReport> {
  const rep: RestoreReport = { runId, downloaded: 0, checked: 0, problems: [], restored: 0, outDir };
  const hubDir = path.join(outDir, "hub");
  const files = await hub.list(runId);
  if (!files.length) {
    rep.problems.push(`nothing under ${runId}/ in the repo`);
    return rep;
  }
  for (const f of files) {
    await hub.download(f.path, safeJoin(hubDir, f.path));
    rep.downloaded++;
  }
  log(`downloaded ${rep.downloaded} file(s) to ${hubDir}`);
  let manifest: { entries: Record<string, Entry> };
  try {
    manifest = JSON.parse(readFileSync(path.join(hubDir, runId, "backup-manifest.json"), "utf8"));
  } catch (e) {
    rep.problems.push(`no readable ${runId}/backup-manifest.json: ${(e as Error).message}`);
    return rep;
  }
  const entries = Object.values(manifest.entries);
  // 1. every uploaded file as recorded
  const good = new Set<string>();
  for (const e of entries) {
    rep.checked++;
    const file = safeJoin(hubDir, e.remote);
    let s;
    try {
      s = await sha(file);
    } catch {
      rep.problems.push(`missing: ${e.remote}`);
      continue;
    }
    if (s.size !== e.size || s.sha256 !== e.sha256) rep.problems.push(`different: ${e.remote} (size ${s.size} vs ${e.size})`);
    else good.add(e.remote);
  }
  // 2. the run's files as they were under LOG_DIR
  const restored = path.join(outDir, "restored");
  for (const e of entries.filter((x) => good.has(x.remote))) {
    const src = safeJoin(hubDir, e.remote);
    if (e.kind === "rotated") {
      const s = await gunzipTo(src, safeJoin(restored, e.local), false);
      if (s.sha256 !== e.localSha256 || s.size !== e.localSize) rep.problems.push(`rotated file ${e.local} does not match the original after gunzip`);
      else rep.restored++;
    } else if (e.kind === "whole") {
      const dest = safeJoin(restored, e.local);
      mkdirSync(path.dirname(dest), { recursive: true });
      await copyFile(src, dest);
      rep.restored++;
    } else if (e.kind === "world") {
      const dest = path.join(restored, "world", "world-snapshot.tar.gz");
      mkdirSync(path.dirname(dest), { recursive: true });
      await copyFile(src, dest);
      rep.restored++;
    }
  }
  // live files: chunks per (file, generation), in order; the newest generation is the live file, older ones the start of a
  // file that has since rotated (its rotated copy was not up yet)
  const groups = new Map<string, Entry[]>();
  for (const e of entries.filter((x) => x.kind === "chunk" && good.has(x.remote))) {
    const k = `${e.local}\u0000${e.gen}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const newest = new Map<string, number>();
  for (const e of entries) if (e.kind === "chunk") newest.set(e.local, Math.max(newest.get(e.local) ?? 0, e.gen ?? 0));
  for (const [, list] of groups) {
    list.sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
    const first = list[0];
    const dest = safeJoin(restored, first.gen === newest.get(first.local) ? first.local : `${first.local}.g${first.gen}.partial`);
    let at = 0;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e.range![0] !== at) rep.problems.push(`${e.local} generation ${e.gen}: chunk ${e.n} starts at byte ${e.range![0]}, expected ${at}`);
      const s = await gunzipTo(safeJoin(hubDir, e.remote), dest, i > 0);
      if (s.sha256 !== e.localSha256 || s.size !== e.localSize) rep.problems.push(`chunk ${e.remote} does not match its recorded bytes`);
      at = e.range![1];
    }
    rep.restored++;
  }
  log(`checked ${rep.checked} file(s) against the manifest; rebuilt ${rep.restored} under ${restored}${rep.problems.length ? `; ${rep.problems.length} problem(s)` : ""}`);
  return rep;
}
