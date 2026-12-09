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

const id = (n: string) => gd.idByName(n)!;

const FLOWERS = ["red rose", "pink milkweed", "white lily", "blue daisy", "yellow tulip", "purple iris", "orange poppy", "white squash blossom", "pink wild rose", "blue forget-me-not", "red cactus flower", "purple lily"];
const FIRST = ["LIRA", "LIRA II", "LYRA", "KAELA", "ASH", "OREN", "WREN", "TASHA"];

/** varied states from a seed: family (named, unnamed babies, namesakes), strangers, someone named by the character */
export function randomState(seed: number): FixtureState {
  // mulberry32
  let a = (seed * 0x9e3779b9) >>> 0;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const flowers = [...FLOWERS];
  const flower = () => (rnd() < 0.85 && flowers.length ? flowers.splice(Math.floor(rnd() * flowers.length), 1)[0] : null);
  const selfBaby = rnd() < 0.2;
  const mother: FixturePerson = { id: 5, x: 1, y: 1, age: 38, female: true, name: ["KAELA", "STONE"], flower: flower(), ancestors: [], eveId: 5 };
  const self: FixtureState["self"] = {
    id: 1, x: 0, y: 0, age: selfBaby ? 0.3 + rnd() * 2 : 14 + Math.floor(rnd() * 25) + 0.3, female: selfBaby ? rnd() < 0.5 : true,
    name: selfBaby && rnd() < 0.6 ? undefined : ["MARA", "STONE"], flower: flower(), ancestors: [5], eveId: 5,
    food: 1 + Math.floor(rnd() * 19), capacity: 20, heat: Math.round(rnd() * 100) / 100, foodTime: 3 + rnd() * 5,
    yumBonus: rnd() < 0.3 ? 2 : 0, yumMultiplier: rnd() < 0.3 ? 2 : 0, craving: rnd() < 0.3 ? id("Gooseberry") : undefined,
  };
  const people: FixturePerson[] = [mother];
  let next = 10;
  const n = 2 + Math.floor(rnd() * 7);
  for (let i = 0; i < n; i++) {
    const kind = pick(selfBaby ? (["sibling", "stranger", "named-by-me"] as const) : (["baby", "baby", "sibling", "stranger", "named-by-me"] as const));
    const at = () => [Math.floor(rnd() * 13) - 6, Math.floor(rnd() * 13) - 6] as const;
    const [x, y] = at();
    const pid = next++;
    if (kind === "baby") people.push({ id: pid, x, y, age: rnd() * 2.5, female: rnd() < 0.5, name: rnd() < 0.3 ? [pick(FIRST), "STONE"] : undefined, flower: rnd() < 0.7 ? flower() : null, ancestors: [1, 5], eveId: 5 });
    if (kind === "sibling") people.push({ id: pid, x, y, age: 3 + Math.floor(rnd() * 30), female: rnd() < 0.6, name: [pick(FIRST), "STONE"], flower: flower(), ancestors: [5], eveId: 5 });
    if (kind === "stranger" || kind === "named-by-me") people.push({ id: pid, x, y, age: 3 + Math.floor(rnd() * 40), female: rnd() < 0.5, name: rnd() < 0.5 ? [pick(FIRST), "OAK"] : undefined, flower: flower(), ancestors: [200], eveId: 200 });
  }
  // the character's baby in its arms, or (a baby itself) in its mother's
  const myBabies = people.filter((p) => p.ancestors[0] === 1);
  if (!selfBaby && myBabies.length && rnd() < 0.5) {
    const b = myBabies[0];
    self.held = -b.id;
    [b.x, b.y] = [0, 0];
  }
  if (selfBaby && rnd() < 0.6) {
    mother.held = -1;
    [mother.x, mother.y] = [0, 0];
  }
  const strangers = people.filter((p) => p.ancestors[0] === 200);
  const ownNames: [number, string][] = strangers.filter(() => rnd() < 0.4).map((p) => [p.id, pick(["PIP", "ROSE", "LIRA"])]);
  const family = people.filter((p) => p.eveId === 5 && p.id !== 5);
  const leaders: [number, number][] = [];
  if (rnd() < 0.7) leaders.push([1, 5]);
  for (const f of family) if (rnd() < 0.3 && f.age >= 3) leaders.push([f.id, 1]);
  const speakers = people.filter((p) => p.age >= 3);
  const firstName = self.name?.[0];
  const heard = speakers.filter(() => rnd() < 0.5).map((p, i) => ({ ago: 2 + i, id: p.id, text: rnd() < 0.4 && firstName ? `${firstName} COME HERE` : pick(["HELLO", "BERRIES THERE", "I AM HUNGRY"]) }));
  const notices: { ago: number; text: string }[] = [];
  if (leaders.some(([f]) => f === 1) && rnd() < 0.5) notices.push({ ago: 1, text: "MY LADY *leader 5 *map 1 1" });
  const babyInView = myBabies[0];
  if (babyInView && rnd() < 0.4) notices.push({ ago: 1, text: `A NEW OFFSPRING BABY *baby ${babyInView.id} *map ${babyInView.x} ${babyInView.y}` });
  // the old page numbers only the people the character knows (family, someone it named): only they can be targeted
  const targets = people.filter((p) => p.eveId === 5 || ownNames.some(([o]) => o === p.id));
  const history: FixtureState["history"] = [];
  let ago = 12;
  for (let i = 0; i < 4 + Math.floor(rnd() * 5); i++) {
    const t = pick(targets);
    const reps = rnd() < 0.3 ? 2 + Math.floor(rnd() * 3) : 1;
    const kind = pick(["give", "feed", "pick_up_baby", "go"] as const);
    const action: Action = kind === "go" ? { type: "go", x: t.x, y: t.y } : { type: kind, person: t.id };
    const result = kind === "give" ? () => "not holding anything to give"
      : kind === "feed" ? (r: (id: number) => string) => `used bare hands on ${r(t.id)}: nothing happened`
      : kind === "pick_up_baby" ? (_r: (id: number) => string, b: (id: number) => string) => `picked up ${b(t.id)}`
      : () => "arrived";
    for (let k = 0; k < reps && ago > 0; k++) history.push({ ago: ago--, action, result });
  }
  const thought = pick(["I should feed my baby.", "Find berries.", "Stay near my mother."]);
  const thoughts = Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, i) => ({ ago: 3 - i, text: rnd() < 0.7 ? thought : "Look around." }));
  const goal = rnd() < 0.7 ? { ago: Math.floor(rnd() * 300), text: "Keep the family fed." } : undefined;
  const alerts = (r: (id: number) => string, b: (id: number) => string) => {
    const out: string[] = [];
    for (const h of heard) if (firstName && h.text.startsWith(firstName)) out.push(`${r(h.id)} said your name`);
    if (babyInView && rnd() < 0.5) out.push(`${b(babyInView.id)} says "F" (hungry) 2 tiles away`);
    return out;
  };
  // the alerts' random draws must be the same in both renderings
  const fixed = alerts((x) => `@${x}`, (x) => `@${x}`);
  const alertFn = (r: (id: number) => string, b: (id: number) => string) => fixed.map((s) => s.replace(/@(\d+)( says)?/g, (_m, x: string, says?: string) => (says ? `${b(Number(x))} says` : r(Number(x)))));
  const things: [number, number, number][] = [[2, -3, id("Stone")], [-4, 4, id("Milkweed")], [6, 2, id("Wild Gooseberry Bush")]];
  return { name: `random ${seed}`, self, people, leaders, ownNames, heard, notices, history, thoughts, goal, alerts: alertFn, things };
}

