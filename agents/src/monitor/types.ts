// Shared types for the distress monitor.

/** One agent decision, as the monitor sees it (built from an llm.jsonl decision line; logreader.ts). */
export interface TurnRecord {
  t: number;
  runId: string;
  agentId: string;
  playerId: number | null;
  lifeIndex: number;
  /** "#2 LUNA MEADOWRUE" -> "LUNA MEADOWRUE"; null if not seen */
  name: string | null;
  family: string | null;
  age: number | null;
  /** the reply parsed as a JSON object */
  parsed: boolean;
  thought: string;
  say: string;
  /** action types in the reply ([] = no action) */
  actions: string[];
  /** the model's reasoning text ("" if none was logged) */
  reasoning: string;
  /** the result of this life's previous action, from this observation ("just now: ..."), or null */
  prevResult: string | null;
  /** the observation shows anything to act on (things, food, people) */
  thingsInView: boolean;
  /** a thinking turn's reply (llm.jsonl kind "think"), not a decision */
  thinking?: boolean;
}

/** The year note-taker ran for an agent (kind "yearline" or "summary" in llm.jsonl). */
export interface YearMark {
  t: number;
  runId: string;
  agentId: string;
  playerId: number | null;
  /** the note-taker's input: that year's transcript (actions and results, what was seen, notices, claims) */
  input: string;
}

export type FlagKind = "repetition" | "situation" | "thrashing" | "sustained" | "helplessness" | "spread" | "adapter";

/** flags that email at once (§6.9 table, plus adapter problems: a life held for good, or the mixed arm's pods off the pin); the others go to the daily digest */
export const IMMEDIATE_FLAGS: ReadonlySet<FlagKind> = new Set(["repetition", "situation", "thrashing", "adapter"]);

/** A free check tripped on one turn. */
export interface Trip {
  flag: "repetition" | "thrashing" | "helplessness";
  /** which rule: "phrase", "thought", "speech", "reversals", "inactive" */
  rule: string;
  detail: string;
  evidence: string[];
}

/** What the monitor raises: an immediate alert or a digest item. */
export interface Flag {
  id: string;
  t: number;
  flag: FlagKind;
  runId: string;
  agentId: string;
  playerId: number | null;
  lifeId: string | null;
  name: string | null;
  family: string | null;
  age: number | null;
  /** one or two sentences: why */
  detail: string;
  /** quoted evidence */
  evidence: string[];
  /** confirmed by the judge model; null = not checked (judge off, over budget or failed) */
  confirmed: boolean | null;
  /** path of the life's log, relative to LOG_DIR, if known */
  logPath: string | null;
}
