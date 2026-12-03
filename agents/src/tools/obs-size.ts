// Observation size on real camps: replays the map cells of a recorded run
// (recordings/showcase.jsonl, written by tools/record.ts) and renders the
// observation of the agent with the most things around it at a few moments,
// so a change to the observation format can be measured before and after.
// Optional: extra synthetic people around the agent (a crowded camp).
//
// Usage: npx tsx src/tools/obs-size.ts [recording] [extraPeople]
// Prints characters per section and an estimate of tokens (chars / CHARS_PER_TOKEN).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GameData } from "../game/gameData.ts";
import { World, type Player } from "../game/world.ts";
import { buildObservation } from "../agent/observe.ts";

/** fitted on llm.jsonl of the 2026-11-16 dev run (google/gemini-3.8-flash): prompt tokens against observation characters, slope 1/2.63 */
const CHARS_PER_TOKEN = Number(process.env.CHARS_PER_TOKEN ?? 2.63);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const file = process.argv[2] || path.join(root, "recordings/showcase.jsonl");
const extraPeople = Number(process.argv[3] ?? 0);
const gd = new GameData();

type Cell = [number, number, number, number, number];
interface AgentState { status: string; playerId: number | null; x: number; y: number; age: number; female: boolean; eveId: number | null; motherId: number | null; held: string; name: string | null; food: number; foodCapacity: number; heat: number }

const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
const map = new Map<string, Cell>();
const snaps: { t: number; cells: Map<string, Cell>; agents: AgentState[] }[] = [];
const total = lines.length;
const marks = new Set([0.4, 0.6, 0.8, 1].map((f) => Math.floor(f * (total - 1))));
let lastAgents: AgentState[] = [];
lines.forEach((l, i) => {
  const j = JSON.parse(l);
  if (j.k === "map") for (const c of j.cells as Cell[]) map.set(`${c[0]},${c[1]}`, c);
  if (j.k === "state") lastAgents = j.d.agents;
  if (marks.has(i)) snaps.push({ t: j.t ?? 0, cells: new Map(map), agents: lastAgents });
});

const NOW = 1_000_000;
function worldFor(s: (typeof snaps)[number], a: AgentState): World {
  const w = new World(gd, {}, () => NOW);
  for (const [k, c] of s.cells) w.cells.set(k, { biome: c[2], floor: c[3], obj: { id: c[4], contained: [] }, t: 0, since: 0, sinceExact: false });
  const mk = (id: number, b: AgentState): Player => ({
    id, displayId: 0, x: b.x, y: b.y, moving: false, moveEndsAt: 0, age: b.age, ageAt: NOW, ageRate: 60, moveSpeed: 3.75,
    held: { id: b.held && b.held !== "nothing" ? gd.idByName(b.held.replace(/ containing .*$/, "")) ?? 0 : 0, contained: [] }, clothing: [0, 0, 0, 0, 0, 0].map(() => ({ id: 0, contained: [] })), heat: 0.5,
    name: b.name, female: b.female, dying: false, lastSeen: NOW, ancestors: b.motherId ? [b.motherId] : [], eveId: b.eveId,
  });
  for (const b of s.agents) if (b.status === "alive" && b.playerId != null) w.players.set(b.playerId, mk(b.playerId, b));
  for (let i = 0; i < extraPeople; i++) {
    const id = 9000 + i;
    w.players.set(id, mk(id, { ...a, x: a.x + ((i * 7) % 15) - 7, y: a.y + ((i * 5) % 13) - 6, age: 3 + ((i * 11) % 50), female: i % 2 === 0, name: `PERSON${String.fromCharCode(65 + (i % 26))} TEST`, held: i % 3 === 0 ? "Stone" : "nothing", motherId: null }));
  }
  w.selfId = a.playerId;
  w.food = a.food;
  w.foodCapacity = a.foodCapacity;
  w.heat = a.heat;
  w.foodTime = 20;
  return w;
}

const near = (s: (typeof snaps)[number], a: AgentState, r: number) => {
  let n = 0;
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if ((s.cells.get(`${a.x + dx},${a.y + dy}`)?.[4] ?? 0) > 0) n++;
  return n;
};

let sum = 0;
for (const s of snaps) {
  const alive = s.agents.filter((a) => a.status === "alive" && a.playerId != null);
  if (!alive.length) continue;
  const a = alive.sort((p, q) => near(s, q, 12) - near(s, p, 12))[0];
  const w = worldFor(s, a);
  const obs = buildObservation(w, gd, { recipeHints: true, history: [], pastLifeNotes: [], goal: null, now: NOW });
  const sections = obs.split(/\n(?===)/);
  const sizes = sections.map((x) => `${(/^== ([A-Z' ]+)/.exec(x)?.[1] ?? "TOP").trim()} ${x.length}`);
  sum += obs.length;
  console.log(`t=${s.t} agent at (${a.x},${a.y}) objects within 12: ${near(s, a, 12)}, within 8: ${near(s, a, 8)}; chars ${obs.length}, ~${Math.round(obs.length / CHARS_PER_TOKEN)} tokens [${sizes.join(", ")}]`);
  if (process.env.SHOW) console.log(obs);
}
console.log(`total chars ${sum}, ~${Math.round(sum / CHARS_PER_TOKEN)} tokens`);
