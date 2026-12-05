// A fake Hugging Face Hub for the backup's tests (backup.test.ts): the endpoints hub.ts uses, in memory. Repo info,
// preupload (.gz files and anything over 1 MB go through LFS), the LFS batch API with basic and multipart uploads and
// verify, the NDJSON commit, the tree listing (paged), downloads; plus switches to fail requests or lose a file.

import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { gitBlobOid } from "./hub.ts";

export class FakeHub {
  files = new Map<string, { content: Buffer; lfs: boolean }>();
  lfs = new Map<string, Buffer>();
  private parts = new Map<string, Buffer[]>();
  private server: http.Server;
  base = "";
  isPrivate = true;
  /** every request fails with 500 while set */
  down = false;
  /** LFS objects larger than this use multipart (chunks of partSize) */
  multipartOver = Infinity;
  partSize = 64 * 1024;
  pageSize = 50;
  commits: { summary: string; adds: string[]; deletes: string[] }[] = [];
  requests: string[] = [];

  constructor(readonly repo = "someone/ohol-study-logs", readonly token = "test-token") {
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.base;
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }

  private async body(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", this.base);
    const p = decodeURIComponent(url.pathname);
    this.requests.push(`${req.method} ${p}`);
    const json = (code: number, v: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(code, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(v));
    };
    const body = await this.body(req);
    if (this.down) return json(500, { error: "down" });
    const presigned = p.startsWith("/lfs-");
    if (!presigned && req.headers.authorization !== `Bearer ${this.token}` && !(p === "/lfs-verify")) return json(401, { error: "unauthorized" });
    const R = this.repo;
    if (req.method === "GET" && p === `/api/datasets/${R}`) return json(200, { id: R, private: this.isPrivate });
    if (req.method === "POST" && p === `/api/datasets/${R}/preupload/main`) {
      const { files } = JSON.parse(body.toString()) as { files: { path: string; size: number }[] };
      return json(200, { files: files.map((f) => ({ path: f.path, uploadMode: /\.gz$/.test(f.path) || f.size > 1024 * 1024 ? "lfs" : "regular", shouldIgnore: false })) });
    }
    if (req.method === "POST" && p === `/datasets/${R}.git/info/lfs/objects/batch`) {
      const { objects } = JSON.parse(body.toString()) as { objects: { oid: string; size: number }[] };
      return json(200, {
        transfer: "basic",
        objects: objects.map((o) => {
          if (this.lfs.has(o.oid)) return { oid: o.oid, size: o.size };
          const verify = { href: `${this.base}/lfs-verify`, header: {} };
          if (o.size > this.multipartOver) {
            const n = Math.ceil(o.size / this.partSize);
            const header: Record<string, string> = { chunk_size: String(this.partSize) };
            for (let i = 1; i <= n; i++) header[String(i).padStart(5, "0")] = `${this.base}/lfs-part/${o.oid}/${i}`;
            return { oid: o.oid, size: o.size, actions: { upload: { href: `${this.base}/lfs-complete/${o.oid}`, header }, verify } };
          }
          return { oid: o.oid, size: o.size, actions: { upload: { href: `${this.base}/lfs-up/${o.oid}`, header: {} }, verify } };
        }),
      });
    }
    let m = /^\/lfs-up\/([0-9a-f]+)$/.exec(p);
    if (req.method === "PUT" && m) {
      if (createHash("sha256").update(body).digest("hex") !== m[1]) return json(400, { error: "hash mismatch" });
      this.lfs.set(m[1], body);
      return json(200, {});
    }
    m = /^\/lfs-part\/([0-9a-f]+)\/(\d+)$/.exec(p);
    if (req.method === "PUT" && m) {
      const list = this.parts.get(m[1]) ?? [];
      list[Number(m[2]) - 1] = body;
      this.parts.set(m[1], list);
      res.writeHead(200, { ETag: `"etag-${m[2]}"` });
      return res.end();
    }
    m = /^\/lfs-complete\/([0-9a-f]+)$/.exec(p);
    if (req.method === "POST" && m) {
      const { parts } = JSON.parse(body.toString()) as { parts: { partNumber: number; etag: string }[] };
      const list = this.parts.get(m[1]) ?? [];
      if (parts.length !== list.length || parts.some((x, i) => x.etag !== `"etag-${i + 1}"`)) return json(400, { error: "parts" });
      const all = Buffer.concat(list);
      if (createHash("sha256").update(all).digest("hex") !== m[1]) return json(400, { error: "hash mismatch" });
      this.lfs.set(m[1], all);
      return json(200, {});
    }
    if (req.method === "POST" && p === "/lfs-verify") {
      const { oid } = JSON.parse(body.toString()) as { oid: string };
      return this.lfs.has(oid) ? json(200, {}) : json(404, { error: "not found" });
    }
    if (req.method === "POST" && p === `/api/datasets/${R}/commit/main`) {
      const lines = body.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const c = { summary: lines[0]?.value?.summary ?? "", adds: [] as string[], deletes: [] as string[] };
      for (const l of lines.slice(1)) {
        if (l.key === "lfsFile") {
          const content = this.lfs.get(l.value.oid);
          if (!content) return json(400, { error: `lfs object ${l.value.oid} missing` });
          this.files.set(l.value.path, { content, lfs: true });
          c.adds.push(l.value.path);
        } else if (l.key === "file") {
          this.files.set(l.value.path, { content: Buffer.from(l.value.content, "base64"), lfs: false });
          c.adds.push(l.value.path);
        } else if (l.key === "deletedFile") {
          this.files.delete(l.value.path);
          c.deletes.push(l.value.path);
        }
      }
      this.commits.push(c);
      return json(200, { commitOid: String(this.commits.length) });
    }
    const tree = `/api/datasets/${R}/tree/main/`;
    if (req.method === "GET" && p.startsWith(tree)) {
      const prefix = p.slice(tree.length).replace(/\/$/, "");
      const all = [...this.files.entries()].filter(([k]) => k === prefix || k.startsWith(`${prefix}/`)).sort(([a], [b]) => (a < b ? -1 : 1));
      if (!all.length) return json(404, { error: "not found" });
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const page = all.slice(from, from + this.pageSize).map(([k, v]) => ({
        type: "file", path: k, size: v.content.length, oid: gitBlobOid(v.content),
        ...(v.lfs ? { lfs: { oid: createHash("sha256").update(v.content).digest("hex"), size: v.content.length, pointerSize: 134 } } : {}),
      }));
      const next: Record<string, string> = from + this.pageSize < all.length ? { Link: `<${tree}${prefix}?recursive=true&cursor=${from + this.pageSize}>; rel="next"` } : {};
      return json(200, page, next);
    }
    const resolve = `/datasets/${R}/resolve/main/`;
    if (req.method === "GET" && p.startsWith(resolve)) {
      const f = this.files.get(p.slice(resolve.length));
      if (!f) return json(404, { error: "not found" });
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      return res.end(f.content);
    }
    json(404, { error: `no route ${req.method} ${p}` });
  }
}
