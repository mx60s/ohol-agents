// Stored observation snapshots for the OBS_LEGACY check (agent/legacy.test.ts).
//
//   npx tsx src/tools/legacy-fixtures.ts write <file>   build the scenarios and render them with
//                                                       THIS checkout's code (run it in a checkout of
//                                                       the old commit to record the expected text)
//   npx tsx src/tools/legacy-fixtures.ts check <file>   render the stored scenarios with this checkout;
//                                                       prints JSON [{name, observation, systemPrompt}]
//
// Scenarios are real camps from recordings/showcase.jsonl (map cells around an agent) plus
// everything the parity work added a line for: more than 20 kinds and 10 people, floors and other
// biomes, a writable and a written thing, a grave, others' clothing, a yum bonus and held food,
// reading aloud with a map mark, a pointer line, a +NO MOTHER+ cue, location speech, emotes, a
// wiggle and a GO answer. Only APIs present before and after the change are used.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import { buildObservation } from "../agent/observe.ts";
import { systemPromptFor } from "../agent/prompt.ts";

const gd = new GameData();
const T = 1_800_000_000_000;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

type Msg = Record<string, unknown> & { type: string };
interface Scenario { name: string; messages: Msg[]; expected?: { observation: string; systemPrompt: string } }

function pu(id: number, x: number, y: number, age: number, female: boolean, held = 0, clothing: number[] = [0, 0, 0, 0, 0, 0], heldYum = false) {
  return {
    id, displayId: female ? 19 : 347, facing: 0, action: false, actionTarget: [0, 0], held: { id: held, contained: [] }, heldOriginValid: false, heldOrigin: [0, 0], heldTransitionSourceId: 0,
    heat: 0.2, doneMovingSeq: 1, forced: false, x, y, age, ageRate: 60, moveSpeed: 3.75, clothing: clothing.map((c) => ({ id: c, contained: [] })), justAte: false, lastAteId: 0, responsibleId: -1, heldYum, heldLearned: false,
  };
}

function build(): Scenario[] {
  const id = (n: string) => gd.idByName(n)!;
  const lines = readFileSync(path.join(root, "recordings/showcase.jsonl"), "utf8").split("\n").filter(Boolean);
  const map = new Map<string, number[]>();
  const snaps: { cells: Map<string, number[]>; agents: { x: number; y: number; status: string }[] }[] = [];
  const marks = new Set([0.5, 0.75, 1].map((f) => Math.floor(f * (lines.length - 1))));
  let agents: { x: number; y: number; status: string }[] = [];
  lines.forEach((l, i) => {
    const j = JSON.parse(l);
    if (j.k === "map") for (const c of j.cells as number[][]) map.set(`${c[0]},${c[1]}`, c);
    // the agents still alive at this point (the last state with someone alive)
    if (j.k === "state" && j.d.agents.some((x: { status: string }) => x.status === "alive")) agents = j.d.agents;
    if (marks.has(i)) snaps.push({ cells: new Map(map), agents });
  });
  const out: Scenario[] = [];
  snaps.forEach((s, k) => {
    const a = s.agents.find((x) => x.status === "alive")!;
    const R = 21, W = R * 2 + 1; // the water/fire/food summaries look 20 tiles out
    const cells = [];
    for (let cy = 0; cy < W; cy++)
      for (let cx = 0; cx < W; cx++) {
        const x = a.x - R + cx, y = a.y - R + cy;
        const c = s.cells.get(`${x},${y}`);
        let floor = c?.[3] ?? 0, obj = c?.[4] ?? 0, biome = c?.[2] ?? 0;
        // the parity additions in view
        if (x === a.x + 1 && y === a.y + 1) obj = id("Blank Paper with Charcoal");
        if (x === a.x + 2 && y === a.y - 1) obj = id("Paper with Charcoal Writing");
        if (x === a.x - 2 && y === a.y + 2) obj = id("Grave");
        if (x === a.x + 3 && y === a.y + 3) obj = id("Table");
        if (Math.abs(x - a.x) <= 1 && y === a.y - 3) floor = id("Wooden Floor");
        if (x >= a.x + 6) biome = 4;
        if (x === a.x + 4 && y === a.y - 4) obj = id("Wild Boar");
        cells.push(obj === id("Table") ? [biome, floor, obj, id("Stone")] : [biome, floor, obj]);
      }
    const me = 1;
    const others = Array.from({ length: 12 + k }, (_, i) => pu(10 + i, a.x + ((i * 3) % 11) - 5, a.y + ((i * 5) % 9) - 4, 4 + ((i * 7) % 40), i % 2 === 0, i % 4 === 0 ? id("Stone") : 0, i % 3 === 0 ? [0, id("Reed Skirt"), 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0]));
    const messages: Msg[] = [
      { type: "MC", chunk: { x: a.x - R, y: a.y - R, w: W, h: W, cells } },
      { type: "LN", lineages: [{ id: me, ancestors: [], eveId: me }, ...others.map((o) => ({ id: o.id, ancestors: o.id % 2 ? [me] : [900], eveId: o.id % 2 ? me : 900 }))] },
      { type: "PU", updates: [...others, pu(me, a.x, a.y, 30, true, id("Gooseberry"), [0, 0, 0, 0, 0, id("Backpack")], true)] },
      { type: "NM", names: [{ id: me, first: "ANNA", last: "STONE" }, { id: 11, first: "OREN", last: "STONE" }] },
      { type: "FX", food: { food: 9, capacity: 20, lastAteId: 0, lastAteFillMax: 0, moveSpeed: 3.75, responsibleId: -1, yumBonus: 3, yumMultiplier: 2 } },
      { type: "HX", heat: { heat: 0.2, foodTime: 12, indoorBonus: 0 } },
      { type: "PS", says: [{ id: me, isCurse: false, text: ":BERRIES BY THE POND *map 10 -20 7200" }] },
      { type: "PS", says: [{ id: 11, isCurse: false, text: ":KEEP THE FIRE" }] },
      { type: "PS", says: [{ id: me, isCurse: false, text: "MY MOTHER LIRA *mother 77 *map 30 -2" }] },
      { type: "PS", says: [{ id: me, isCurse: false, text: "+NO LEADER+" }] },
      { type: "LS", says: [{ x: a.x + 2, y: a.y + 2, text: "HELLO FROM AFAR" }] },
      { type: "PE", emotes: [{ id: 10, emot: 36 }, { id: 12, emot: 16, ttl: 10 }, { id: me, emot: 30 }] },
      { type: "BW", ids: [13] },
      { type: "GO", graves: [{ x: a.x - 2, y: a.y + 2, id: 55, displayId: 19, yearsDead: 3, name: "OLD TOM", ancestors: [900], eveId: 900 }] },
    ];
    out.push({ name: `camp ${k + 1} at (${a.x}, ${a.y})`, messages });
  });
  return out;
}

function render(s: Scenario) {
  const w = new World(gd, {}, () => T);
  for (const m0 of s.messages) {
    const m = JSON.parse(JSON.stringify(m0)) as Msg;
    // map cells stored packed: [biome, floor, object, ...contained]
    const c = m.type === "MC" ? (m.chunk as { cells: unknown[] }) : null;
    if (c && Array.isArray(c.cells[0])) c.cells = (c.cells as number[][]).map(([biome, floor, obj, ...inside]) => ({ biome, floor, obj: { id: obj, contained: inside.map((i) => ({ id: i, sub: [] })) } }));
    w.handle(m as never);
  }
  const observation = buildObservation(w, gd, { recipeHints: true, history: [{ t: T - 8000, action: 'say "HELLO"', result: 'said "HELLO"' }], pastLifeNotes: [], goal: "find berries", now: T });
  const systemPrompt = systemPromptFor({ promptBaseline: "new", craftMacro: false, actionListMax: 4, foodBonusS: 18, decisionCycleMs: 8000, timeScale: 1 } as never);
  return { observation, systemPrompt };
}

const [mode, file] = process.argv.slice(2);
if (mode === "write") {
  const scenarios = build().map((s) => ({ ...s, expected: render(s) }));
  writeFileSync(file, JSON.stringify(scenarios) + "\n");
  console.log(`wrote ${scenarios.length} scenarios to ${file}`);
} else if (mode === "check") {
  const scenarios = JSON.parse(readFileSync(file, "utf8")) as Scenario[];
  console.log(JSON.stringify(scenarios.map((s) => ({ name: s.name, ...render(s) }))));
} else {
  console.error("usage: legacy-fixtures.ts write|check <file>");
  process.exit(2);
}
