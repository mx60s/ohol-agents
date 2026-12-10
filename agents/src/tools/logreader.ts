// The turn log reader on the laptop: serves the reader page (viewer/public/logs.html) and its /api/turns* endpoints
// (turnlog.ts) on localhost, from a copy of a world's logs that it keeps up to date, or from a folder of logs.
//
//   npx tsx src/tools/logreader.ts                       the live pilot world (Fly app artificial-selection-pilot)
//   npx tsx src/tools/logreader.ts --dir <logs folder>   a folder that holds run dirs (e.g. ~/ohol-pilot-data/pilot/logs)
//
// Options: --app <fly app>  --run <folder under /data> (default: the one running)  --port 8790  --every 20 (seconds)
//          --mirror <folder> (where the copy is kept, default ~/ohol-pilot-data/mirror)
//
// Reading from Fly is read-only. The tool runs exactly two commands, `fly status --json` and `fly ssh console -C`
// with a node script that opens files for reading (logreader-remote.cjs). It never starts, stops, restarts or changes
// a machine and never writes to the volume. While the machine is not running it says so and keeps trying.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, truncateSync, utimesSync, writeFileSync, appendFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { TurnLog, fileLives, handleTurnsApi } from "../turnlog.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, "../../../viewer/public/logs.html");
const REMOTE = path.join(HERE, "logreader-remote.cjs");
/** bytes of log asked for per call (the first copy of a long run takes several calls) */
const BUDGET = 24 * 1024 * 1024;

/** the only paths under logs/ this tool will write in its copy */
const ALLOWED = /^(?:research\/(?:lives\.snapshot\.json|lives\.journal\.jsonl|current-run\.json)|[A-Za-z0-9_.-]+\/(?:llm|events)(?:\.\d{8}T\d{6}Z(?:-\d+)?)?\.jsonl|[A-Za-z0-9_.-]+\/prompts\/[0-9a-f]{64}\.txt)$/;

export interface Piece {
  p: string;
  from: number;
  size: number;
  data: string;
  reset?: boolean;
  renameFrom?: string;
  whole?: boolean;
  mtimeMs?: number;
}

export function safeRel(p: unknown): p is string {
  return typeof p === "string" && ALLOWED.test(p) && !p.split("/").some((s) => s === ".." || s === "." || s === "");
}

function headOf(file: string, n: number): string {
  const fd = openSync(file, "r");
  try {
    const b = Buffer.alloc(n);
    return createHash("sha1").update(b.subarray(0, readSync(fd, b, 0, n, 0))).digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** What the copy under `logs` holds, as the remote script wants it. */
export function haveOf(logs: string): Record<string, { size: number; head?: string; mtimeMs?: number }> {
  const out: Record<string, { size: number; head?: string; mtimeMs?: number }> = {};
  const walk = (rel: string) => {
    let names: string[];
    try {
      names = readdirSync(path.join(logs, rel));
    } catch {
      return;
    }
    for (const n of names) {
      const r = rel ? `${rel}/${n}` : n;
      const st = statSync(path.join(logs, r));
      if (st.isDirectory()) walk(r);
      else if (safeRel(r)) out[r] = r.endsWith(".jsonl") ? { size: st.size, head: st.size ? headOf(path.join(logs, r), Math.min(4096, st.size)) : "" } : { size: st.size, mtimeMs: st.mtimeMs };
    }
  };
  walk("");
  return out;
}

/** Put one piece from the remote script into the copy. Returns what it did, or why it did nothing. */
export function applyPiece(logs: string, x: Piece): string {
  if (!safeRel(x.p) || (x.renameFrom != null && !safeRel(x.renameFrom))) return "skipped: not a log path";
  const file = path.join(logs, x.p);
  mkdirSync(path.dirname(file), { recursive: true });
  const data = x.data ? gunzipSync(Buffer.from(x.data, "base64")) : Buffer.alloc(0);
  if (x.whole) {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, file);
    if (x.mtimeMs) utimesSync(file, new Date(), new Date(x.mtimeMs));
    return "written";
  }
  if (x.renameFrom) {
    const from = path.join(logs, x.renameFrom);
    if (existsSync(from) && !existsSync(file)) renameSync(from, file);
  }
  if (x.reset && existsSync(file)) truncateSync(file, 0);
  const size = existsSync(file) ? statSync(file).size : 0;
  // a piece that does not start where the copy ends is left out: the next call asks again from the copy's real size
  if (size !== x.from) return `skipped: the copy has ${size} bytes, the piece starts at ${x.from}`;
  if (data.length) appendFileSync(file, data);
  return "appended";
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; why: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 512 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      const why = err ? (String(stderr || "").split("\n").map((l) => l.trim()).filter((l) => l && !/^Warning: Metrics token/.test(l)).pop() ?? err.message).slice(0, 90) : "";
      resolve({ ok: !err, stdout: String(stdout ?? ""), why });
    });
    child.stdin?.end();
  });
}

interface SyncState {
  source: string;
  ok: boolean;
  message: string | null;
  lastSyncAt: number | null;
}

/** Keeps <mirror>/<app>/<folder>/logs a copy of the machine's /data/<folder>/logs. */
class FlyMirror {
  state: SyncState;
  folder: string | null;
  private checked = false;
  private script = Buffer.from(readFileSync(REMOTE, "utf8")).toString("base64");

  constructor(private app: string, private mirror: string, runFolder: string | null, private everyMs: number) {
    this.folder = runFolder;
    this.state = { source: `copied from ${app}`, ok: true, message: "Connecting to the world's machine", lastSyncAt: null };
  }

  logsDir(): string | null {
    return this.folder == null ? null : path.join(this.mirror, this.app, this.folder || "_", "logs");
  }

  private say(ok: boolean, message: string | null) {
    if (this.state.message !== message && message) console.log(`${new Date().toLocaleTimeString()}  ${message}`);
    this.state = { ...this.state, ok, message };
  }

  /** is a machine of the app running? (`fly status` only reads) */
  private async started(): Promise<boolean> {
    const r = await run("fly", ["status", "-a", this.app, "--json"], 60_000);
    if (!r.ok) {
      this.say(false, `Cannot ask Fly about ${this.app} (${r.why || "no answer"}). Still trying.`);
      return false;
    }
    let states: string[] = [];
    try {
      const j = JSON.parse(r.stdout);
      states = (j.Machines ?? j.machines ?? []).map((m: any) => String(m.state ?? m.State ?? "?"));
    } catch {
      // not JSON: treated as not running
    }
    if (states.includes("started")) return true;
    this.say(false, `The world's machine is not running yet (${states.length ? states.join(", ") : "no machine"}). Still trying.`);
    return false;
  }

  /** one look: copy what is new. Returns true when there is more to copy right away. */
  private async once(): Promise<boolean> {
    if (!this.checked) {
      if (!(await this.started())) return false;
      this.checked = true;
    }
    const logs = this.logsDir();
    const arg = Buffer.from(JSON.stringify({ root: "/data", run: this.folder, have: logs ? haveOf(logs) : {}, budget: BUDGET })).toString("base64");
    const r = await run("fly", ["ssh", "console", "-a", this.app, "-C", `node -e "eval(Buffer.from('${this.script}','base64').toString())" ${arg}`], 180_000);
    const lines = r.stdout.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("@@LR "));
    const pieces: any[] = [];
    let done: { folder: string | null; behind: number; error?: string } | null = null;
    for (const l of lines) {
      try {
        const x = JSON.parse(l.slice(5));
        if (x.done) done = x;
        else pieces.push(x);
      } catch {
        // a line cut short by a dropped connection
      }
    }
    if (!done) {
      // no answer: the machine may have stopped; look before trying again
      this.checked = false;
      this.say(false, `Cannot reach the world's machine (${r.why || "no answer"}). Still trying.`);
      return false;
    }
    if (done.error || done.folder == null) {
      this.say(false, `The machine is up but there are no logs yet (${done.error ?? "no run folder"}). Still trying.`);
      return false;
    }
    this.folder = done.folder;
    for (const x of pieces) {
      const did = applyPiece(this.logsDir()!, x);
      if (did.startsWith("skipped")) console.warn(`${x.p}: ${did}`);
    }
    this.state.lastSyncAt = Date.now();
    if (done.behind > 0) {
      this.say(true, `Copying the log: ${(done.behind / 1e6).toFixed(0)} MB to go`);
      return true;
    }
    this.say(true, null);
    return false;
  }

  async loop() {
    for (;;) {
      let again = false;
      try {
        again = await this.once();
      } catch (e) {
        this.say(false, `Copying failed (${(e as Error).message.slice(0, 200)}). Still trying.`);
      }
      if (!again) await new Promise((r) => setTimeout(r, this.everyMs));
    }
  }
}

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : null;
}

function expand(p: string): string {
  return path.resolve(p.replace(/^~(?=\/|$)/, homedir()));
}

/**
 * The folder that holds the run dirs: the folder given, or its logs/ or data/logs/ (a run folder as it sits on the
 * volume or under a local test world). Several starts of one run are several dirs there; the reader shows them as
 * one run, in order.
 */
export function resolveLogs(dir: string): string {
  const hasRuns = (d: string) => {
    try {
      return readdirSync(d, { withFileTypes: true }).some((e) => e.isDirectory() && /-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(e.name));
    } catch {
      return false;
    }
  };
  for (const c of [dir, path.join(dir, "logs"), path.join(dir, "data", "logs")]) if (hasRuns(c)) return c;
  for (const c of [path.join(dir, "data", "logs"), path.join(dir, "logs")]) if (existsSync(c)) return c;
  return dir;
}

function main() {
  const port = Number(arg("port") ?? 8790);
  const dirArg = arg("dir");
  const app = arg("app") ?? "artificial-selection-pilot";
  let mirror: FlyMirror | null = null;
  let source: () => { logs: string | null; sync: SyncState };
  if (dirArg) {
    if (!existsSync(expand(dirArg))) {
      console.error(`no such folder: ${expand(dirArg)}`);
      process.exit(1);
    }
    const dir = resolveLogs(expand(dirArg));
    const state: SyncState = { source: `folder ${dir.split(path.sep).slice(-3).join("/")}`, ok: true, message: null, lastSyncAt: null };
    source = () => ({ logs: dir, sync: state });
  } else {
    mirror = new FlyMirror(app, expand(arg("mirror") ?? "~/ohol-pilot-data/mirror"), arg("run"), Math.max(5, Number(arg("every") ?? 20)) * 1000);
    void mirror.loop();
    source = () => ({ logs: mirror!.logsDir(), sync: mirror!.state });
  }

  let log: TurnLog | null = null;
  const turnLog = (): TurnLog | null => {
    const logs = source().logs;
    if (!logs || !existsSync(logs)) return null;
    if (!log || log.logDir !== logs) log = new TurnLog(logs, fileLives(logs), { chunkBytes: 8 * 1024 * 1024, minRefreshMs: 1000 });
    return log;
  };

  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL((req.url ?? "/").replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "") || "/", "http://x");
    } catch {
      res.statusCode = 400;
      return void res.end("bad request");
    }
    if (req.method !== "GET") {
      res.statusCode = 405;
      return void res.end("read-only");
    }
    if (handleTurnsApi(url, res, turnLog, () => ({ sync: source().sync }))) return;
    if (url.pathname === "/" || url.pathname === "/logs" || url.pathname === "/logs.html") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("cache-control", "no-cache");
      return void res.end(readFileSync(PAGE));
    }
    res.statusCode = 404;
    res.end("not found");
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Turn log reader: http://localhost:${port}/`);
    console.log(dirArg ? `Reading ${resolveLogs(expand(dirArg))}` : `Copying the logs of ${app} every ${Math.max(5, Number(arg("every") ?? 20))} s (read-only)`);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
