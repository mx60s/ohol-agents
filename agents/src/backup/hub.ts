// A small client for the Hugging Face Hub's HTTP API, enough for the backup (docs/backup.md): a dataset repo's info,
// listing its files, one commit of added and deleted files (large ones through Git LFS), downloads. No dependency.
//
// The calls follow what huggingface_hub does: preupload (which files go through LFS), the LFS batch API (basic or
// multipart upload, then verify), and the NDJSON commit endpoint. Every request is retried with backoff on network
// errors, 5xx and 429 (honouring Retry-After); other 4xx fail at once. The token goes only into request headers.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rename, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";

export interface RemoteFile {
  path: string;
  size: number;
  /** git blob sha1 for a regular file; the LFS sha256 when lfs is set */
  oid: string;
  lfs: { oid: string; size: number } | null;
}

/** One file of a commit: its content is a local file (read when uploaded; at most `size` bytes held for a regular one). */
export interface AddOp {
  path: string;
  file: string;
  size: number;
  sha256: string;
}

export interface HubOptions {
  endpoint: string;
  repo: string;
  token: string;
  /** tries per request (default 4) and the first backoff (default 2 s, then x4, at most 60 s) */
  tries?: number;
  retryBaseMs?: number;
  fetchImpl?: typeof fetch;
}

export class HubError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
  }
}

const LFS_HEADERS = { Accept: "application/vnd.git-lfs+json", "Content-Type": "application/vnd.git-lfs+json" };
/** a basic LFS upload up to this size is read into memory; larger ones are streamed with their length */
const BUFFER_MAX = 64 * 1024 * 1024;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** git's blob id of a regular file's content: sha1("blob <size>\0" + content) */
export function gitBlobOid(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

export class Hub {
  private f: typeof fetch;
  constructor(readonly o: HubOptions) {
    this.f = o.fetchImpl ?? fetch;
  }

  private get auth() {
    return { Authorization: `Bearer ${this.o.token}` };
  }

  /** one request with retries; returns the response (ok, or 404 when allow404) */
  async request(url: string, init: RequestInit & { allow404?: boolean; body?: any } = {}, what = "request"): Promise<Response> {
    const tries = Math.max(1, this.o.tries ?? 4);
    let last: unknown = null;
    for (let i = 0; i < tries; i++) {
      if (i > 0) await sleep(Math.min(60_000, (this.o.retryBaseMs ?? 2000) * 4 ** (i - 1)));
      let res: Response;
      try {
        res = await this.f(url, init);
      } catch (e) {
        last = new HubError(`${what}: ${(e as Error)?.message ?? e}`, null);
        continue;
      }
      if (res.ok || (init.allow404 && res.status === 404)) return res;
      const text = (await res.text().catch(() => "")).slice(0, 300);
      last = new HubError(`${what}: HTTP ${res.status} ${text}`, res.status);
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0) await sleep(Math.min(120_000, ra * 1000));
        continue;
      }
      if (res.status < 500) throw last;
      // a streamed body can't be sent twice
      if (init.body && typeof (init.body as { getReader?: unknown }).getReader === "function") throw last;
    }
    throw last;
  }

  /** the repo's info: { private, id }; throws when it doesn't exist or the token can't read it */
  async repoInfo(): Promise<{ id: string; private: boolean }> {
    const res = await this.request(`${this.o.endpoint}/api/datasets/${this.o.repo}`, { headers: this.auth }, "repo info");
    const j = (await res.json()) as { id?: string; private?: boolean };
    return { id: j.id ?? this.o.repo, private: j.private === true };
  }

  /** every file under `prefix` (recursive); [] when the folder doesn't exist */
  async list(prefix: string): Promise<RemoteFile[]> {
    const out: RemoteFile[] = [];
    let url: string | null = `${this.o.endpoint}/api/datasets/${this.o.repo}/tree/main/${enc(prefix)}?recursive=true&expand=false`;
    while (url) {
      const res: Response = await this.request(url, { headers: this.auth, allow404: true }, "list");
      if (res.status === 404) return out;
      const items = (await res.json()) as { type: string; path: string; size: number; oid: string; lfs?: { oid: string; size: number } }[];
      for (const it of items) if (it.type === "file") out.push({ path: it.path, size: it.size, oid: it.oid, lfs: it.lfs ? { oid: it.lfs.oid, size: it.lfs.size } : null });
      const link = res.headers.get("link") ?? "";
      const m = /<([^>]+)>;\s*rel="next"/.exec(link);
      url = m ? new URL(m[1], this.o.endpoint).toString() : null;
    }
    return out;
  }

  /** which files the Hub wants through LFS (path -> true) */
  private async uploadModes(ops: AddOp[]): Promise<Map<string, boolean>> {
    const modes = new Map<string, boolean>();
    for (let i = 0; i < ops.length; i += 100) {
      const batch = ops.slice(i, i + 100);
      const files = [];
      for (const op of batch) {
        const fh = await open(op.file, "r");
        const buf = Buffer.alloc(Math.min(512, op.size));
        try {
          await fh.read(buf, 0, buf.length, 0);
        } finally {
          await fh.close();
        }
        files.push({ path: op.path, size: op.size, sample: buf.toString("base64") });
      }
      const res = await this.request(`${this.o.endpoint}/api/datasets/${this.o.repo}/preupload/main`, {
        method: "POST", headers: { ...this.auth, "Content-Type": "application/json" }, body: JSON.stringify({ files }),
      }, "preupload");
      const j = (await res.json()) as { files: { path: string; uploadMode: string }[] };
      for (const f of j.files ?? []) modes.set(f.path, f.uploadMode === "lfs");
    }
    // anything the Hub didn't answer for: LFS when large
    for (const op of ops) if (!modes.has(op.path)) modes.set(op.path, op.size > 1024 * 1024);
    return modes;
  }

  /** upload LFS objects the Hub doesn't have yet */
  private async lfsUpload(ops: AddOp[]) {
    if (!ops.length) return;
    const uniq = [...new Map(ops.map((o) => [o.sha256, o])).values()];
    for (let i = 0; i < uniq.length; i += 100) {
      const batch = uniq.slice(i, i + 100);
      const res = await this.request(`${this.o.endpoint}/datasets/${this.o.repo}.git/info/lfs/objects/batch`, {
        method: "POST", headers: { ...this.auth, ...LFS_HEADERS },
        body: JSON.stringify({ operation: "upload", transfers: ["basic", "multipart"], objects: batch.map((o) => ({ oid: o.sha256, size: o.size })), hash_algo: "sha256", ref: { name: "main" } }),
      }, "lfs batch");
      const j = (await res.json()) as { objects: { oid: string; size: number; error?: { message: string }; actions?: { upload?: { href: string; header?: Record<string, string> }; verify?: { href: string; header?: Record<string, string> } } }[] };
      for (const obj of j.objects ?? []) {
        if (obj.error) throw new HubError(`lfs batch: ${obj.oid}: ${obj.error.message}`, null);
        const op = batch.find((o) => o.sha256 === obj.oid);
        if (!op || !obj.actions?.upload) continue; // already on the Hub
        const up = obj.actions.upload;
        const header = { ...(up.header ?? {}) };
        if (header.chunk_size) await this.multipart(op, up.href, header);
        else await this.basic(op, up.href, header);
        const v = obj.actions.verify;
        if (v) {
          await this.request(v.href, {
            method: "POST", headers: { ...LFS_HEADERS, ...(v.header ?? {}), Authorization: `Basic ${Buffer.from(`USER:${this.o.token}`).toString("base64")}` },
            body: JSON.stringify({ oid: op.sha256, size: op.size }),
          }, "lfs verify");
        }
      }
    }
  }

  private async basic(op: AddOp, href: string, header: Record<string, string>) {
    if (op.size <= BUFFER_MAX) {
      const fh = await open(op.file, "r");
      const buf = Buffer.alloc(op.size);
      try {
        await fh.read(buf, 0, op.size, 0);
      } finally {
        await fh.close();
      }
      await this.request(href, { method: "PUT", headers: header, body: buf }, "lfs upload");
      return;
    }
    // large: streamed with its length (not retried within the request: the whole commit is retried next cycle)
    await this.request(href, { method: "PUT", headers: { ...header, "Content-Length": String(op.size) }, body: Readable.toWeb(createReadStream(op.file)) as any, duplex: "half" } as RequestInit, "lfs upload");
  }

  private async multipart(op: AddOp, href: string, header: Record<string, string>) {
    const chunk = Number(header.chunk_size);
    const parts = Object.entries(header).filter(([k]) => /^\d+$/.test(k)).sort((a, b) => Number(a[0]) - Number(b[0])).map(([, u]) => u);
    const etags: { partNumber: number; etag: string }[] = [];
    const fh = await open(op.file, "r");
    try {
      for (let i = 0; i < parts.length; i++) {
        const len = Math.max(0, Math.min(chunk, op.size - i * chunk));
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, i * chunk);
        const res = await this.request(parts[i], { method: "PUT", body: buf }, `lfs part ${i + 1}`);
        etags.push({ partNumber: i + 1, etag: res.headers.get("etag") ?? "" });
      }
    } finally {
      await fh.close();
    }
    await this.request(href, { method: "POST", headers: LFS_HEADERS, body: JSON.stringify({ oid: op.sha256, parts: etags }) }, "lfs complete");
  }

  /**
   * One commit to main: add (or replace) `adds`, delete `deletes`. Returns, per added path, whether it went through LFS
   * and its remote oid (the sha256 for LFS, the git blob id for a regular file).
   */
  async commit(summary: string, adds: AddOp[], deletes: string[] = []): Promise<Map<string, { lfs: boolean; oid: string }>> {
    const modes = adds.length ? await this.uploadModes(adds) : new Map<string, boolean>();
    await this.lfsUpload(adds.filter((a) => modes.get(a.path)));
    const lines: string[] = [JSON.stringify({ key: "header", value: { summary, description: "" } })];
    const out = new Map<string, { lfs: boolean; oid: string }>();
    for (const a of adds) {
      if (modes.get(a.path)) {
        lines.push(JSON.stringify({ key: "lfsFile", value: { path: a.path, algo: "sha256", oid: a.sha256 } }));
        out.set(a.path, { lfs: true, oid: a.sha256 });
      } else {
        const fh = await open(a.file, "r");
        const buf = Buffer.alloc(a.size);
        try {
          await fh.read(buf, 0, a.size, 0);
        } finally {
          await fh.close();
        }
        lines.push(JSON.stringify({ key: "file", value: { content: buf.toString("base64"), path: a.path, encoding: "base64" } }));
        out.set(a.path, { lfs: false, oid: gitBlobOid(buf) });
      }
    }
    for (const d of deletes) lines.push(JSON.stringify({ key: "deletedFile", value: { path: d } }));
    await this.request(`${this.o.endpoint}/api/datasets/${this.o.repo}/commit/main`, {
      method: "POST", headers: { ...this.auth, "Content-Type": "application/x-ndjson" }, body: lines.join("\n") + "\n",
    }, "commit");
    return out;
  }

  /** download one file to `dest` (through a .part file); returns its size */
  async download(remote: string, dest: string): Promise<number> {
    const res = await this.request(`${this.o.endpoint}/datasets/${this.o.repo}/resolve/main/${enc(remote)}`, { headers: this.auth }, `download ${remote}`);
    const part = `${dest}.part`;
    await import("node:fs/promises").then((m) => m.mkdir(path.dirname(dest), { recursive: true }));
    await pipeline(Readable.fromWeb(res.body as any), createWriteStream(part));
    await rename(part, dest);
    return (await stat(dest)).size;
  }
}
