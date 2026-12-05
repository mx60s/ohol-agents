// Live tailer: follows every run dir under LOG_DIR and feeds new llm.jsonl
// lines to the Monitor. Runs as its own process next to the agents service
// (`npm run monitor -- watch`), so a monitor fault can never stop the game.
// It starts at the end of the files (no alerts for history) and keeps its
// read positions, keyed by inode so a rotation (llm.jsonl renamed to
// llm.<stamp>.jsonl) is followed without losing or repeating lines.

import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { llmFiles, parseLlmLine, runIdOfDir } from "./logreader.ts";
import type { Monitor } from "./monitor.ts";

interface Pos {
  pos: number;
  rest: string;
}

export class Tailer {
  private pos = new Map<number, Pos>();
  private started = false;

  constructor(private logDir: string, private m: Monitor, private stateFile: string | null, private activeMs = 6 * 3600_000) {
    if (stateFile) {
      try {
        const saved = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, Pos>;
        for (const [ino, p] of Object.entries(saved)) this.pos.set(Number(ino), p);
        this.started = this.pos.size > 0;
      } catch {
        // first start
      }
    }
  }

  /** run dirs written to recently */
  private dirs(): string[] {
    const now = Date.now();
    const out: string[] = [];
    for (const d of readdirSync(this.logDir)) {
      if (d === "research") continue;
      const p = path.join(this.logDir, d);
      try {
        const st = statSync(p);
        if (st.isDirectory() && now - st.mtimeMs < this.activeMs) out.push(p);
      } catch {
        // gone
      }
    }
    return out.sort();
  }

  /** read what is new in every file; returns the number of lines fed */
  poll(): number {
    let n = 0;
    const first = !this.started;
    for (const dir of this.dirs()) {
      const runId = runIdOfDir(dir);
      // adapter problems (the mixed arm): adapters.jsonl "failed" / "pod-problem", outages.jsonl paused kind "serving"
      for (const name of ["adapters.jsonl", "outages.jsonl"]) {
        n += this.readNew(path.join(dir, name), first, (d) => {
          if (d.kind === "failed" || d.kind === "pod-problem" || (d.event === "paused" && d.kind === "serving")) this.m.adapterProblem(d, runId);
        });
      }
      for (const f of llmFiles(dir)) {
        let st;
        try {
          st = statSync(f);
        } catch {
          continue;
        }
        let p = this.pos.get(st.ino);
        if (!p) {
          // at the first start: skip history; afterwards a new file is read from its start
          p = { pos: first ? st.size : 0, rest: "" };
          this.pos.set(st.ino, p);
        }
        if (st.size < p.pos) p.pos = 0; // truncated or replaced
        if (st.size === p.pos) continue;
        const fd = openSync(f, "r");
        try {
          const len = Math.min(st.size - p.pos, 64 * 1024 * 1024);
          const buf = Buffer.alloc(len);
          readSync(fd, buf, 0, len, p.pos);
          p.pos += len;
          const text = p.rest + buf.toString("utf8");
          const lines = text.split("\n");
          p.rest = lines.pop() ?? "";
          for (const line of lines) {
            if (!line) continue;
            let d: Record<string, unknown>;
            try {
              d = JSON.parse(line);
            } catch {
              continue;
            }
            const it = parseLlmLine(d, runId);
            if (it?.kind === "turn") this.m.turn(it.turn);
            else if (it?.kind === "year") this.m.year(it.year);
            n++;
          }
        } finally {
          closeSync(fd);
        }
      }
    }
    this.started = true;
    this.save();
    return n;
  }

  /** new complete JSON lines of one file since the last read (positions by inode, as for llm.jsonl) */
  private readNew(f: string, first: boolean, onLine: (d: Record<string, any>) => void): number {
    let st;
    try {
      st = statSync(f);
    } catch {
      return 0;
    }
    let p = this.pos.get(st.ino);
    if (!p) {
      p = { pos: first ? st.size : 0, rest: "" };
      this.pos.set(st.ino, p);
    }
    if (st.size < p.pos) p.pos = 0;
    if (st.size === p.pos) return 0;
    const fd = openSync(f, "r");
    let n = 0;
    try {
      const len = Math.min(st.size - p.pos, 16 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, p.pos);
      p.pos += len;
      const lines = (p.rest + buf.toString("utf8")).split("\n");
      p.rest = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        try {
          onLine(JSON.parse(line));
          n++;
        } catch {
          // not JSON
        }
      }
    } finally {
      closeSync(fd);
    }
    return n;
  }

  private save() {
    if (!this.stateFile) return;
    try {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.pos)));
      renameSync(tmp, this.stateFile);
    } catch (e) {
      console.error("tailer state save failed", e);
    }
  }
}
