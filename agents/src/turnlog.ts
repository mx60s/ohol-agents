// Turn records for reading: an index over a run's llm.jsonl (what each agent was sent and what it answered) joined
// with events.jsonl (what its action did), and the read-only endpoints that serve it (/api/turns*).
//
// One reader for three users: the log reader page (viewer/public/logs.html, served at /logs), the laptop tool that
// mirrors a world's logs and serves the same page (tools/logreader.ts), and anything that wants recent turns as JSON
// (the hourly watchdog: /api/turns?recent=1&limit=200).
//
// Nothing is rebuilt: a turn's page is the recorded user message and the recorded system prompt (prompts/<sha>.txt),
// verbatim, whatever layout the run used. The index keeps a few hundred bytes per turn (where its line is, a summary,
// its marks); a turn in full is read from disk when asked for. Files are only ever read.
//
// Format of the files: docs/data-format.md. Endpoints: docs/logreader.md.

import { closeSync, openSync, promises as fsp, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import type http from "node:http";
import path from "node:path";
import { rotatedFiles } from "./events.ts";
import { FLOWER_COLORS } from "./flowers.ts";
import { stepFailed } from "./agent/steps.ts";

/** what the reader needs to know about a life (from the life records: LifeStore, or research/lives.* on disk) */
export interface TurnLife {
  lifeId: string;
  runId: string;
  agentId: string;
  lifeIndex: number | null;
  playerId: number;
  name: string | null;
  female: boolean | null;
  generation: number | null;
  /** "red rose" */
  flower: string | null;
  /** the flower's colour "#rrggbb" */
  flowerHex: string | null;
  motherLifeId: string | null;
  lineageId: string | null;
  bornAt: number | null;
  diedAt: number | null;
  lostAt: number | null;
  ageAtDeath: number | null;
  deathReason: string | null;
}

export type TurnKind = "decision" | "think" | "error" | "held" | "note" | "nudge-skipped" | "other";

/** kinds that are a turn of the character; the rest are background lines (the year note-taker, a skipped nudge) */
const TURN_KINDS: ReadonlySet<TurnKind> = new Set(["decision", "think", "error", "held"]);

/**
 * Marks on a turn. invalid: the reply could not be read or named no valid action; failed: an action did not do what it
 * was meant to; refused: a think was not allowed; think: the agent chose to think, or this is the thinking turn itself;
 * nudge / repeat-nudge: the page ended with the nudge line; repeat: the same action as the turn before; cut: the reply
 * ran out of tokens; trimmed: the page was shortened to fit the model; error: the call failed; held: no call was made;
 * said: the agent spoke; died: the life ended after this turn.
 */
export type TurnMark = "invalid" | "failed" | "refused" | "think" | "nudge" | "repeat-nudge" | "repeat" | "cut" | "trimmed" | "error" | "held" | "said" | "died";

export interface TurnSummary {
  /** position in the run's log (the cursor for ?after=) */
  seq: number;
  /** wall clock, ms */
  t: number;
  /** the life: "<agentId>.<lifeIndex>", e.g. "a03.1" */
  agent: string;
  agentId: string;
  playerId: number | null;
  kind: TurnKind;
  /** the turn clock's round, when the run has one */
  round: number | null;
  /** this life's turn number in the log (1 = its first recorded turn); null for background lines */
  n: number | null;
  /** game age as the page says it */
  age: number | null;
  /** the action chosen, in short: `use (-276, 462)` */
  action: string | null;
  thought: string | null;
  say: string | null;
  /** what the action did, from the events that followed */
  result: string | null;
  marks: TurnMark[];
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  latencyMs: number | null;
}

export interface TurnEvent {
  seq: number | null;
  t: number;
  kind: string;
  text: string;
  data?: Record<string, unknown>;
}

export interface TurnFull extends TurnSummary {
  run: string;
  /** the system prompt as sent (null when its file is not there) */
  system: { sha: string | null; text: string | null } | null;
  /** the other messages as sent, verbatim */
  messages: { role: string; content: string }[];
  /** the raw answer */
  reply: string | null;
  /** the model's thinking, when it returned any */
  reasoning: string | null;
  /** what a call that failed or was held says */
  error: string | null;
  /** everything else on the record that is small: model, request parameters, the thinking turn's outcome, ... */
  meta: Record<string, unknown>;
  /** the events of this life between this line and its next one, thoughts left out (they repeat the reply) */
  events: TurnEvent[];
}

export interface TurnAgentRow extends Partial<Omit<TurnLife, "playerId" | "agentId" | "lifeIndex" | "name">> {
  /** "<agentId>.<lifeIndex>" */
  agent: string;
  agentId: string;
  lifeIndex: number | null;
  playerId: number | null;
  name: string | null;
  family: string | null;
  motherName: string | null;
  alive: boolean;
  /** current age (alive: from its latest page; dead: the age it died at) */
  age: number | null;
  turns: number;
  firstT: number | null;
  lastT: number | null;
  lastSeq: number | null;
}

export interface TurnAgentsResponse {
  run: string | null;
  runs: string[];
  now: number;
  /** wall time of the newest line read */
  lastT: number | null;
  /** the newest seq (pass as ?after= to get what comes next) */
  lastSeq: number | null;
  agents: TurnAgentRow[];
}

export interface TurnListResponse {
  run: string | null;
  now: number;
  turns: (TurnSummary | TurnFull)[];
  /** more turns match than were returned: ask again with after = the last seq returned */
  more: boolean;
  lastSeq: number | null;
}

interface FileRef {
  /** changes when the live file is rotated: the line stays where it was */
  path: string;
}

interface Entry extends TurnSummary {
  file: FileRef;
  off: number;
  len: number;
  /** canonical action, to tell a repeat */
  sig: string | null;
  evs: { file: FileRef; off: number; len: number }[];
  lifeIndex: number | null;
}

interface Stream {
  /** every file read so far (rotated generations and the live file): how far */
  files: Map<string, { ref: FileRef; off: number }>;
}

interface RunIndex {
  runId: string;
  turns: Entry[];
  /** life -> seqs */
  byLife: Map<string, number[]>;
  /** agent slot -> seqs (an event is joined to the slot's latest line before it) */
  bySlot: Map<string, number[]>;
  /** life -> count of its turns (not background lines) */
  counts: Map<string, number>;
  /** life -> its last turn's seq (for the repeat mark) */
  lastTurn: Map<string, number>;
  streams: Map<string, Stream>;
  lastT: number | null;
}

const RUN_DIR_RE = /^(.*)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/;
const SUMMARY_MAX = 300;
const CHUNK = 2 * 1024 * 1024;

export const TURNS_DEFAULT_LIMIT = 200;
export const TURNS_MAX_LIMIT = 2000;
/** with full=1 each turn carries its page (about 20 KB) */
export const TURNS_FULL_MAX_LIMIT = 50;

function clip(s: string, max = SUMMARY_MAX): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function num(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

function str(x: unknown): string | null {
  return typeof x === "string" && x.trim() ? x : null;
}

/** "a03" + 1 -> "a03.1" */
export function lifeKey(agentId: string, lifeIndex: number | null): string {
  return `${agentId}.${lifeIndex ?? 0}`;
}

/** a life record (LifeRecord, or a line of research/lives.*) -> what the reader needs */
export function toTurnLife(r: Record<string, any>): TurnLife | null {
  if (!r || typeof r.lifeId !== "string" || typeof r.agentId !== "string") return null;
  const color = typeof r.flower?.color === "string" ? FLOWER_COLORS.find((c) => c.id === r.flower.color) : undefined;
  return {
    lifeId: r.lifeId, runId: String(r.runId ?? ""), agentId: r.agentId, lifeIndex: num(r.lifeIndex), playerId: Number(r.playerId),
    name: str(r.name), female: typeof r.female === "boolean" ? r.female : null, generation: num(r.generation),
    flower: str(r.flower?.label), flowerHex: color?.hex ?? null,
    motherLifeId: str(r.motherLifeId), lineageId: str(r.lineageId),
    bornAt: num(r.bornAt), diedAt: num(r.diedAt), lostAt: num(r.lostAt), ageAtDeath: num(r.ageAtDeath), deathReason: str(r.deathReason),
  };
}

/**
 * Life records from the files the agents service keeps (research/lives.snapshot.json, then lives.journal.jsonl: the
 * last line per life wins). For the laptop tool; the service itself passes its LifeStore. Re-read when a file changes.
 */
export function fileLives(logDir: string): (runId: string) => TurnLife[] {
  let stamp = "";
  let all: TurnLife[] = [];
  return (runId) => {
    const snap = path.join(logDir, "research", "lives.snapshot.json");
    const journal = path.join(logDir, "research", "lives.journal.jsonl");
    const st = [snap, journal].map((f) => {
      try {
        const s = statSync(f);
        return `${s.size}:${s.mtimeMs}`;
      } catch {
        return "-";
      }
    }).join("|");
    if (st !== stamp) {
      const byId = new Map<string, TurnLife>();
      const add = (r: unknown) => {
        const l = toTurnLife(r as Record<string, any>);
        if (l) byId.set(l.lifeId, l);
      };
      try {
        const recs = JSON.parse(readFileSync(snap, "utf8"));
        if (Array.isArray(recs)) recs.forEach(add);
      } catch {
        // no snapshot yet (a young run has only the journal), or it is being rewritten
      }
      try {
        for (const line of readFileSync(journal, "utf8").split("\n")) {
          if (!line) continue;
          try {
            add(JSON.parse(line));
          } catch {
            // a torn last line
          }
        }
      } catch {
        // no journal
      }
      all = [...byId.values()];
      stamp = st;
    }
    return all.filter((l) => l.runId === runId);
  };
}

/** the reply as an object, if it is one (code fences tolerated, as the harness tolerates them) */
function parseReplyObject(reply: unknown): Record<string, any> | null {
  if (typeof reply !== "string") return null;
  try {
    const j = JSON.parse(reply.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ""));
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

/** {"type":"use","x":-276,"y":462} -> `use (-276, 462)` */
export function describeTurnAction(a: Record<string, any>): string {
  const parts: string[] = [String(a.type ?? "?")];
  for (const [k, v] of Object.entries(a)) {
    if (k === "type" || k === "x" || k === "y" || v == null) continue;
    if (typeof v === "string") parts.push(k === "person" ? v : `"${clip(v, 80)}"`);
    else if (typeof v === "number" || typeof v === "boolean") parts.push(k === "person" ? `#${v}` : `${k} ${v}`);
  }
  if (typeof a.x === "number" && typeof a.y === "number") parts.push(`(${a.x}, ${a.y})`);
  return parts.join(" ");
}

/** the actions a reply names: {"action":{...}}, {"actions":[...]}, or the bare option {"type":...} */
function actionsOf(reply: Record<string, any>): Record<string, any>[] {
  const list = Array.isArray(reply.actions) ? reply.actions : reply.action != null ? [reply.action] : typeof reply.type === "string" ? [Object.fromEntries(Object.entries(reply).filter(([k]) => k !== "thought"))] : [];
  return list.filter((a: unknown) => a && typeof a === "object" && typeof (a as any).type === "string");
}

/** the age the page states: "Age 18." (the compact page), "Age 11.0 of at most 60", or the YOU line's "(girl, 9)" */
export function pageAge(obs: string): number | null {
  const m = /^Age (\d+(?:\.\d+)?)/m.exec(obs) ?? /== YOU ==\n[^\n]*\((?:woman|man|girl|boy|baby)[^,)]*,\s*(\d+(?:\.\d+)?)/.exec(obs);
  if (m) return Number(m[1]);
  return /== YOU ==\n[^\n]*newborn/.test(obs) ? 0 : null;
}

/** the name the page gives the character: "You: YUKARI YOSHITAKE (woman, 18)" or "#17 LIRA LAGRO (girl, 9)" */
export function pageName(obs: string): string | null {
  const m = /== YOU ==\n(?:You: |#\d+\s+)([^(\n]*?)\s*\(/.exec(obs);
  const name = m?.[1].trim();
  return name && !/^(?:a|an|the)\s/i.test(name) ? name : null;
}

export class TurnLog {
  private runsIdx = new Map<string, RunIndex>();
  private refreshing = new Map<string, Promise<void>>();
  private refreshedAt = new Map<string, number>();
  private names = new Map<string, string>();

  /**
   * logDir: the folder that holds the run dirs (LOG_DIR). livesOf: the life records of a run.
   * minRefreshMs: how often at most the files are looked at again (a request waits for the look).
   */
  constructor(readonly logDir: string, private livesOf: (runId: string) => TurnLife[], private opts: { minRefreshMs?: number; chunkBytes?: number } = {}) {}

  /** the runs with a dir under logDir, oldest first (by their latest start) */
  runs(): string[] {
    const latest = new Map<string, string>();
    for (const d of this.dirNames()) {
      const m = RUN_DIR_RE.exec(d)!;
      if (!latest.has(m[1]) || latest.get(m[1])! < m[2]) latest.set(m[1], m[2]);
    }
    return [...latest.entries()].sort((a, b) => (a[1] < b[1] ? -1 : 1)).map((e) => e[0]);
  }

  private dirNames(): string[] {
    try {
      return readdirSync(this.logDir, { withFileTypes: true }).filter((d) => d.isDirectory() && RUN_DIR_RE.test(d.name)).map((d) => d.name).sort();
    } catch {
      return [];
    }
  }

  /** the run asked for, or the newest; null when there is none (or no such run) */
  private pickRun(run?: string | null): string | null {
    const runs = this.runs();
    if (run) return runs.includes(run) ? run : null;
    return runs[runs.length - 1] ?? null;
  }

  /** Read what the run's files have gained. One look at a time per run; a second caller waits for the same one. */
  async refresh(run?: string | null, force = false): Promise<string | null> {
    const runId = this.pickRun(run);
    if (!runId) return null;
    const running = this.refreshing.get(runId);
    if (running) {
      await running;
      return runId;
    }
    if (!force && Date.now() - (this.refreshedAt.get(runId) ?? 0) < (this.opts.minRefreshMs ?? 2000)) return runId;
    const p = this.refreshRun(runId).finally(() => {
      this.refreshing.delete(runId);
      this.refreshedAt.set(runId, Date.now());
    });
    this.refreshing.set(runId, p);
    await p;
    return runId;
  }

  private async refreshRun(runId: string) {
    let idx = this.runsIdx.get(runId);
    if (!idx) {
      idx = { runId, turns: [], byLife: new Map(), bySlot: new Map(), counts: new Map(), lastTurn: new Map(), streams: new Map(), lastT: null };
      this.runsIdx.set(runId, idx);
    }
    const ix = idx;
    for (const d of this.dirNames()) {
      if (RUN_DIR_RE.exec(d)![1] !== runId) continue;
      const dir = path.join(this.logDir, d);
      // an action's events are written after its decision line: take the events' sizes first, so every event read
      // below has its line in the index already
      const evLimits = this.sizes(dir, "events.jsonl");
      await this.readStream(ix, dir, "llm.jsonl", null, (obj, file, off, len) => this.addLine(ix, obj, file, off, len));
      await this.readStream(ix, dir, "events.jsonl", evLimits, (obj, file, off, len) => this.addEvent(ix, obj, file, off, len));
    }
  }

  private sizes(dir: string, name: string): Map<string, number> {
    const out = new Map<string, number>();
    for (const f of [...rotatedFiles(dir, name), name]) {
      try {
        out.set(f, statSync(path.join(dir, f)).size);
      } catch {
        // not there
      }
    }
    return out;
  }

  /**
   * Read the new whole lines of one log (its rotated generations, then the live file). A rotated file that is new
   * while the live file had been read is that live file under its new name: reading goes on where it stopped.
   */
  private async readStream(ix: RunIndex, dir: string, name: string, limits: Map<string, number> | null, on: (obj: Record<string, any>, file: FileRef, off: number, len: number) => void) {
    const key = path.join(dir, name);
    let s = ix.streams.get(key);
    if (!s) ix.streams.set(key, (s = { files: new Map() }));
    const sizes = limits ?? this.sizes(dir, name);
    const rotated = rotatedFiles(dir, name).filter((f) => sizes.has(f));
    const live = s.files.get(name);
    let adopt = live && live.off > 0 && (!sizes.has(name) || sizes.get(name)! < live.off);
    for (const f of rotated) {
      if (!s.files.has(f)) {
        if (adopt && sizes.get(f)! >= live!.off) {
          live!.ref.path = path.join(dir, f);
          s.files.set(f, live!);
          s.files.delete(name);
        } else s.files.set(f, { ref: { path: path.join(dir, f) }, off: 0 });
        adopt = false;
      }
      const st = s.files.get(f)!;
      st.off = await this.readLines(st.ref, st.off, sizes.get(f)!, on);
    }
    if (!sizes.has(name)) return;
    let st = s.files.get(name);
    // smaller than what was read: a new live file whose predecessor was not seen under a rotated name
    if (!st || sizes.get(name)! < st.off) s.files.set(name, (st = { ref: { path: path.join(dir, name) }, off: 0 }));
    st.off = await this.readLines(st.ref, st.off, sizes.get(name)!, on);
  }

  /** whole lines of ref from `from` up to `limit`; returns where the next read starts (after the last whole line) */
  private async readLines(ref: FileRef, from: number, limit: number, on: (obj: Record<string, any>, file: FileRef, off: number, len: number) => void): Promise<number> {
    if (limit <= from) return from;
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(ref.path, "r");
    } catch {
      return from;
    }
    try {
      let pos = from;
      let size = this.opts.chunkBytes ?? CHUNK;
      while (pos < limit) {
        const want = Math.min(size, limit - pos);
        const buf = Buffer.allocUnsafe(want);
        const { bytesRead } = await fh.read(buf, 0, want, pos);
        if (!bytesRead) break;
        const b = buf.subarray(0, bytesRead);
        let start = 0;
        for (let nl = b.indexOf(10, start); nl >= 0; nl = b.indexOf(10, start)) {
          if (nl > start) {
            let obj: unknown = null;
            try {
              obj = JSON.parse(b.toString("utf8", start, nl));
            } catch {
              // a torn or foreign line: skipped
            }
            if (obj && typeof obj === "object") on(obj as Record<string, any>, ref, pos + start, nl - start);
          }
          start = nl + 1;
        }
        if (start === 0) {
          // no line end in this chunk: a line longer than the chunk (read more), or an unfinished last line (wait)
          if (bytesRead < want || pos + want >= limit) break;
          size *= 2;
          continue;
        }
        pos += start;
        size = this.opts.chunkBytes ?? CHUNK;
        // the agents service shares this thread with the world: let it run between chunks
        await new Promise<void>((r) => setImmediate(r));
      }
      return pos;
    } finally {
      await fh.close();
    }
  }

  private addLine(ix: RunIndex, d: Record<string, any>, file: FileRef, off: number, len: number) {
    if (typeof d.agentId !== "string" || typeof d.t !== "number") return;
    const lifeIndex = num(d.lifeIndex);
    const agent = lifeKey(d.agentId, lifeIndex);
    const kind: TurnKind =
      d.kind === "think" ? "think"
      : d.kind === "yearline" || d.kind === "summary" ? "note"
      : d.kind === "nudge" ? "nudge-skipped"
      : d.kind != null ? "other"
      : typeof d.held === "string" ? "held"
      : typeof d.reply !== "string" ? "error"
      : "decision";
    const marks = new Set<TurnMark>();
    let action: string | null = null;
    let thought: string | null = null;
    let say: string | null = null;
    let result: string | null = null;
    let sig: string | null = null;
    const obs = typeof d.observation === "string" ? d.observation : "";
    if (kind === "decision") {
      const reply = parseReplyObject(d.reply);
      if (!reply) {
        marks.add("invalid");
        action = "(unreadable reply)";
      } else {
        thought = str(reply.thought);
        say = str(reply.say);
        const acts = actionsOf(reply);
        if (acts.length) {
          action = acts.map(describeTurnAction).join("; ");
          sig = JSON.stringify(acts);
          if (acts.some((a) => a.type === "think")) marks.add("think");
          if (!say) say = str(acts.find((a) => a.type === "say")?.text);
        } else if (say) sig = JSON.stringify({ say });
      }
      if (d.finishReason === "length" || d.finishReason === "max_tokens") marks.add("cut");
    } else if (kind === "think") {
      marks.add("think");
      action = `thinking turn (${d.outcome ?? "?"})`;
      thought = str(d.set?.thought) ?? str(d.excerpt);
      if (typeof d.set?.goal === "string") result = `goal set: "${d.set.goal}"`;
      if (typeof d.error === "string") marks.add("error");
    } else if (kind === "error") {
      marks.add("error");
      action = "(the call failed)";
      result = str(d.error);
    } else if (kind === "held") {
      marks.add("held");
      action = "(turn held)";
      result = d.held;
    } else if (kind === "note") {
      action = d.kind === "summary" ? "memory summary" : "year note";
      result = Array.isArray(d.memory) ? d.memory.join(" ") : str(d.reply);
    } else if (kind === "nudge-skipped") {
      action = "nudge given up on";
    } else action = String(d.kind);
    if (d.nudge === true) marks.add("nudge");
    if (d.repeatNudge === true) marks.add("repeat-nudge");
    if (d.contextTrimmed) marks.add("trimmed");
    const isTurn = TURN_KINDS.has(kind);
    let n: number | null = null;
    if (isTurn) {
      n = (ix.counts.get(agent) ?? 0) + 1;
      ix.counts.set(agent, n);
      const prev = ix.lastTurn.get(agent);
      if (kind === "decision" && sig && prev != null && ix.turns[prev].kind === "decision" && ix.turns[prev].sig === sig) marks.add("repeat");
      // a thinking turn's line stands between the think and the next decision: it does not break a run
      if (kind !== "think") ix.lastTurn.set(agent, ix.turns.length);
    }
    const name = obs ? pageName(obs) : null;
    if (name) this.names.set(`${ix.runId}|${agent}`, name);
    const e: Entry = {
      seq: ix.turns.length, t: d.t, agent, agentId: d.agentId, playerId: num(d.playerId), lifeIndex, kind,
      round: num(d.round), n, age: obs ? pageAge(obs) : null,
      action: action ? clip(action) : null, thought: thought ? clip(thought) : null, say: say ? clip(say) : null, result: result ? clip(result) : null,
      marks: [...marks],
      promptTokens: num(d.promptTokens), completionTokens: num(d.completionTokens), reasoningTokens: num(d.reasoningTokens), latencyMs: num(d.latencyMs),
      file, off, len, sig, evs: [],
    };
    ix.turns.push(e);
    push(ix.byLife, agent, e.seq);
    push(ix.bySlot, d.agentId, e.seq);
    if (ix.lastT == null || d.t > ix.lastT) ix.lastT = d.t;
  }

  private addEvent(ix: RunIndex, ev: Record<string, any>, file: FileRef, off: number, len: number) {
    if (typeof ev.agentId !== "string" || typeof ev.t !== "number" || ev.kind === "thought" || ev.kind === "focus") return;
    const seqs = ix.bySlot.get(ev.agentId);
    if (!seqs) return;
    // the slot's latest line at or before the event
    let lo = 0, hi = seqs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ix.turns[seqs[mid]].t <= ev.t) lo = mid + 1;
      else hi = mid;
    }
    if (!lo) return;
    let e = ix.turns[seqs[lo - 1]];
    // a background line (a year note) is not what acted: the turn before it is
    for (let i = lo - 1; i >= 0 && !TURN_KINDS.has(e.kind); i--) e = ix.turns[seqs[i]];
    if (!TURN_KINDS.has(e.kind)) return;
    // another body: the event belongs to a life with no line yet (a birth) or to the one before
    if (ev.playerId != null && e.playerId != null && ev.playerId !== e.playerId) return;
    e.evs.push({ file, off, len });
    const text = typeof ev.text === "string" ? ev.text : "";
    const marks = new Set(e.marks);
    const addResult = (r: string) => {
      e.result = clip(e.result ? `${e.result} | ${r}` : r);
    };
    if (ev.kind === "action") {
      const i = text.indexOf(" -> ");
      const r = i >= 0 ? text.slice(i + 4) : text;
      const type = ev.data?.action?.type;
      addResult(ev.data?.reflex ? text : r);
      if (type === "think" && !ev.data?.think) marks.add("refused");
      else if (!ev.data?.think && type !== "search" && stepFailed(r)) marks.add("failed");
    } else if (ev.kind === "system" && (ev.data?.invalidAction || ev.data?.parseError)) {
      marks.add("invalid");
      addResult(text);
    } else if (ev.kind === "say") {
      marks.add("said");
      if (!e.say) e.say = clip(text);
    } else if (ev.kind === "death") {
      marks.add("died");
      addResult(text);
    }
    e.marks = [...marks];
  }

  private summary(e: Entry): TurnSummary {
    const { file: _f, off: _o, len: _l, sig: _s, evs: _e, lifeIndex: _i, ...rest } = e;
    return rest;
  }

  /** The lives of a run with their turn counts: every life with a record, and every life with a line in the log. */
  agents(run?: string | null): TurnAgentsResponse {
    const runId = this.pickRun(run);
    const ix = runId ? this.runsIdx.get(runId) : undefined;
    const now = Date.now();
    if (!runId) return { run: null, runs: this.runs(), now, lastT: null, lastSeq: null, agents: [] };
    const lives = this.livesOf(runId);
    const byId = new Map(lives.map((l) => [l.lifeId, l]));
    const rows = new Map<string, TurnAgentRow>();
    const row = (agentId: string, lifeIndex: number | null): TurnAgentRow => {
      const agent = lifeKey(agentId, lifeIndex);
      let r = rows.get(agent);
      if (!r) rows.set(agent, (r = { agent, agentId, lifeIndex, playerId: null, name: null, family: null, motherName: null, alive: false, age: null, turns: 0, firstT: null, lastT: null, lastSeq: null }));
      return r;
    };
    for (const l of lives) {
      const r = row(l.agentId, l.lifeIndex);
      Object.assign(r, l, { alive: l.diedAt == null && l.lostAt == null, age: l.ageAtDeath, motherName: l.motherLifeId ? byId.get(l.motherLifeId)?.name ?? null : null });
    }
    for (const [agent, seqs] of ix?.byLife ?? []) {
      const first = ix!.turns[seqs[0]], last = ix!.turns[seqs[seqs.length - 1]];
      const r = row(first.agentId, first.lifeIndex);
      r.playerId ??= first.playerId;
      r.turns = ix!.counts.get(agent) ?? 0;
      r.firstT = first.t;
      r.lastT = last.t;
      r.lastSeq = last.seq;
      r.name ??= this.names.get(`${runId}|${agent}`) ?? null;
      if (r.lifeId == null) r.alive = !last.marks.includes("died");
      if (r.age == null) for (let i = seqs.length - 1; i >= 0 && r.age == null; i--) r.age = ix!.turns[seqs[i]].age;
    }
    for (const r of rows.values()) {
      const parts = (r.name ?? "").split(/\s+/).filter(Boolean);
      // "KAELA LAGRO" and "LIRA LAGRO II": the family is the first word after the first name that is not a numeral
      r.family = parts.slice(1).find((p) => !/^[IVX]+$/.test(p)) ?? null;
    }
    return { run: runId, runs: this.runs(), now, lastT: ix?.lastT ?? null, lastSeq: ix && ix.turns.length ? ix.turns.length - 1 : null, agents: [...rows.values()].sort((a, b) => (a.agent < b.agent ? -1 : 1)) };
  }

  /**
   * Turns in log order: of one life (agent) or of all, after a cursor (after: seq) and/or from a wall time on (since:
   * ms). limit of them from the start of the match, or with recent the last limit. Background lines (year notes,
   * skipped nudges) only with background.
   */
  list(q: { run?: string | null; agent?: string | null; after?: number | null; since?: number | null; limit?: number; recent?: boolean; background?: boolean }): { run: string | null; entries: TurnSummary[]; more: boolean; lastSeq: number | null } {
    const runId = this.pickRun(q.run);
    const ix = runId ? this.runsIdx.get(runId) : undefined;
    if (!ix) return { run: runId, entries: [], more: false, lastSeq: null };
    const limit = Math.max(1, Math.min(q.limit ?? TURNS_DEFAULT_LIMIT, TURNS_MAX_LIMIT));
    const seqs = q.agent ? ix.byLife.get(q.agent) ?? [] : null;
    const count = seqs ? seqs.length : ix.turns.length;
    const at = (i: number) => (seqs ? ix.turns[seqs[i]] : ix.turns[i]);
    // both keys rise with the position: find the start by bisection
    let lo = 0, hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const e = at(mid);
      if ((q.after != null && e.seq <= q.after) || (q.since != null && e.t < q.since)) lo = mid + 1;
      else hi = mid;
    }
    const keep = (e: Entry) => q.background || TURN_KINDS.has(e.kind);
    const out: Entry[] = [];
    let more = false;
    if (q.recent) {
      for (let i = count - 1; i >= lo; i--) {
        const e = at(i);
        if (!keep(e)) continue;
        if (out.length >= limit) {
          more = true;
          break;
        }
        out.push(e);
      }
      out.reverse();
    } else {
      for (let i = lo; i < count; i++) {
        const e = at(i);
        if (!keep(e)) continue;
        if (out.length >= limit) {
          more = true;
          break;
        }
        out.push(e);
      }
    }
    return { run: runId, entries: out.map((e) => this.summary(e)), more, lastSeq: ix.turns.length ? ix.turns.length - 1 : null };
  }

  private readAt(file: FileRef, off: number, len: number): Record<string, any> | null {
    let fd: number | null = null;
    try {
      fd = openSync(file.path, "r");
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, off);
      return JSON.parse(buf.toString("utf8", 0, n));
    } catch {
      return null;
    } finally {
      if (fd != null) closeSync(fd);
    }
  }

  /** One turn with everything that was sent and came back. null: no such turn (or its file is gone). */
  one(seq: number, run?: string | null): TurnFull | null {
    const runId = this.pickRun(run);
    const ix = runId ? this.runsIdx.get(runId) : undefined;
    const e = ix?.turns[seq];
    if (!ix || !e) return null;
    const d = this.readAt(e.file, e.off, e.len);
    if (!d) return null;
    const dir = path.dirname(e.file.path);
    const sha = typeof d.systemSha === "string" && /^[0-9a-f]{64}$/.test(d.systemSha) ? d.systemSha : null;
    let system: TurnFull["system"] = null;
    if (sha) {
      let text: string | null = null;
      try {
        text = readFileSync(path.join(dir, "prompts", `${sha}.txt`), "utf8");
      } catch {
        // the prompt file is not there (not copied yet)
      }
      system = { sha, text };
    }
    const messages: TurnFull["messages"] = [];
    if (Array.isArray(d.messages)) {
      for (const m of d.messages) {
        if (!m || m.role === "system") continue;
        const content = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("") : "";
        messages.push({ role: String(m.role), content });
      }
    } else {
      // a line without the replay fields (a failed call, a run before 2026-11-18): the page body, or the note-taker's input
      const body = typeof d.observation === "string" ? d.observation : typeof d.input === "string" ? d.input : null;
      if (body != null) messages.push({ role: "user", content: body });
    }
    const big = new Set(["observation", "reply", "content", "messages", "reasoning", "input", "partialThought", "systemSha", "error", "t", "agentId", "playerId", "lifeIndex", "round"]);
    const meta: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d)) if (!big.has(k)) meta[k] = v;
    const events: TurnEvent[] = [];
    for (const r of e.evs) {
      const ev = this.readAt(r.file, r.off, r.len);
      if (ev) events.push({ seq: num(ev.seq), t: Number(ev.t), kind: String(ev.kind), text: String(ev.text ?? ""), ...(ev.data && typeof ev.data === "object" ? { data: ev.data } : {}) });
    }
    return {
      ...this.summary(e), run: ix.runId, system, messages,
      reply: typeof d.content === "string" ? d.content : typeof d.reply === "string" ? d.reply : null,
      reasoning: str(d.reasoning) ?? str(d.partialThought),
      error: typeof d.error === "string" ? d.error : typeof d.held === "string" ? d.held : null,
      meta, events,
    };
  }
}

function push<K>(m: Map<K, number[]>, k: K, v: number) {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}

class BadRequest extends Error {}

function intParam(url: URL, name: string): number | null {
  const raw = url.searchParams.get(name);
  if (raw == null || raw === "") return null;
  if (!/^\d{1,16}$/.test(raw)) throw new BadRequest(`${name} must be a non-negative integer`);
  return Number(raw);
}

function flag(url: URL, name: string): boolean {
  const v = url.searchParams.get(name);
  return v != null && v !== "0" && v !== "false";
}

/**
 * GET /api/turns/agents, /api/turns and /api/turns/<seq> (docs/logreader.md). Returns false for any other path.
 * Read-only; errors never echo request input. `extra` is added to the agents response (the laptop tool's sync state).
 */
export function handleTurnsApi(url: URL, res: http.ServerResponse, log: () => TurnLog | null, extra?: () => Record<string, unknown>): boolean {
  const p = url.pathname;
  if (!(p === "/api/turns" || p.startsWith("/api/turns/"))) return false;
  const send = (status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };
  const run = url.searchParams.get("run");
  (async () => {
    if (run != null && !/^[A-Za-z0-9_.-]{1,120}$/.test(run)) return send(404, { error: "unknown run" });
    const tl = log();
    if (!tl) return send(200, p === "/api/turns/agents" ? { run: null, runs: [], now: Date.now(), lastT: null, lastSeq: null, agents: [], ...extra?.() } : { run: null, now: Date.now(), turns: [], more: false, lastSeq: null });
    if (run != null && !tl.runs().includes(run)) return send(404, { error: "unknown run" });
    await tl.refresh(run);
    if (p === "/api/turns/agents") return send(200, { ...tl.agents(run), ...extra?.() });
    if (p === "/api/turns") {
      const agent = url.searchParams.get("agent");
      if (agent != null && !/^[A-Za-z0-9_-]{1,40}\.\d{1,6}$/.test(agent)) throw new BadRequest("agent must look like a03.1");
      const full = flag(url, "full");
      const limit = Math.min(intParam(url, "limit") ?? (full ? 20 : TURNS_DEFAULT_LIMIT), full ? TURNS_FULL_MAX_LIMIT : TURNS_MAX_LIMIT);
      if (limit < 1) throw new BadRequest("limit must be at least 1");
      const r = tl.list({ run, agent, after: intParam(url, "after"), since: intParam(url, "since"), limit, recent: flag(url, "recent"), background: flag(url, "background") });
      const turns = full ? r.entries.map((e) => tl.one(e.seq, run) ?? e) : r.entries;
      return send(200, { run: r.run, now: Date.now(), turns, more: r.more, lastSeq: r.lastSeq } satisfies TurnListResponse);
    }
    const rest = p.slice("/api/turns/".length);
    if (!/^\d{1,12}$/.test(rest)) return send(404, { error: "not found" });
    const one = tl.one(Number(rest), run);
    return one ? send(200, one) : send(404, { error: "unknown turn" });
  })().catch((e) => {
    if (e instanceof BadRequest) send(400, { error: e.message });
    else {
      console.error("turns api error", e);
      send(500, { error: "internal error" });
    }
  });
  return true;
}
