// What the trace format's world messages say (TRACE_FORMAT=1; docs/trace-format.md): the look, the closing line
// "Hands: ... Food: N of M. Heat: ...", what is new in view, what happened meanwhile, the results of actions as plain
// sentences, name targeting, what she has seen (for recall) and the notices told once. Pure functions over the
// character's own World: nothing here knows more than her client was sent.

import type { World, Player, Heard, SeenEvent } from "../game/world.ts";
import { withArticle, type GameData } from "../game/gameData.ts";
import { handFood } from "../game/body.ts";
import { walkBack, search } from "../game/search.ts";
import { BIOMES, conditionLine, thingName, THINKING_MARK } from "./observe.ts";
import { heatWord, personAge } from "./compact.ts";
import { sexWord, type PeopleView } from "./people.ts";
import { BABY_FEEDING_LEVEL, fedSecondsLeft, nurses } from "./babycare.ts";
import { isHungryBabyCry } from "./salience.ts";
import { turnsTextWall, type TurnClock } from "./turns.ts";
import { MAX_PEOPLE, PEOPLE_RADIUS, VIEW_RADIUS } from "../config.ts";
import { SPEECH_RADIUS_TILES } from "./prompt.ts";
import type { Action } from "./reply.ts";
import { stepFailed } from "./steps.ts";
import type { KeptEntry } from "./kept.ts";

export type Pos = [number, number];

const dist = (a: Pos, b: Pos) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** a sentence: capitalised, ending with a full stop (or the mark it already has) */
const sentence = (s: string) => {
  const t = s.trim();
  return t ? cap(/[.!?]"?$/.test(t) ? t : `${t}.`) : "";
};
const tiles = (n: number) => `${n} tile${n === 1 ? "" : "s"}`;
const turnsN = (n: number) => `${n} turn${n === 1 ? "" : "s"}`;

/** "north-east", "south", ... ("" on the same tile) */
export function compass(from: Pos, to: Pos): string {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const ns = Math.abs(dy) * 2 >= Math.abs(dx) ? (dy > 0 ? "north" : dy < 0 ? "south" : "") : "";
  const ew = Math.abs(dx) * 2 >= Math.abs(dy) ? (dx > 0 ? "east" : dx < 0 ? "west" : "") : "";
  return ns && ew ? `${ns}-${ew}` : ns || ew;
}

/** a thing's place from where she stands: "1 north", "here" */
export function thingWhere(from: Pos, to: Pos): string {
  const d = dist(from, to);
  return d === 0 ? "here" : `${d} ${compass(from, to)}`;
}

/** a person's place: "8 tiles east", "beside you" */
export function personWhere(from: Pos, to: Pos): string {
  const d = dist(from, to);
  return d <= 1 ? "beside you" : `${tiles(d)} ${compass(from, to)}`;
}

/** a place further off, as recall gives it: "at (-297, 442), 7 tiles south-east" */
export function placeWhere(from: Pos, to: Pos): string {
  const d = dist(from, to);
  return `at (${to[0]}, ${to[1]})${d ? `, ${tiles(d)} ${compass(from, to)}` : ", where you stand"}`;
}

/** a thing's name as the messages show it */
export function shownName(name: string): string {
  return name.replace(/ \(with branch\)/i, " with a branch");
}

/** What a view function needs: the character's world and how she knows people. */
export interface ViewCtx {
  w: World;
  gd: GameData;
  pv: PeopleView;
  clock: TurnClock;
  flowerOf?: (id: number) => string | null;
  thinking?: (id: number) => boolean;
  resultHints?: boolean;
  /**
   * the food of another character whose mind runs in this same process, as its own client was told it (null: not one
   * of ours, or not known). Used only to say that a baby is hungry: the game shows nobody another's food.
   */
  foodOf?: (id: number) => { food: number; cap: number } | null;
}

export interface Thing {
  x: number;
  y: number;
  id: number;
  name: string;
  d: number;
}

/** every thing within `radius` of her, nearest first */
export function thingsAround(c: ViewCtx, radius = VIEW_RADIUS): Thing[] {
  const me = c.w.self;
  if (!me) return [];
  const pos = c.w.posOf(me);
  const out: Thing[] = [];
  for (let dy = -radius; dy <= radius; dy++)
    for (let dx = -radius; dx <= radius; dx++) {
      const x = pos[0] + dx, y = pos[1] + dy;
      const cell = c.w.cell(x, y);
      if (!cell || !cell.obj.id) continue;
      out.push({ x, y, id: cell.obj.id, name: shownName(thingName(c.w, c.gd, c.pv, x, y)), d: Math.max(Math.abs(dx), Math.abs(dy)) });
    }
  return out.sort((a, b) => a.d - b.d || (a.x - pos[0]) ** 2 + (a.y - pos[1]) ** 2 - ((b.x - pos[0]) ** 2 + (b.y - pos[1]) ** 2));
}

/** everyone else within PEOPLE_RADIUS, nearest first (a baby in her own arms included) */
export function peopleAround(c: ViewCtx): Player[] {
  const me = c.w.self;
  if (!me) return [];
  const pos = c.w.posOf(me);
  return [...c.w.players.values()].filter((p) => p.id !== me.id && dist(pos, c.w.posOf(p)) <= PEOPLE_RADIUS).sort((a, b) => dist(pos, c.w.posOf(a)) - dist(pos, c.w.posOf(b)));
}

/** "your daughter", "your baby", "your mother", ... or null for someone who is no close relation */
export function relationWord(w: World, p: Pick<Player, "id" | "ancestors" | "eveId" | "female">, age: number): string | null {
  const me = w.self;
  if (!me) return null;
  if (me.ancestors[0] === p.id) return "your mother";
  if (p.ancestors[0] === me.id) return age < 3 ? "your baby" : p.female == null ? "your child" : p.female ? "your daughter" : "your son";
  if (me.ancestors[1] && me.ancestors[1] === p.id) return "your grandmother";
  if (p.ancestors[1] === me.id) return "your grandchild";
  if (me.ancestors[0] && p.ancestors[0] === me.ancestors[0]) return p.female == null ? "your sibling" : p.female ? "your sister" : "your brother";
  if (me.eveId && p.eveId === me.eveId) return "your family";
  return null;
}

/** a name without her own family's name: someone of her family is called by their own name ("LENA II") */
export function familyShort(c: ViewCtx, name: string): string {
  const me = c.w.self;
  const fam = me ? c.w.familySurname(me) : null;
  return fam && name.length > fam.length + 1 && name.toUpperCase().endsWith(` ${fam.toUpperCase()}`) ? name.slice(0, -fam.length - 1) : name;
}

/** a person in a few words: "LENA II", "your baby", "the woman with the white poppy" */
export function shortRef(c: ViewCtx, id: number, fallback = "someone"): string {
  if (id === c.w.selfId) return "you";
  const p = c.w.players.get(id);
  if (!p) return familyShort(c, c.pv.ref(id, fallback));
  const name = c.pv.knownName(p);
  if (name) return familyShort(c, name);
  const rel = relationWord(c.w, p, c.w.currentAge(p));
  if (rel && rel !== "your family") return rel;
  return c.pv.shortDescribe(p);
}

/** a person as the look lists them, without their place: "LENA II (your daughter, 4, orange iris in hair)", "A woman, 23, with a white poppy" */
export function personName(c: ViewCtx, p: Player): string {
  const age = c.w.currentAge(p);
  const name = c.pv.knownName(p);
  const rel = relationWord(c.w, p, age);
  const flower = c.flowerOf?.(p.id) ?? null;
  const fl = flower ? `${flower} in hair` : null;
  if (name) return `${familyShort(c, name)} (${[rel, personAge(age), fl].filter(Boolean).join(", ")})`;
  if (rel && rel !== "your family") return `${cap(rel)} (${[rel === "your baby" ? (p.female == null ? null : p.female ? "girl" : "boy") : null, personAge(age), fl, "no name yet"].filter(Boolean).join(", ")})`;
  return cap(c.pv.describe(p));
}

/** One person of the look: who, where, and what they are doing. */
export function personText(c: ViewCtx, p: Player): string {
  const w = c.w, me = w.self!;
  const pos = w.posOf(me), at = w.posOf(p);
  const age = w.currentAge(p);
  const carrier = w.carrierOf(p);
  const mine = p.ancestors[0] === me.id;
  let where: string;
  if (carrier?.id === me.id) where = "in your arms";
  else if (carrier) where = `in the arms of ${shortRef(c, carrier.id)}, ${personWhere(pos, at)}`;
  else where = age < 3 && dist(pos, at) <= 1 ? "on the ground beside you" : age < 3 ? `on the ground ${personWhere(pos, at)}` : personWhere(pos, at);
  const bits: string[] = [];
  // (someone on their feet and not walking is standing: not said, to keep the line short)
  if (!carrier && age >= 3 && (c.thinking?.(p.id) || w.isWalking(p))) bits.push(c.thinking?.(p.id) ? THINKING_MARK : "walking");
  if (p.held.id < 0) {
    // the one carried is named in a few words (and is "you" when it is her); a carried person has no line of their own
    bits.push(`carrying ${-p.held.id === me.id ? "you" : w.players.has(-p.held.id) ? shortRef(c, -p.held.id) : "a baby"}`);
  } else if (p.held.id > 0) {
    const k = c.gd.condition(p.held.id);
    bits.push(k ? (k.kind === "wound" ? "wounded" : k.kind === "sickness" ? "sick" : `holding ${withArticle(c.gd.name(p.held.id))}`) : `holding ${withArticle(c.gd.describeStack(p.held))}`);
  }
  if (p.dying && !c.gd.condition(p.held.id)) bits.push("dying");
  // a baby's food: hungry when its own client says so (or, for her own baby, when her estimate has run out)
  const hungry = age < 3 ? babyHungry(c, p) : null;
  if (mine && age < 3 && c.resultHints && nurses(w, me)) {
    if (carrier?.id === me.id) bits.push("fed while you hold " + (p.female === false ? "him" : "her"));
    else if (!nurses(w, carrier)) {
      const left = fedSecondsLeft(w, p.id);
      if (hungry) bits.push("crying with hunger");
      else if (left != null && left > 0) bits.push(`full for ${turnsTextWall(left, c.clock)}`);
      else if (left != null && hungry == null) bits.push("getting hungry");
    }
  } else if (hungry && !nurses(w, carrier)) bits.push("crying with hunger");
  const who = personName(c, p);
  return `${who}${who.endsWith(")") ? " " : ", "}${where}${bits.length ? `, ${bits.join(", ")}` : ""}.`;
}

/**
 * Is this baby (under 3) hungry, that is, at the food where a nursing woman's pick-up feeds it (server
 * babyFeedingLevel, 2 or lower)? From the baby's own food when its mind runs in this process (ViewCtx.foodOf); null =
 * not known. (Her own estimate from her last pick-up, agent/babycare.ts, is told as an estimate: "will be getting
 * hungry"; a food cry heard from a baby whose food is not known counts as hunger in babyLines.)
 */
export function babyHungry(c: ViewCtx, p: Player): boolean | null {
  const w = c.w;
  if (nurses(w, w.carrierOf(p))) return false;
  const f = c.foodOf?.(p.id);
  return f ? f.food <= BABY_FEEDING_LEVEL : null;
}

/** a sound a baby makes for food: "F", "FF", "FE", "FEE", "FEED", "FOOD" */
export function isFoodCry(text: string): boolean {
  return /^(F+E*D?|FOOD)[.!?]*$/i.test(text.trim());
}

const KIN = /^(?:(my|your|our|the|her|his) )?(?:(?:own|little|new|newborn|small) )*(baby|newborn|infant|child|kid|daughter|son|little one|girl|boy)(?: (girl|boy|daughter|son|child))?$/;

export type KinChoice = { kind: "one"; id: number } | { kind: "several"; people: Player[] } | { kind: "none" };

/**
 * The person that words like "your baby", "my baby", "baby", "my daughter", "my son" or "my child" mean among `people`
 * (those in view, nearest first): her own child first; "baby" with none of her own in view is the one baby in view.
 * Several fit: none is chosen and they are returned, so the refusal can say which. Words that are not of this kind: none.
 */
export function kinTarget(c: ViewCtx, text: string, people: readonly Player[]): KinChoice {
  const me = c.w.self;
  const m = KIN.exec(text.toLowerCase().replace(/[^a-z]+/g, " ").trim());
  if (!me || !m) return { kind: "none" };
  const [, poss, word, extra] = m;
  const own = poss === "my" || poss === "your" || poss === "our";
  // "the girl" and "boy" are descriptions, not kin words
  if ((word === "girl" || word === "boy") && !own) return { kind: "none" };
  const sexed = [extra, word].find((x) => /^(daughter|girl|son|boy)$/.test(x ?? ""));
  const sex = sexed ? /^(daughter|girl)$/.test(sexed) : null;
  const baby = /^(baby|newborn|infant|little one)$/.test(word);
  const fits = (p: Player) => sex == null || p.female == null || p.female === sex;
  const youngest = (ps: Player[]) => {
    const babies = ps.filter((p) => c.w.currentAge(p) < 3);
    const small = ps.filter((p) => c.w.currentAge(p) < 5);
    return baby ? (babies.length ? babies : small) : ps;
  };
  const pick = (ps: Player[]): KinChoice => (ps.length === 1 ? { kind: "one", id: ps[0].id } : ps.length ? { kind: "several", people: ps } : { kind: "none" });
  const mine = youngest(people.filter((p) => p.ancestors[0] === me.id && fits(p)));
  if (mine.length || own || !baby) return pick(mine);
  return pick(people.filter((p) => c.w.currentAge(p) < 3 && fits(p)));
}

/** her own child in words that say which: "ELIRA", "your baby girl with the pink iris" */
export function childRef(c: ViewCtx, p: Player): string {
  const name = c.pv.knownName(p);
  if (name) return familyShort(c, name);
  const rel = relationWord(c.w, p, c.w.currentAge(p)) ?? "the child";
  const flower = c.flowerOf?.(p.id) ?? null;
  const sex = rel === "your baby" ? (p.female == null ? "" : p.female ? " girl" : " boy") : "";
  return `${rel}${sex}${flower ? ` with the ${flower}` : ""}`;
}

/**
 * What a naming phrase did, and where the child is: "You named your baby ELIRA. She is on the ground 1 tile east, not in
 * your arms." (a mother who names with empty arms must not think she holds the child). null if the one named is gone.
 */
export function namedText(c: ViewCtx, ids: readonly number[]): string | null {
  const w = c.w, me = w.self;
  const p = ids.length ? w.players.get(ids[0]) : undefined;
  if (!me || !p) return null;
  const full = c.pv.knownName(p) ?? p.name ?? w.names.get(p.id) ?? null;
  if (!full) return null;
  const name = familyShort(c, full);
  const age = w.currentAge(p);
  const rel = p.ancestors[0] === me.id ? relationWord(w, p, age) : null;
  const she = p.female === false ? "He" : "She";
  const pos = w.posOf(me), at = w.posOf(p);
  const d = dist(pos, at);
  const spot = d === 0 ? "at your feet" : `${tiles(d)} ${compass(pos, at)}`;
  const carrier = w.carrierOf(p);
  const where = carrier?.id === me.id ? `${she} is in your arms.` : carrier ? `${she} is in the arms of ${shortRef(c, carrier.id)}, ${spot}.` : age < 3 ? `${she} is on the ground ${spot}, not in your arms.` : `${she} is ${spot}.`;
  return `${rel ? `You named ${rel} ${name}.` : `This named ${name}.`} ${where}`;
}

/** what the harness has told her about babies' hunger (kept with the life): per baby, the round it was last told */
export interface BabyTold {
  /** baby id -> the round she was last told it is crying with hunger (absent: not hungry, or not told yet) */
  cry: Record<string, number>;
  /** baby id -> the moment (World.now) it was set down for which "will be getting hungry" was told */
  ground: Record<string, number>;
}

/** rounds between two tellings of the same hungry baby: to its mother, and to another adult */
export const CRY_EVERY_MOTHER = 3;
export const CRY_EVERY_OTHER = 5;

/**
 * The lines about hungry babies due with this message (docs/trace-format.md "A hungry baby"), and the sounds they
 * replace. A woman is told when her own baby under 3 becomes hungry, wherever she is, and again every CRY_EVERY_MOTHER
 * rounds while it stays hungry within hearing; any other adult within hearing gets a shorter line every CRY_EVERY_OTHER
 * rounds. A sound a hungry baby makes (a word, a face) is heard as that crying, at once, and is not quoted. When her
 * estimate of how long her baby stays full on the ground runs out she is told once. Nothing is marked here: the caller
 * keeps `cry` and `ground` once the message is answered.
 */
export function babyLines(c: ViewCtx, told: BabyTold, i: { heard: readonly Heard[]; seen: readonly SeenEvent[]; round: number }): { lines: string[]; heard: Set<Heard>; seen: Set<SeenEvent>; cry: Record<string, number>; ground: Record<string, number> } {
  const w = c.w, me = w.self;
  const out = { lines: [] as string[], heard: new Set<Heard>(), seen: new Set<SeenEvent>(), cry: { ...told.cry }, ground: { ...told.ground } };
  if (!me) return out;
  const myAge = w.currentAge(me);
  const pos = w.posOf(me);
  for (const k of Object.keys(out.cry)) if (!w.players.has(Number(k))) delete out.cry[k];
  for (const k of Object.keys(out.ground)) if (!w.players.has(Number(k))) delete out.ground[k];
  if (myAge < 3) return out;
  for (const p of w.players.values()) {
    if (p.id === me.id || w.currentAge(p) >= 3) continue;
    const key = String(p.id);
    const mine = p.ancestors[0] === me.id;
    const at = w.posOf(p);
    const d = dist(pos, at);
    const hears = d <= SPEECH_RADIUS_TILES;
    const carrier = w.carrierOf(p);
    const said = i.heard.filter((h) => h.speakerId === p.id && !h.notice && !h.read);
    const faces = i.seen.filter((e) => e.kind === "emote" && e.people[0]?.id === p.id);
    const state = babyHungry(c, p);
    // its food is known (its mind runs here): hunger is said from that food alone. Not known: a food cry is the only
    // sign, and it is worded as a cry ("crying for food"), not as a fact
    const byCry = state == null && !nurses(w, carrier) && said.some((h) => isFoodCry(h.text));
    const hungry = state === true || byCry;
    const crying = byCry ? "crying for food" : "crying with hunger";
    const her = p.female === false ? "him" : "her";
    const she = p.female === false ? "He" : "She";
    if (!hungry) {
      delete out.cry[key];
      // her own baby on the ground: her estimate of how long it stays full has run out (told once per time set down)
      const rec = w.babyCare.get(p.id);
      const left = fedSecondsLeft(w, p.id);
      if (mine && rec?.downAt != null && left != null && left <= 0 && out.ground[key] !== rec.downAt && nurses(w, me)) {
        out.ground[key] = rec.downAt;
        out.lines.push(`${cap(childRef(c, p))} has been on the ground for ${turnsTextWall((w.now() - rec.downAt) / 1000, c.clock)} and will be getting hungry.`);
      }
      continue;
    }
    if (!mine && myAge < 14) continue;
    // what it said and the faces it made are the crying
    for (const h of said) out.heard.add(h);
    for (const e of faces) out.seen.add(e);
    const last = out.cry[key];
    const sound = hears && said.length + faces.length > 0;
    const due = last == null ? mine || hears : hears && (sound ? i.round !== last : i.round - last >= (mine ? CRY_EVERY_MOTHER : CRY_EVERY_OTHER));
    if (!due) continue;
    out.cry[key] = i.round;
    const rec = w.babyCare.get(p.id);
    if (mine && rec?.downAt != null) out.ground[key] = rec.downAt;
    const inArms = carrier?.id === me.id;
    const where = inArms ? "in your arms" : carrier ? `in the arms of ${shortRef(c, carrier.id)}, ${personWhere(pos, at)}` : personWhere(pos, at);
    if (!mine) {
      out.lines.push(`${cap(shortRef(c, p.id))} is ${crying}, ${where}.`);
      continue;
    }
    const name = c.pv.knownName(p);
    const who = name ? `Your baby ${familyShort(c, name)}` : "Your baby";
    const first = `${who} is ${hears ? crying : "hungry"}, ${where}.`;
    const next = !nurses(w, me) ? `You cannot nurse ${her}: a woman of 14 to 40 must pick ${her} up.` : inArms ? "" : carrier ? `${she} is not fed there. Only a woman of 14 to 40 feeds ${her} by picking ${her} up.` : `Pick ${her} up to feed ${her}.`;
    out.lines.push(next ? `${first} ${next}` : first);
  }
  return out;
}

/** a description that begins a clause, not a sentence ("A woman, 23" -> "a woman, 23"); names keep their capitals */
function lower(s: string): string {
  return /^(A|An|The|Your) /.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

/** things grouped by name, nearest of each: "Stone 1 north. 3 Wild Onion, nearest 4 north-east." */
export function thingsText(pos: Pos, things: readonly Thing[], maxKinds = 60): string {
  const groups = new Map<string, { t: Thing; n: number }>();
  for (const t of things) {
    const g = groups.get(t.name);
    if (g) g.n++;
    else groups.set(t.name, { t, n: 1 });
  }
  const all = [...groups.values()];
  const out = all.slice(0, maxKinds).map((g) => (g.n > 1 ? `${g.n} ${g.t.name}, nearest ${thingWhere(pos, [g.t.x, g.t.y])}.` : `${g.t.name} ${thingWhere(pos, [g.t.x, g.t.y])}.`));
  if (all.length > maxKinds) out.push(`And ${all.length - maxKinds} more kind${all.length - maxKinds === 1 ? "" : "s"} of thing: look shows them all.`);
  return out.join(" ");
}

const RESOURCE_RADIUS = 20;
/** the kinds of thing a look gives with their distance and direction (the nearest); the rest are named only */
export const LOOK_NEAR_KINDS = 8;

/**
 * The look: where she is, the people, the things close by, the nearest water and fire (docs/trace-format.md section 3).
 * It is the whole of the `look` tool's result and part of the opening message.
 */
export function lookText(c: ViewCtx): string {
  const w = c.w, me = w.self;
  if (!me) return "You have no body yet.";
  const pos = w.posOf(me);
  const here = w.cell(pos[0], pos[1]);
  const carrier = w.carrierOf(me);
  const L: string[] = [];
  L.push(`You are at (${pos[0]}, ${pos[1]}) on ${here ? BIOMES[here.biome] ?? "strange ground" : "unknown ground"}${here?.floor ? `, on ${c.gd.name(here.floor)}` : ""}${carrier ? `, in the arms of ${shortRef(c, carrier.id)}` : ""}.`);
  const cond = conditionLine(w, c.gd, me, c.clock);
  if (cond) L.push(cond);
  if (w.homesick) L.push("You feel homesick: you are outside your family's homeland.");
  // someone in another person's arms is told on that person's line ("carrying LENA III"), not twice
  const people = peopleAround(c).filter((p) => {
    const by = w.carrierOf(p);
    return !by || by.id === me.id;
  });
  L.push(people.length ? `People: ${people.slice(0, MAX_PEOPLE).map((p) => personText(c, p)).join(" ")}${people.length > MAX_PEOPLE ? ` And ${people.length - MAX_PEOPLE} more.` : ""}` : "People: nobody in view.");
  // the nearest kinds with their place; the kinds beyond them by name only (any of them can be walked to by name)
  const things = thingsAround(c);
  const kinds = [...new Set(things.map((t) => t.name))];
  const near = new Set(kinds.slice(0, LOOK_NEAR_KINDS));
  L.push(things.length ? `Close by: ${thingsText(pos, things.filter((t) => near.has(t.name)))}` : "Close by: nothing.");
  if (kinds.length > LOOK_NEAR_KINDS) L.push(`Farther off: ${kinds.slice(LOOK_NEAR_KINDS).join(", ")}.`);
  let water: Thing | null = null, fire: Thing | null = null;
  for (const t of thingsAround(c, RESOURCE_RADIUS)) {
    if (!water && c.gd.isWaterSource(t.id)) water = t;
    if (!fire && c.gd.heatOf(t.id) > 0 && !c.gd.isPerson(t.id)) fire = t;
    if (water && fire) break;
  }
  L.push(water ? `Water: ${c.gd.name(water.id)} ${thingWhere(pos, [water.x, water.y])}.` : "Water: none in view.");
  if (fire) L.push(`Warmth: ${c.gd.name(fire.id)} ${thingWhere(pos, [fire.x, fire.y])}.`);
  return L.join("\n");
}

/** what she holds, for the closing line: "empty", "Stone", "LENA III (your baby)" */
export function handsText(c: ViewCtx): string {
  const me = c.w.self;
  if (!me || me.held.id === 0) return "empty";
  if (me.held.id < 0) {
    const b = c.w.players.get(-me.held.id);
    if (!b) return "a baby";
    const name = c.pv.knownName(b);
    const rel = relationWord(c.w, b, c.w.currentAge(b));
    return name ? `${familyShort(c, name)}${rel && rel !== "your family" ? ` (${rel})` : ""}` : rel && rel !== "your family" ? rel : lower(c.pv.describe(b));
  }
  const k = c.gd.condition(me.held.id);
  if (k) return `taken by ${k.kind === "mark" ? "the" : `a ${k.kind}:`} ${c.gd.name(me.held.id)}`;
  return c.gd.describeStack(me.held);
}

/** The closing line of every world message: hands, food and heat as they are now. */
export function statusLine(c: ViewCtx): string {
  const w = c.w;
  return `Hands: ${handsText(c)}. Food: ${w.food} of ${w.foodCapacity}. Heat: ${heatWord(w.heat)}.`;
}

/** Who she is, for the opening: "You are LENA KRETZSCHMER, 23, the first of the Kretzschmer family. You wear a purple lily in your hair." */
export function identityText(c: ViewCtx): string {
  const w = c.w, me = w.self!;
  const age = w.currentAge(me);
  const eve = me.ancestors.length === 0;
  const fam = w.familySurname(me);
  const family = fam ? `the ${fam[0]}${fam.slice(1).toLowerCase()} family` : "your family";
  const name = me.name ?? w.names.get(me.id) ?? null;
  const years = age < 1 ? "a newborn" : String(Math.floor(age + 1e-9));
  const of = eve ? `the first of ${family}` : fam ? `of ${family}` : null;
  const who = name ? `You are ${name}, ${years}${of ? `, ${of}` : ""}.` : `You are ${age < 3 ? `${withArticle(sexWord(me.female, age))}${age < 1 ? ", newborn" : `, ${years}`}` : `${withArticle(sexWord(me.female, age))}, ${years}`}${of ? `, ${of}` : ""}. You have no first name yet.`;
  const flower = c.flowerOf?.(me.id);
  return `${who}${flower ? ` You wear ${withArticle(flower)} in your hair.` : ""}`;
}

/** who she is, her goal if she has one, and one look, with the closing line: the body of an opening message */
export function snapText(c: ViewCtx, goalLine: string | null = null): string {
  return `${identityText(c)}\n${goalLine ? `${goalLine}\n` : ""}${lookText(c)}\n\n${statusLine(c)}`;
}

// --- what is new in view

/** what she has in view now, as keys: a thing on its tile, a person */
export function viewKeys(c: ViewCtx): string[] {
  return [...thingsAround(c).map((t) => `${t.x},${t.y}:${t.name}`), ...peopleAround(c).map((p) => `p:${p.id}`)];
}

/** the names of the kinds of thing in view now (what a look tells her) */
export function kindsInView(c: ViewCtx): string[] {
  return [...new Set(thingsAround(c).map((t) => t.name))];
}

/**
 * "Now in view: ...": the people in view now who were not at her last message, and of the things newly in view (she
 * moved, or they arrived or were put down) the kinds she has not been told of in this window, at most `maxKinds`,
 * nearest first, then how many more kinds there are. A thing she put down herself is said when she comes back to it
 * ("where you left it"), not when she has just put it down. `told`: the kinds she has been told of. Returns the line
 * (null: nothing to say) and the kinds it named.
 */
export function newInView(c: ViewCtx, before: readonly string[] | null, told: readonly string[] = [], maxKinds = 5): { text: string | null; kinds: string[] } {
  const me = c.w.self;
  if (!me || !before) return { text: null, kinds: [] };
  const had = new Set(before), known = new Set(told);
  const pos = c.w.posOf(me);
  const people = peopleAround(c).filter((p) => me.held.id !== -p.id && !had.has(`p:${p.id}`) && !c.w.carrierOf(p));
  const fresh = thingsAround(c).filter((t) => !had.has(`${t.x},${t.y}:${t.name}`));
  // (a tree she took a branch from was last changed by her too, but she did not leave it there)
  const own = fresh.filter((t) => c.w.cell(t.x, t.y)?.by === me.id && !c.gd.get(t.id)?.permanent);
  const others = fresh.filter((t) => !own.includes(t) && !known.has(t.name));
  const groups = new Map<string, { t: Thing; n: number }>();
  for (const t of others) {
    const g = groups.get(t.name);
    if (g) g.n++;
    else groups.set(t.name, { t, n: 1 });
  }
  const all = [...groups.values()];
  const out: string[] = people.slice(0, 6).map((p) => personText(c, p));
  // her own things, when she is back in sight of them (not the thing she has just put down beside her)
  for (const t of own.filter((x) => x.d > 1).slice(0, 3)) out.push(`${t.name} ${thingWhere(pos, [t.x, t.y])}, where you left it.`);
  for (const g of all.slice(0, maxKinds)) out.push(g.n > 1 ? `${g.n} ${g.t.name}, nearest ${thingWhere(pos, [g.t.x, g.t.y])}.` : `${g.t.name} ${thingWhere(pos, [g.t.x, g.t.y])}.`);
  const more = all.length - maxKinds;
  if (more > 0) out.push(`And ${more} more kind${more === 1 ? "" : "s"} of thing: look shows them all.`);
  return { text: out.length ? `Now in view: ${out.join(" ")}` : null, kinds: all.slice(0, maxKinds).map((g) => g.t.name) };
}

// --- meanwhile

/** a heard line as a clause: `LENA III cried "F", 4 tiles south-west.` */
export function heardText(c: ViewCtx, h: Heard): string | null {
  const w = c.w, me = w.self;
  if (!me) return null;
  if (h.speakerId === me.id) return h.read ? `You read aloud${h.readFrom ? ` from the ${h.readFrom}` : ""}: "${h.spoken ?? h.text}".` : null;
  if (h.notice) return sentence(h.text);
  const pos = w.posOf(me);
  const sp = h.speakerId != null ? w.players.get(h.speakerId) : undefined;
  if (h.speakerId == null) return sentence(`Words came from ${thingWhere(pos, [h.x, h.y])}: ${c.pv.quotedSpeech(h)}`);
  const who = shortRef(c, h.speakerId);
  const where = sp ? (me.held.id === -sp.id ? "in your arms" : w.carrierOf(me)?.id === sp.id ? "holding you" : personWhere(pos, w.posOf(sp))) : null;
  // a baby's food cry: "cried", unless its food is known and it is fed. Then it is speech, and its mother is told she is not hungry
  const cry = !h.read && !!sp && w.currentAge(sp) < 3 && isFoodCry(h.text);
  const fed = cry && babyHungry(c, sp!) === false;
  const verb = h.read ? `read aloud${h.readFrom ? ` from the ${h.readFrom}` : ""}:` : cry && !fed ? "cried" : "said";
  const notHungry = fed && sp!.ancestors[0] === me.id ? ` ${sp!.female === false ? "He" : "She"} is not hungry.` : "";
  return `${cap(who)} ${verb} ${c.pv.quotedSpeech(h).replace(/ \[game: this named (.*)\]$/, " (this named $1)")}${where ? `, ${where}` : ""}.${notHungry}`;
}

/** an event she saw, as one short clause, with places told from where she stands */
export function seenClause(c: ViewCtx, e: SeenEvent): string {
  const me = c.w.self;
  const pos = me ? c.w.posOf(me) : ([0, 0] as Pos);
  const line = e.text.replace(/\{(\d+)\}/g, (_m, i: string) => {
    const p = e.people[Number(i)];
    return p ? shortRef(c, p.id) : "someone";
  });
  const placed = line.replace(/ (at|from|to) \((-?\d+), (-?\d+)\)/g, (_m, _prep: string, x: string, y: string) => {
    const at: Pos = [Number(x), Number(y)];
    return dist(pos, at) <= 1 ? " beside you" : ` ${tiles(dist(pos, at))} ${compass(pos, at)}`;
  });
  return sentence(placed.replace(/\bpicked up you\b/, "picked you up").replace(/\bput down you\b/, "put you down").replace(/: it became (.*)$/, ". It became $1").replace(/: nothing happened$/, ", and nothing happened"));
}

/** the salient events' reasons that only repeat a heard line (the words themselves are in the message) */
const SPEECH_REASON = /(spoke nearby|said your name|spoke to you)$|\bsays "|^your baby .*is crying with hunger$/;

export interface MeanwhileInput {
  /** lines heard since her last message */
  heard: readonly Heard[];
  /** what she saw happen since her last message */
  seen: readonly SeenEvent[];
  /** the reasons of the salient events since her last message (agent/salience.ts) */
  alerts: readonly string[];
  /** TRACE_OTHERS_ACTIONS=1: what each other person in view just did, one clause each */
  othersActions: boolean;
  /** events already told another way in this message (the birth and carrying notices) */
  skip?: RegExp | null;
  /** the lines about hungry babies (babyLines), and the sounds they stand for, which are not told again */
  babies?: { lines: readonly string[]; heard: ReadonlySet<Heard>; seen: ReadonlySet<SeenEvent> } | null;
  /** what this message's results already say: an alert worded there is not said twice */
  told?: string;
}

/** a dangerous animal's alert (agent/salience.ts dangerEvents): its kind and the tile it was on */
const DANGER_ALERT = /^an? (.+?) is (?:right here|\d+ tiles? away to the [a-z-]+), at \((-?\d+), (-?\d+)\)$/;
const DEATH_ALERT = /^(.+) died (\d+) tiles away$/;
const GRAVE_PUT = /^\{0\} put down an? [^{}]*\bGrave\b/;

/**
 * A dangerous animal's alert told from where she stands now: the alert was made at some moment of a walk, and its
 * distance is stale by the time she reads it. The nearest animal of that kind in view now is the one told; if none is
 * in view any more, that is said.
 */
export function dangerText(c: ViewCtx, reason: string): string | null {
  const m = DANGER_ALERT.exec(reason);
  const me = c.w.self;
  if (!m || !me) return null;
  const pos = c.w.posOf(me);
  const kind = m[1].toLowerCase();
  let best: Pos | null = null;
  const R = 12;
  for (let dy = -R; dy <= R; dy++)
    for (let dx = -R; dx <= R; dx++) {
      const at: Pos = [pos[0] + dx, pos[1] + dy];
      const id = c.w.objAt(at[0], at[1]).id;
      if (id > 0 && c.gd.name(id).toLowerCase() === kind && (!best || dist(pos, at) < dist(pos, best))) best = at;
    }
  const an = /^[aeiou]/.test(kind) ? "An" : "A";
  if (!best) return `${an} ${kind} came near and is out of sight now.`;
  const d = dist(pos, best);
  return d === 0 ? `${an} ${kind} is right where you stand.` : `${an} ${kind} is ${tiles(d)} away, to the ${compass(pos, best)}.`;
}

/** "X died N tiles away" (agent/salience.ts deathEvent) as a sentence */
function deathAlertText(reason: string): string | null {
  const m = DEATH_ALERT.exec(reason);
  if (!m) return null;
  const d = Number(m[2]);
  return `${cap(m[1])} died${d <= 1 ? " beside you" : `, ${tiles(d)} away`}.`;
}

/** an alert (the reason of a salient event) as the messages word it: places from where she stands, no shorthand */
export function alertText(c: ViewCtx, reason: string): string {
  // her baby's food cry, as the event that woke her words it (agent/salience.ts speechEvent)
  const cry = /^(.+?) says "[^"]*"(?: in your arms)? \((?:hungry|you can't nurse|in .*? arms, but)/.exec(reason);
  if (cry) return `${cap(cry[1].replace(/^your baby \((.*)\)$/, "your baby"))} is crying for food.`;
  return dangerText(c, reason) ?? deathAlertText(reason) ?? sentence(reason.replace(/\((\d+)\/(\d+)\)/, "($1 of $2)").replace(/\bSTARVING\b/, "starving"));
}

/**
 * A death she saw, told plainly: "Your baby ELIRA died. She starved. A grave marks the spot, 4 tiles south-west."
 * (the game puts a grave where someone dies; it is not something the dead person did).
 */
export function deathText(c: ViewCtx, e: SeenEvent): string | null {
  const me = c.w.self;
  const m = /^\{0\} died at \((-?\d+), (-?\d+)\)(?:: (.*))?$/.exec(e.text);
  const p = e.people[0] as Partial<Player> & { id: number } | undefined;
  if (!me || !m || !p) return null;
  const pos = c.w.posOf(me);
  const at: Pos = [Number(m[1]), Number(m[2])];
  const mine = (p.ancestors ?? c.w.lineage.get(p.id)?.ancestors ?? [])[0] === me.id;
  const name = p.name ? familyShort(c, p.name) : null;
  const age = typeof p.age === "number" ? p.age : 20;
  const rel = mine ? (age < 3 ? "your baby" : p.female == null ? "your child" : p.female ? "your daughter" : "your son") : null;
  // the dead are no longer among the players: told by the name she knew, else as they looked
  const snap = "female" in p ? (p as Player) : null;
  const known = snap ? c.pv.knownName(snap) : null;
  const who = rel ? `${rel}${name ? ` ${name}` : ""}` : known ? familyShort(c, known) : snap ? c.pv.shortDescribe(snap).replace(/ at \(-?\d+, -?\d+\)$/, "") : shortRef(c, p.id);
  const she = p.female == null ? "They" : p.female ? "She" : "He";
  const cause = m[3] === "starved" ? `${she} starved.` : m[3] === "old age" ? `${she} died of old age.` : /^killed by /.test(m[3] ?? "") ? `${she} ${p.female == null ? "were" : "was"} ${m[3]}.` : "";
  const d = dist(pos, at);
  const grave = c.gd.name(c.w.objAt(at[0], at[1]).id);
  const spot = /grave/i.test(grave) || d > VIEW_RADIUS ? ` A grave marks the spot, ${d <= 1 ? "beside you" : `${tiles(d)} ${compass(pos, at)}`}.` : ` It happened ${d <= 1 ? "beside you" : `${tiles(d)} ${compass(pos, at)}`}.`;
  return `${cap(who)} died.${cause ? ` ${cause}` : ""}${spot}`;
}

/**
 * "Meanwhile: ...": speech she can hear, her own children, and anything done to her. With othersActions also what each
 * other person in view just did (the latest thing each). null when nothing happened.
 */
export function meanwhileText(c: ViewCtx, m: MeanwhileInput): string | null {
  const w = c.w, me = w.self;
  if (!me) return null;
  const out: string[] = [...(m.babies?.lines ?? [])];
  for (const h of m.heard) {
    if (m.babies?.heard.has(h)) continue;
    const t = heardText(c, h);
    if (t) out.push(t);
  }
  const mine = (id: number) => (w.players.get(id) ?? w.lineage.get(id))?.ancestors[0] === me.id;
  const KINDS = new Set(["did", "tried", "ate", "baby", "emote", "wiggle", "named", "born", "rocket", "flight", "war", "wounded"]);
  const latest = new Map<number, SeenEvent>();
  const seen: SeenEvent[] = [];
  const deaths: string[] = [];
  for (const e of m.seen) {
    // a death in sight is told plainly, once (its alert, below, would only repeat it)
    if (e.kind === "died") {
      const t = deathText(c, e);
      if (t) deaths.push(t);
      continue;
    }
    // the grave the game puts where someone died is not something that person did
    if (e.kind === "did" && GRAVE_PUT.test(e.text)) continue;
    if (m.babies?.seen.has(e)) continue;
    if (!KINDS.has(e.kind)) continue;
    const actor = e.people[0]?.id;
    if (actor === me.id) continue;
    const aboutMine = e.people.some((p) => mine(p.id)) || e.people.slice(1).some((p) => p.id === me.id);
    if (aboutMine || e.kind === "war") seen.push(e);
    else if (m.othersActions && actor != null) latest.set(actor, e);
  }
  for (const e of [...seen, ...latest.values()].sort((a, b) => a.t - b.t)) out.push(seenClause(c, e));
  out.push(...deaths);
  for (const a of new Set(m.alerts)) {
    if (SPEECH_REASON.test(a) || m.skip?.test(a)) continue;
    if (deaths.length && DEATH_ALERT.test(a)) continue;
    const t = alertText(c, a);
    if (!m.told?.includes(t)) out.push(t);
  }
  const uniq = [...new Set(out.filter(Boolean))];
  return uniq.length ? `Meanwhile: ${uniq.join(" ")}` : null;
}

// --- name targeting

const norm = (s: string) => s.toLowerCase().replace(/\(.*?\)/g, " ").replace(/[^a-z0-9]+/g, " ").replace(/^(the|a|an|my|some|nearest|closest|that|this) /, "").replace(/\s+/g, " ").trim();
const normFull = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/^(the|a|an|my|some|nearest|closest|that|this) /, "").replace(/\s+/g, " ").trim();
const single = (s: string) => s.split(" ").map((w) => (w.length > 3 ? w.replace(/(ies)$/, "y").replace(/([^s])s$/, "$1") : w)).join(" ");
/** a thing's own name: without what it holds, who owns it, or whose grave it is ("Basket of Soil" is its own name) */
const bare = (name: string) => name.replace(/ containing .*$/, "").replace(/ \(owned by .*\)$/, "").replace(/^(.*\bGrave\b.*?) of .*$/, "$1");

/** how well `query` names a thing called `name`: 2 = it is its name, 1 = its words are all in the name, 0 = no */
export function nameMatch(query: string, name: string): 0 | 1 | 2 {
  const q = norm(query), qf = normFull(query);
  if (!q) return 0;
  const forms = [norm(name), normFull(name), norm(bare(name)), normFull(bare(name)), normFull(name.replace(/ with a /g, " with "))];
  if (forms.includes(q) || forms.includes(qf) || forms.includes(single(q)) || forms.includes(normFull(query.replace(/ with a /gi, " with ")))) return 2;
  const words = new Set(normFull(name).split(" ").flatMap((w) => [w, single(w)]));
  return single(q).split(" ").every((w) => words.has(w)) || q.split(" ").every((w) => words.has(w)) ? 1 : 0;
}

export type ThingChoice =
  | { kind: "one"; thing: Thing }
  /** several different things fit: nothing is chosen */
  | { kind: "several"; things: Thing[] }
  | { kind: "none" };

/**
 * The thing a name means among `things` (nearest first): the nearest one whose name it is; else, if the words fit
 * things of one name only, the nearest of those; if they fit things of different names nothing is chosen (the nearest
 * of each is returned so the refusal can list them). Never a guess.
 */
export function chooseThing(query: string, things: readonly Thing[]): ThingChoice {
  const exact = things.filter((t) => nameMatch(query, t.name) === 2);
  if (exact.length) return { kind: "one", thing: exact[0] };
  const part = things.filter((t) => nameMatch(query, t.name) === 1);
  const names = new Map<string, Thing>();
  for (const t of part) if (!names.has(bare(t.name))) names.set(bare(t.name), t);
  if (names.size === 1) return { kind: "one", thing: part[0] };
  if (names.size > 1) return { kind: "several", things: [...names.values()] };
  return { kind: "none" };
}

/** "Stone 1 north, Big Hard Rock 5 south-east" for a refusal: the nearest few kinds of thing */
export function nearbyNames(pos: Pos, things: readonly Thing[], n = 6): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of things) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    out.push(`${t.name} ${thingWhere(pos, [t.x, t.y])}`);
    if (out.length >= n) break;
  }
  return out.join(", ");
}

// --- what she has seen (for recall and for walking to places out of view)

/** per thing name: its object id and the places she has seen one, latest first */
export type Places = Record<string, { id: number; at: Pos[] }>;
/** per person she has seen: the name she knows them by (null: none) and where she last saw them */
export type PeopleSeen = Record<string, { name: string | null; x: number; y: number }>;

const PLACES_PER_NAME = 6;
const PLACES_NAMES = 400;

/** Note everything in view: things by name and tile (a remembered thing that is no longer on its tile is forgotten), people by where they are. */
export function notePlaces(c: ViewCtx, places: Places, people: PeopleSeen): void {
  const me = c.w.self;
  if (!me) return;
  const pos = c.w.posOf(me);
  // remembered things on tiles she can see now: gone or changed ones are dropped
  for (const [name, p] of Object.entries(places)) {
    p.at = p.at.filter(([x, y]) => dist(pos, [x, y]) > VIEW_RADIUS || c.gd.name(c.w.objAt(x, y).id) === name);
    if (!p.at.length) delete places[name];
  }
  for (const t of thingsAround(c)) {
    const name = c.gd.name(t.id);
    const p = (places[name] ??= { id: t.id, at: [] });
    p.id = t.id;
    const i = p.at.findIndex(([x, y]) => x === t.x && y === t.y);
    if (i >= 0) p.at.splice(i, 1);
    p.at.unshift([t.x, t.y]);
    if (p.at.length > PLACES_PER_NAME) p.at.length = PLACES_PER_NAME;
  }
  const names = Object.keys(places);
  for (const k of names.slice(0, Math.max(0, names.length - PLACES_NAMES))) delete places[k];
  for (const p of peopleAround(c)) {
    const [x, y] = c.w.posOf(p);
    people[String(p.id)] = { name: c.pv.knownName(p), x, y };
  }
}

/** the nearest remembered place of a thing this name means (exact names first), or null */
export function rememberedPlace(query: string, places: Places, pos: Pos): { name: string; at: Pos } | null {
  for (const level of [2, 1] as const) {
    let best: { name: string; at: Pos } | null = null;
    for (const [name, p] of Object.entries(places)) {
      if (nameMatch(query, name) !== level) continue;
      for (const at of p.at) if (!best || dist(pos, at) < dist(pos, best.at)) best = { name, at };
    }
    if (best) return best;
  }
  return null;
}

// --- results as plain sentences

export interface ResultCtx {
  /** the action that ran (absent for lines that are not an action's result) */
  action?: Action;
  /** where she stood before and after */
  from?: Pos | null;
  to?: Pos | null;
  /** "she" / "he" for a baby the result speaks of */
  pronoun?: "she" | "he" | null;
  /** what she held before the action (a name; "nothing" for empty hands) */
  heldBefore?: string | null;
  /** who carries her, in a few words: a move while carried is told as being carried, not as walking */
  carriedBy?: string | null;
  /** what a go by name reached: "the Milkweed", "LENA II" */
  reached?: string | null;
  /** the thing the action was aimed at, by name (for a use that changed only what she holds) */
  targetName?: string | null;
  /** a go to a person who walked on meanwhile: where they are now ("She is now 7 tiles north.") */
  reachedNow?: string | null;
  /** the tile a go was aimed at */
  goal?: Pos | null;
  /** what a naming phrase did and where the child is (namedText) */
  named?: string | null;
  /** an alert that stopped a walk, worded from where she stands now (alertText) */
  alert?: ((reason: string) => string) | null;
  /** false: the notice about numbers in speech goes out with this message, so the result does not repeat it */
  numbersTold?: boolean;
  /** a say whose words are those of her previous say: the result says "again" */
  saidAgain?: boolean;
}

const fixCoords = (s: string) => s.replace(/\((-?\d+),(-?\d+)\)/g, "($1, $2)");
const the = (name: string) => (/^(a|an|the|your|baby) /i.test(name) || /^[A-Z0-9 ]+$/.test(name) ? name : `the ${name}`);
const a = (name: string) => (/^(a|an|the|your) /i.test(name) || /^[A-Z0-9 ]+$/.test(name) ? name : withArticle(name));
const sameKind = (x: string, y: string) => x.replace(/ \(.*?\)/g, "") === y.replace(/ \(.*?\)/g, "");

/** a refusal: "Nothing happened: your hands are already empty." */
/** "; what works on it: A (...); B (...); C (...)" cut to its first two entries, without the notes on where things come from */
function shortHints(s: string): string {
  const at = s.indexOf("; what works on it: ");
  if (at < 0) return s;
  const parts: string[] = [];
  let depth = 0, cur = "";
  for (const ch of s.slice(at + 20)) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === ";" && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  const clean = parts.slice(0, 2).map((p) => p.replace(/\(not found in the wild: it is made; /, "(").replace(/ \(not found in the wild: it is made\)/, "").replace(/ \(\d+\/\d+ left\)/g, ""));
  return `${s.slice(0, at)}. What works on it: ${clean.join("; ")}`;
}

export function refusal(reason: string): string {
  const r = fixCoords(shortHints(reason.trim())).replace(/[.;:,\s]+$/, "")
    .replace(/drop without x,y/g, "drop with no target").replace(/"use" it with empty hands/g, "use it with empty hands")
    .replace(/\byou're\b/g, "you are").replace(/\bcan't\b/g, "cannot").replace(/\bisn't\b/g, "is not").replace(/\bdoesn't\b/g, "does not").replace(/\bwasn't\b/g, "was not")
    .replace(/ \(food \d+\/\d+\), so you cannot eat; to pick food to carry, empty your hands and forage or use bare hands on the plant/, ", so you cannot eat. To pick food to carry, empty your hands first")
    .replace(/^not holding anything.*$/, "your hands are already empty");
  return r ? `Nothing happened: ${r[0].toLowerCase() === r[0] || /^[A-Z]{2}/.test(r) ? r : r[0].toLowerCase() + r.slice(1)}.` : "Nothing happened.";
}

/** the reason inside a result that did nothing, or null when the result did something */
function failureReason(raw: string): string | null {
  let m: RegExpExecArray | null;
  if ((m = /nothing happened(?:\.\s+|\s*\()([\s\S]*?)\)?$/.exec(raw))) return m[1];
  if (/nothing happened$/.test(raw)) return "";
  if ((m = /: not done: ([\s\S]*)$/.exec(raw))) return m[1];
  if ((m = /^couldn't reach ([\s\S]*?): ([\s\S]*)$/.exec(raw))) return `you could not reach ${m[1].replace(/^person /, "")}: ${m[2]}`;
  if ((m = /^couldn't ([\s\S]*)$/.exec(raw))) return `you could not ${m[1]}`;
  if ((m = /^tried to pick up [\s\S]*?: ([\s\S]*)$/.exec(raw))) return m[1];
  if ((m = /^can't[^:]*: ([\s\S]*)$/.exec(raw))) return m[1];
  if (/^didn't wait: /.test(raw)) return "you did not wait: something had just happened";

  if ((m = /^the ([\s\S]*?) at \((-?\d+),(-?\d+)\) (changed since you looked: it is now [\s\S]*?|is gone since you looked); you did nothing$/.exec(raw))) return `the ${m[1]} at (${m[2]}, ${m[3]}) ${m[4].replace("since you looked", "by the time you acted")}`;
  if (/^(not holding anything|no food you can pick|no empty spot|no path found|need |nobody |unknown |error|you're a baby|you're full \(|the .* is not food|nothing at \(|person .* isn't nearby|you aren't being held|said nothing|not said)/.test(raw) || / is not in view/.test(raw)) return raw;
  return null;
}

/** the walk at the start of a result: "You walked 7 tiles to (-297, 441)" ("" if she did not move) */
function walked(c: ResultCtx): string {
  if (!c.from || !c.to) return "";
  const n = dist(c.from, c.to);
  if (!n) return "";
  // in someone's arms she did not walk: she was carried
  if (c.carriedBy) return `${cap(c.carriedBy)} carried you ${tiles(n)} to (${c.to[0]}, ${c.to[1]})`;
  return `You walked ${tiles(n)}${n > 1 ? ` to (${c.to[0]}, ${c.to[1]})` : ""}`;
}

/** "tile (3,4) Stone -> nothing; holding nothing -> Stone" read into its parts */
function changes(s: string): { at: Pos | null; tile: [string, string] | null; held: [string, string] | null } {
  const t = /tile \((-?\d+),(-?\d+)\) ([\s\S]*?) -> ([\s\S]*?)(?=; holding |$)/.exec(s);
  const h = /holding ([\s\S]*?) -> ([\s\S]*?)$/.exec(s);
  return { at: t ? [Number(t[1]), Number(t[2])] : null, tile: t ? [t[3], t[4]] : null, held: h ? [h[1], h[2]] : null };
}

/** what a successful action did, without its subject: "picked up the Stone", or null if the result is not one of the known shapes */
function deed(raw: string, c: ResultCtx): string | null {
  let m: RegExpExecArray | null;
  const type = c.action?.type;
  const they = c.pronoun ?? "she";
  const them = they === "he" ? "him" : "her";
  // (the whole of it is the change: a name may itself end in a bracket, "Maple Tree (with branch)")
  if ((m = /^(use|take out|use on self): ([\s\S]*)$/.exec(raw))) {
    const ch = changes(m[2]);
    const [tb, ta] = ch.tile ?? ["", ""];
    const [hb, ha] = ch.held ?? ["", ""];
    if (ch.held && hb === "nothing" && ha !== "nothing") {
      if (m[1] === "take out" || (ch.tile && ta.startsWith(tb.replace(/ containing .*$/, "")) && / containing /.test(tb))) return `took ${the(ha)} out of ${the(tb.replace(/ containing .*$/, ""))}`;
      if (!ch.tile || ta === "nothing") return `picked up ${the(ha)}`;
      return `took ${a(ha)} from ${the(tb)}${sameKind(tb, ta) ? "" : `. It is now ${a(ta)}`}`;
    }
    if (ch.held && ch.tile && ha === "nothing" && ta.startsWith(tb.replace(/ containing .*$/, "")) && / containing /.test(ta)) return `put ${the(hb)} into ${the(tb.replace(/ containing .*$/, ""))}`;
    if (ch.held && !ch.tile) {
      const on = c.targetName ? ` on ${the(c.targetName)}` : "";
      if (hb === "nothing") return c.targetName && !sameKind(c.targetName, ha) ? `took ${a(ha)} from ${the(c.targetName)}` : `picked up ${the(ha)}`;
      return ha === "nothing" ? `used ${the(hb)}${on}. ${cap(the(hb))} was used up` : `used ${the(hb)}${on}. It became ${a(ha)}`;
    }
    if (ch.tile && !ch.held) {
      const tool = tb === "nothing" ? "" : ` on ${the(tb)}`;
      if (tb === "nothing") return `used what you hold on the ground. There is now ${a(ta)}`;
      return `used ${c.action && hbOf(c) ? the(hbOf(c)!) : "your hands"}${tool}. ${ta === "nothing" ? "It is gone" : `It became ${a(ta)}`}`;
    }
    if (ch.tile && ch.held) {
      const tileChanged = !sameKind(tb, ta);
      const first = tb === "nothing" ? `used ${the(hb)} on the ground` : `used ${the(hb)} on ${the(tb)}`;
      if (ta === "nothing" && ha !== "nothing") return `${first}. You now hold ${a(ha)}`;
      if (!tileChanged) return `${first}. ${ha === "nothing" ? `${cap(the(hb))} was used up` : `It became ${a(ha)}`}`;
      return `${first}. ${cap(the(tb === "nothing" ? "ground" : tb))} became ${a(ta)}, and ${ha === "nothing" ? `${the(hb)} was used up` : `you now hold ${a(ha)}`}`;
    }
    return null;
  }
  if ((m = /^drop: ([\s\S]*?)( \(the tile at [\s\S]*\))?$/.exec(raw))) {
    const ch = changes(m[1]);
    const spot = ch.at ?? c.to ?? null;
    if (!ch.held || !spot) return null;
    const at = `(${spot[0]}, ${spot[1]})`;
    const moved = m[2] ? ". The place you named was taken, so it went on the nearest empty tile" : "";
    if (/^(baby |a baby|the baby)/.test(ch.held[0]) || c.pronoun) return `set ${ch.held[0].replace(/^baby /, "")} down at ${at}`;
    if (ch.tile && ch.tile[0] !== "nothing") return `put ${the(ch.held[0])} into ${the(ch.tile[0].replace(/ containing .*$/, ""))} at ${at}`;
    return `put ${the(ch.held[0])} down at ${at}${moved}`;
  }
  if ((m = /^swapped at \((-?\d+),(-?\d+)\): you put down the ([\s\S]*?) and picked up the ([\s\S]*?) that was lying there/.exec(raw))) return `put the ${m[3]} down at (${m[1]}, ${m[2]}) and picked up the ${m[4]} that was lying there`;
  if ((m = /^swap: ([\s\S]*)$/.exec(raw))) {
    const ch = changes(m[1]);
    if (ch.held && ch.at) return `put ${the(ch.held[0])} down at (${ch.at[0]}, ${ch.at[1]}) and picked up ${the(ch.held[1])} that was lying there`;
  }
  if ((m = /^ate ([\s\S]*?); food \d+ -> \d+\/\d+([\s\S]*)$/.exec(raw))) {
    let out = `ate ${a(m[1])}`;
    const rest = m[2];
    let r: RegExpExecArray | null;
    if ((r = /; dropped the ([^;]*)/.exec(rest))) out += `. You dropped the ${r[1]}`;
    if ((r = /; picked ([^;]*?) back up/.exec(rest))) out += `. You set the ${r[1]} down to eat and picked it back up`;
    else if ((r = /; couldn't pick ([^;]*?) back up; it's at \((-?\d+),(-?\d+)\)/.exec(rest))) out += `. You set the ${r[1]} down to eat and could not pick it back up. It is at (${r[2]}, ${r[3]})`;
    else if ((r = /; ([^;]*?) left at (\(-?\d+,-?\d+\)|the spot)/.exec(rest))) out += `. You set the ${r[1]} down to eat. It is ${r[2] === "the spot" ? "where you ate" : `at ${fixCoords(r[2])}`}`;
    else if ((r = /; picked up ([^;:]*?)(?:: [^;]*)? again/.exec(rest))) out += `. You set ${r[1]} down to eat and picked ${them} back up`;
    else if (/COULDN'T PICK THE BABY BACK UP/.test(rest)) out += `. You set your baby down to eat and could not pick ${them} back up${(r = /is at \((-?\d+),(-?\d+)\)/.exec(rest)) ? `. ${cap(they)} is at (${r[1]}, ${r[2]})` : ""}`;
    return out;
  }
  if ((m = /^you're full, so you didn't eat: you picked (an? [\s\S]*?) and are holding it$/.exec(raw))) return `picked ${m[1]}. You are full, so you did not eat it`;
  if ((m = /^you put on the ([\s\S]*?)( \([\s\S]*?\))?(; now holding ([\s\S]*))?$/.exec(raw))) return `put on the ${m[1]}${m[4] ? `. You now hold ${a(m[4])}` : ""}`;
  if ((m = /^picked up ([\s\S]*?)(?:: ([\s\S]*))?$/.exec(raw)) && (type === "pick_up_baby" || m[2])) {
    const more = m[2] ? `. ${cap(m[2].replace(/\bit\b/g, they).replace(/\.$/, ""))}` : "";
    return `picked up ${m[1].replace(/^baby /, "")}${more}`;
  }
  if ((m = /^put ([\s\S]*?) down next to ([\s\S]*?) at \((-?\d+),(-?\d+)\); they can pick it up$/.exec(raw))) return `put ${m[1]} down beside ${m[2]} at (${m[3]}, ${m[4]}) for them to pick up`;
  if ((m = /^gave\/used ([\s\S]*?) on ([\s\S]*?); now holding ([\s\S]*)$/.exec(raw))) return `gave ${the(m[1])} to ${m[2]}${m[3] === "nothing" ? "" : `. You now hold ${a(m[3])}`}`;
  if ((m = /^said "([\s\S]*?)"([\s\S]*)$/.exec(raw))) {
    const again = c.saidAgain ? " again" : "";
    let out = `said "${m[1]}"${again}`;
    const rest = m[2];
    let r: RegExpExecArray | null;
    // cut by the game to the length it allows at her age: exactly what was said, and the limit, every time
    if ((r = /cut off: at your age you can only say (\d+) letters/.exec(rest))) out = `said: "${m[1]}"${again}. You can say about ${r[1]} letters at a time at your age`;
    if (/numbers can't be spoken/.test(rest) && c.numbersTold !== false) out += ". The numbers were left out";
    if ((r = /; it was written on the ([^;(]*?)( with this spot \(([^)]*)\) marked)?(?: \(only "([^"]*)" fit\))?(?=;|:|$)/.exec(rest))) out += `. The words were written on the ${r[1].trim()}${r[2] ? `, and this spot (${r[3]}) is marked on it` : ""}${r[4] ? `. Only "${r[4]}" fit` : ""}`;
    if ((r = /; this (named|exiled|redeemed) ([^;]*)/.exec(rest))) out += r[1] === "named" && c.named ? `. ${c.named.replace(/\.$/, "")}` : `. This ${r[1]} ${r[2]}`;
    if ((r = /; you now follow ([^;]*)/.exec(rest))) out += `. You now follow ${r[1]}`;
    if ((r = /: ((?:nobody was named|not named|the name)[\s\S]*)$/.exec(rest))) out += `. ${cap(fixCoords(r[1]))}`;
    return out;
  }
  if ((m = /^waited (\d+) turns?$/.exec(raw))) return `waited ${turnsN(Number(m[1]))}`;
  if ((m = /^waited (\d+) of (\d+) turns?; woken/.exec(raw))) return `waited ${m[1]} of ${turnsN(Number(m[2]))} and were woken`;
  if ((m = /^waited (\d+) turns? \(/.exec(raw))) return `waited ${turnsN(Number(m[1]))}`;
  if ((m = /^waited (\d+) of (\d+) turns? before play was interrupted$/.exec(raw))) return `waited ${m[1]} of ${turnsN(Number(m[2]))}`;
  if ((m = /^you made the "(\w+)" emote/.exec(raw))) return `showed "${m[1]}" to the people near you`;
  if (raw === "wiggled out of their arms") return "wriggled out of their arms";
  if (/^wiggled, but/.test(raw)) return "wriggled, but a baby under 1 cannot get out of someone's arms";
  return null;
}

function hbOf(c: ResultCtx): string | null {
  return c.heldBefore && c.heldBefore !== "nothing" ? c.heldBefore : null;
}

/**
 * An action's result as the world message says it (docs/trace-format.md section 3): "You walked 7 tiles to (-297,
 * 441) and used the Stone on the Big Hard Rock. It became a Sharp Stone.", or a refusal, "Nothing happened: your
 * hands are already empty." `label` is the action as the history has it, `raw` the result the body returned (the
 * life log keeps both unchanged). Lines that are not an action's result ("(could not act)") become plain sentences.
 */
export function resultText(label: string, raw: string, c: ResultCtx = {}): string {
  const type = c.action?.type;
  const walk = walked(c);
  // a note the body put in front of the result ("(your Ember Leaf had become a Leaf) ")
  let pre = "";
  const lead = /^\((your [^)]*? had become [^)]*?|the [^)]*? had become [^)]*?)\) /.exec(raw);
  if (lead) {
    pre = `${sentence(lead[1])} `;
    raw = raw.slice(lead[0].length);
  }
  // notes the body added at the end ("... (note; note)") stay as a sentence
  if (label === "(could not act)" || label === "(feeling)") return pre + sentence(raw.replace(/: look again at/, ". Look again at").replace(/;\s+/g, ". "));
  if (label.startsWith("(not done: ")) return pre + sentence(`Your last action may not have happened: ${raw.replace(/^skipped: /, "").replace(/: look again at/, ". Look again at")}`);
  if (label.startsWith("forage (reflex")) {
    const inner = resultText("eat", raw, { ...c, action: { type: "eat" } });
    return `${pre}You were starving, so your body went for food at once. ${inner}`;
  }
  if (label === "(unreadable reply)" && /^wasted turn: it had no thought before the call/.test(raw)) return "Nothing happened: your reply had no thought. Write one short thought, then call one tool.";
  if (label === "(unreadable reply)") return `Nothing happened: your reply could not be used (${raw.replace(/^wasted turn: /, "")}). Call one tool.`;
  if (label === "(no valid action)") return refusal(raw);
  if (label.startsWith('remember')) {
    const known = /; you'll know (.*) as (.*)$/.exec(raw);
    const base = raw.replace(/; you'll know .*$/, "");
    const said = base === "kept" ? "Saved." : base === "already remembered" ? "You already have that note." : /^you already had a note like this/.test(base) ? "You already had a note like this. It was replaced." : /^kept; your oldest note was dropped/.test(base) ? "Saved. Your oldest note was dropped to make room." : /^kept; you forgot the oldest/.test(base) ? "Saved. Your oldest note was dropped to make room." : refusal(base.replace(/^not kept: /, ""));
    return known ? `${said} You will know ${known[1]} as ${known[2]}.` : said;
  }
  if (label.startsWith('goal "')) return raw === "goal set" ? "Your goal is set." : "That is already your goal.";
  if (label === "think") {
    if (/^(you thought for|interrupted after|your thoughts did not come together)/.test(raw)) return pre + sentence(fixCoords(raw).replace(/; you had got this far: /, ". You had got this far: ").replace(/ \((expected|the reply|no |not )[^)]*\)/, "").replace(/; nothing was kept/, ". Nothing was kept"));
    return refusal(raw);
  }
  if (type === "go" || label.startsWith("go")) {
    let m: RegExpExecArray | null;
    // the body's notes on animals the way passed: one short sentence, the closest
    let passed = "";
    const noteAt = raw.indexOf(" (your path passed ");
    if (noteAt >= 0 && raw.endsWith(")")) {
      let best: { how: string; what: string; d: number } | null = null;
      for (const n of raw.slice(noteAt + 2, -1).matchAll(/your path passed (through|within (\d+) tiles? of) (an? [^;]*?) at \(-?\d+,-?\d+\)/g)) {
        const d = n[1] === "through" ? 0 : Number(n[2]);
        if (!best || d < best.d) best = { how: n[1], what: n[3], d };
      }
      if (best) passed = ` Your way passed ${best.how} ${best.what}.`;
      raw = raw.slice(0, noteAt);
    }
    const n = c.from && c.to ? dist(c.from, c.to) : 0;
    const aim = c.reached ?? (c.goal ? `(${c.goal[0]}, ${c.goal[1]})` : "the place");
    const left = c.goal && c.to ? dist(c.to, c.goal) : 0;
    const toGo = left > 0 ? ` ${cap(tiles(left))} to go.` : "";
    // a walk that did not finish: how far she got toward what, then why, then how far is left
    const partWay = c.carriedBy ? `${walk || "You were carried"}.` : n ? `You walked ${tiles(n)} toward ${aim} and stopped.` : "You stopped before you had walked a tile.";
    const why = (reason: string) => (c.alert ? c.alert(reason) : sentence(fixCoords(reason)));
    if (raw === "arrived") {
      // a go by name says what was reached
      const now = c.reachedNow ? ` ${c.reachedNow}` : "";
      if (c.reached && c.to && !c.carriedBy) return pre + (walk ? `${walk.replace(/ to \(-?\d+, -?\d+\)$/, "")} to ${c.reached}${c.reachedNow ? "," : ""} at (${c.to[0]}, ${c.to[1]}).` : `You are already at ${c.reached}.`) + now + passed;
      return pre + (walk ? `${walk}.` : "You are already there.") + passed;
    }
    // a thing that cannot be walked on: she arrives next to it
    if ((m = /^the ([\s\S]*?) at \((-?\d+),(-?\d+)\) blocks walking; you're next to it/.exec(raw))) {
      const thing = shownName(m[1]);
      if (c.carriedBy) return `${pre}${walk || "You stayed where you are"}. You are next to the ${thing}.${passed}`;
      return pre + (n && c.to ? `You walked ${tiles(n)} to the ${thing}. You are next to it, at (${c.to[0]}, ${c.to[1]}).` : `You are already next to the ${thing}.`) + passed;
    }
    // (she could not get next to such a thing: the reason that follows is told like any unfinished walk)
    if ((m = /^the ([\s\S]*?) at \((-?\d+),(-?\d+)\) blocks walking, and you couldn't get next to it: ([\s\S]*)$/.exec(raw))) raw = m[4];
    if ((m = /^stopped walking at \((-?\d+),(-?\d+)\): ([\s\S]*)$/.exec(raw))) return `${pre}${partWay} ${why(m[3])}${toGo}${passed}`;
    if ((m = /^stopped: ([\s\S]*?) wounded you at \((-?\d+),(-?\d+)\) \(([\s\S]*?)\)$/.exec(raw))) return `${pre}${partWay} ${cap(m[1])} wounded you (${m[4]}).${toGo}`;
    if ((m = /^still on the way/.exec(raw))) return `${pre}${c.carriedBy ? `${walk || "You were carried"}.` : `You walked ${tiles(n)} toward ${aim}.`}${toGo}${passed}`;
    if (raw === "no path found" || /^target is surrounded/.test(raw)) return `${pre}${walk ? `${walk}. ` : ""}Nothing happened: there is no way to walk there from here.`;
  }
  const why = failureReason(raw);
  if (why != null) {
    const moved = walk ? `${walk}. ` : "";
    // a walk to the thing that an alert cut short: the alert is worded from where she stands now
    const cutShort = /stopped walking at \((-?\d+),(-?\d+)\): ([\s\S]*?)\)?$/.exec(why);
    if (cutShort && c.alert && !/^the walk /.test(cutShort[3])) return `${pre}${moved}You stopped on the way, so the rest was not done. ${c.alert(cutShort[3])}`;
    const stopped = /^stopped walking at/.test(why) ? why.replace(/^stopped walking at \((-?\d+),(-?\d+)\): /, "you stopped on the way: ") : why;
    return pre + moved + refusal(stopped.replace(/^you could not reach \((-?\d+),(-?\d+)\): stopped walking at \((-?\d+),(-?\d+)\): /, "you stopped on the way: "));
  }
  const did = deed(raw, c);
  if (did) return `${pre}${walk ? (c.carriedBy ? `${walk}. You ${did}` : `${walk} and ${did}`) : `You ${did}`}.`.replace(/\.\.$/, ".");
  // anything else: the result as it is, made a sentence (a refusal if it did not do what it was meant to)
  return pre + (walk ? `${walk}. ` : "") + (stepFailed(raw) || / fits more than one person: |^"person" is empty/.test(raw) ? refusal(raw) : sentence(fixCoords(raw)));
}

// --- notices: told once when it happens, and kept (docs/trace-format.md section 4)

export const NOTICE = {
  born: (mother: string | null, family: string | null) =>
    `You were born to ${mother ?? "a woman"}${family ? ` of the ${family} family, and you take its name` : ""}. You are a baby. Until you are 3 you need someone to feed you. Cry F when you are hungry.`,
  founder: (family: string) => `You are the first of the ${family} family. Choose your first name by saying "I AM" and one word.`,
  /** a founder whose family has no name yet (founder surnames not assigned) */
  founderNoSurname: `You are the first of your family. Name yourself and your family by saying "I AM" and two words: your first name, then a family name.`,
  birthday: (age: number, female: boolean) =>
    age === 1 ? "You are now 1. You can wriggle out of someone's arms."
      : age === 3 ? "You are now 3. You can feed yourself. You will walk slowly until you are 10."
        : age === 10 ? "You are now 10. You walk at full speed, and you can carry a baby."
          : age === 14 && female ? "You are now 14, and can give birth to children."
            // server.cpp isFertileAge: a woman while her age is 14 to 40, for giving birth and for nursing a held baby
            : age === 40 && female ? "You are now 40. You can no longer give birth or nurse a baby."
              : `You are now ${age}.`,
  firstBirth: (girl: boolean | null) => {
    const [she, her] = girl === false ? ["he", "him"] : ["she", "her"];
    const his = girl === false ? "His" : "Her";
    return `You gave birth to a baby ${girl === false ? "boy" : "girl"}. Name ${her} by saying "YOU ARE" and one word while you hold ${her}. ${his} food stops draining while you hold ${her}. Once fed ${she} can lie beside you while you work; on the ground ${his.toLowerCase()} food drains again, and ${she} cries F when hungry.`;
  },
  /** a later birth: how to name the baby is said every time */
  birth: (girl: boolean | null) => `You gave birth to a baby ${girl === false ? "boy" : "girl"}. Name ${girl === false ? "him" : "her"} by saying "YOU ARE" and one word while you hold ${girl === false ? "him" : "her"}.`,
  /** a baby that was born and died before she could be told of the birth */
  bornDead: (girl: boolean | null) => `You gave birth to a baby${girl == null ? "" : girl ? " girl" : " boy"}. ${girl == null ? "The baby" : girl ? "She" : "He"} died straight away.`,
  carrying: (girl: boolean | null) => `Your arms are full while you carry ${girl === false ? "him" : "her"}. Put ${girl === false ? "him" : "her"} down to pick up or use anything else.`,
  capacity: (now: number, was: number) => `You can now hold ${now} food, ${now > was ? "up" : "down"} from ${was}.`,
  cold: "You are cold. You will get hungrier a little faster until you're not anymore.",
  hot: "You are hot. You will get hungrier a little faster until you're not anymore.",
  noLongerCold: "You are no longer cold.",
  noLongerHot: "You are no longer hot.",
  /** food falling to half and to a quarter of what she can hold, each time it crosses downward; and at the last pips */
  hungry: (food: number, cap: number, baby: boolean) => (baby ? `You are hungry: your food is down to ${food} of ${cap}. Cry F so someone feeds you.` : `You are getting hungry: your food is down to ${food} of ${cap}. eat picks and eats the nearest food.`),
  babyFed: (food: number, cap: number) => `You were fed: your food is ${food} of ${cap}. You are not hungry now, and crying F will not get you more.`,
  veryHungry: (food: number, cap: number, baby: boolean) => `You are very hungry: ${food} of ${cap}. ${baby ? "Cry F so someone feeds you." : "Eat now."}`,
  starving: (food: number, cap: number, baby: boolean) => `You are starving: ${food} of ${cap}. ${baby ? "Cry F so someone feeds you." : "Eat now."}`,
  /** speech is cut to a length that grows with age (the game's limit). The result of a cut line says it each time; this is the line kept for recall */
  speech: (age: number, letters: number) => `${age < 1 ? "As a newborn" : `At ${Math.floor(age)}`} you can say about ${letters} letters at a time. The length grows as you grow up.`,
  /** at 3 the notes and the goal of the baby years are cleared (LIFE_STAGES_CLEAR_NOTES, as on the page): said when it happens */
  babyYearsFade: "What you saved and the goal you set in your baby years have faded.",
  numbers: (said: string) => `Numbers cannot be spoken. Your words came out as "${said}". Use landmarks.`,
  foreign: (female: boolean | null) => `You could not understand ${female === false ? "his" : female ? "her" : "their"} words. Spending time near ${female === false ? "him" : female ? "her" : "them"} will teach you both.`,
  /**
   * True of this server (server.cpp tryToStartKill / addKillState; settings/youKillPhrases.ini): the phrase starts an
   * attack on the nearest other person within 20 tiles; the blow lands only after killDelayTime (12 game s, 5 turns)
   * while the attacker is within the weapon's reach and enough of the people near the target have joined; it ends when
   * the attacker stops holding the weapon. Joining is not told (docs/trace-format.md "Left out").
   */
  weapon: `You hold a weapon. Saying "YOU'RE DEAD" starts an attack on the nearest person. The blow lands after about 5 turns, if you are still within reach of them and most of the people near them are on your side. They can run, and the attack ends if you put the weapon down.`,
  /**
   * True of this server (server.cpp SAY with a held &writable object; forcePlayerToRead): the words said while holding
   * it are stored on it once (it becomes a written thing and takes no more writing); whoever picks it up later, other
   * than someone already holding a written or writable thing, is made to say the words. No separate writing tool is
   * needed at that point: the thing is writable because charcoal was already put on it.
   */
  writable: "This can be written on. The next thing you say while holding it is written on it, once. Whoever picks it up later reads it aloud.",
};

// --- recall

export interface RecallCtx extends ViewCtx {
  kept: readonly KeptEntry[];
  /** what she was told when it happened (the notices), oldest first */
  learned: readonly string[];
  goal: string | null;
  /** every block of her earlier years ("Your earlier years:" text, "" for none) */
  years: string;
  places: Places;
  people: PeopleSeen;
  /** things she has held in this life (names) */
  held: readonly string[];
  /** topic -> the age at which she first looked it up */
  lookups: Record<string, number>;
}

const noteLines = (kept: readonly KeptEntry[], only?: (text: string) => boolean) =>
  kept.map((e, i) => ({ i: i + 1, text: e.text })).filter((e) => !only || only(e.text)).map((e) => `${e.i}. ${e.text}`);

/** Everything she remembers: her notes, what she has learned, her goal and her earlier years. */
export function recallAll(c: RecallCtx): string {
  const L: string[] = [];
  L.push(c.kept.length ? `What you saved:\n${noteLines(c.kept).join("\n")}` : "You have saved nothing yet.");
  if (c.learned.length) L.push(`What you have learned:\n${c.learned.map((t) => `- ${t}`).join("\n")}`);
  L.push(c.goal ? `Your goal: ${c.goal}` : "You have no goal.");
  if (c.years) L.push(c.years);
  return L.join("\n\n");
}

/** most steps of a recipe recall shows */
export const RECALL_STEPS = 12;

const PLACE_KINDS: Record<string, { label: string; test: (gd: GameData, id: number) => boolean }> = {
  water: { label: "Water", test: (gd, id) => gd.isWaterSource(id) },
  food: { label: "Food you can pick by hand", test: (gd, id) => handFood(gd, id) > 0 },
  warmth: { label: "Warmth", test: (gd, id) => gd.heatOf(id) > 0 && !gd.isPerson(id) },
};
const KIND_WORDS: Record<string, string> = { water: "water", pond: "water", well: "water", food: "food", eat: "food", fire: "warmth", warmth: "warmth", heat: "warmth", warm: "warmth" };

/**
 * What she knows about one topic: a person (who they are and where she last saw them), a kind of place ("water",
 * "food", "warmth"), or a thing (how it is made, by the game's hint search; her notes about it; where she has seen the
 * parts). `age`: her age now, kept with a first look-up. Never a guess: a topic that fits nothing says so.
 */
export function recallTopic(topic: string, c: RecallCtx, age: number): string {
  const w = c.w, me = w.self!;
  const pos = w.posOf(me);
  const t = topic.trim();
  const words = normFull(t).split(" ").filter((x) => x.length > 2);
  const about = (text: string) => {
    const n = ` ${normFull(text)} `;
    return words.length > 0 && words.every((x) => n.includes(` ${x} `) || n.includes(` ${single(x)} `) || n.includes(` ${x}s `));
  };
  const notes = noteLines(c.kept, about);
  const notesPart = notes.length ? `Your notes: ${notes.join(" ")}` : null;
  const L: string[] = [];
  // a person
  const key = normFull(t).replace(/^(my|your) /, "");
  const myName = me.name ?? w.names.get(me.id) ?? null;
  if (myName && (normFull(myName) === key || normFull(myName).split(" ")[0] === key) || key === "me" || key === "myself") {
    return [identityText(c), c.goal ? `Your goal: ${c.goal}` : "You have no goal.", ...(c.learned.length ? [`What you have learned:\n${c.learned.map((x) => `- ${x}`).join("\n")}`] : [])].join("\n");
  }
  const mother = /^(mother|mom|mum|mama)$/.test(key) ? me.ancestors[0] ?? null : null;
  const inView = peopleAround(c);
  /** how well a name answers the topic: 2 = the name (with or without the family name), 1 = its first word */
  const fits = (name: string | null | undefined): number => {
    if (!name) return 0;
    const n = normFull(name), parts = n.split(" ");
    if (n === key || (parts.length > 1 && parts.slice(0, -1).join(" ") === key)) return 2;
    return parts[0] === key ? 1 : 0;
  };
  const flowerKey = key.replace(/^(the )?(woman|man|girl|boy|baby|one) with (the|a|an) /, "");
  const known = new Map<number, number>();
  for (const p of w.players.values()) {
    if (p.id === me.id) continue;
    const f = c.flowerOf?.(p.id);
    const level = p.id === mother || (f && normFull(f) === flowerKey) ? 2 : fits(c.pv.knownName(p));
    if (level) known.set(p.id, level);
  }
  for (const [id, seen] of Object.entries(c.people)) {
    const level = Number(id) === mother ? 2 : fits(seen.name);
    if (level && !known.has(Number(id))) known.set(Number(id), level);
  }
  if (mother != null && !known.size) known.set(mother, 2);
  const best = Math.max(0, ...known.values());
  const ids = [...known].filter(([, level]) => level === best).map(([id]) => id);
  if (ids.length) {
    for (const id of ids.slice(0, 4)) {
      const live = w.players.get(id);
      if (live && inView.includes(live)) {
        L.push(personText(c, live));
        continue;
      }
      const seen = c.people[String(id)] ?? w.lastInView.get(id);
      const lin = live ?? w.lineage.get(id);
      const rel = lin ? relationWord(w, { id, ancestors: lin.ancestors, eveId: lin.eveId, female: live?.female ?? null }, live ? w.currentAge(live) : 20) : id === mother ? "your mother" : null;
      const name = (live ? c.pv.knownName(live) : c.people[String(id)]?.name) ?? null;
      const who = name ? `${familyShort(c, name)}${rel ? ` (${rel})` : ""}` : cap(rel ?? "that person");
      L.push(seen ? `${who} is not in view. You last saw ${live?.female === false ? "him" : live?.female ? "her" : "them"} ${placeWhere(pos, [seen.x, seen.y])}.` : `${who} is not in view, and you have not seen where they went.`);
    }
    if (ids.length > 4) L.push(`And ${ids.length - 4} more people by that name.`);
    if (notesPart) L.push(notesPart);
    return L.join("\n");
  }
  // a kind of place
  const kind = KIND_WORDS[key] ?? KIND_WORDS[single(key)];
  if (kind) {
    const k = PLACE_KINDS[kind];
    const found: { name: string; at: Pos }[] = [];
    for (const [name, p] of Object.entries(c.places)) if (k.test(c.gd, p.id)) for (const at of p.at) found.push({ name, at });
    found.sort((x, y) => dist(pos, x.at) - dist(pos, y.at));
    const seen = new Set<string>();
    const near = found.filter((f) => (seen.has(f.name) ? false : (seen.add(f.name), true))).slice(0, 6);
    L.push(near.length ? `${k.label} you have seen: ${near.map((f) => `${shownName(f.name)} ${placeWhere(pos, f.at)}`).join(". ")}.` : `You have not seen any ${kind === "warmth" ? "fire or other warmth" : kind} yet. The world goes on past what you have seen.`);
    if (notesPart) L.push(notesPart);
    return L.join("\n");
  }
  // a thing
  const r = search(c.gd, t, "agent");
  if (r.kind === "none") {
    const place = rememberedPlace(t, c.places, pos);
    if (place) L.push(`${shownName(place.name)}: you have seen one ${placeWhere(pos, place.at)}.`);
    else L.push(`You know nothing called "${t}": no person you have met, no kind of place, and no thing.`);
    if (notesPart) L.push(notesPart);
    return L.join("\n");
  }
  if (r.kind === "tooMany") return [`Too many things are called something like "${t}" (${r.count}). For example: ${r.names.join(", ")}. Recall one by its full name.`, ...(notesPart ? [notesPart] : [])].join("\n");
  if (r.kind === "several") return [`"${t}" could be: ${r.names.join(", ")}. Recall one by its full name.`, ...(notesPart ? [notesPart] : [])].join("\n");
  const names = r.kind === "unmakeable" ? r.names : [...new Set(r.goals.map((id) => c.gd.name(id)))];
  const title = names.join(", ");
  const madeIt = names.some((n) => c.held.some((h) => nameMatch(n, h) === 2));
  const first = c.lookups[normFull(t)] ??= Math.floor(age);
  L.push(`${title}. ${madeIt ? "You have held one." : "You have not made one."}`);
  if (r.kind === "unmakeable") L.push("It cannot be made from things found in the wild.");
  else {
    // a long chain: its last steps, nearest the thing itself (a part recalled by name gives the steps before)
    const steps = r.steps.length > RECALL_STEPS + 2 ? [`- First, ${r.steps.length - RECALL_STEPS} earlier steps make the parts. Recall a part by its name for how it is made.`, ...r.steps.slice(-RECALL_STEPS)] : r.steps;
    if (steps.length) L.push(`How it is made${first < Math.floor(age) ? ` (you looked this up at ${first})` : ""}:\n${steps.map((l) => (l.startsWith("-") ? l : `- ${l}`)).join("\n")}`);
    else L.push(r.goals.some((id) => c.gd.depth(id) === 0) ? "It is found in the wild; it is not made." : "You do not know how it is made.");
  }
  if (notesPart) L.push(notesPart);
  // where she has seen the thing itself and the wild parts of its recipe
  const parts = new Set<string>();
  for (const n of names) parts.add(n);
  if (r.kind === "steps") {
    for (const s of walkBack(c.gd, r.goals, "agent")) for (const id of [s.t.actor, s.t.target]) if (id > 0) parts.add(c.gd.name(id));
  }
  const where: string[] = [];
  for (const n of parts) {
    const p = c.places[n];
    if (!p?.at.length) continue;
    const nearest = [...p.at].sort((x, y) => dist(pos, x) - dist(pos, y))[0];
    where.push(`${shownName(n)} at (${nearest[0]}, ${nearest[1]})`);
    if (where.length >= 10) break;
  }
  if (where.length) L.push(`Where you have seen ${r.kind === "steps" ? "the parts" : "one"}: ${where.join(". ")}.`);
  return L.join("\n");
}

// --- what is kept with the life beside the conversation

/** What the harness keeps for one life in trace mode: saved with the conversation, restored after a restart. */
export interface TraceMemory {
  /** notices already delivered (their keys): each is told once */
  told: string[];
  /** what she was told when it happened, kept apart from the notes she chose to save; recall returns both */
  learned: { key: string; text: string }[];
  places: Places;
  people: PeopleSeen;
  /** names of things she has held */
  held: string[];
  /** recall topics about things: the age at which she first looked each up */
  lookups: Record<string, number>;
  /** what was in view at her last message (viewKeys); null = nothing to compare with yet */
  view: string[] | null;
  /** the kinds of thing she has been told of in this window (a look, or "Now in view"): not told as new again */
  kinds: string[];
  /** her whole years, food capacity and heat band (-1 cold, 0, 1 hot) at her last message; null = not seen yet */
  age: number | null;
  cap: number | null;
  heat: number | null;
  /** live births she has been told of so far */
  births: number;
  /** the ids of her children she knows of: a child in this list is never told as a birth again (after a restart or a
   *  reconnect the game shows her every living child anew). null = not looked yet: her first message notes the children
   *  she has then without telling them as births */
  kids: number[] | null;
  /** the length of speech (letters) she was last told she will remember; null = not told yet */
  speech: number | null;
  /** her food at her last message (a baby is told it is hungry each time its food drops); null = not seen yet */
  food: number | null;
  /** what she has been told about hungry babies (babyLines) */
  cry: Record<string, number>;
  ground: Record<string, number>;
}

export const emptyMemory = (): TraceMemory => ({ told: [], learned: [], places: {}, people: {}, held: [], lookups: {}, view: null, kinds: [], age: null, cap: null, heat: null, births: 0, kids: null, speech: null, food: null, cry: {}, ground: {} });

/** a saved memory read back (anything missing or of the wrong shape starts empty) */
export function readMemory(v: unknown): TraceMemory {
  const m = emptyMemory();
  if (!v || typeof v !== "object") return m;
  const o = v as Record<string, unknown>;
  if (Array.isArray(o.told)) m.told = o.told.filter((x): x is string => typeof x === "string");
  if (Array.isArray(o.learned)) m.learned = o.learned.filter((x): x is { key: string; text: string } => !!x && typeof (x as any).key === "string" && typeof (x as any).text === "string");
  if (o.places && typeof o.places === "object") m.places = o.places as Places;
  if (o.people && typeof o.people === "object") m.people = o.people as PeopleSeen;
  if (Array.isArray(o.held)) m.held = o.held.filter((x): x is string => typeof x === "string");
  if (o.lookups && typeof o.lookups === "object") m.lookups = o.lookups as Record<string, number>;
  if (Array.isArray(o.view)) m.view = o.view.filter((x): x is string => typeof x === "string");
  if (Array.isArray(o.kinds)) m.kinds = o.kinds.filter((x): x is string => typeof x === "string");
  for (const k of ["age", "cap", "heat", "food"] as const) if (typeof o[k] === "number") m[k] = o[k] as number;
  for (const k of ["cry", "ground"] as const) if (o[k] && typeof o[k] === "object") m[k] = Object.fromEntries(Object.entries(o[k] as object).filter(([, v]) => typeof v === "number")) as Record<string, number>;
  if (typeof o.births === "number") m.births = o.births;
  if (typeof o.speech === "number") m.speech = o.speech;
  if (Array.isArray(o.kids)) m.kids = o.kids.filter((x): x is number => typeof x === "number");
  return m;
}

export interface Notice {
  /** told once per key; "" = may be told again (birthdays, capacity) */
  key: string;
  text: string;
  /** kept for recall under this key (a later notice with the same key replaces it); absent = not kept */
  learn?: string;
}

export interface NoticeInput {
  /** the first message of a new life (not of a resumed one) */
  newLife: boolean;
  /** the reasons of the salient events since her last message */
  alerts: readonly string[];
  heard: readonly Heard[];
  /** was this heard line in a language she does not understand */
  foreign: (h: Heard) => boolean;
  /** founder surnames are assigned by the server (mtsAssignFounderSurnames) */
  assignedSurnames: boolean;
}

const heatBand = (heat: number) => (heat < 0.35 ? -1 : heat > 0.65 ? 1 : 0);
const BIRTH_ALERT = /^you gave birth to /;
/** the food alerts of agent/salience.ts bodyEvents (fired each time food crosses a band downward) */
const FOOD_ALERT = /^(your food fell to half|your food fell to a quarter|you are STARVING) \((-?\d+)\/(\d+)\)$/;

/**
 * The notices due with this message (docs/trace-format.md section 4), from what changed since her last one. Nothing is
 * marked as told here: the caller does that (tellNotices) once the model has answered the message.
 */
export function noticesDue(c: ViewCtx, mem: TraceMemory, i: NoticeInput): { notices: Notice[]; skip: RegExp | null; age: number; cap: number; heat: number; births: number; kids: number[]; food: number } {
  const w = c.w, me = w.self!;
  const out: Notice[] = [];
  const told = (k: string) => mem.told.includes(k);
  const age = Math.floor(w.currentAge(me) + 1e-9);
  const fam = w.familySurname(me);
  const family = fam ? `${fam[0]}${fam.slice(1).toLowerCase()}` : null;
  if (i.newLife && !told("start")) {
    if (me.ancestors.length === 0) {
      const named = !!(me.name ?? w.names.get(me.id));
      if (!named) out.push({ key: "start", text: family && i.assignedSurnames ? NOTICE.founder(family) : NOTICE.founderNoSurname, learn: "start" });
    } else {
      const mother = w.players.get(me.ancestors[0]);
      const mName = mother ? c.pv.knownName(mother) ?? w.names.get(mother.id) ?? null : w.names.get(me.ancestors[0]) ?? null;
      out.push({ key: "start", text: NOTICE.born(mName ? mName.split(" ")[0] : null, family), learn: "start" });
    }
  }
  // birthdays since her last message
  if (mem.age != null) {
    for (let y = mem.age + 1; y <= age; y++) {
      const special = y === 1 || y === 3 || y === 10 || ((y === 14 || y === 40) && !!me.female);
      out.push({ key: "", text: NOTICE.birthday(y, !!me.female), learn: special ? `age:${y}` : "age" });
    }
  }
  const capNow = w.foodCapacity;
  if (mem.cap != null && mem.cap > 0 && capNow > 0 && capNow !== mem.cap) out.push({ key: "", text: NOTICE.capacity(capNow, mem.cap), learn: "cap" });
  const heat = heatBand(w.heat);
  const was = mem.heat ?? 0;
  if (heat !== was) {
    if (heat === -1 && !told("cold")) out.push({ key: "cold", text: NOTICE.cold, learn: "cold" });
    if (heat === 1 && !told("hot")) out.push({ key: "hot", text: NOTICE.hot, learn: "hot" });
    if (heat !== -1 && was === -1 && !told("noLongerCold")) out.push({ key: "noLongerCold", text: NOTICE.noLongerCold });
    if (heat !== 1 && was === 1 && !told("noLongerHot")) out.push({ key: "noLongerHot", text: NOTICE.noLongerHot });
  }
  // births, told from the world as it is now and never from the birth alert alone: after a restart or a reconnect the
  // alert comes again for every living child of hers (agent.ts checkWorld), and in one run a mother of a six-year-old
  // was told "You gave birth to a baby girl." A birth is told for a live baby of hers she does not know of yet; a baby
  // that was born and has died already is told as both
  let births = mem.births;
  const mine = [...w.players.values()].filter((p) => p.ancestors[0] === me.id).sort((a, b) => a.id - b.id);
  const lost = w.deaths.filter((d) => d.ancestors[0] === me.id);
  const kids = mem.kids ? [...mem.kids] : [...mine, ...lost].map((p) => p.id);
  if (mem.kids) {
    for (const p of mine) {
      if (kids.includes(p.id)) continue;
      kids.push(p.id);
      // an older child seen for the first time in this conversation is no birth
      if (w.currentAge(p) >= 3) continue;
      const first = births === 0 && !told("firstBirth");
      out.push(first ? { key: "firstBirth", text: NOTICE.firstBirth(p.female ?? null), learn: "firstBirth" } : { key: "", text: NOTICE.birth(p.female ?? null) });
      births++;
    }
    for (const d of lost) {
      if (kids.includes(d.id)) continue;
      kids.push(d.id);
      if (d.age < 3) out.push({ key: "", text: NOTICE.bornDead(d.female ?? null) });
    }
  }
  // hunger: told when it happens, in words that say what to do (the closing line has only the number). The words are
  // of her food as it is now: she may have eaten since the alert (her own eat, or the reflex's meal), and then a lower
  // band, or none, is true
  const hungry = i.alerts.some((a) => FOOD_ALERT.test(a));
  const food = w.food, fcap = w.foodCapacity;
  if (w.currentAge(me) < 3) {
    // a baby cannot feed itself: told each time its food drops while a pick-up would feed it (2 or lower), and at the
    // start of its life; a baby with more food than that is not told to cry
    const dropped = mem.food == null ? i.newLife : food < mem.food;
    if (dropped && fcap > 0 && food <= BABY_FEEDING_LEVEL && !nurses(w, w.carrierOf(me))) out.push({ key: "", text: food <= 1 ? NOTICE.starving(food, fcap, true) : NOTICE.hungry(food, fcap, true) });
    // fed: said once, so a baby that was told to cry F knows it can stop
    if (mem.food != null && mem.food <= BABY_FEEDING_LEVEL && food > BABY_FEEDING_LEVEL) out.push({ key: "", text: NOTICE.babyFed(food, fcap) });
  } else if (hungry && fcap > 0) {
    if (food <= 3) out.push({ key: "", text: NOTICE.starving(food, fcap, false) });
    else if (food <= Math.floor(fcap * 0.25)) out.push({ key: "", text: NOTICE.veryHungry(food, fcap, false) });
    else if (food <= Math.floor(fcap * 0.5)) out.push({ key: "", text: NOTICE.hungry(food, fcap, false) });
  }
  if (me.held.id < 0 && !told("carrying")) out.push({ key: "carrying", text: NOTICE.carrying(w.players.get(-me.held.id)?.female ?? null), learn: "carrying" });
  if (me.held.id > 0) {
    const o = c.gd.get(me.held.id);
    // a real weapon: deadly, and not a thing that only stings at once (a Snowball is "+noWait")
    if (o && o.deadlyDistance > 0 && !/\+noWait/i.test(o.name) && !told("weapon")) out.push({ key: "weapon", text: NOTICE.weapon, learn: "weapon" });
    if (o?.writable && !told("writable")) out.push({ key: "writable", text: NOTICE.writable, learn: "writable" });
  }
  if (!told("foreign")) {
    const h = i.heard.find((x) => x.speakerId != null && x.speakerId !== me.id && !x.notice && i.foreign(x));
    if (h) out.push({ key: "foreign", text: NOTICE.foreign(w.players.get(h.speakerId!)?.female ?? null), learn: "foreign" });
  }
  // the birth alert is never told in its own words: the notice above is the telling, and where there is none there was no birth
  const skip = hungry ? new RegExp(`${BIRTH_ALERT.source}|${FOOD_ALERT.source}`) : BIRTH_ALERT;
  return { notices: out, skip, age, cap: capNow, heat, births, kids, food };
}

/** said after a notice that is kept for recall, so she knows it was saved for her; after the last of several */
export const REMEMBER_ONE = "You will remember this.";
export const REMEMBER_SEVERAL = "You will remember these.";
/** a result that carries a line kept for recall: the length of speech at her age (agent.ts record) */
const KEPT_RESULT = /You can say about (\d+) letters at a time at your age\.$/;

/** the length of speech the results of a message state (a say that was cut), or null */
export function speechLetters(results: readonly string[]): number | null {
  const n = results.map((t) => KEPT_RESULT.exec(t)).filter(Boolean).pop();
  return n ? Number(n[1]) : null;
}

/**
 * The results and the notices of one message as its lines, with the kept ones marked: one kept line ends with "You will
 * remember this."; of several only the last is marked, with "You will remember these." Lines that are not kept get nothing.
 * A cut say states the length of her speech every time; it counts as kept only when that length differs from the one
 * she was last told (`speechTold`): the first cut, and again each time the limit has grown.
 */
export function keptMarked(results: readonly string[], notices: readonly Notice[], speechTold: number | null = null): string[] {
  const lines = [...results.map((text) => ({ text, kept: KEPT_RESULT.test(text) && Number(KEPT_RESULT.exec(text)![1]) !== speechTold })), ...notices.map((n) => ({ text: n.text, kept: !!n.learn }))];
  const n = lines.filter((l) => l.kept).length;
  const last = lines.map((l) => l.kept).lastIndexOf(true);
  return lines.map((l, i) => (i === last ? `${l.text} ${n === 1 ? REMEMBER_ONE : REMEMBER_SEVERAL}` : l.text));
}

/** These notices were delivered: mark them told and keep the ones recall returns. */
export function tellNotices(mem: TraceMemory, notices: readonly Notice[]): void {
  for (const n of notices) {
    if (n.key && !mem.told.includes(n.key)) mem.told.push(n.key);
    if (!n.learn) continue;
    const i = mem.learned.findIndex((l) => l.key === n.learn);
    if (i >= 0) mem.learned.splice(i, 1);
    mem.learned.push({ key: n.learn, text: n.text });
  }
}
