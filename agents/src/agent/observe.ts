// Builds the text observation an agent sees each turn. Only uses what the
// character's own client received (its World), so no global knowledge.
//
// Order: what changes rarely first (identity, home), what changes every turn
// last, so consecutive prompts share a long prefix. Durations are in turns.

import { HOMESICK_LINE, STOCK_SECONDS_PER_YEAR, type MapMark, type World, type Player, type Since, type SeenEvent } from "../game/world.ts";
import { withArticle, type GameData } from "../game/gameData.ts";
import type { OldGrave } from "../protocol/types.ts";
import { drainSecondsPerPip } from "./prompt.ts";
import { noFoodNextStep, sayLimit } from "../game/body.ts";
import { takenList } from "./naming.ts";
import { NOTE_HEADINGS, yearLabel, type YearLine } from "./memory.ts";
import { keptLines, type KeptEntry } from "./kept.ts";
import { turnsAgo, turnsForWall, turnsText, turnsTextWall, type TurnClock } from "./turns.ts";
import { ACTION_CHUNK, layoutV2, RECENT_TURNS } from "./layout.ts";
import { ageText, playerLabel, PeopleView, type Acquaintances } from "./people.ts";
import { testTaskLine } from "./tester.ts";

export const BIOMES: Record<number, string> = {
  0: "grassland", 1: "swamp", 2: "yellow prairie", 3: "badlands", 4: "snowy tundra", 5: "desert", 6: "jungle",
};

const RESOURCE_RADIUS = 20;
// radii and listing caps (env settings) and the legacy switch: config.ts
import { DANGER_RADIUS, DEATH_STAGGER_S, HINT_RADIUS, MAX_KINDS, MAX_PEOPLE, OBS_LEGACY, PEOPLE_RADIUS, VIEW_RADIUS } from "../config.ts";
/** lines and marks added by the human-parity work; off with OBS_LEGACY=1 (config.ts) */
const PARITY = !OBS_LEGACY;
const MAX_HINTS = 8;
/** lines from the held object's hint list (the client's hint pane) */
const HELD_HINTS = 4;
/** lines on what goes on the thing our last use just made */
const MADE_HINTS = 3;
/** recent action results shown (an actions list adds one line per step) */
export const HISTORY_SHOWN = 30;
/** recent thoughts shown back each turn by default (OBS_THOUGHTS; dated, in full up to the 400-char thought limit) */
export const THOUGHTS_SHOWN = 10;
/** recent thoughts agent.ts keeps: with OBS_COMPACT the page shows OBS_THOUGHTS different ones out of these */
export const THOUGHTS_KEPT = 40;
/** a person in a thinking turn, as others see them in PEOPLE (like someone visibly standing still, lost in thought) */
export const THINKING_MARK = "standing still, deep in thought";
import { BABY_FEEDING_LEVEL, fedSecondsLeft, nurses, trackBabyCare } from "./babycare.ts";
const FERTILE_MIN = 14, FERTILE_MAX = 40;
/** timers are shown for things that change on their own within this many game seconds */
const TIMER_MAX_S = 300;

export interface FoodSource {
  x: number;
  y: number;
  d: number;
  id: number;
  gives: number;
}

export interface ObservationOptions {
  recipeHints: boolean;
  /** OBS_TRIMS=1: shorter descriptions of people and resources, independent of the action format. */
  obsTrims?: boolean;
  /** tester mode: this family's task list (tester.ts), shown first; null/absent = no section */
  testTask?: string | null;
  /** recent action results, newest last (n: a running count of this life's entries, for the v2 window) */
  history: { t: number; action: string; result: string; n?: number }[];
  /** OBS_LAYOUT: "current" (default) or "v2" (agent/layout.ts) */
  layout?: "current" | "v2";
  /** v2: the world time (ms, the clock of `now`) of this life's turn 0 (turn = age x 25) */
  lifeTurn0?: number | null;
  /** OBS_ACTIONS: actions shown in YOUR LAST ACTIONS (default HISTORY_SHOWN) */
  actionsShown?: number;
  /** OBS_YOU_COULD=0: no YOU COULD section (default shown when recipeHints) */
  youCould?: boolean;
  /** PERSON_NAMES=1: no "#N" player numbers; people by name, or by sex, age and flower (people.ts PeopleView.noIds) */
  personNames?: boolean;
  /** RESULT_HINTS=1: a person carrying a baby they can't nurse (a man, a girl under 14, a woman over 40) says so (PEOPLE line) */
  resultHints?: boolean;
  /** the latest hint search's steps (search.ts searchSection), shown until the next search */
  search?: { title: string; lines: string[] } | null;
  pastLifeNotes: string[];
  /** this life's notes from the note-taker (see memory.ts): heading lines and facts; empty = no section */
  memory?: string[];
  /** what the agent chose to remember this life (kept.ts), oldest first, verbatim; empty = no section */
  kept?: KeptEntry[];
  /** year lines (MEMORY_SUMMARY=years): this life's completed years, oldest first; the last yearLinesShown are shown */
  years?: YearLine[];
  /** MEMORY_YEAR_LINES when year lines are on; 0/absent = off (no section, no mention) */
  yearLinesShown?: number;
  /** MEMORY_YEAR_BLOCKS=1: `years` holds blocks of several years (the note says so) */
  yearBlocks?: boolean;
  /** OBS_THOUGHTS: thoughts the page shows (the note's count; default THOUGHTS_SHOWN). The caller passes the thoughts to show */
  thoughtsShown?: number;
  goal: string | null;
  /** when the goal was last set or changed (the clock of `now`); shown as its age in turns */
  goalSetAt?: number | null;
  /** the thought from the previous reply (plan continuity) */
  lastThought?: string | null;
  /** the last few thoughts, newest last (shown dated); when absent, lastThought is shown alone */
  recentThoughts?: { t: number; text: string }[];
  foodSources?: FoodSource[];
  /** converts durations to turns; default 8 s per turn, no time dilation */
  clock?: TurnClock;
  now?: number;
  /** family surnames used before, most recent first; shown to an unnamed Eve (naming.ts) */
  takenSurnames?: string[];
  /** game seconds the server adds to every food pip (FOOD_BONUS_S); default DEFAULT_FOOD_BONUS_S */
  foodBonusS?: number;
  /**
   * Was this heard line scrambled by the server's family languages? true/false
   * when known (Population compares it with what the speaker said), null when
   * unknown. See speechLooksScrambled.
   */
  speechScrambled?: (speakerId: number, text: string) => boolean | null;
  /** label of the flower a player wears in their hair ("blue daisy"), if known (per-person flowers, see README) */
  flowerOf?: (playerId: number) => string | null;
  /**
   * Whom this character knows by name (people.ts): strangers are shown without #id or name.
   * Absent: everyone is shown with #id and name (tools and older tests).
   */
  people?: Acquaintances | null;
  /** thinking turns (THINK_TURN=1): this person is in one now (shown as THINKING_MARK); absent = nobody is */
  thinking?: (playerId: number) => boolean;
  /** how graves name the dead; default config.ts GRAVE_NAMES */
  graveNames?: "shown" | "as-heard";
}

const DEFAULT_CLOCK: TurnClock = { cycleMs: 8000, timeScale: 1 };
/**
 * How long heard lines stay in the observation: 90 s of wall time, or with
 * the turn clock (where wall time includes everyone's thinking) the same
 * number of 8 s turns: 12 turns.
 */
const HEARD_SHOWN_MS = 90_000;
/** WHAT YOU SAW NEARBY: events from about the last this many turns, at most SEEN_SHOWN lines */
export const SEEN_TURNS = 5;
export const SEEN_SHOWN = 20;
const shownMs = (wallMs: number, clock: TurnClock) => (clock.lockstep ? Math.round(wallMs / DEFAULT_CLOCK.cycleMs) * clock.cycleMs : wallMs);

export { ageText, playerLabel };

export { withArticle };

function relation(w: World, p: Player): string | null {
  return relationTo(w, p.id, p.ancestors, p.eveId);
}

function relationTo(w: World, id: number, ancestors: number[], eveId: number | null): string | null {
  const p = { id, ancestors, eveId };
  const me = w.self;
  if (!me) return null;
  if (me.ancestors[0] === p.id) return "your mother";
  if (p.ancestors[0] === me.id) return "your child";
  if (me.ancestors[1] && me.ancestors[1] === p.id) return "your grandmother";
  if (p.ancestors[1] === me.id) return "your grandchild";
  if (me.ancestors[0] && p.ancestors[0] === me.ancestors[0]) return "your sibling";
  if (me.eveId && p.eveId === me.eveId) return "same family";
  if (p.eveId && me.eveId && p.eveId !== me.eveId) return "other family";
  return null;
}

/** "12 tiles NE", "here" */
export function direction(from: [number, number], to: [number, number]): string {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const d = Math.max(Math.abs(dx), Math.abs(dy));
  if (d === 0) return "here";
  const ns = Math.abs(dy) * 2 >= Math.abs(dx) ? (dy > 0 ? "N" : dy < 0 ? "S" : "") : "";
  const ew = Math.abs(dx) * 2 >= Math.abs(dy) ? (dx > 0 ? "E" : dx < 0 ? "W" : "") : "";
  return `${d} tile${d === 1 ? "" : "s"} ${ns}${ew}`;
}

/**
 * Wall seconds per pip at the ideal heat 0.5, derived from the server's own
 * drain time: the server's figure includes the per-life bonus (and any indoor
 * bonus), and only the heat term changes with heat, so swap that term.
 */
export function idealDrainWallSeconds(w: World, clock: TurnClock): number {
  return w.foodTime + (drainSecondsPerPip(0.5) - drainSecondsPerPip(w.heat)) * clock.timeScale;
}

/** Server minActivePlayersForLanguages: below this many players nobody's speech is scrambled. */
export const LANGUAGES_MIN_PLAYERS = 1; // server/settings/minActivePlayersForLanguages.ini

/**
 * Should a line from another family carry the "their language differs" tag?
 * The server maps speech between families into made-up words only while
 * LANGUAGES_MIN_PLAYERS or more players are on (server.cpp, before
 * mapLanguagePhrase). Trust `known` (did the words differ from what the
 * speaker said) when it has an answer; else only tag at that population, as
 * far as this client can see.
 */
export function speechLooksScrambled(w: World, speakerId: number, text: string, known?: (speakerId: number, text: string) => boolean | null): boolean {
  const k = known?.(speakerId, text);
  if (k != null) return k;
  return w.players.size >= LANGUAGES_MIN_PLAYERS;
}

/** True if a fertile woman is carrying p (then p's food doesn't drain). */
function nursedBy(w: World, p: Player): Player | null {
  const c = w.carrierOf(p);
  if (!c || !c.female) return null;
  const a = w.currentAge(c);
  return a >= FERTILE_MIN && a <= FERTILE_MAX ? c : null;
}

/** The food line: "Food: 9/20, hungry. 1 pip per ~1 turn (cold); lasts about 9 turns." */
export function foodLine(w: World, clock: TurnClock, pv?: PeopleView, concise = false, resultHints = false): string {
  const me = w.self!;
  const baby = w.currentAge(me) < 3;
  const nurse = nursedBy(w, me);
  const label = w.food <= (baby ? 2 : 3) ? (baby ? ", STARVING - say F so a woman picks you up" : ", STARVING - EAT NOW") : w.food <= w.foodCapacity * 0.4 ? ", hungry" : "";
  if (nurse && concise) return `Food: ${w.food}/${w.foodCapacity}. Your food doesn't drain while she holds you.`;
  if (nurse && baby) return `Food: ${w.food}/${w.foodCapacity}${label}. You are being nursed by ${pv ? pv.ref(nurse.id) : `#${nurse.id}`}: your food doesn't drain while she holds you.`;
  // right after birth the server hasn't sent our drain time yet; don't guess optimistically
  if (!(w.foodTime > 0)) return `Food: ${w.food}/${w.foodCapacity}${label}. Drain rate not known yet.`;
  // all wall seconds: the server already applied TIME_SCALE (don't scale again)
  const per = w.foodTime;
  const perTurns = turnsForWall(per, clock);
  const rate = perTurns >= 1.5 ? `1 pip every ${turnsTextWall(per, clock).replace("about ", "~")}` : `${Math.max(1, Math.round(1 / perTurns))} pip${Math.round(1 / perTurns) > 1 ? "s" : ""} per turn`;
  const ideal = turnsTextWall(idealDrainWallSeconds(w, clock), clock).replace("about ", "~");
  // the cause, without a comparison number: the heat line already gives the temperature (the number kept pulling thoughts to warmth over food)
  void ideal;
  const why = w.heat < 0.35 ? ` (faster because you are cold)` : w.heat > 0.65 ? ` (faster because you are too hot)` : "";
  if (w.food <= 0) {
    // server.cpp food decrement: a drain at 0 food (yum bonus used up first) takes it below 0, and that kills (reason hunger)
    const since = w.foodDropAt != null ? Math.max(0, (w.now() - w.foodDropAt) / 1000) : 0;
    const left = Math.max(0, per * (w.yumBonus + 1) - since);
    return `Food: 0/${w.foodCapacity}${label}: empty; you starve to death in ${turnsTextWall(left, clock)} unless you eat (at the next drain; it drains ${rate}${why}).`;
  }
  const estimate = concise ? "" : `; it runs out in ${turnsTextWall(per * w.food, clock)}`;
  // RESULT_HINTS: a fed baby on the ground is told so (a woman's pick-up nurses it only at 2 or lower: agent/babycare.ts)
  const fed = resultHints && baby && w.food > BABY_FEEDING_LEVEL ? ` On the ground you are fine for ${turnsTextWall(per * (w.food - BABY_FEEDING_LEVEL), clock)}.` : "";
  return `Food: ${w.food}/${w.foodCapacity}${label}. Drains ${rate}${why}${estimate}.${fed}`;
}

export function buildObservation(w: World, gd: GameData, o: ObservationOptions): string {
  const me = w.self;
  if (!me) return "You have no body yet.";
  const clock = o.clock ?? DEFAULT_CLOCK;
  const now = o.now ?? Date.now();
  const age = w.currentAge(me);
  const L: string[] = [];
  const pos = w.posOf(me);
  const here = w.cell(pos[0], pos[1]);
  const isEve = me.ancestors.length === 0;
  // how this character sees people: strangers without #id or name (people.ts)
  const pv = new PeopleView(w, gd, o.people ?? null, o.flowerOf, o.obsTrims, !!o.personNames);
  if (o.graveNames) pv.graveNames = o.graveNames;

  // tester mode: the family's task list, first so it isn't lost (tester.ts)
  if (o.testTask) L.push(testTaskLine(o.testTask), "");
  // --- identity and home: stable for a whole life
  L.push(`== YOU ==`);
  let lineage = isEve ? "an Eve (first of a family)" : `generation ${me.ancestors.length + 1}`;
  const assignedSurname = w.founderSurnames.get(me.id);
  if (isEve && (o.obsTrims || assignedSurname)) {
    const family = w.familySurname(me);
    lineage = family ? `the first of the ${family[0]}${family.slice(1).toLowerCase()} family` : "the first of your family";
  }
  L.push(o.personNames ? `You: ${playerLabel(w, gd, me, null, true)}, ${lineage}.` : `${playerLabel(w, gd, me)}, ${lineage}.`);
  const myFlower = o.flowerOf?.(me.id);
  if (myFlower) L.push(`You wear ${withArticle(myFlower)} in your hair.`);
  // leadership, as the client shows it with badges: who you follow and who follows you
  const nameOf = (id: number) => pv.ref(id);
  const myLeader = w.leaders.get(me.id);
  if (myLeader) L.push(`You follow ${nameOf(myLeader)}.`);
  const myFollowers = [...w.leaders].filter(([, l]) => l === me.id).map(([f]) => f);
  if (myFollowers.length) {
    const known = myFollowers.filter(id => pv.known(id)).slice(0, 8);
    const labels = known.map(nameOf);
    const others = myFollowers.length - known.length;
    if (others) labels.push(`${others} other${others === 1 ? "" : "s"}`);
    L.push(`Your followers: ${labels.join(", ")}.`);
  }
  if (me.name && !o.obsTrims) L.push(`Your name is ${me.name}.`);
  if (!me.name) {
    const family = w.familySurname(me);
    if (assignedSurname) L.push(`Your surname is ${assignedSurname}. Choose your first name by saying "I AM" followed by just your chosen first name, one word.`);
    else if (isEve) L.push(`You have no name yet, and neither does your family: name yourself and your family now, this turn, by saying "I AM <FIRST NAME> <FAMILY NAME>" (once only; your children carry the family name).${o.takenSurnames?.length ? ` Family names already taken (pick a new one): ${takenList(o.takenSurnames)}.` : ""}`);
    else L.push(family && !OBS_LEGACY ? `Your surname is ${family}. Usually your mother chooses your first name.` : "No name yet; usually your mother names you.");
  }
  // v2 (agent/layout.ts): history older than RECENT_TURNS, notes and the goal carry the turn of this life they date from
  const v2 = o.layout === "v2" && o.lifeTurn0 != null;
  const lifeTurn = (t: number) => Math.round((t - (o.lifeTurn0 ?? 0)) / clock.cycleMs);
  const old = (t: number) => (now - t) / clock.cycleMs > RECENT_TURNS + 0.5;
  const stamp = (t: number) => (v2 && old(t) ? `turn ${lifeTurn(t)}` : turnsAgo(t, now, clock));
  if (o.goal) L.push(`Your current goal${v2 && o.goalSetAt != null && old(o.goalSetAt) ? ` (set at turn ${lifeTurn(o.goalSetAt)})` : goalAge(o.goalSetAt, now, clock)}: ${o.goal}`);
  L.push(homeLine(w, pos, isEve));
  // the client's second arrow, set by the latest monument call (a Bell Tower rung, the rocket launch site found)
  if (PARITY && w.monument) L.push(`Arrow labelled "${w.monument.label}": points to (${w.monument.x}, ${w.monument.y}), ${direction(pos, [w.monument.x, w.monument.y])}.`);
  if (w.homesick) L.push(HOMESICK_LINE);

  // --- body state
  if (age < 3) L.push(o.obsTrims ? "You are a baby. You can't feed yourself or walk far." : `You are a baby: you can't feed yourself or walk far, and can barely talk. A woman must carry you.`);
  const carrier = w.carrierOf(me);
  L.push(`Age ${ageText(age, 1)} of at most 60. At (${pos[0]}, ${pos[1]})${carrier ? `, carried by ${pv.ref(carrier.id)}` : ""}, ${here ? BIOMES[here.biome] ?? `biome ${here.biome}` : "unknown biome"}${here && here.floor ? `, on ${gd.name(here.floor)}` : ""}.`);
  L.push(foodLine(w, clock, pv, o.obsTrims, !!o.resultHints));
  // the client's yum slips: "+N" bonus food beside the food bar, and the "Nx" chain slip
  const yum = [w.yumBonus > 0 ? `Bonus food stored: +${w.yumBonus}.` : "", w.yumMultiplier > 0 ? `Yum chain: ${w.yumMultiplier}x.` : ""].filter(Boolean).join(" ");
  if (yum && PARITY) L.push(yum);
  L.push(`Heat ${w.heat.toFixed(2)} (0.5 ideal; ${w.heat < 0.35 ? "too cold" : w.heat > 0.65 ? "too hot" : "ok"}).`);
  const worn = me.clothing.map((c, i) => (c.id ? `${["hat", "tunic", "front shoe", "back shoe", "bottom", "backpack"][i]}: ${gd.describeStack(c)}` : null)).filter(Boolean);
  const cond = conditionLine(w, gd, me, clock);
  if (cond) L.push(cond);
  const heldTimer = me.held.id > 0 && w.heldSince && !gd.condition(me.held.id) ? decayTimer(gd, me.held.id, w.heldSince, now, clock) : null;
  // the client's YUM / MEH slip for food in hand
  const yumMark = PARITY && me.held.id > 0 && gd.isFood(me.held.id) ? (w.heldYum ? " (YUM)" : " (MEH)") : "";
  L.push(`Holding: ${heldText(w, gd, me, pv)}${yumMark}${me.held.id > 0 ? writingMark(gd, me.held.id) : ""}${heldTimer ? ` (${heldTimer})` : ""}. Wearing: ${worn.length ? worn.join(", ") : "nothing"}.`);
  // your own baby in your arms without a name: ask for it (the user's rule: mothers name their babies)
  // your own nameless baby in your arms or within 3 tiles: ask for the name (naming works held or nearby)
  const unnamedOwn = [...w.players.values()].find((b) => b.id !== me.id && !b.name && !w.names.get(b.id) && b.ancestors[0] === me.id && (me.held.id === -b.id || dist(w.posOf(me, now), w.posOf(b, now)) <= 3));
  if (unnamedOwn) L.push(`Your baby ${o.personNames ? `(${pv.ref(unnamedOwn.id)}) ` : `#${unnamedOwn.id} `}has no name yet: name her or him now by saying "YOU ARE <FIRST NAME>".`);
  // the official client's speech box stops accepting letters at this length (getSayLimit)
  if (age < 20) L.push(`Speech: at your age you can say at most ${sayLimit(age)} ${o.obsTrims ? "characters" : "letters"}.`);
  if (w.craving) L.push(`Craving: ${gd.name(w.craving)} (bonus food if eaten).`);
  const under = w.objAt(pos[0], pos[1]);
  if (under.id) L.push(`Under you: ${thingName(w, gd, pv, pos[0], pos[1])}${writingMark(gd, under.id)}.`);

  // --- resources: water, warmth, food
  L.push(...resourceLines(w, gd, pos, o.foodSources ?? [], now, clock, o.obsTrims, !!o.resultHints));
  const danger = dangerLine(w, gd, pos);
  if (danger) L.push(danger);

  // --- people
  const people = peopleNear(w, now);
  L.push(``);
  L.push(o.obsTrims ? "== PEOPLE NEAR YOU ==" : "== PEOPLE ==");
  if (!people.length) L.push(`Nobody in sight.`);
  for (const p of people.slice(0, MAX_PEOPLE)) {
    let rel = relation(w, p);
    // the client's hover on someone of another family: "AT WAR" / "AT PEACE" (WR)
    const war = PARITY && rel === "other family" ? w.warWith(p.eveId) : null;
    if (war) rel = `${rel}, at ${war}`;
    else if (o.obsTrims && rel === "other family") rel = null;
    // RESULT_HINTS: a person carrying a baby who can't nurse it (a man, a girl under 14, a woman over 40) says so
    const cantNurse = o.resultHints && p.held.id < 0 && !(p.female && w.currentAge(p) >= FERTILE_MIN && w.currentAge(p) <= FERTILE_MAX) ? " (can't nurse it: only a woman aged 14 to 40 can)" : "";
    const held = p.held.id && !gd.condition(p.held.id) ? `, holding ${heldText(w, gd, p, pv)}${cantNurse}` : "";
    const by = w.carrierOf(p);
    const pp = w.posOf(p, now);
    // clothing is on their body for anyone to see
    const wears = p.clothing.filter((c) => c.id > 0).map((c) => gd.name(c.id));
    const wearing = PARITY && wears.length ? `, wearing ${wears.join(", ")}` : "";
    const thinking = o.thinking?.(p.id) ? `, ${THINKING_MARK}` : "";
    const distance = o.obsTrims ? "" : `, ${dist(pos, pp)} away`;
    L.push(`- ${pv.label(p, true, true)}${rel ? ` [${rel}]` : ""} at (${pp[0]}, ${pp[1]})${distance}${held}${wearing}${by ? `, carried by ${pv.ref(by.id)}` : w.isWalking(p, now) ? `, walking to (${p.x}, ${p.y})` : ""}${othersCondition(gd, p)}${thinking}`);
  }
  if (people.length > MAX_PEOPLE) L.push(`- ...and ${people.length - MAX_PEOPLE} more`);
  const myBabies = babiesShown(w);
  if (myBabies.length) {
    if (o.resultHints) trackBabyCare(w);
    const parts = myBabies.map((b) => {
      const c = w.carrierOf(b);
      // RESULT_HINTS: the baby's food as far as we know it (agent/babycare.ts): in our arms it doesn't drain; on the
      // ground, full for about so long after our last pick-up, or hungry; and how a hungry baby says so
      let state = "";
      if (o.resultHints && c && c.id === me.id && nurses(w, me)) state = " (its food doesn't drain while you hold it)";
      else if (o.resultHints && !nurses(w, c) && nurses(w, me)) {
        const left = fedSecondsLeft(w, b.id);
        if (left == null) state = ` (it cries "F" when hungry)`;
        else state = left > 0 ? ` (full for ${turnsTextWall(left, clock)} more; it cries "F" when hungry)` : " (hungry now: pick it up to feed it)";
      }
      return `${o.personNames ? pv.ref(b.id) : `#${b.id}`} ${c ? (c.id === me.id ? "in your arms" : `held by ${pv.ref(c.id)}`) : `on the ground at (${w.posOf(b)[0]}, ${w.posOf(b)[1]})`}${state}`;
    });
    L.push(`Your babies: ${parts.join("; ")}.`);
  }
  // our children out of range: where we last saw them (World.children)
  const gone = [...w.children.values()].filter((c) => !w.players.has(c.id)).sort((a, b) => b.t - a.t);
  if (gone.length) {
    const parts = gone.slice(0, 6).map((c) => {
      const a = w.childAge(c);
      const sex = c.female == null ? "child" : a < 3 ? (c.female ? "baby girl" : "baby boy") : c.female ? "girl" : "boy";
      const f = o.personNames && !c.name ? o.flowerOf?.(c.id) : null;
      return `${o.personNames ? (c.name ?? "no name") : `#${c.id}${c.name ? ` ${c.name}` : ""}`} (${sex}, ${ageText(a)}${f ? `, ${f}` : ""}) last seen at (${c.x},${c.y}), ${dist(pos, [c.x, c.y])} tiles away, ${turnsAgo(c.t, now, clock)}`;
    });
    L.push(`Your children out of sight: ${parts.join("; ")}${gone.length > 6 ? `; and ${gone.length - 6} more` : ""}.`);
  }

  // --- what we saw happen nearby (World.seen): people, others' doings, dangerous animals, deaths
  const seen = w.seen.filter((e) => now - e.t < (SEEN_TURNS + 0.5) * clock.cycleMs).slice(-SEEN_SHOWN);
  if (seen.length) {
    L.push(``);
    L.push(o.obsTrims ? "== SEEN RECENTLY ==" : "== WHAT YOU SAW NEARBY ==");
    for (const e of seen) L.push(`- ${turnsAgo(e.t, now, clock)}: ${seenText(w, gd, e, pv)}`);
  }

  // --- speech
  const heard = w.heard.filter((h) => now - h.t < shownMs(HEARD_SHOWN_MS, clock)).slice(-10);
  L.push(``);
  L.push(o.obsTrims ? "== HEARD RECENTLY ==" : "== HEARD ==");
  if (!heard.length) L.push(`Nothing.`);
  for (const h of heard) {
    if (h.notice) {
      L.push(`- ${turnsAgo(h.t, now, clock)}, notice from the game: "${h.text}"`);
      continue;
    }
    const who = h.speakerId == null ? locationSpeaker(w, gd, h.x, h.y) : h.speakerId === me.id ? "you" : (() => {
      const p = w.players.get(h.speakerId!);
      const other = p && relation(w, p) === "other family" && speechLooksScrambled(w, h.speakerId!, h.spoken ?? h.text, o.speechScrambled)
        ? (o.obsTrims ? " [their language differs from yours]" : " [other family: their language differs from yours]") : "";
      return p ? `${pv.label(p)}${other}` : pv.ref(h.speakerId!);
    })();
    if (h.read) {
      // read aloud from a written thing (the server makes the reader say it); a map we read also marks a place
      L.push(`- ${turnsAgo(h.t, now, clock)}, ${who} read aloud${h.readFrom ? ` from the ${h.readFrom}` : ""}: ${pv.quotedSpeech(h)}${h.map ? mapMarkText(w, pos, h.map) : ""}`);
      continue;
    }
    L.push(`- ${turnsAgo(h.t, now, clock)}, ${who}: ${pv.quotedSpeech(h)}`);
  }

  // --- things
  L.push(``);
  L.push(o.obsTrims ? "== THINGS NEAR YOU ==" : `== THINGS (within ${VIEW_RADIUS}, nearest first) ==`);
  const sorted = groupThings(w, gd, pv, pos, VIEW_RADIUS);
  for (const [name, g] of sorted.slice(0, MAX_KINDS)) {
    g.pos.sort((a, b) => dist(pos, a) - dist(pos, b));
    const shown = g.pos.slice(0, 2).map((p) => `(${p[0]}, ${p[1]})`).join(" ");
    const timer = cellTimer(w, gd, g.pos[0], now, clock);
    L.push(`- ${name}${g.pos.length > 1 ? ` x${g.pos.length}` : ""}: ${shown}${timer ? ` (${g.pos.length > 1 ? "nearest " : ""}${timer})` : ""}`);
  }
  if (sorted.length > MAX_KINDS) L.push(`- ...and ${sorted.length - MAX_KINDS} more kinds`);
  if (PARITY) L.push(...groundLines(w, gd, pos));

  if (o.recipeHints && o.youCould !== false) {
    // every kind within HINT_RADIUS (listed or not), nearest of each, in listing order
    const forHints = HINT_RADIUS === VIEW_RADIUS ? sorted : groupThings(w, gd, pv, pos, HINT_RADIUS);
    const hints = recipeHints(w, gd, forHints.map(([, g]) => g.pos[0]), now, clock);
    if (hints.length) {
      L.push(``);
      L.push(`== YOU COULD (with what you hold) ==`);
      L.push(...hints);
    }
  }

  if (o.search) {
    L.push(``);
    L.push(`== SEARCH: ${o.search.title} ==`);
    L.push(...o.search.lines);
  }

  if (o.history.length || o.lastThought || o.recentThoughts?.length) {
    L.push(``);
    L.push(`== YOUR LAST ACTIONS ==`);
    const shown = o.actionsShown ?? HISTORY_SHOWN;
    L.push(shortTermNote(o.yearLinesShown ?? 0, shown, v2, o.thoughtsShown ?? THOUGHTS_SHOWN, !!o.yearBlocks));
    if (o.recentThoughts?.length) {
      L.push(`Your recent thoughts:`);
      for (const th of o.recentThoughts) L.push(`- ${turnsAgo(th.t, now, clock)}: "${th.text}"`);
    } else if (o.lastThought) L.push(`Your previous thought: "${o.lastThought}"`);
    // v2: the window starts at a multiple of ACTION_CHUNK entries, so it drops old entries ten at a time (shown..shown+9)
    const last = o.history.length ? o.history[o.history.length - 1].n : undefined;
    const hist = v2 && last != null ? o.history.filter((h) => h.n != null && h.n >= Math.floor((last - shown + 1) / ACTION_CHUNK) * ACTION_CHUNK) : o.history.slice(-shown);
    for (const h of hist) {
      // The active goal already appears in YOU. Preserve old goals, failed attempts and all quoted speech.
      let { action, result } = h;
      if (o.obsTrims && o.goal) {
        if (action === `goal "${o.goal}"` && (result === "goal set" || result === "already your goal")) action = "goal";
        if (action === "think") result = result.replace(`goal set: "${o.goal}"`, "goal set");
      }
      // Point to the current numbered memory only while that exact text is still visible below.
      if (o.obsTrims && o.kept?.length && action.startsWith('remember "')) {
        const i = o.kept.findIndex((note) => action === `remember "${note.text}"`);
        if (i >= 0) action = `remember (see memory ${i + 1})`;
      }
      L.push(`- ${stamp(h.t)}: ${action} -> ${result}`);
    }
  }

  if (o.pastLifeNotes.length) {
    L.push(``);
    L.push(`== NOTES FROM YOUR PAST LIVES ==`);
    L.push(...o.pastLifeNotes.slice(-15).map((n) => `- ${n}`));
  }
  if (o.memory?.length) {
    L.push(``);
    L.push(`== YOUR NOTES (this life) ==`);
    L.push(...notesLines(o.memory));
  }
  if (o.kept?.length) {
    L.push(``);
    L.push(`== THINGS YOU CHOSE TO REMEMBER ==`);
    L.push(...keptLines(o.kept, now, clock, v2 ? stamp : undefined));
  }
  const years = o.yearLinesShown ? (o.years ?? []).slice(-o.yearLinesShown) : [];
  if (years.length) {
    L.push(``);
    L.push(`== YOUR PAST YEARS ==`);
    for (const y of years) L.push(`- ${yearLabel(y)}: ${y.text}`);
  }
  return v2 ? layoutV2(L.join("\n"), lifeTurn(now)) : L.join("\n");
}

/** How much of the past the observation shows (under YOUR LAST ACTIONS); yearLines = MEMORY_YEAR_LINES when year lines are on, else 0. */
export function shortTermNote(yearLines: number, shown = HISTORY_SHOWN, v2 = false, thoughts = THOUGHTS_SHOWN, blocks = false): string {
  const years = yearLines <= 0 ? "" : blocks ? " Your earlier years are summed up under YOUR PAST YEARS." : ` A one-line summary of each past year of this life is kept; the last ${yearLines === 1 ? "one is" : `${yearLines} are`} shown under YOUR PAST YEARS.`;
  // v2: the window drops old actions ten at a time, so it shows between `shown` and `shown + 9`
  return `(You see your last ${v2 ? `${shown} or more` : shown} actions${thoughts > 0 ? ` and last ${thoughts} thoughts` : ""}; older ones fade unless you chose to remember them.${years})`;
}

/** One WHAT YOU SAW NEARBY line: {0}, {1}... become the people as labelled elsewhere ("you" for ourselves). */
export function seenText(w: World, gd: GameData, e: SeenEvent, pv: PeopleView = new PeopleView(w, gd)): string {
  const line = e.text.replace(/\{(\d+)\}/g, (_m, i: string) => {
    const p = e.people[Number(i)];
    if (!p) return "someone";
    if (p.id === w.selfId) return "you";
    if (!("age" in p)) return pv.ref(p.id);
    // the dead on their grave: named as graves name them (GRAVE_NAMES)
    if ((p as Player).onGrave && PARITY && pv.graveNames === "shown") return new PeopleView(w, gd, null, pv.flowerOf).label(p as Player);
    const lin = w.players.get(p.id) ?? w.lineage.get(p.id);
    const q: Player = { ...p, name: w.names.get(p.id) ?? p.name, ancestors: lin?.ancestors ?? p.ancestors, eveId: lin?.eveId ?? p.eveId };
    const rel = relation(w, q);
    const show = rel && !(pv.hideOtherFamily && rel === "other family");
    // someone in view: as they look now (a stranger's description is unique among those in view)
    const live = w.players.get(p.id);
    return `${pv.label(live && !pv.known(p.id) ? live : q)}${show ? ` [${rel}]` : ""}`;
  });
  const times = e.times && e.times > 1 ? ` (${e.times} times)` : "";
  const more = e.more ? ` (and ${e.more} more change${e.more === 1 ? "" : "s"} by them)` : "";
  const tries = e.moreTries ? ` (and ${e.moreTries} more tr${e.moreTries === 1 ? "y" : "ies"} by them that did nothing)` : "";
  return `${line}${times}${more}${tries}`;
}

/**
 * The thing on a tile as listed: its name, and for a fresh grave whose body is known, whose it is
 * ("Fresh Grave of your mother LIRA TIDEWICK"), by this character's name rules.
 */
export function thingName(w: World, gd: GameData, pv: PeopleView, x: number, y: number): string {
  const obj = w.objAt(x, y);
  const s = gd.describeStack(obj) + ownerLabel(w, gd, pv, x, y, obj.id);
  const e = gd.isFreshGrave(obj.id) ? w.graveBook.at(x, y) : undefined;
  if (!e) {
    const g = PARITY && gd.isGrave(obj.id) ? w.oldGraves.get(`${x},${y}`) : undefined;
    if (!g) return s;
    const name = gd.name(obj.id);
    const shown = pv.graveNames === "shown" ? g.name : pv.visibleName(g.id, g.name, g);
    const who = oldGraveLabel(w, shown === g.name ? g : { ...g, name: shown }, pv.graveNames === "shown" || pv.known(g.id));
    return s.startsWith(name) ? `${name} of ${who}${s.slice(name.length)}` : `${s} of ${who}`;
  }
  const name = gd.name(obj.id);
  // GRAVE_NAMES=shown (config.ts): the dead person's name, as the client's hover shows it; as-heard (and OBS_LEGACY): the name rules
  const dv = PARITY && pv.graveNames === "shown" ? new PeopleView(w, gd, null, pv.flowerOf, pv.hideOtherFamily) : pv;
  const who = dv.deadLabel(e.person, relationTo(w, e.person.id, e.person.ancestors, e.person.eveId));
  return s.startsWith(name) ? `${name} of ${who}${s.slice(name.length)}` : `${s} of ${who}`;
}

/**
 * " (a map: it marks (3, -4), 12 tiles NE; made 2 years ago)": the client's arrow and its
 * "N METERS AWAY - MADE N YEARS AGO" (LivingLifePage.cpp, *map in our own speech).
 * Years rounded down, none under 1. The server stamps maps with Time::timeSec(), which
 * time-scale.patch makes game seconds, so the age is game seconds: 60 per year at any TIME_SCALE.
 */
export function mapMarkText(_w: World, pos: [number, number], m: MapMark): string {
  const years = m.ageS != null ? Math.floor(m.ageS / STOCK_SECONDS_PER_YEAR) : 0;
  return ` (a map: it marks (${m.x}, ${m.y}), ${direction(pos, [m.x, m.y])}${years > 0 ? `; made ${years} year${years === 1 ? "" : "s"} ago` : ""})`;
}

/** Speech that comes out at a place (LS: a radio's speaker relaying speech from elsewhere): what is there, and where */
export function locationSpeaker(w: World, gd: GameData, x: number, y: number): string {
  if (!PARITY) return `written words at (${x}, ${y})`;
  const id = w.objAt(x, y).id;
  return `speech from ${id > 0 ? `the ${gd.name(id)}` : "a spot"} at (${x}, ${y})`;
}

/** " (can be written on)" / " (has writing)" from the game data's &writable / &written tags; "" otherwise */
export function writingMark(gd: GameData, id: number): string {
  if (!PARITY) return "";
  const o = id > 0 ? gd.get(id) : undefined;
  return o?.writable ? " (can be written on)" : o?.written ? " (has writing)" : "";
}

/**
 * Who lies in a grave, as the client's hover label says it (LivingLifePage.cpp GRAVE_OLD):
 * "LIRA STONE - your mother - died 3 years ago"; without a name "your mother", "no relation",
 * "nameless person" or "forgotten person" (nobody known); no years under 1 or when unknown.
 * The name is shown as the server gives it, also for strangers, unless GRAVE_NAMES=as-heard (showName false).
 */
export function oldGraveLabel(w: World, g: OldGrave & { t: number }, showName = true): string {
  const rel = relationTo(w, g.id, g.ancestors, g.eveId);
  if (!showName) g = { ...g, name: null };
  const des = rel ?? (g.name || (!showName && g.id) ? "no relation" : g.id === 0 ? "forgotten person" : "nameless person");
  const rate = w.self?.ageRate ?? 0;
  const years = g.yearsDead < 0 ? 0 : Math.round(g.yearsDead + (rate > 0 ? (w.now() - g.t) / 1000 / rate : 0));
  return `${g.name ? `${g.name} - ` : ""}${des}${years > 0 ? ` - died ${years} year${years === 1 ? "" : "s"} ago` : ""}`;
}

/**
 * The ground in view, as the screen shows it: other biomes (nearest tile of each) and floors
 * (roads, wooden and stone floors; grouped like THINGS, also under things). Nothing when the
 * view is all one biome with no floors.
 */
export function groundLines(w: World, gd: GameData, pos: [number, number]): string[] {
  const here = w.cell(pos[0], pos[1])?.biome;
  const biomes = new Map<number, { d: number; e: number; p: [number, number] }>();
  const floors = new Map<string, { d: number; pos: [number, number][] }>();
  for (let dy = -VIEW_RADIUS; dy <= VIEW_RADIUS; dy++)
    for (let dx = -VIEW_RADIUS; dx <= VIEW_RADIUS; dx++) {
      const c = w.cell(pos[0] + dx, pos[1] + dy);
      if (!c) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      const p: [number, number] = [pos[0] + dx, pos[1] + dy];
      if (c.biome >= 0 && c.biome !== here) {
        const b = biomes.get(c.biome);
        const e = dx * dx + dy * dy; // ties: the straighter way
        if (!b || d < b.d || (d === b.d && e < b.e)) biomes.set(c.biome, { d, e, p });
      }
      if (c.floor > 0) {
        const n = gd.name(c.floor);
        const f = floors.get(n) ?? { d, pos: [] };
        f.d = Math.min(f.d, d);
        f.pos.push(p);
        floors.set(n, f);
      }
    }
  const out: string[] = [];
  if (biomes.size)
    out.push(`Ground in view: ${[...biomes].sort((a, b) => a[1].d - b[1].d).map(([b, v]) => `${BIOMES[b] ?? `biome ${b}`} nearest at (${v.p[0]}, ${v.p[1]}), ${direction(pos, v.p)}`).join("; ")}.`);
  if (floors.size)
    out.push(`Floors in view: ${[...floors].sort((a, b) => a[1].d - b[1].d).map(([n, f]) => {
      f.pos.sort((a, b) => dist(pos, a) - dist(pos, b));
      return `${n}${f.pos.length > 1 ? ` x${f.pos.length}` : ""} ${f.pos.slice(0, 2).map((p) => `(${p[0]}, ${p[1]})`).join(" ")}`;
    }).join("; ")}.`);
  return out;
}

/** Things within `radius` grouped by how they are named (with writing marks), nearest kind first; positions in scan order. */
function groupThings(w: World, gd: GameData, pv: PeopleView, pos: [number, number], radius: number): [string, { d: number; pos: [number, number][] }][] {
  const groups = new Map<string, { d: number; pos: [number, number][] }>();
  for (let dy = -radius; dy <= radius; dy++)
    for (let dx = -radius; dx <= radius; dx++) {
      const c = w.cell(pos[0] + dx, pos[1] + dy);
      if (!c || !c.obj.id) continue;
      const name = thingName(w, gd, pv, pos[0] + dx, pos[1] + dy) + writingMark(gd, c.obj.id);
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      const g = groups.get(name) ?? { d, pos: [] };
      g.d = Math.min(g.d, d);
      g.pos.push([pos[0] + dx, pos[1] + dy]);
      groups.set(name, g);
    }
  return [...groups].sort((a, b) => a[1].d - b[1].d);
}

/**
 * " (owned by you)" / " (owned by <person>)" on an owned thing, as the client's hover says it
 * ("... OWNED BY <name|YOU>", LivingLifePage.cpp): us if we are an owner, else the nearest owner in
 * view, named by this character's name rules (a stranger described, as everywhere else), else
 * "an unknown person". Nothing until the server has answered OWNER x y, or with no owner.
 */
export function ownerLabel(w: World, gd: GameData, pv: PeopleView, x: number, y: number, id: number): string {
  if (!PARITY || !gd.isOwnable(id)) return "";
  const owners = w.owners.get(`${x},${y}`);
  if (!owners?.length) return "";
  if (w.selfId != null && owners.includes(w.selfId)) return " (owned by you)";
  const me = w.self;
  const seen = owners.map((o) => w.players.get(o)).filter((p): p is Player => !!p && !!me);
  seen.sort((a, b) => dist(w.posOf(me!), w.posOf(a)) - dist(w.posOf(me!), w.posOf(b)));
  return ` (owned by ${seen.length ? pv.ref(seen[0].id) : "an unknown person"})`;
}

/** The notes as shown: heading lines ("What worked:") as they are, facts as "- fact". */
export function notesLines(notes: string[]): string[] {
  return notes.map((n) => (/:$/.test(n) && NOTE_HEADINGS.some((h) => `${h}:` === n) ? n : `- ${n}`));
}

/** " (set 3 turns ago)", " (just set)", or "" when unknown */
function goalAge(setAt: number | null | undefined, now: number, clock: TurnClock): string {
  if (setAt == null) return "";
  const ago = turnsAgo(setAt, now, clock);
  return ago === "just now" ? " (just set)" : ` (set ${ago})`;
}

/**
 * Home as the real client shows it (Home Marker arrow + distance); without a
 * marker, the birth spot (marginally beyond the client UI, see README).
 */
function homeLine(w: World, pos: [number, number], isEve: boolean): string {
  if (w.home) return `Home (your family's Home Marker): (${w.home.x}, ${w.home.y}), ${direction(pos, [w.home.x, w.home.y])}.`;
  if (w.birthPos) return `No Home Marker known. You ${isEve ? OBS_LEGACY ? "appeared" : "originally appeared" : "were born"} at (${w.birthPos[0]}, ${w.birthPos[1]}), ${direction(pos, w.birthPos)}.`;
  return `No Home Marker known.`;
}

/** Nearest water and heat, and how much hand-pickable food is left nearby. */
function resourceLines(w: World, gd: GameData, pos: [number, number], food: FoodSource[], now: number, clock: TurnClock, concise = false, nextStep = false): string[] {
  let water: { id: number; p: [number, number]; d: number } | null = null;
  let heat: { id: number; p: [number, number]; d: number } | null = null;
  for (let dy = -RESOURCE_RADIUS; dy <= RESOURCE_RADIUS; dy++)
    for (let dx = -RESOURCE_RADIUS; dx <= RESOURCE_RADIUS; dx++) {
      const id = w.objAt(pos[0] + dx, pos[1] + dy).id;
      if (!id) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      const p: [number, number] = [pos[0] + dx, pos[1] + dy];
      if ((!water || d < water.d) && gd.isWaterSource(id)) water = { id, p, d };
      if ((!heat || d < heat.d) && gd.heatOf(id) > 0 && !gd.isPerson(id)) heat = { id, p, d };
    }
  const out: string[] = [];
  const at = (r: { id: number; p: [number, number] }) => `${gd.name(r.id)} at (${r.p[0]}, ${r.p[1]}), ${direction(pos, r.p)}`;
  const heatTimer = heat ? cellTimer(w, gd, heat.p, now, clock) : null;
  // a fire is shown when there is one (a human sees it); "no fire" every turn read like a to-do item
  out.push(`Water: ${water ? at(water) : `none within ${RESOURCE_RADIUS} tiles`}.${heat ? ` Fire/heat: ${at(heat)}${heatTimer ? ` (${heatTimer})` : ""}.` : ""}`);
  // RESULT_HINTS: say what to do next (food seen farther off earlier, or new ground)
  if (!food.length) out.push(`Food by hand: none within ${RESOURCE_RADIUS} tiles.${nextStep ? ` ${noFoodNextStep(w, gd, pos, RESOURCE_RADIUS)}` : ""}`);
  else {
    const near = food.slice(0, 3).map((f) => `${gd.name(f.id)} (${f.x}, ${f.y}) ${f.d} away`);
    if (concise) {
      out.push(`Nearest food by hand: ${near.join("; ")}.`);
      return out;
    }
    const totals = new Map<number, { n: number; src: number }>();
    for (const f of food) {
      const t = totals.get(f.gives) ?? { n: 0, src: 0 };
      t.n += f.id === f.gives ? 1 : gd.usesLeft(f.id);
      t.src++;
      totals.set(f.gives, t);
    }
    const sum = [...totals].sort((a, b) => b[1].n - a[1].n).slice(0, 4).map(([id, t]) => `${t.n} ${gd.name(id)}${t.src > 1 ? ` (${t.src} spots)` : ""}`);
    out.push(`Food by hand within ${RESOURCE_RADIUS}: ${sum.join(", ")}. Nearest: ${near.join("; ")}.`);
  }
  return out;
}

/**
 * "becomes Hot Coals in about 7 turns" / "gone within 15 turns" for something
 * that changes on its own within TIMER_MAX_S game seconds (fire, coals,
 * tinder, a firing kiln, hot iron, a ripe carrot row, a leaf). A human sees
 * the fire shrink; this is the same information as text. Decay times are game
 * seconds from the game data; `since` is when this client saw the object
 * appear (wall ms), so the elapsed game time is its age / timeScale. "within"
 * when the object was already there when first seen (its true age unknown).
 * Moving animals and things that only cycle into themselves get no timer.
 */
export function decayTimer(gd: GameData, id: number, since: Since, now: number, clock: TurnClock): string | null {
  const t = id > 0 ? gd.transition(-1, id) : undefined;
  if (!t || !(t.autoDecaySeconds > 0 && t.autoDecaySeconds <= TIMER_MAX_S) || t.move !== 0) return null;
  if (t.newTarget > 0 && gd.name(t.newTarget) === gd.name(id)) return null;
  const left = Math.max(0, t.autoDecaySeconds - Math.max(0, now - since.t) / 1000 / clock.timeScale);
  const when = since.exact ? `in ${turnsText(left, clock)}` : `within ${turnsText(t.autoDecaySeconds, clock).replace("about ", "")}`;
  return t.newTarget > 0 ? `becomes ${gd.name(t.newTarget)} ${when}` : `gone ${when}`;
}

function cellTimer(w: World, gd: GameData, p: [number, number], now: number, clock: TurnClock): string | null {
  const since = w.sinceAt(p[0], p[1]);
  return since ? decayTimer(gd, w.objAt(p[0], p[1]).id, since, now, clock) : null;
}

/**
 * Dangerous animals in view (wolf, boar, bear, snake: GameData.dangerRadius),
 * nearest first. A human sees them on screen.
 */
export function dangerLine(w: World, gd: GameData, pos: [number, number]): string | null {
  const found: { id: number; p: [number, number]; d: number }[] = [];
  for (let dy = -DANGER_RADIUS; dy <= DANGER_RADIUS; dy++)
    for (let dx = -DANGER_RADIUS; dx <= DANGER_RADIUS; dx++) {
      const id = w.objAt(pos[0] + dx, pos[1] + dy).id;
      if (id > 0 && gd.dangerRadius(id) > 0) found.push({ id, p: [pos[0] + dx, pos[1] + dy], d: Math.max(Math.abs(dx), Math.abs(dy)) });
    }
  if (!found.length) return null;
  found.sort((a, b) => a.d - b.d);
  const list = found.slice(0, 4).map((f) => `${gd.name(f.id)} at (${f.p[0]}, ${f.p[1]}), ${direction(pos, f.p)}`);
  return `DANGER: ${list.join("; ")}${found.length > 4 ? ` (and ${found.length - 4} more)` : ""} ${OBS_LEGACY ? "(they move up to 4 tiles at a jump; a bite wounds)" : "(they usually jump up to 4 tiles, sometimes farther; a bite wounds)"}.`;
}

function heldText(w: World, gd: GameData, p: Player, pv: PeopleView): string {
  if (p.held.id < 0) {
    const b = w.players.get(-p.held.id);
    if (!b) return pv.known(-p.held.id) && !pv.noIds ? `baby #${-p.held.id}` : "a baby";
    const l = pv.label(b);
    return pv.known(b.id) && !(pv.noIds && /^an? /.test(l)) ? `baby ${l}` : l;
  }
  const c = gd.condition(p.held.id);
  if (c) return `nothing (hands taken by ${c.kind === "mark" ? "the" : "a"} ${c.kind === "mark" ? "" : `${c.kind}: `}${gd.name(p.held.id)})`;
  return gd.describeStack(p.held);
}

/** Server: deathStaggerTime (config.ts DEATH_STAGGER_S, 60 game s stock) from a wound to death unless healed. */
const WOUND_DEATH_SECONDS = DEATH_STAGGER_S;

/**
 * Your own wound, sickness or dying state, as the client shows it on your
 * body (the wound sprite in your hands, blood, the sick face).
 */
export function conditionLine(w: World, gd: GameData, me: Player, clock: TurnClock): string | null {
  const c = gd.condition(me.held.id);
  const name = gd.name(me.held.id);
  const src = c?.kind === "wound" ? w.woundSource() : null;
  const from = src ? ` from ${src}` : "";
  if (c?.kind === "sickness") return `You are SICK: ${name}. It passes with time if you survive; until then it fills your hands (it can't be dropped).`;
  if (c?.kind === "wound") {
    const h = gd.healers(me.held.id);
    const heal = h.length ? ` heals you (only ${h.slice(0, 3).map(withArticle).join(" or ")} used on you treats ${withArticle(name)})` : " heals you";
    const dying = me.dying ? ` You are bleeding: you die within ~${turnsText(WOUND_DEATH_SECONDS, clock).replace("about ", "")} unless someone${heal}; another wound halves the time left.` : "";
    return `You are WOUNDED: ${name}${from}. A wound fills your hands; it can't be dropped or eaten.${dying}`;
  }
  if (me.dying && me.dyingSick) return "You are very SICK and may die of it.";
  if (me.dying) return `You are DYING unless someone heals you (within ~${turnsText(WOUND_DEATH_SECONDS, clock).replace("about ", "")}).`;
  return null;
}

/** "WOUNDED (Hog Cut)", "SICK (Yellow Fever)", "DYING" for someone else, or "" */
function othersCondition(gd: GameData, p: Player): string {
  const c = gd.condition(p.held.id);
  if (c?.kind === "wound") {
    const h = gd.healers(p.held.id);
    return `, WOUNDED (${gd.name(p.held.id)}; hands taken${h.length ? `; treated only by ${h.slice(0, 3).map(withArticle).join(" or ")}` : ""})${p.dying ? ", bleeding" : ""}`;
  }
  if (c?.kind === "sickness") return `, SICK (${gd.name(p.held.id)}; hands taken)`;
  return p.dying ? (p.dyingSick ? ", SICK" : ", DYING") : "";
}

/** the PEOPLE list's people: everyone else within PEOPLE_RADIUS, nearest first (the list shows the first MAX_PEOPLE) */
function peopleNear(w: World, now: number): Player[] {
  const me = w.self;
  if (!me) return [];
  const pos = w.posOf(me, now);
  const people = [...w.players.values()].filter((p) => p.id !== me.id && dist(pos, w.posOf(p, now)) <= PEOPLE_RADIUS);
  return people.sort((a, b) => dist(pos, w.posOf(a, now)) - dist(pos, w.posOf(b, now)));
}

/** the "Your babies" line's babies (a mother's own under 3, wherever they are) */
function babiesShown(w: World): Player[] {
  const me = w.self;
  if (!me || !me.female) return [];
  return [...w.players.values()].filter((p) => p.ancestors[0] === me.id && w.currentAge(p) < 3);
}

/**
 * Exactly the people an observation built at `now` shows: the PEOPLE list (within PEOPLE_RADIUS, the first MAX_PEOPLE),
 * the speaker's own babies on the "Your babies" line, and a baby it holds. PERSON_NAMES actions resolve a name among
 * these only (agent.ts targetPerson), nearest first.
 */
export function peopleShown(w: World, now = w.now()): Player[] {
  const me = w.self;
  if (!me) return [];
  const out = new Map<number, Player>();
  for (const p of peopleNear(w, now).slice(0, MAX_PEOPLE)) out.set(p.id, p);
  for (const p of babiesShown(w)) out.set(p.id, p);
  const held = me.held.id < 0 ? w.players.get(-me.held.id) : undefined;
  if (held && held.id !== me.id) out.set(held.id, held);
  return [...out.values()];
}

function dist(a: [number, number], b: [number, number]) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
}

/** what a use does, from the hand's point of view: "get Ember Leaf, it becomes Long Straight Shaft" */
function useResult(gd: GameData, t: { newActor: number; newTarget: number }, held: number, target: number): string {
  const results: string[] = [];
  if (t.newActor !== held) results.push(t.newActor ? `get ${gd.name(t.newActor)}` : held ? `uses up ${gd.name(held)}` : "");
  // "it becomes Maple Tree" (same name, branch gone) says nothing; skip it
  if (t.newTarget !== target && gd.name(t.newTarget) !== gd.name(target)) results.push(t.newTarget ? `it becomes ${gd.name(t.newTarget)}` : "it's gone");
  return results.filter(Boolean).join(", ") || "something happens";
}

/**
 * Transitions available right now with the held item / bare hands on nearby
 * things, then what the client's hint pane shows a human (gd.hints): the
 * held object's other uses, whatever is in view, and the uses of a thing
 * our own last use just turned into something else (the client switches its
 * hint to that thing: after the drill makes an Ember Shaft it shows what
 * goes on the Ember Shaft).
 */
function recipeHints(w: World, gd: GameData, positions: [number, number][], now: number, clock: TurnClock): string[] {
  const me = w.self!;
  if (gd.condition(me.held.id)) return []; // a wound or sickness fills the hands: nothing to use
  const held = me.held.id > 0 ? me.held.id : 0;
  const out: string[] = [];
  const seen = new Set<string>();
  const inView = new Set<number>();
  if (held && gd.isFood(held)) out.push(`- eat the ${gd.name(held)} ("eat")`);
  if (held && gd.get(held)?.clothing && gd.get(held)!.clothing !== "n") out.push(`- wear the ${gd.name(held)} ("eat")`);
  for (const pos of positions) {
    const target = w.objAt(pos[0], pos[1]).id;
    if (!target) continue;
    inView.add(target);
    if (out.length >= MAX_HINTS) continue;
    const t = gd.transition(held, target);
    if (!t) continue;
    const key = `${held},${target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`- ${held ? "use on" : "bare hands on"} ${held && gd.name(held) === gd.name(target) ? "another " : ""}${gd.name(target)} (${pos[0]}, ${pos[1]}): ${useResult(gd, t, held, target)}`);
  }

  // the thing our last use just made, next to us (the client's hint follows it)
  const pos = w.posOf(me, now);
  let made: { x: number; y: number; id: number; prev: number; t: number } | null = null;
  for (let dy = -2; dy <= 2; dy++)
    for (let dx = -2; dx <= 2; dx++) {
      const c = w.cell(pos[0] + dx, pos[1] + dy);
      if (!c || c.by !== me.id || !c.sinceExact || c.since == null || !(c.prev && c.prev > 0) || c.prev === c.obj.id || !(c.obj.id > 0)) continue;
      if (now - c.since > clock.cycleMs * 1.5 || (made && made.t >= c.since)) continue;
      made = { x: pos[0] + dx, y: pos[1] + dy, id: c.obj.id, prev: c.prev, t: c.since };
    }
  // as in the client, a use that also changed what we hold points the hint at the new held thing
  // instead: show this only if what we hold now made it and stayed (or the hand is empty)
  const sameHand = (m: { prev: number; id: number }) => {
    const t = held ? gd.transition(held, m.prev) : null;
    return !held || (!!t && t.newActor === held && t.newTarget === m.id);
  };
  if (made && made.id !== held && sameHand(made)) {
    const uses = gd.hints(made.id).filter((t) => t.target === made!.id && !(t.actor === held && seen.has(`${held},${made!.id}`)));
    for (const t of uses.slice(0, MADE_HINTS))
      out.push(`- on the ${gd.name(made.id)} you just made (${made.x}, ${made.y}): ${t.actor ? gd.articleName(t.actor, made.id) : "bare hands"} -> ${useResult(gd, t, t.actor, made.id)}`);
  }

  // the held object's hint list, minus what is shown above
  if (held) {
    let n = 0;
    for (const t of gd.hints(held)) {
      if (n >= HELD_HINTS) break;
      if (t.actor === held) {
        if (t.target > 0 && inView.has(t.target)) continue; // in view: shown above with its place, or not usable from here
        // a thing the world never places shows up only where someone made it
        const where = t.target === -1 ? "on empty ground" : `on ${gd.articleName(t.target, held)} (${gd.madeOnly(t.target) ? "not found in the wild: it is made" : "none in view"})`;
        out.push(`- use it ${where}: ${useResult(gd, t, held, t.target)}`);
      } else {
        out.push(`- ${t.actor ? `${gd.articleName(t.actor, held)} used` : "bare hands"} on it, once it is on the ground: ${useResult(gd, t, t.actor, held)}`);
      }
      n++;
    }
  }
  return out;
}
