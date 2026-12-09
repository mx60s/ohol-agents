// The off-site backup of a run's files to a private Hugging Face dataset repo (BACKUP=hf; docs/backup.md).
//
// A separate, low-priority process (tools/backup.ts watch, started by run-world.sh next to the world) runs one cycle
// every BACKUP_EVERY_MIN:
// - scan LOG_DIR: the run dirs of this RUN_ID (<runId>-<stamp>/), research/ and the top-level .json/.jsonl files;
// - rotated log files (closed, never written again) are gzipped and uploaded once;
// - the big live logs (llm.jsonl, events.jsonl, positions.jsonl) are uploaded as numbered gzipped chunks of their new
//   complete lines, so at most one cycle of data is ever unbacked; once a live file has rotated and the rotated file is
//   up, its chunks are deleted from the repo in the same commit;
// - every other file (settings.json, serving.json, adapters.jsonl, outages.jsonl, lives.jsonl, the life logs, research
//   files, the monitor's outputs, ...) is uploaded whole when it changed;
// - the game world's map and player databases (WORLD_DIR) as one tar.gz every BACKUP_WORLD_EVERY_MIN, replacing the last;
// - then the repo is listed and every manifest entry checked (size and hash); a missing or different file is uploaded
//   again (and reported).
// Remote layout: <runId>/logs/<path under LOG_DIR>, <runId>/world/world-snapshot.tar.gz, <runId>/backup-manifest.json.
//
// The local manifest (LOG_DIR/research/backup/manifest.json) lists what is up, with sizes and hashes; the log retention
// (events.ts prune) reads it through backedUpChecker and deletes only rotated files it lists as verified. Status for
// /api/state: LOG_DIR/research/backup/status.json. Nothing here deletes a local file except its own staging copies.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile, open, stat, unlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { isRotatedLogFile } from "../events.ts";
import type { AddOp, Hub } from "./hub.ts";
import type { BackupSettings } from "./settings.ts";

/** live files uploaded as chunks of new lines (the bulk); every other live file goes up whole when it changed */
export const CHUNKED = new Set(["llm.jsonl", "events.jsonl", "positions.jsonl"]);
/** the game world's files worth a snapshot (deploy/start.sh WORLD_FILES: map and player databases, map state) */
export const WORLD_FILES = [
  "map.db", "mapTime.db", "biome.db", "floor.db", "floorTime.db", "grave.db", "eve.db", "meta.db", "lookTime.db", "playerStats.db", "statue.db",
  "statueTime.db", "biomeRandSeed.txt", "lastEveLocation.txt", "recentPlacements.txt", "eveRadius.txt", "landingLocations.txt",
  "shutdownLongLineagePos.txt", "mapDummyRecall.txt", "playerSaves.txt", "mtsLineageFamilies.txt", "mtsLanguageLearning.txt", "mtsFounderLanguages.txt",
  "mtsFamilyNames.txt", "timeScaleEpoch.txt", "curses.db", "curseCount.db", "trust.db",
];
/** a commit carries at most this many files, and about this many staged bytes */
const BATCH_FILES = 40;
const BATCH_BYTES = 256 * 1024 * 1024;
/** repeated alerts while a problem lasts: at most this often */
export const BACKUP_ALERT_REPEAT_MS = 6 * 3600_000;

export type EntryKind = "rotated" | "chunk" | "whole" | "world";

export interface Entry {
  remote: string;
  /** the file under LOG_DIR it came from ("" for the world snapshot) */
  local: string;
  kind: EntryKind;
  runId: string;
  /** the uploaded bytes (gzipped for rotated files and chunks) */
  size: number;
  sha256: string;
  /** the Hub's id of it: the sha256 for LFS, the git blob id for a regular file */
  oid: string;
  lfs: boolean;
  /** the local bytes it holds: the whole file, or the chunk's range, before compression */
  localSize: number;
  localSha256: string;
  mtimeMs?: number;
  range?: [number, number];
  ino?: number;
  gen?: number;
  n?: number;
  uploadedAt: number;
  verifiedAt: number | null;
}

export interface LiveState {
  ino: number;
  gen: number;
  /** bytes of the live file already in chunks */
  offset: number;
  next: number;
}

export interface Manifest {
  version: 1;
  repo: string;
  base: string;
  entries: Record<string, Entry>;
  live: Record<string, LiveState>;
  worldAt: number | null;
}

export interface BackupStatus {
  mode: "hf";
  repo: string;
  base: string;
  runId: string | null;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  /** verified files and the local bytes they hold (before compression), and what they take on the Hub */
  filesBackedUp: number;
  bytesBackedUp: number;
  remoteBytes: number;
  /** run files (and parts of live files) not yet verified on the Hub */
  unbackedBytes: number;
  unbackedFiles: number;
  lastVerify: { at: number; checked: number; missing: number } | null;
  lastWorldAt: number | null;
  /** when each alert was last sent (repeats at most every BACKUP_ALERT_REPEAT_MS) */
  alerts: { failing?: number; unbacked?: number; missing?: number; notPrivate?: number };
  updatedAt: number;
}

export const backupDir = (logDir: string) => path.join(logDir, "research", "backup");
export const manifestPath = (logDir: string) => path.join(backupDir(logDir), "manifest.json");
export const statusPath = (logDir: string) => path.join(backupDir(logDir), "status.json");

const RUN_DIR_RE = /^(.+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/;

/** the run dirs of runs started from this RUN_ID (runId = <base>-r<n>-<id>, dir = <runId>-<start stamp>) */
export function runDirsOf(logDir: string, base: string): { dir: string; runId: string }[] {
  let names: string[] = [];
  try {
    names = readdirSync(logDir);
  } catch {
    return [];
  }
  const out: { dir: string; runId: string }[] = [];
  for (const d of names.sort()) {
    const m = RUN_DIR_RE.exec(d);
    if (!m || !(m[1] === base || m[1].startsWith(`${base}-`))) continue;
    try {
      if (statSync(path.join(logDir, d)).isDirectory()) out.push({ dir: d, runId: m[1] });
    } catch {
      // gone
    }
  }
  return out;
}

/** the run being played (research/current-run.json), else the newest run dir's */
export function currentRunId(logDir: string, base: string): string | null {
  try {
    const j = JSON.parse(readFileSync(path.join(logDir, "research", "current-run.json"), "utf8"));
    if (typeof j?.runId === "string" && (j.runId === base || j.runId.startsWith(`${base}-`))) return j.runId;
  } catch {
    // none yet
  }
  const dirs = runDirsOf(logDir, base);
  return dirs.length ? dirs[dirs.length - 1].runId : null;
}

/** every regular file under dir, as paths relative to it */
function walk(dir: string, rel = "", skip: (rel: string) => boolean = () => false): string[] {
  const out: string[] = [];
  let ents;
  try {
    ents = readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (skip(r)) continue;
    if (e.isDirectory()) out.push(...walk(dir, r, skip));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** the live file a rotated one came from: llm.20261118T194512Z-2.jsonl -> llm.jsonl; events.jsonl.3 -> events.jsonl */
export function liveNameOf(rotated: string): string {
  const legacy = /^(.*\.jsonl)\.\d+$/.exec(rotated);
  if (legacy) return legacy[1];
  return rotated.replace(/\.\d{8}T\d{6}Z(?:-\d+)?(\.jsonl)$/, "$1");
}

export function emptyManifest(repo: string, base: string): Manifest {
  return { version: 1, repo, base, entries: {}, live: {}, worldAt: null };
}

export function loadManifest(logDir: string, repo: string, base: string): Manifest {
  try {
    const m = JSON.parse(readFileSync(manifestPath(logDir), "utf8")) as Manifest;
    if (m?.version === 1 && m.entries && m.live) return m;
  } catch {
    // none yet
  }
  return emptyManifest(repo, base);
}

function writeJsonAtomic(file: string, v: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(v));
  renameSync(tmp, file);
}

/** The end of the last complete line in [start, max) of the file (start when there is none). */
async function lineEnd(file: string, start: number, max: number): Promise<number> {
  const fh = await open(file, "r");
  try {
    const block = 64 * 1024;
    let pos = max;
    while (pos > start) {
      const from = Math.max(start, pos - block);
      const buf = Buffer.alloc(pos - from);
      await fh.read(buf, 0, buf.length, from);
      const i = buf.lastIndexOf(0x0a);
      if (i >= 0) return from + i + 1;
      pos = from;
    }
    return start;
  } finally {
    await fh.close();
  }
}

/** copy [start, end) of src (or all of it) to dest, gzipped or not, hashing what is read and what is written */
async function stageCopy(src: string, dest: string, gzip: boolean, range?: [number, number], expectIno?: number): Promise<{ size: number; sha256: string; localSize: number; localSha256: string; ino: number; mtimeMs: number }> {
  const fh = await open(src, "r");
  try {
    const st = await fh.stat();
    if (expectIno != null && st.ino !== expectIno) throw new Error(`${src} was replaced meanwhile`);
    const raw = createHash("sha256");
    const out = createHash("sha256");
    let rawLen = 0;
    let outLen = 0;
    const tap = (h: ReturnType<typeof createHash>, add: (n: number) => void) => new Transform({ transform(c, _e, cb) { h.update(c); add(c.length); cb(null, c); } });
    const rs = range ? fh.createReadStream({ start: range[0], end: range[1] - 1, autoClose: false }) : fh.createReadStream({ autoClose: false });
    if (range && range[1] <= range[0]) throw new Error("empty range");
    const ws = createWriteStream(dest);
    if (gzip) await pipeline(rs, tap(raw, (n) => (rawLen += n)), createGzip({ level: 6 }), tap(out, (n) => (outLen += n)), ws);
    else await pipeline(rs, tap(raw, (n) => (rawLen += n)), tap(out, (n) => (outLen += n)), ws);
    return { size: outLen, sha256: out.digest("hex"), localSize: rawLen, localSha256: raw.digest("hex"), ino: st.ino, mtimeMs: st.mtimeMs };
  } finally {
    await fh.close();
  }
}

async function fileSha256(file: string): Promise<{ size: number; sha256: string }> {
  const h = createHash("sha256");
  let size = 0;
  await pipeline(createReadStream(file), new Transform({ transform(c, _e, cb) { h.update(c); size += c.length; cb(); } }));
  return { size, sha256: h.digest("hex") };
}

type Planned =
  | { kind: "rotated"; local: string; remote: string; runId: string; abs: string; liveRel: string }
  | { kind: "chunk"; local: string; remote: string; runId: string; abs: string; ino: number; gen: number; n: number; range: [number, number] }
  | { kind: "whole"; local: string; remote: string; runId: string; abs: string; size: number; mtimeMs: number }
  | { kind: "world"; local: ""; remote: string; runId: string; files: string[] };

export interface BackupOptions {
  logDir: string;
  /** the game server's run dir (WORLD_DIR); null = no world snapshot */
  worldDir: string | null;
  /** RUN_ID as set (runs are <base>-r<n>-<id>) */
  base: string;
  settings: BackupSettings;
  hub: Hub;
  /** the run's alert chain (runalert.ts) */
  alert: (subject: string, text: string, data?: unknown) => Promise<unknown>;
  now?: () => number;
  log?: (text: string) => void;
}

const pad = (n: number) => String(n).padStart(6, "0");

export class Backup {
  m: Manifest;
  status: BackupStatus;
  private now: () => number;
  private log: (t: string) => void;
  private staging: string;
  private privateChecked = false;

  constructor(readonly o: BackupOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((t) => console.log(`[backup] ${t}`));
    this.m = loadManifest(o.logDir, o.settings.repo, o.base);
    this.staging = path.join(backupDir(o.logDir), "staging");
    let prev: Partial<BackupStatus> = {};
    try {
      prev = JSON.parse(readFileSync(statusPath(o.logDir), "utf8"));
    } catch {
      // first start
    }
    this.status = {
      mode: "hf", repo: o.settings.repo, base: o.base, runId: null, lastAttemptAt: prev.lastAttemptAt ?? null, lastSuccessAt: prev.lastSuccessAt ?? null,
      lastError: prev.lastError ?? null, consecutiveFailures: prev.consecutiveFailures ?? 0, filesBackedUp: 0, bytesBackedUp: 0, remoteBytes: 0,
      unbackedBytes: 0, unbackedFiles: 0, lastVerify: prev.lastVerify ?? null, lastWorldAt: this.m.worldAt, alerts: prev.alerts ?? {}, updatedAt: this.now(),
    };
  }

  private save() {
    writeJsonAtomic(manifestPath(this.o.logDir), this.m);
  }

  private saveStatus() {
    this.status.updatedAt = this.now();
    writeJsonAtomic(statusPath(this.o.logDir), this.status);
  }

  /** what this cycle should upload, and which remote chunks a rotated file makes redundant */
  async plan(): Promise<Planned[]> {
    const { logDir, base } = this.o;
    const out: Planned[] = [];
    const cur = currentRunId(logDir, base);
    this.status.runId = cur;
    const chunkMax = Math.floor(this.o.settings.chunkMaxMb * 1024 * 1024);
    const wholeChanged = (remote: string, size: number, mtimeMs: number) => {
      const e = this.m.entries[remote];
      return !e || e.localSize !== size || e.mtimeMs !== mtimeMs;
    };
    for (const { dir, runId } of runDirsOf(logDir, base)) {
      const abs = path.join(logDir, dir);
      for (const rel of walk(abs)) {
        const local = `${dir}/${rel}`;
        const file = path.join(abs, rel);
        const name = path.basename(rel);
        let st;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        if (isRotatedLogFile(name)) {
          const remote = `${runId}/logs/${local}.gz`;
          const e = this.m.entries[remote];
          if (!e || e.localSize !== st.size) out.push({ kind: "rotated", local, remote, runId, abs: file, liveRel: `${dir}/${path.dirname(rel) === "." ? "" : `${path.dirname(rel)}/`}${liveNameOf(name)}` });
        } else if (CHUNKED.has(name) && path.dirname(rel) === ".") {
          let s = this.m.live[local];
          if (!s || s.ino !== st.ino || st.size < s.offset) s = { ino: st.ino, gen: (s?.gen ?? 0) + 1, offset: 0, next: 1 };
          this.m.live[local] = s;
          let off = s.offset;
          let n = s.next;
          while (off < st.size) {
            const end = await lineEnd(file, off, Math.min(st.size, off + chunkMax));
            // a single line longer than a chunk: cut it (rare); an unfinished last line waits
            const stop = end > off ? end : st.size - off > chunkMax ? off + chunkMax : off;
            if (stop <= off) break;
            out.push({ kind: "chunk", local, remote: `${runId}/logs/${dir}/${name}.chunks/g${s.gen}-${pad(n)}.jsonl.gz`, runId, abs: file, ino: s.ino, gen: s.gen, n, range: [off, stop] });
            off = stop;
            n++;
          }
        } else {
          const remote = `${runId}/logs/${local}`;
          if (wholeChanged(remote, st.size, st.mtimeMs)) out.push({ kind: "whole", local, remote, runId, abs: file, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }
    if (cur) {
      // research/ (minus this backup's own files) and the top-level .json / .jsonl files (inventions, story), under the current run
      const research = path.join(logDir, "research");
      for (const rel of walk(research, "", (r) => r === "backup" || r.startsWith("backup/"))) {
        const local = `research/${rel}`;
        const file = path.join(research, rel);
        let st;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        const remote = `${cur}/logs/${local}`;
        if (wholeChanged(remote, st.size, st.mtimeMs)) out.push({ kind: "whole", local, remote, runId: cur, abs: file, size: st.size, mtimeMs: st.mtimeMs });
      }
      for (const name of readdirSync(logDir)) {
        if (!/\.jsonl?$/.test(name)) continue;
        const file = path.join(logDir, name);
        let st;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const remote = `${cur}/logs/${name}`;
        if (wholeChanged(remote, st.size, st.mtimeMs)) out.push({ kind: "whole", local: name, remote, runId: cur, abs: file, size: st.size, mtimeMs: st.mtimeMs });
      }
      // the game world, once per BACKUP_WORLD_EVERY_MIN
      const wd = this.o.worldDir;
      if (wd && existsSync(wd) && (this.m.worldAt == null || this.now() - this.m.worldAt >= this.o.settings.worldEveryMin * 60_000)) {
        const files = WORLD_FILES.filter((f) => existsSync(path.join(wd, f)));
        if (files.length) out.push({ kind: "world", local: "", remote: `${cur}/world/world-snapshot.tar.gz`, runId: cur, files });
      }
    }
    return out;
  }

  /** stage one planned file: the bytes to upload, in the staging dir */
  private async stage(p: Planned, i: number): Promise<{ file: string; entry: Omit<Entry, "oid" | "lfs" | "uploadedAt" | "verifiedAt"> } | null> {
    const dest = path.join(this.staging, `${i}-${path.basename(p.remote)}`);
    try {
      if (p.kind === "rotated") {
        const s = await stageCopy(p.abs, dest, true);
        return { file: dest, entry: { remote: p.remote, local: p.local, kind: "rotated", runId: p.runId, size: s.size, sha256: s.sha256, localSize: s.localSize, localSha256: s.localSha256, ino: s.ino, mtimeMs: s.mtimeMs } };
      }
      if (p.kind === "chunk") {
        const s = await stageCopy(p.abs, dest, true, p.range, p.ino);
        return { file: dest, entry: { remote: p.remote, local: p.local, kind: "chunk", runId: p.runId, size: s.size, sha256: s.sha256, localSize: s.localSize, localSha256: s.localSha256, range: p.range, ino: p.ino, gen: p.gen, n: p.n } };
      }
      if (p.kind === "whole") {
        await copyFile(p.abs, dest);
        const s = await fileSha256(dest);
        const prev = this.m.entries[p.remote];
        // touched but the same bytes: only the record changes
        if (prev && prev.localSha256 === s.sha256 && prev.verifiedAt != null) {
          prev.mtimeMs = p.mtimeMs;
          await unlink(dest).catch(() => {});
          return null;
        }
        return { file: dest, entry: { remote: p.remote, local: p.local, kind: "whole", runId: p.runId, size: s.size, sha256: s.sha256, localSize: s.size, localSha256: s.sha256, mtimeMs: p.mtimeMs } };
      }
      // world: one tar.gz of the map and player files as they are now (the server keeps writing; see docs/backup.md)
      await promisify(execFile)("tar", ["-czf", dest, "-C", this.o.worldDir!, ...p.files], { maxBuffer: 1 << 20 });
      const s = await fileSha256(dest);
      return { file: dest, entry: { remote: p.remote, local: "", kind: "world", runId: p.runId, size: s.size, sha256: s.sha256, localSize: s.size, localSha256: s.sha256 } };
    } catch (e) {
      // the file went away or was replaced meanwhile: next cycle
      this.log(`skipped ${p.remote}: ${(e as Error).message}`);
      await unlink(dest).catch(() => {});
      return null;
    }
  }

  /** chunks of the live file a rotated file came from, now redundant (same inode: the rename kept it) */
  private chunksCoveredBy(liveRel: string, ino: number, size: number): string[] {
    return Object.values(this.m.entries).filter((e) => e.kind === "chunk" && e.local === liveRel && e.ino === ino && (e.range?.[1] ?? Infinity) <= size).map((e) => e.remote);
  }

  /** upload everything planned, in commits of at most BATCH_FILES files */
  async upload(plan: Planned[]): Promise<number> {
    rmSync(this.staging, { recursive: true, force: true });
    mkdirSync(this.staging, { recursive: true });
    const order: Record<EntryKind, number> = { rotated: 0, chunk: 1, whole: 2, world: 3 };
    const items = [...plan].sort((a, b) => order[a.kind] - order[b.kind]);
    let uploaded = 0;
    let i = 0;
    while (i < items.length) {
      const staged: { file: string; entry: Omit<Entry, "oid" | "lfs" | "uploadedAt" | "verifiedAt">; p: Planned }[] = [];
      let bytes = 0;
      while (i < items.length && staged.length < BATCH_FILES && bytes < BATCH_BYTES) {
        const p = items[i];
        const s = await this.stage(p, i);
        i++;
        if (!s) continue;
        staged.push({ ...s, p });
        bytes += s.entry.size;
      }
      if (!staged.length) continue;
      const deletes = new Set<string>();
      for (const s of staged) if (s.p.kind === "rotated") for (const r of this.chunksCoveredBy(s.p.liveRel, s.entry.ino!, s.entry.localSize)) deletes.add(r);
      const adds: AddOp[] = staged.map((s) => ({ path: s.entry.remote, file: s.file, size: s.entry.size, sha256: s.entry.sha256 }));
      const res = await this.o.hub.commit(`backup ${this.o.base}: ${staged.length} file(s)${deletes.size ? `, ${deletes.size} chunk(s) superseded` : ""}`, adds, [...deletes]);
      const t = this.now();
      for (const s of staged) {
        const r = res.get(s.entry.remote)!;
        this.m.entries[s.entry.remote] = { ...s.entry, oid: r.oid, lfs: r.lfs, uploadedAt: t, verifiedAt: null };
        if (s.p.kind === "chunk") {
          const live = this.m.live[s.p.local];
          if (live && live.ino === s.p.ino && live.gen === s.p.gen) {
            live.offset = Math.max(live.offset, s.p.range[1]);
            live.next = Math.max(live.next, s.p.n + 1);
          }
        }
        if (s.p.kind === "world") this.m.worldAt = t;
        uploaded++;
      }
      for (const d of deletes) delete this.m.entries[d];
      this.save();
      for (const s of staged) await unlink(s.file).catch(() => {});
    }
    await this.uploadManifests();
    return uploaded;
  }

  /** each run's part of the manifest, as <runId>/backup-manifest.json (what the restore checks against) */
  private async uploadManifests() {
    const runs = new Set(Object.values(this.m.entries).map((e) => e.runId));
    if (!runs.size) return;
    const adds: AddOp[] = [];
    for (const runId of runs) {
      const entries = Object.fromEntries(Object.entries(this.m.entries).filter(([, e]) => e.runId === runId));
      const file = path.join(this.staging, `manifest-${runId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
      writeFileSync(file, JSON.stringify({ version: 1, repo: this.m.repo, runId, writtenAt: this.now(), entries }, null, 1));
      const s = await fileSha256(file);
      adds.push({ path: `${runId}/backup-manifest.json`, file, size: s.size, sha256: s.sha256 });
    }
    await this.o.hub.commit(`backup ${this.o.base}: manifest`, adds);
    for (const a of adds) await unlink(a.file).catch(() => {});
  }

  /** list the repo and check every entry; a missing or different file is queued again. Returns the missing paths. */
  async verify(): Promise<string[]> {
    const runs = [...new Set(Object.values(this.m.entries).map((e) => e.runId))];
    const missing: string[] = [];
    const t = this.now();
    for (const runId of runs) {
      const remote = new Map((await this.o.hub.list(runId)).map((r) => [r.path, r]));
      for (const e of Object.values(this.m.entries).filter((x) => x.runId === runId)) {
        const r = remote.get(e.remote);
        const ok = !!r && (e.lfs ? r.lfs?.oid === e.oid && r.lfs.size === e.size : r.oid === e.oid && r.size === e.size);
        if (ok) {
          e.verifiedAt = t;
          continue;
        }
        missing.push(e.remote);
        this.requeue(e);
      }
    }
    this.save();
    this.status.lastVerify = { at: t, checked: Object.keys(this.m.entries).length + missing.length, missing: missing.length };
    return missing;
  }

  /** a file that isn't on the Hub as recorded: forget it so the next cycle uploads it again */
  private requeue(e: Entry) {
    delete this.m.entries[e.remote];
    if (e.kind === "chunk") {
      const live = this.m.live[e.local];
      if (live && live.ino === e.ino && live.gen === e.gen && e.range && e.n != null) {
        // the live file still holds those bytes: cut the chunks again from there
        live.offset = Math.min(live.offset, e.range[0]);
        live.next = Math.min(live.next, e.n);
        for (const x of Object.values(this.m.entries)) if (x.kind === "chunk" && x.local === e.local && x.gen === e.gen && (x.n ?? 0) >= e.n) delete this.m.entries[x.remote];
      }
    }
    if (e.kind === "world") this.m.worldAt = null;
  }

  /** run files not yet verified on the Hub: rotated files, the unchunked tails of live files, changed whole files */
  measureUnbacked(): { bytes: number; files: number } {
    const { logDir, base } = this.o;
    const verified = new Map<string, Entry>();
    for (const e of Object.values(this.m.entries)) if (e.verifiedAt != null && e.kind !== "chunk") verified.set(e.local, e);
    let bytes = 0;
    let files = 0;
    for (const { dir } of runDirsOf(logDir, base)) {
      const abs = path.join(logDir, dir);
      for (const rel of walk(abs)) {
        const local = `${dir}/${rel}`;
        let st;
        try {
          st = statSync(path.join(abs, rel));
        } catch {
          continue;
        }
        const name = path.basename(rel);
        if (CHUNKED.has(name) && path.dirname(rel) === ".") {
          const s = this.m.live[local];
          const chunkedVerified = s && s.ino === st.ino ? Object.values(this.m.entries).filter((e) => e.kind === "chunk" && e.local === local && e.gen === s.gen && e.verifiedAt != null).reduce((m, e) => Math.max(m, e.range![1]), 0) : 0;
          const left = st.size - chunkedVerified;
          if (left > 0) {
            bytes += left;
            files++;
          }
          continue;
        }
        const e = verified.get(local);
        if (!e || e.localSize !== st.size || (e.kind === "whole" && e.mtimeMs !== st.mtimeMs)) {
          bytes += st.size;
          files++;
        }
      }
    }
    return { bytes, files };
  }

  private async alertOnce(key: keyof BackupStatus["alerts"], subject: string, text: string, data?: unknown) {
    const last = this.status.alerts[key] ?? 0;
    if (this.now() - last < BACKUP_ALERT_REPEAT_MS) return;
    this.status.alerts[key] = this.now();
    try {
      await this.o.alert(subject, text, data);
    } catch (e) {
      this.log(`alert failed: ${(e as Error).message}`);
    }
  }

  /** one cycle: check the repo is private, upload, verify, measure, alert; never throws */
  async cycle(): Promise<{ ok: boolean; uploaded: number; missing: string[]; error: string | null }> {
    this.status.lastAttemptAt = this.now();
    let uploaded = 0;
    let missing: string[] = [];
    let error: string | null = null;
    try {
      if (!this.privateChecked) {
        const info = await this.o.hub.repoInfo();
        if (!info.private) {
          await this.alertOnce("notPrivate", "backup refused: the Hub repo is public", `The backup repo ${this.o.settings.repo} is not private. Nothing is uploaded until it is made private (Hub: repo settings, visibility).`);
          throw new Error(`the Hub repo ${this.o.settings.repo} is not private: nothing uploaded`);
        }
        this.privateChecked = true;
      }
      uploaded = await this.upload(await this.plan());
      missing = await this.verify();
      if (missing.length) {
        this.log(`verification: ${missing.length} file(s) missing or different on the Hub; queued again`);
        await this.alertOnce("missing", "backup: files missing on the Hub", `The backup's check of ${this.o.settings.repo} found ${missing.length} file(s) missing or different from what was uploaded. They are uploaded again in the next cycle (every ${this.o.settings.everyMin} min).`, { missing: missing.slice(0, 20) });
      }
      this.status.lastSuccessAt = this.now();
      this.status.consecutiveFailures = 0;
      this.status.lastError = null;
      delete this.status.alerts.failing;
    } catch (e) {
      error = String((e as Error)?.message ?? e);
      this.status.lastError = error;
      this.status.consecutiveFailures++;
      this.log(`cycle failed (${this.status.consecutiveFailures} in a row): ${error}`);
      try {
        this.save();
      } catch {
        // the manifest is written after every commit anyway
      }
      if (this.status.consecutiveFailures >= this.o.settings.alertFailedCycles) {
        await this.alertOnce("failing", `backup failing: ${this.status.consecutiveFailures} cycles in a row`, `The off-site backup to ${this.o.settings.repo} has failed ${this.status.consecutiveFailures} cycles in a row (every ${this.o.settings.everyMin} min). Last success: ${this.status.lastSuccessAt ? new Date(this.status.lastSuccessAt).toISOString() : "never"}. Last error: ${error}`);
      }
    }
    try {
      const u = this.measureUnbacked();
      this.status.unbackedBytes = u.bytes;
      this.status.unbackedFiles = u.files;
      const verified = Object.values(this.m.entries).filter((e) => e.verifiedAt != null);
      this.status.filesBackedUp = verified.length;
      this.status.bytesBackedUp = verified.reduce((n, e) => n + e.localSize, 0);
      this.status.remoteBytes = verified.reduce((n, e) => n + e.size, 0);
      this.status.lastWorldAt = this.m.worldAt;
      if (u.bytes > this.o.settings.alertUnbackedMb * 1024 * 1024) {
        await this.alertOnce("unbacked", `backup behind: ${(u.bytes / 1e6).toFixed(0)} MB not backed up`, `${(u.bytes / 1e6).toFixed(0)} MB in ${u.files} run file(s) are not yet on ${this.o.settings.repo} (alert above BACKUP_ALERT_UNBACKED_MB=${this.o.settings.alertUnbackedMb}). Last success: ${this.status.lastSuccessAt ? new Date(this.status.lastSuccessAt).toISOString() : "never"}.`);
      } else delete this.status.alerts.unbacked;
    } catch (e) {
      this.log(`measuring failed: ${(e as Error).message}`);
    }
    this.saveStatus();
    return { ok: error == null, uploaded, missing, error };
  }
}

// --- read by the world process (agents service): retention and /api/state

let cache: { file: string; mtimeMs: number; map: Map<string, number> } | null = null;

/**
 * For the log retention (events.ts prune, BACKUP=hf): is this rotated file (absolute path) backed up and verified with
 * its current size? Reads the manifest when it changed.
 */
export function backedUpChecker(logDir: string): (absPath: string) => boolean {
  return (abs: string) => {
    const file = manifestPath(logDir);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      return false;
    }
    if (!cache || cache.file !== file || cache.mtimeMs !== mtimeMs) {
      const map = new Map<string, number>();
      try {
        const m = JSON.parse(readFileSync(file, "utf8")) as Manifest;
        for (const e of Object.values(m.entries ?? {})) if (e.kind === "rotated" && e.verifiedAt != null) map.set(e.local, e.localSize);
      } catch {
        return false;
      }
      cache = { file, mtimeMs, map };
    }
    const rel = path.relative(logDir, abs).split(path.sep).join("/");
    const size = cache.map.get(rel);
    if (size == null) return false;
    try {
      return statSync(abs).size === size;
    } catch {
      return false;
    }
  };
}

/** the uploader's status for /api/state (null before its first cycle) */
export function readBackupStatus(logDir: string): BackupStatus | null {
  try {
    return JSON.parse(readFileSync(statusPath(logDir), "utf8"));
  } catch {
    return null;
  }
}
