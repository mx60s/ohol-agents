// What counts as "something happened" for an agent: these events wake it
// before its next scheduled decision (never before the minimum interval),
// interrupt a `wait`, and, if urgent, cut a long walk or craft short.
// Everything else waits for the agent's normal turn.

import type { World, Player, Heard } from "../game/world.ts";
import { withArticle, type GameData } from "../game/gameData.ts";
import { ANIMAL_JUMP_TILES } from "../game/body.ts";

export interface Salient {
  reason: string;
  /** urgent = worth abandoning a walk/craft for */
  urgent: boolean;
  /** urgent, but it doesn't end a thinking turn: our own baby crying while we hold it (holding a baby nurses it) */
  notWhileThinking?: boolean;
  t: number;
  /**
   * What the event is about, for events that can repeat ("danger:wolf", "cry:7", "posse:4"): a repeat of something the
   * agent already knew of when its action started does not stop that action (Agent.interrupts), unless it got closer
   * (`d`). It is still shown under JUST HAPPENED.
   */
  key?: string;
  /** distance in tiles (danger events), to tell a repeat that came closer */
  d?: number;
  /**
   * speech meant for this agent: its name, or its mother, own child or carrier speaking (a baby hears only those).
   * With WAIT_WAKE=urgent only urgent and addressed events end a wait
   */
  addressed?: boolean;
}

export interface BodySnapshot {
  food: number;
  cap: number;
  carrierId: number | null;
  /** what fills our hands (a wound or sickness shows there) */
  held?: number;
}

/** how a person is mentioned (Agent passes its name rules, people.ts PeopleView.ref); default "#id" */
export type PersonRef = (id: number) => string;
const byId: PersonRef = (id) => `#${id}`;

const BABY_AGE = 3;
const HEAR_RADIUS = 10;

export function snapshot(w: World): BodySnapshot | null {
  const me = w.self;
  if (!me) return null;
  return { food: w.food, cap: w.foodCapacity, carrierId: w.carrierOf(me)?.id ?? null, held: me.held.id };
}

/** Thresholds a falling food bar can cross: half, quarter, starving (<=3; <=2 for babies). */
function bands(cap: number, baby: boolean): { at: number; label: string; urgent: boolean }[] {
  return [
    { at: Math.floor(cap * 0.5), label: "your food fell to half", urgent: false },
    { at: Math.floor(cap * 0.25), label: "your food fell to a quarter", urgent: true },
    { at: baby ? 2 : 3, label: "you are STARVING", urgent: true },
  ];
}

/**
 * Body changes since the last snapshot: food thresholds crossed, being picked up or put down, and (with `gd`) a wound
 * or sickness appearing in our hands, urgent: "a Wolf wounded you (Bite Wound)", "you were wounded: Knife Wound" (no
 * attacker known), "you caught Yellow Fever". They fire once, when the condition appears.
 */
export function bodyEvents(prev: BodySnapshot | null, cur: BodySnapshot | null, w: World, now = Date.now(), ref: PersonRef = byId, gd?: GameData): Salient[] {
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
  if (gd && cur.held != null && cur.held !== prev.held && cur.held > 0) {
    const c = gd.condition(cur.held);
    const name = gd.name(cur.held);
    if (c?.kind === "wound") {
      const src = w.woundSource();
      out.push({ reason: src ? `${src} wounded you (${name})` : `you were wounded: ${name}`, urgent: true, t: now });
    } else if (c?.kind === "sickness") out.push({ reason: `you caught ${name}`, urgent: true, t: now });
  }
  return out;
}

/** within this many tiles a fight or a wound is urgent for a bystander */
export const FIGHT_NEAR_TILES = 5;

/**
 * The server's PJ (server.cpp: sent only to the target when someone with a weapon starts an attack on them, the same
 * moment it makes the target gasp; "killer 0" when the attacker gives up). Urgent for the target:
 * "<who> is coming to kill you (holding a Knife)"; "<who> is no longer coming at you" when it ends (not urgent).
 * `last`: per attacker, the round of the last event (no repeat within the same round).
 */
export function posseEvent(w: World, gd: GameData, killerId: number, targetId: number, last: Map<number, number>, round: number, now = Date.now(), ref: PersonRef = byId): Salient | null {
  const me = w.self;
  if (!me || killerId <= 0) return null;
  if (targetId === me.id) {
    if (last.get(killerId) === round) return null;
    last.set(killerId, round);
    const k = w.players.get(killerId);
    const weapon = k && k.held.id > 0 ? ` (holding ${withArticle(gd.name(k.held.id))})` : "";
    return { reason: `${ref(killerId)} is coming to kill you${weapon}`, urgent: true, t: now, key: `posse:${killerId}` };
  }
  if (targetId === 0 && last.has(killerId)) {
    last.delete(killerId);
    return { reason: `${ref(killerId)} is no longer coming at you`, urgent: false, t: now };
  }
  return null;
}

/**
 * The server's notice to bystanders (within 100 tiles), "X HAS JUST WOUNDED Y**WITH THE Z.": urgent when the victim
 * is within FIGHT_NEAR_TILES of us, else not: "X HAS JUST WOUNDED Y WITH THE Z (3 tiles away)".
 */
export function fightNoticeEvent(w: World, h: Heard, now = Date.now()): Salient | null {
  const me = w.self;
  if (!me || !h.notice) return null;
  const m = /^(.+?) HAS JUST WOUNDED (.+?)\s*(?:\/|:)?\s*WITH THE (.+?)\.?$/.exec(h.text.trim());
  if (!m) return null;
  const text = `${m[1]} HAS JUST WOUNDED ${m[2]} WITH THE ${m[3]}`;
  const victim = [...w.players.values()].find((p) => p.name === m[2].trim() && p.id !== me.id);
  if (!victim) return { reason: text, urgent: false, t: now };
  const [vx, vy] = w.posOf(victim), [mx, my] = w.posOf(me);
  const d = Math.max(Math.abs(vx - mx), Math.abs(vy - my));
  return { reason: `${text} (${d} tile${d === 1 ? "" : "s"} away)`, urgent: d <= FIGHT_NEAR_TILES, t: now };
}

/**
 * Someone else's wound appearing in their hands (the client draws it) within `radius` tiles: urgent within
 * FIGHT_NEAR_TILES, e.g. "#7 was wounded (Knife Wound), 2 tiles away". `seen`: per person, the wound last seen in their
 * hands (an event fires once per wound; someone who comes into view already wounded is noted silently).
 */
export function othersWoundEvents(w: World, gd: GameData, seen: Map<number, number>, radius: number, now = Date.now(), ref: PersonRef = byId): Salient[] {
  const me = w.self;
  if (!me) return [];
  const [mx, my] = w.posOf(me);
  const out: Salient[] = [];
  for (const p of w.players.values()) {
    if (p.id === me.id) continue;
    const [px, py] = w.posOf(p);
    const d = Math.max(Math.abs(px - mx), Math.abs(py - my));
    const wound = gd.condition(p.held.id)?.kind === "wound" ? p.held.id : 0;
    const before = seen.get(p.id);
    if (d > radius) {
      seen.delete(p.id);
      continue;
    }
    seen.set(p.id, wound);
    if (before === undefined || !wound || before === wound) continue;
    out.push({ reason: `${ref(p.id)} was wounded (${gd.name(wound)}), ${d} tile${d === 1 ? "" : "s"} away`, urgent: d <= FIGHT_NEAR_TILES, t: now });
  }
  return out;
}

export function isHungryBabyCry(text: string): boolean {
  return /^F+\b/i.test(text.trim()) && text.trim().length <= 3;
}

/** Speech worth waking for; null = not salient. */
export function speechEvent(w: World, h: Heard, now = Date.now(), ref: PersonRef = byId, resultHints = false): Salient | null {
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
    // RESULT_HINTS: a cry from a baby in a nursing woman's arms is not hunger news (its food doesn't drain while held)
    if (resultHints) {
      const carrier = w.carrierOf(sp!);
      const ca = carrier ? w.currentAge(carrier) : 0;
      const nursing = !!carrier && carrier.female && ca >= 14 && ca <= 40;
      if (carrier && carrier.id === me.id) {
        const text = nursing ? `${yourBaby(ref, sp!.id)} says "${h.text}" in your arms (you are nursing it: holding it is all it needs)` : `${yourBaby(ref, sp!.id)} says "${h.text}" in your arms (you can't nurse: only a woman aged 14 to 40 nurses a baby by holding it)`;
        return { reason: text, urgent: !nursing, t: now, key: `cry:${sp!.id}`, notWhileThinking: true };
      }
      if (carrier && nursing && d <= HEAR_RADIUS) return { reason: `${babyRef(ref, h.speakerId)} says "${h.text}" (in ${ref(carrier.id)}'s arms, being nursed)`, urgent: false, t: now };
      if (carrier && !nursing && mine) return { reason: `${yourBaby(ref, sp!.id)} says "${h.text}" (in ${ref(carrier.id)}'s arms, but ${ref(carrier.id)} can't nurse: only a woman aged 14 to 40 can)`, urgent: true, t: now, key: `cry:${sp!.id}` };
      if (carrier && !nursing && d <= HEAR_RADIUS && !iAmBaby) return { reason: `${babyRef(ref, h.speakerId)} says "${h.text}" (hungry, in ${ref(carrier.id)}'s arms; ${ref(carrier.id)} can't nurse)`, urgent: false, t: now };
    }
    if (mine) return { reason: `${yourBaby(ref, sp!.id)} says "${h.text}" (hungry; holding it nurses it)`, urgent: true, t: now, key: `cry:${sp!.id}`, ...(me.held.id === -sp!.id ? { notWhileThinking: true } : {}) };
    if (!iAmBaby && d <= HEAR_RADIUS) return { reason: `${babyRef(ref, h.speakerId)} says "${h.text}" (hungry) ${d} tiles away`, urgent: false, t: now };
    return null;
  }
  const first = me.name?.split(" ")[0];
  const named = !!first && new RegExp(`\\b${first.replace(/[^A-Za-z]/g, "")}\\b`, "i").test(h.text);
  if (iAmBaby) {
    // a baby only cares about its mother (or carrier) and its own name
    const carrier = w.carrierOf(me);
    if (named || me.ancestors[0] === h.speakerId || carrier?.id === h.speakerId) return { reason: `${ref(h.speakerId)} spoke to you`, urgent: false, t: now, addressed: true };
    return null;
  }
  if (named) return { reason: `${ref(h.speakerId)} said your name`, urgent: false, t: now, addressed: true };
  // family: our own child or mother (or whoever carries us) speaking is meant for us as far as waiting goes; the reason
  // stays "spoke nearby" so the text is unchanged
  const family = mine || me.ancestors[0] === h.speakerId || w.carrierOf(me)?.id === h.speakerId;
  if (d <= HEAR_RADIUS && !spBaby) return { reason: `${ref(h.speakerId)} spoke nearby`, urgent: false, t: now, ...(family ? { addressed: true } : {}) };
  return null;
}

export function birthEvent(w: World, p: Player, now = Date.now(), ref: PersonRef = byId): Salient | null {
  if (w.selfId != null && p.ancestors[0] === w.selfId) return { reason: `you gave birth to ${ref(p.id)}: pick the baby up now, and name her or him while you hold the baby by saying "YOU ARE <FIRST NAME>"`, urgent: true, t: now };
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

/** "baby #7" (or "baby LYRA") for someone known; a stranger's description already says "a baby girl" */
function babyRef(ref: PersonRef, id: number): string {
  const r = ref(id);
  return /^(a|an|the|your) |^someone$/.test(r) ? r : `baby ${r}`;
}

/** "your baby #7"; without ids (PERSON_NAMES) "your baby LYRA", "your baby (the baby girl with the red poppy)" */
function yourBaby(ref: PersonRef, id: number): string {
  const r = ref(id);
  if (r === "your baby") return r;
  if (r.startsWith("#")) return `your baby #${id}`;
  return /^(a|an|the) |^someone$/.test(r) ? `your baby (${r})` : `your baby ${r}`;
}

/** per kind of dangerous animal: the round and the distance when the agent was last warned */
export type DangerAlerts = Map<string, { round: number; d: number }>;

const COMPASS: Record<string, string> = { N: "north", S: "south", E: "east", W: "west", NE: "north-east", NW: "north-west", SE: "south-east", SW: "south-west" };

/**
 * A dangerous animal (one that can wound: GameData.dangerRadius, from the game's deadlyDistance on animals that move:
 * wolf, bear, boar, snake, mosquito swarm, ...) within `radius` tiles: one urgent event per kind, the nearest, e.g.
 * "a wolf is 4 tiles away to the east, at (12, -3)". It cuts a walk short and ends the rest of an action list. Per kind,
 * once warned it is repeated after `cooldownRounds` rounds, or at once when that kind comes at least 2 tiles closer
 * than when it was last warned; an animal that chases people (GameData.animalMove) within its jump
 * (ANIMAL_JUMP_TILES) is repeated every round it stays there. `round` counts the run's turns (the turn clock's rounds,
 * or decision cycles of wall time), so it advances while the agent walks, waits or thinks. `alerts` is updated in
 * place. radius 0 = off.
 */
export function dangerEvents(w: World, gd: GameData, alerts: DangerAlerts, round: number, o: { radius: number; cooldownRounds: number; thinking?: boolean; from?: [number, number] | null }, now = Date.now()): Salient[] {
  const me = w.self;
  if (!me || o.radius <= 0) return [];
  // `from` (TRACE_FORMAT): where she is on a walk under way; World.self's x,y is the end of the leg until she arrives
  const [mx, my] = (o.from ?? w.posOf(me)).map(Math.round) as [number, number];
  const nearest = new Map<string, { d: number; x: number; y: number; chase: boolean }>();
  for (let dy = -o.radius; dy <= o.radius; dy++)
    for (let dx = -o.radius; dx <= o.radius; dx++) {
      const id = w.objAt(mx + dx, my + dy).id;
      if (!(id > 0) || !(gd.dangerRadius(id) > 0)) continue;
      const kind = gd.name(id).toLowerCase();
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      const cur = nearest.get(kind);
      if (!cur || d < cur.d) nearest.set(kind, { d, x: mx + dx, y: my + dy, chase: gd.animalMove(id) === "chase" });
    }
  const out: Salient[] = [];
  for (const [kind, n] of nearest) {
    const prev = alerts.get(kind);
    // a thinker (thinkturn.ts) can't start with one within the radius, so any there now is news: always due
    const due = o.thinking || !prev || round - prev.round >= o.cooldownRounds || n.d <= prev.d - 2 || (n.chase && n.d <= ANIMAL_JUMP_TILES && round !== prev.round);
    if (!due) continue;
    alerts.set(kind, { round, d: n.d });
    const where = n.d === 0 ? "right here" : `${n.d} tile${n.d === 1 ? "" : "s"} away to the ${COMPASS[compass(n.x - mx, n.y - my)]}`;
    out.push({ reason: `${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} is ${where}, at (${n.x}, ${n.y})`, urgent: true, t: now, key: `danger:${kind}`, d: n.d });
  }
  return out;
}

/** "N", "SE", ... as observe.ts direction() names it (y grows to the north) */
function compass(dx: number, dy: number): string {
  const ns = Math.abs(dy) * 2 >= Math.abs(dx) ? (dy > 0 ? "N" : dy < 0 ? "S" : "") : "";
  const ew = Math.abs(dx) * 2 >= Math.abs(dy) ? (dx > 0 ? "E" : dx < 0 ? "W" : "") : "";
  return ns + ew;
}

/** dangerous animals within `radius` tiles now: "danger:<kind>" (the dangerEvents key) -> the nearest one's distance */
export function dangerKeysNear(w: World, gd: GameData, radius: number): Map<string, number> {
  const out = new Map<string, number>();
  const me = w.self;
  if (!me || radius <= 0) return out;
  const [mx, my] = w.posOf(me).map(Math.round) as [number, number];
  for (let dy = -radius; dy <= radius; dy++)
    for (let dx = -radius; dx <= radius; dx++) {
      const id = w.objAt(mx + dx, my + dy).id;
      if (!(id > 0) || !(gd.dangerRadius(id) > 0)) continue;
      const k = `danger:${gd.name(id).toLowerCase()}`;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      if (!out.has(k) || d < out.get(k)!) out.set(k, d);
    }
  return out;
}
