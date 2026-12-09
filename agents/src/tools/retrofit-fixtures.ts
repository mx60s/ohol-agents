// World states rendered through the live harness's own observation path (Agent.observation) under two sets of switches:
// the 9 Dec pilot's ("old": "#N" numbers, no OBS_COMPACT) and the next pilot's ("new": PERSON_NAMES=1, OBS_COMPACT=1).
// Used by compact.test.ts (the OBS_COMPACT edits on a real page) and retrofit-turn.test.ts (the retrofit of the old text
// must give exactly the new text). Each state is one character's view: people around it (family, strangers, unnamed
// babies, namesakes, someone it named itself), speech, notices, alerts, thoughts and a history whose actions and results
// name people as the harness would (describeAction, the body's person references).
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import { Body } from "../game/body.ts";
import type { PlayerUpdate, ServerMessage } from "../protocol/types.ts";
import { Agent, describeAction } from "../agent/agent.ts";
import { peopleShown } from "../agent/observe.ts";
import type { Action } from "../agent/reply.ts";

export const gd = new GameData();
const EMPTY = { id: 0, contained: [] };

export interface FixturePerson {
  id: number;
  x: number;
  y: number;
  age: number;
  female: boolean;
  /** registered first and last name */
  name?: [string, string];
  flower?: string | null;
  /** mother first; [] for an Eve */
  ancestors: number[];
  eveId: number;
  /** object id held, or -babyId */
  held?: number;
}

/** a reference to a person in a history line or an alert: rendered by the mode's own person reference */
export type Ref = (id: number) => string;

export interface FixtureState {
  name: string;
  self: FixturePerson & { food: number; capacity: number; heat: number; foodTime: number; yumBonus?: number; yumMultiplier?: number; craving?: number };
  people: FixturePerson[];
  /** follower -> leader */
  leaders?: [number, number][];
  /** names this character gave someone itself (acq.learn(id, name, true)) */
  ownNames?: [number, string][];
  /** speech, oldest first: turns ago, speaker, words (a speaker's line is heard while it is in view) */
  heard?: { ago: number; id: number; text: string }[];
  /** pointer lines (*leader N, *baby N): sent to us as if we said them */
  notices?: { ago: number; text: string }[];
  /** recorded actions, oldest first: the result may name people (ref: this mode's reference; baby: a baby's) */
  history?: { ago: number; action: Action; result: (ref: Ref, baby: Ref) => string }[];
  thoughts?: { ago: number; text: string }[];
  goal?: { ago: number; text: string };
  /** JUST HAPPENED lines, by this mode's reference */
  alerts?: (ref: Ref, baby: Ref) => string[];
  /** map cells around (0, 0): [x, y, object id] */
  things?: [number, number, number][];
}

export interface Mode {
  personNames: boolean;
  obsCompact: boolean;
}
export const OLD: Mode = { personNames: false, obsCompact: false };
export const NEW: Mode = { personNames: true, obsCompact: true };

/** the pilot's turn clock: 2.4 game s per turn at TIME_SCALE 0.33 (25 turns a year) */
export const PILOT_CLOCK = { cycleMs: 2400 * 0.33, timeScale: 0.33, lockstep: true, turnGameMs: 2400 };
const T0 = 1_000_000_000;

function pu(p: FixturePerson): PlayerUpdate {
  return {
    id: p.id, displayId: p.female ? 19 : 347, facing: 0, action: false, actionTarget: [0, 0], held: { id: p.held ?? 0, contained: [] }, heldOriginValid: false, heldOrigin: [0, 0],
    heldTransitionSourceId: 0, heat: 0.5, doneMovingSeq: 0, forced: false, x: p.x, y: p.y, age: p.age, ageRate: 0, moveSpeed: 3.75, clothing: [EMPTY, EMPTY, EMPTY, EMPTY, EMPTY, EMPTY],
    justAte: false, lastAteId: 0, responsibleId: -1, heldYum: false, heldLearned: false,
  };
}

/** the person's handle as a PERSON_NAMES reply would name them (the resolver's unique handle among those shown) */
export function handleIn(agent: Agent, id: number): string {
  const A = agent as unknown as { world: World };
  const w = A.world;
  const pv = agent.people(w)!;
  return pv.handles(peopleShown(w)).get(id) ?? pv.ref(id);
}

/** the state rendered in one mode: the agent (for its references) and the observation text */
export function render(s: FixtureState, mode: Mode): { agent: Agent; observation: string; world: World } {
  let t = T0;
  const w = new World(gd, {}, () => t);
  const send = (m: ServerMessage) => w.handle(m);
  const all = [s.self, ...s.people];
  const flowers = new Map(all.map((p) => [p.id, p.flower ?? null]));
  const flowerOf = (id: number) => flowers.get(id) ?? null;
  const cfg = {
    runId: "fixture", recipeHints: false, craftMacro: false, llmModel: "fake", decisionIntervalMs: 50, memoryMode: "per-life", memorySummary: false,
    actionListMax: 1, actionList: false, exclusiveActions: true, obsTrims: true, obsYouCould: false, obsActions: 20, resultHints: true, promptFacts: true,
    turnClock: true, turnGameS: 2.4, timeScale: 0.33, personNames: mode.personNames, obsCompact: mode.obsCompact,
  };
  const llm = { overBudget: false, async complete() { throw new Error("no calls"); } };
  const log = { emitEvent: () => ({}), write: () => {} };
  const agent = new Agent("a1", cfg as never, gd, llm as never, log as never, undefined, { flowerOf });
  const A = agent as unknown as Record<string, any>;
  A.world = w;
  if (mode.personNames) w.personRef = (id) => agent.people(w)!.ref(id, "someone");
  // the map: grassland around (0, 0)
  const cells = Array.from({ length: 41 * 41 }, (_, i) => {
    const x = (i % 41) - 20, y = Math.floor(i / 41) - 20;
    const thing = s.things?.find((c) => c[0] === x && c[1] === y);
    return { biome: 0, floor: 0, obj: { id: thing ? thing[2] : 0, contained: [] } };
  });
  send({ type: "MC", chunk: { x: -20, y: -20, w: 41, h: 41, cells } } as never);
  send({ type: "LN", lineages: all.map((p) => ({ id: p.id, ancestors: p.ancestors, eveId: p.eveId })) });
  // ourselves first (the first PU's last update is us)
  send({ type: "PU", updates: [pu(s.self)] });
  const names = all.filter((p) => p.name).map((p) => ({ id: p.id, first: p.name![0], last: p.name![1] }));
  if (names.length) send({ type: "NM", names });
  agent.acq.reset(s.self.id);
  for (const [id, n] of s.ownNames ?? []) agent.acq.learn(id, n, true);
  A.acqLive = true;
  if (s.leaders?.length) send({ type: "FW", follows: s.leaders.map(([followerId, leaderId]) => ({ followerId, leaderId })) } as never);
  // speech and notices at their times (people are in view: their PU comes first)
  send({ type: "PU", updates: s.people.map(pu) });
  const timed = [...(s.heard ?? []).map((h) => ({ ago: h.ago, m: { type: "PS", says: [{ id: h.id, isCurse: false, text: h.text }] } })), ...(s.notices ?? []).map((n) => ({ ago: n.ago, m: { type: "PS", says: [{ id: s.self.id, isCurse: false, text: n.text }] } }))];
  timed.sort((a, b) => b.ago - a.ago);
  const now = T0 + 40 * PILOT_CLOCK.cycleMs;
  for (const e of timed) {
    t = now - e.ago * PILOT_CLOCK.cycleMs;
    send(e.m as never);
  }
  t = now;
  // everyone's age as given, at the moment of the view
  send({ type: "PU", updates: [...s.people, s.self].map(pu) });
  send({ type: "FX", food: { food: s.self.food, capacity: s.self.capacity, lastAteId: 0, lastAteFillMax: 0, moveSpeed: 3.75, responsibleId: -1, yumBonus: s.self.yumBonus ?? 0, yumMultiplier: s.self.yumMultiplier ?? 0 } } as never);
  send({ type: "HX", heat: { heat: s.self.heat, foodTime: s.self.foodTime, indoorBonus: 0 } } as never);
  if (s.self.craving) send({ type: "CR", craving: { foodId: s.self.craving, bonus: 1 } } as never);
  A.body = new Body({ send: () => {} } as never, w, gd);
  A.body.who = (id: number, fallback?: string) => agent.people(w)!.ref(id, fallback ?? (mode.personNames ? "someone" : `#${id}`));
  const ref: Ref = (id) => agent.people(w)!.ref(id, mode.personNames ? "someone" : `#${id}`);
  const baby: Ref = (id) => {
    const r = ref(id);
    return /^(a|an|the) |^someone$/.test(r) ? r : `baby ${r}`;
  };
  const at = (ago: number) => now - ago * PILOT_CLOCK.cycleMs;
  A.history = (s.history ?? []).map((h) => {
    const a = h.action.person != null && mode.personNames ? { ...h.action, person: undefined, who: handleIn(agent, h.action.person) } : h.action;
    return { t: at(h.ago), action: describeAction(a), result: h.result(ref, baby) };
  });
  A.recentThoughts = (s.thoughts ?? []).map((x) => ({ t: at(x.ago), text: x.text }));
  if (s.goal) {
    A.goal = s.goal.text;
    A.goalSetAt = at(s.goal.ago);
  }
  const alerts = s.alerts?.(ref, baby) ?? [];
  const observation: string = A.observation(w, alerts, false);
  return { agent, observation, world: w };
}

