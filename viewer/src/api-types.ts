// HTTP API contract between the agents service and the viewer.
// The viewer keeps a copy of this file at viewer/src/api-types.ts.
//
// GET  /api/state            -> StateResponse         (poll every ~2s)
// GET  /api/map              -> MapResponse           (poll every ~5s; union of everything any agent has seen)
// GET  /api/events?since=N   -> { events: RunEvent[] } (events with seq > N, max 500)
// GET  /api/stream           -> SSE, each message `data: <RunEvent JSON>`
// GET  /api/objects          -> { names: Record<number, string> }  object id -> display name (all objects)
// GET  /api/story/history?limit=N -> StoryHistoryResponse (past "story so far" versions, newest first; default 20, max 200)
//
// Coordinates are absolute OHOL world coords. y grows northward (up).

export interface RunInfo {
  id: string;
  startedAt: number; // ms epoch
  model: string;
  memoryMode: "per-life" | "persistent";
  recipeHints: boolean;
  targetPopulation: number;
  status: "idle" | "running" | "halted"; // idle = waiting for POST /api/start
  haltReason: string | null;
  limits: { maxGeneration: number; maxLives: number; maxRuntimeMin: number; maxCostUsd: number };
}

export interface AgentView {
  agentId: string; // stable slot id, e.g. "a03"; survives across lives
  lifeIndex: number; // how many lives this slot has had (1-based)
  status: "connecting" | "alive" | "dead" | "waiting";
  playerId: number | null;
  name: string | null; // in-game name, null until named
  x: number | null;
  y: number | null;
  age: number | null; // in-game years
  female: boolean | null;
  food: number | null;
  foodCapacity: number | null;
  heat: number | null; // 0..1, 0.5 ideal
  held: string | null; // display name of held object, or "baby: <name>"
  motherId: number | null;
  eveId: number | null;
  generation: number | null; // 1 = Eve
  goal: string | null; // agent's own current goal text
  lastThought: string | null;
  lastAction: string | null;
  lastSaid: string | null;
}

export interface PlayerView {
  id: number;
  x: number;
  y: number;
  age: number;
  female: boolean | null;
  name: string | null;
  held: string | null;
  agentId: string | null; // null if not one of ours (e.g. a human)
  dying: boolean;
  moving: boolean; // walking right now
  displayId: number; // game "person" object id (encodes skin tone / gender in the real game)
}

export interface Stats {
  alive: number;
  totalBirths: number;
  totalDeaths: number;
  maxGeneration: number;
  families: number; // distinct living eve lineages
  llmCalls: number;
  llmCostUsd: number;
}

export interface StateResponse {
  run: RunInfo;
  /** dashboard controls: open = no password needed; spend across all runs in this process */
  control?: { open: boolean; totalCostUsd: number; maxTotalCostUsd: number };
  now: number;
  agents: AgentView[];
  players: PlayerView[];
  stats: Stats;
  /** stream camera: which living agent the single-character stream page should show (see Focus). Always set by /api/state. */
  focus?: Focus;
  /** rolling "story so far" of the whole world, across runs; null until the first summary. Always set by /api/state. */
  story?: StorySoFar | null;
}

/**
 * The director's pick for the stream camera. Changes are also sent as a
 * "focus" RunEvent. agentId is null when nobody is alive. When the focused
 * character dies the focus stays on them for ~8s (reason says they died), then
 * moves on. Otherwise it holds for at least DIRECTOR_MIN_DWELL_MS.
 */
export interface Focus {
  agentId: string | null;
  /** which life of that slot: "<agentId>:<lifeIndex>", e.g. "a03:2" */
  lifeId?: string | null;
  since: number; // ms epoch when this focus started
  reason: string | null; // short viewer-facing phrase, e.g. "Eve Hope is starving"
}

/** Rolling summary of the world's history (<=150 words), refreshed every few minutes. */
export interface StorySoFar {
  text: string;
  updatedAt: number; // ms epoch
}

export interface StoryVersion extends StorySoFar {
  runId: string | null; // run that was current when this version was written
}

export interface StoryHistoryResponse {
  history: StoryVersion[]; // newest first
}

/** [x, y, biome, floorId, objectId] ; objectId/floorId 0 = empty */
export type MapCellTuple = [number, number, number, number, number];

export interface MapResponse {
  cells: MapCellTuple[];
  /** names for every object id that appears in cells */
  names: Record<number, string>;
}

export type RunEventKind =
  | "birth" // data: { playerId, motherId, eve: boolean }
  | "death" // data: { playerId, age, reason }
  | "say" // text = what was said; data: { playerId, x, y, heardBy: string[] (agentIds of other agents whose characters heard it) }
  | "action" // text = human readable action; data: { command }
  | "thought" // text = the agent's private reasoning summary / goal
  | "craft" // text = "made X from Y + Z"; data: { actor, target, newActor, newTarget }
  | "narration" // text = omniscient narrator's summary of recent plot (every ~30s); not seen by agents
  | "focus" // stream camera moved. agentId/playerId/name = new focus (all null if no one is alive); text = reason; data: { lifeId, previous: agentId | null, cause: "initial" | "switch" | "death" | "disconnect" | "empty" }
  | "system"; // run start/stop, errors

export interface RunEvent {
  seq: number;
  t: number; // ms epoch
  kind: RunEventKind;
  agentId: string | null;
  playerId: number | null;
  name: string | null;
  text: string;
  data?: Record<string, unknown>;
}
