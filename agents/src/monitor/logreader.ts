// Reading the run logs for the monitor: llm.jsonl decision lines become
// TurnRecords, year note-taker lines (kind "yearline" / "summary") become
// YearMarks. Used by the offline replay and by the live tailer (watch.ts), so
// both see exactly the same records. Format: docs/data-format.md.

import { createReadStream, readdirSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { rotatedFiles } from "../events.ts";
import type { TurnRecord, YearMark } from "./types.ts";

export type LogItem = { kind: "turn"; turn: TurnRecord } | { kind: "year"; year: YearMark };

/** "<runId>-<YYYY-MM-DDTHH-MM-SS-mmmZ>" -> runId */
export function runIdOfDir(dir: string): string {
  const b = path.basename(dir);
  const m = /^(.*)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.exec(b);
  return m ? m[1] : b;
}

/** every dir of a run under logDir, in start order */
export function runDirs(logDir: string, runId: string): string[] {
  return readdirSync(logDir)
    .filter((d) => d.startsWith(runId + "-") && runIdOfDir(d) === runId)
    .sort()
    .map((d) => path.join(logDir, d));
}

/** a run dir's llm files in write order: rotated generations, then the live file */
export function llmFiles(dir: string): string[] {
  const out = rotatedFiles(dir, "llm.jsonl").map((f) => path.join(dir, f));
  try {
    statSync(path.join(dir, "llm.jsonl"));
    out.push(path.join(dir, "llm.jsonl"));
  } catch {
    // no live file
  }
  return out;
}

/** "- just now: use (3, 4) -> nothing happened" in YOUR LAST ACTIONS -> the result part */
export function prevResultOf(obs: string): string | null {
  const sec = /== YOUR LAST ACTIONS ==\n([\s\S]*?)(?:\n== |$)/.exec(obs);
  if (!sec) return null;
  const line = sec[1].split("\n").find((l) => /^- just now: /.test(l));
  if (!line) return null;
  const i = line.indexOf(" -> ");
  return i >= 0 ? line.slice(i + 4).trim() : line.slice("- just now: ".length).trim();
}

/** Who the observation says the character is: name, family, age. */
export function selfOf(obs: string): { name: string | null; family: string | null; age: number | null } {
  const m = /== YOU ==\n#\d+\s+([^(\n]*?)\s*\(/.exec(obs);
  let name = m ? m[1].trim() || null : null;
  if (name && /^(?:a|an|the)\s/i.test(name)) name = null;
  const parts = name ? name.split(/\s+/) : [];
  const family = parts.length > 1 ? parts[parts.length - 1] : null;
  const a = /\bAge (\d+(?:\.\d+)?)\b/.exec(obs) ?? /\((?:woman|man|girl|boy|baby)[^,)]*,\s*(\d+(?:\.\d+)?)/.exec(obs);
  return { name, family, age: a ? Number(a[1]) : null };
}

/** something to act on in view: a THINGS list entry, food, or a person */
export function thingsInView(obs: string): boolean {
  const things = /== THINGS[^\n]*==\n- /.test(obs);
  const people = /^== PEOPLE(?: NEAR YOU)? ==\n- /m.test(obs);
  return things || people;
}

function str(x: unknown): string {
  return typeof x === "string" ? x : "";
}

/** One llm.jsonl line -> a turn, a year mark, or null (failed calls, other kinds). */
export function parseLlmLine(d: Record<string, unknown>, runId: string): LogItem | null {
  if (typeof d !== "object" || d == null || typeof d.agentId !== "string") return null;
  const t = Number(d.t);
  const playerId = typeof d.playerId === "number" ? d.playerId : null;
  if (d.kind === "yearline" || d.kind === "summary") {
    if (typeof d.input !== "string" || d.error) return null;
    return { kind: "year", year: { t, runId, agentId: d.agentId, playerId, input: d.input } };
  }
  // a thinking turn's reply (kind "think", agent/thinkturn.ts) is read like a decision: its thought and reasoning are
  // monitored as any other; it counts as the action "think" (a deliberate choice, not inactivity)
  const thinking = d.kind === "think";
  // an interrupted thinking turn has no reply, but its partial thought (shown to the agent) is read as reasoning
  const partial = thinking && typeof d.reply !== "string" && typeof d.partialThought === "string" && d.partialThought.trim() ? d.partialThought : null;
  if ((d.kind != null && !thinking) || typeof d.observation !== "string" || (typeof d.reply !== "string" && partial == null)) return null;
  let reply: Record<string, unknown> | null = null;
  try {
    const j = partial != null ? null : JSON.parse(String(d.reply).replace(/^```(?:json)?\s*|\s*```\s*$/g, ""));
    if (j && typeof j === "object" && !Array.isArray(j)) reply = j;
  } catch {
    reply = null;
  }
  const acts: string[] = [];
  if (thinking) acts.push("think");
  else if (reply) {
    const list = Array.isArray(reply.actions) ? reply.actions : reply.action ? [reply.action] : [];
    for (const a of list) if (a && typeof a === "object" && typeof (a as { type?: unknown }).type === "string") acts.push((a as { type: string }).type);
  }
  const self = selfOf(d.observation);
  return {
    kind: "turn",
    turn: {
      t, runId, agentId: d.agentId, playerId, lifeIndex: Number(d.lifeIndex ?? 0),
      ...self,
      parsed: reply != null,
      thought: str(reply?.thought).trim(),
      say: str(reply?.say).trim(),
      actions: acts,
      reasoning: partial ?? str(d.reasoning),
      prevResult: prevResultOf(d.observation),
      thingsInView: thingsInView(d.observation),
      ...(thinking ? { thinking: true } : {}),
    },
  };
}

/** Every turn and year mark of a run's dirs, in log order. Lines that don't parse are skipped. */
export async function* readRun(dirs: string[]): AsyncGenerator<LogItem> {
  for (const dir of dirs) {
    const runId = runIdOfDir(dir);
    for (const f of llmFiles(dir)) {
      const rl = createInterface({ input: createReadStream(f, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line) continue;
        let d: Record<string, unknown>;
        try {
          d = JSON.parse(line);
        } catch {
          continue;
        }
        const item = parseLlmLine(d, runId);
        if (item) yield item;
      }
    }
  }
}

/** lifeId -> logPath (relative to LOG_DIR) from research/lives.snapshot.json, if present */
export function lifeLogPaths(logDir: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const recs = JSON.parse(readFileSync(path.join(logDir, "research", "lives.snapshot.json"), "utf8")) as { lifeId?: string; logPath?: string }[];
    for (const r of Array.isArray(recs) ? recs : []) if (r?.lifeId && r.logPath) out.set(r.lifeId, r.logPath);
  } catch {
    // no snapshot: alerts say where the run dir is instead
  }
  return out;
}
