// What counts as "something happened" for an agent: these events wake it
// before its next scheduled decision (never before the minimum interval),
// interrupt a `wait`, and, if urgent, cut a long walk or craft short.
// Everything else waits for the agent's normal turn.

import type { World, Player, Heard } from "../game/world.ts";
import type { GameData } from "../game/gameData.ts";

export interface Salient {
  reason: string;
  /** urgent = worth abandoning a walk/craft for */
  urgent: boolean;
  t: number;
}

export interface BodySnapshot {
  food: number;
  cap: number;
  carrierId: number | null;
}

/** how a person is mentioned (Agent passes its name rules, people.ts PeopleView.ref); default "#id" */
export type PersonRef = (id: number) => string;
const byId: PersonRef = (id) => `#${id}`;

const BABY_AGE = 3;
const HEAR_RADIUS = 10;

export function snapshot(w: World): BodySnapshot | null {
  const me = w.self;
  if (!me) return null;
  return { food: w.food, cap: w.foodCapacity, carrierId: w.carrierOf(me)?.id ?? null };
}

/** Thresholds a falling food bar can cross: half, quarter, starving (<=3; <=2 for babies). */
function bands(cap: number, baby: boolean): { at: number; label: string; urgent: boolean }[] {
  return [
    { at: Math.floor(cap * 0.5), label: "your food fell to half", urgent: false },
    { at: Math.floor(cap * 0.25), label: "your food fell to a quarter", urgent: true },
    { at: baby ? 2 : 3, label: "you are STARVING", urgent: true },
  ];
}

/** Body changes since the last snapshot: food thresholds crossed, being picked up or put down. */
export function bodyEvents(prev: BodySnapshot | null, cur: BodySnapshot | null, w: World, now = Date.now(), ref: PersonRef = byId): Salient[] {
  if (!prev || !cur) return [];
  const out: Salient[] = [];
  const me = w.self;
  const baby = !!me && w.currentAge(me) < BABY_AGE;
  if (cur.food < prev.food && cur.cap > 0) {
    // report only the deepest band crossed
    let hit: { label: string; urgent: boolean } | null = null;
    for (const b of bands(cur.cap, baby)) if (prev.food > b.at && cur.food <= b.at) hit = b;
    if (hit) out.push({ reason: `${hit.label} (${cur.food}/${cur.cap})`, urgent: hit.urgent, t: now });
  }
  if (prev.carrierId !== cur.carrierId) {
    if (cur.carrierId != null) out.push({ reason: `${ref(cur.carrierId)} picked you up`, urgent: baby, t: now });
    else out.push({ reason: `${ref(prev.carrierId!)} put you down`, urgent: baby, t: now });
  }
  return out;
}

function isHungryBabyCry(text: string): boolean {
  return /^F+\b/i.test(text.trim()) && text.trim().length <= 3;
}

/** Speech worth waking for; null = not salient. */
export function speechEvent(w: World, h: Heard, now = Date.now(), ref: PersonRef = byId): Salient | null {
  const me = w.self;
  if (!me || h.speakerId == null || h.speakerId === me.id) return null;
  const sp = w.players.get(h.speakerId);
  const myPos = w.posOf(me);
  const spPos = sp ? w.posOf(sp) : [h.x, h.y];
  const d = Math.max(Math.abs(spPos[0] - myPos[0]), Math.abs(spPos[1] - myPos[1]));
  const iAmBaby = w.currentAge(me) < BABY_AGE;
  const spBaby = sp ? w.currentAge(sp) < BABY_AGE : false;
  const mine = !!sp && sp.ancestors[0] === me.id;
  if (spBaby && isHungryBabyCry(h.text)) {
    if (mine) return { reason: `your baby #${sp!.id} says "${h.text}" (hungry; holding it nurses it)`, urgent: true, t: now };
    if (!iAmBaby && d <= HEAR_RADIUS) return { reason: `${babyRef(ref, h.speakerId)} says "${h.text}" (hungry) ${d} tiles away`, urgent: false, t: now };
    return null;
  }
  const first = me.name?.split(" ")[0];
  const named = !!first && new RegExp(`\\b${first.replace(/[^A-Za-z]/g, "")}\\b`, "i").test(h.text);
  if (iAmBaby) {
    // a baby only cares about its mother (or carrier) and its own name
    const carrier = w.carrierOf(me);
    if (named || me.ancestors[0] === h.speakerId || carrier?.id === h.speakerId) return { reason: `${ref(h.speakerId)} spoke to you`, urgent: false, t: now };
    return null;
  }
  if (named) return { reason: `${ref(h.speakerId)} said your name`, urgent: false, t: now };
  if (d <= HEAR_RADIUS && !spBaby) return { reason: `${ref(h.speakerId)} spoke nearby`, urgent: false, t: now };
  return null;
}

export function birthEvent(w: World, p: Player, now = Date.now()): Salient | null {
  if (w.selfId != null && p.ancestors[0] === w.selfId) return { reason: `you gave birth to #${p.id}: pick the baby up now, and name her or him while you hold the baby by saying "YOU ARE <FIRST NAME>"`, urgent: true, t: now };
  return null;
}

export function deathEvent(w: World, p: Player, now = Date.now(), ref: PersonRef = (id) => `#${id}${p.name ? ` ${p.name}` : ""}`): Salient | null {
  const me = w.self;
  if (!me) return null;
  const d = Math.max(Math.abs(p.x - me.x), Math.abs(p.y - me.y));
  if (d > HEAR_RADIUS + 6) return null;
  const close = p.ancestors[0] === me.id || me.ancestors[0] === p.id;
  return { reason: `${ref(p.id)} died ${d} tiles away`, urgent: close, t: now };
}

/** "baby #7" for someone known; a stranger's description already says "a baby girl" */
function babyRef(ref: PersonRef, id: number): string {
  const r = ref(id);
  return r.startsWith("#") ? `baby ${r}` : r;
}

/** per kind of dangerous animal: the agent's turn and the distance when it was last warned */
export type DangerAlerts = Map<string, { turn: number; d: number }>;

const COMPASS: Record<string, string> = { N: "north", S: "south", E: "east", W: "west", NE: "north-east", NW: "north-west", SE: "south-east", SW: "south-west" };

/**
 * A dangerous animal (one that can wound: GameData.dangerRadius, from the game's deadlyDistance on animals that move:
 * wolf, bear, boar, snake, mosquito swarm, ...) within `radius` tiles: one urgent event per kind, the nearest, e.g.
 * "a wolf is 4 tiles away to the east, at (12, -3)". It cuts a walk short and ends the rest of an action list. Per kind,
 * once warned it is repeated only after `cooldownTurns` of the agent's own turns, or when that kind comes at least 2
 * tiles closer than when it was last warned (a stationary or circling animal does not interrupt every turn).
 * `alerts` is updated in place; `turn` counts the agent's decisions this life. radius 0 = off.
 */
export function dangerEvents(w: World, gd: GameData, alerts: DangerAlerts, turn: number, o: { radius: number; cooldownTurns: number }, now = Date.now()): Salient[] {
  const me = w.self;
  if (!me || o.radius <= 0) return [];
  const [mx, my] = w.posOf(me).map(Math.round) as [number, number];
  const nearest = new Map<string, { d: number; x: number; y: number }>();
  for (let dy = -o.radius; dy <= o.radius; dy++)
    for (let dx = -o.radius; dx <= o.radius; dx++) {
      const id = w.objAt(mx + dx, my + dy).id;
      if (!(id > 0) || !(gd.dangerRadius(id) > 0)) continue;
      const kind = gd.name(id).toLowerCase();
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      const cur = nearest.get(kind);
      if (!cur || d < cur.d) nearest.set(kind, { d, x: mx + dx, y: my + dy });
    }
  const out: Salient[] = [];
  for (const [kind, n] of nearest) {
    const prev = alerts.get(kind);
    if (prev && turn - prev.turn < o.cooldownTurns && n.d > prev.d - 2) continue;
    alerts.set(kind, { turn, d: n.d });
    const where = n.d === 0 ? "right here" : `${n.d} tile${n.d === 1 ? "" : "s"} away to the ${COMPASS[compass(n.x - mx, n.y - my)]}`;
    out.push({ reason: `${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} is ${where}, at (${n.x}, ${n.y})`, urgent: true, t: now });
  }
  return out;
}

/** "N", "SE", ... as observe.ts direction() names it (y grows to the north) */
function compass(dx: number, dy: number): string {
  const ns = Math.abs(dy) * 2 >= Math.abs(dx) ? (dy > 0 ? "N" : dy < 0 ? "S" : "") : "";
  const ew = Math.abs(dx) * 2 >= Math.abs(dy) ? (dx > 0 ? "E" : dx < 0 ? "W" : "") : "";
  return ns + ew;
}
