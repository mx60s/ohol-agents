// Synthetic observations for the layout tests (layout.test.ts): one camp with every stamped kind of line
// (seen, heard incl. a notice and a read map, thoughts, actions, kept memories, the goal's age, a child out of
// sight), rendered at several turns. `npx tsx src/agent/layout-fixtures.ts write <file>` records what the
// current code renders, so a refactor of buildObservation can be checked byte for byte.

import { writeFileSync } from "node:fs";
import { GameData } from "../game/gameData.ts";
import { FakeGame } from "../game/fakeGame.ts";
import { buildObservation, type ObservationOptions } from "./observe.ts";
import type { KeptEntry } from "./kept.ts";
import type { YearLine } from "./memory.ts";

export const CYCLE_MS = 2400;
/** World.now of the first observation (a turn boundary) */
export const T0 = 1_000_000_000;

export interface LayoutScenario {
  name: string;
  /** turn of the observation, counted from T0 */
  turn: number;
  build: () => { g: FakeGame; o: ObservationOptions };
}

let gdCache: GameData | null = null;
export const gameData = () => (gdCache ??= new GameData());

/** One agent's camp after `turn` turns: history, thoughts, heard and seen grow with the turn number. */
export function campAt(turn: number, opts: { kept?: number; years?: number; search?: boolean; child?: boolean } = {}) {
  const gd = gameData();
  const id = (n: string) => gd.idByName(n)!;
  const now = T0 + turn * CYCLE_MS;
  const g = new FakeGame(gd, 1, 5, () => now);
  g.addPlayer({ id: 1, x: 10, y: 10, age: 22, held: 0, female: true });
  g.addPlayer({ id: 2, x: 12, y: 11, age: 30, held: 0, female: false });
  g.setTile(13, 10, id("Wild Gooseberry Bush"));
  g.setTile(5, 10, id("Pond"));
  g.setTile(10, 16, id("Fire"));
  g.food = 9;
  g.start();
  g.world.handle({ type: "HX", heat: { heat: 0.4, foodTime: 6.8, indoorBonus: 0 } } as never);
  const w = g.world;
  // events happen mid-turn (during the act window), observations at turn boundaries
  const mid = (k: number) => T0 + k * CYCLE_MS - CYCLE_MS / 3;
  for (let k = 1; k <= turn; k++) {
    if (k % 2 === 0) w.heard.push({ t: mid(k), speakerId: 2, x: 12, y: 11, text: `HELLO ${k}` });
    if (k % 3 === 0) w.heard.push({ t: mid(k), speakerId: 1, x: 10, y: 10, text: `I SAID ${k}` });
    if (k === 4) w.heard.push({ t: mid(k), speakerId: null, x: 0, y: 0, text: "A BELL RINGS", notice: true });
    if (k === 5) w.heard.push({ t: mid(k), speakerId: 1, x: 10, y: 10, text: "OLD MAP", read: true, readFrom: "Written Paper", map: { x: 40, y: 50 } as never });
    w.seen.push({ t: mid(k), kind: "did", text: `{0} picked up a stone (${k})`, people: [{ id: 2 } as never] } as never);
  }
  const history: ObservationOptions["history"] = [];
  for (let k = 1; k <= turn; k++) {
    history.push({ t: mid(k), action: `use (${k}, 3)`, result: `use at (${k},3): nothing happened` });
    if (k % 4 === 0) history.push({ t: mid(k), action: `say "LINE ${k}"`, result: `said "LINE ${k}"` });
  }
  const recentThoughts = Array.from({ length: Math.min(10, turn) }, (_, i) => {
    const k = turn - Math.min(10, turn) + i + 1;
    return { t: T0 + (k - 1) * CYCLE_MS, text: `plan for turn ${k}` };
  });
  // made before now (a memory is never from the future)
  const kept: KeptEntry[] = Array.from({ length: opts.kept ?? 3 }, (_, i) => ({ t: Math.min(T0 + (i - 5) * CYCLE_MS, now - CYCLE_MS), text: `memory ${i + 1}` }));
  const years: YearLine[] = Array.from({ length: opts.years ?? 2 }, (_, i) => ({ from: 20 + i, to: 21 + i, text: `year line ${i + 1}` }) as YearLine);
  if (opts.child) w.children.set(7, { id: 7, name: "LIRA", female: true, age: 5, ageAt: now, ageRate: 0, x: 40, y: 40, t: T0 + Math.max(0, turn - 6) * CYCLE_MS } as never);
  const o: ObservationOptions = {
    recipeHints: true,
    history,
    search: opts.search ? { title: "MAKING SHARP STONE", lines: ["1. find a Big Hard Rock", "2. use a Round Stone on it"] } : null,
    pastLifeNotes: [],
    kept,
    years,
    yearLinesShown: 2,
    goal: "gather berries",
    goalSetAt: T0 + Math.max(0, turn - 3) * CYCLE_MS,
    lastThought: recentThoughts.at(-1)?.text ?? null,
    recentThoughts,
    clock: { cycleMs: CYCLE_MS, timeScale: 1, lockstep: true, turnGameMs: CYCLE_MS },
    now,
  };
  return { g, o };
}

export function scenarios(): LayoutScenario[] {
  const out: LayoutScenario[] = [];
  for (const turn of [0, 1, 2, 5, 9, 14, 31, 40]) out.push({ name: `camp turn ${turn}`, turn, build: () => campAt(turn) });
  out.push({ name: "camp turn 12 with search, child, 25 kept", turn: 12, build: () => campAt(12, { search: true, child: true, kept: 25 }) });
  out.push({ name: "camp turn 3 nothing kept", turn: 3, build: () => campAt(3, { kept: 0, years: 0 }) });
  return out;
}

if (process.argv[2] === "write") {
  const gd = gameData();
  const rows = scenarios().map((s) => {
    const { g, o } = s.build();
    return { name: s.name, observation: buildObservation(g.world, gd, o) };
  });
  writeFileSync(process.argv[3], JSON.stringify(rows, null, 1) + "\n");
  console.log(`wrote ${rows.length} observations to ${process.argv[3]}`);
}
