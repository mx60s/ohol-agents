// What one agent knows about the world: map cells it has been sent, players
// in range, its own body state. Built purely from server messages that agent's
// connection received, so it's exactly what that character could perceive.

import type { ServerMessage, ObjStack, OldGrave, PlayerUpdate } from "../protocol/types.ts";
import { withArticle, type Condition, type GameData } from "./gameData.ts";
import { cleanText } from "../safety.ts";
import { config, OBS_LEGACY, VIEW_RADIUS, PEOPLE_RADIUS } from "../config.ts";
import { turnClock } from "../agent/turns.ts";
import { BABY_NAMING_PHRASES, FAMILY_NAMING_PHRASES, firstNameKey, surnameOf } from "../agent/naming.ts";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** names come from in-game speech; they reach the public API, the stream and prompts */
const NAME_MAX = 60;
/** heard speech, as stored (the server limits speech length by age anyway) */
const SPEECH_MAX = 200;
// Views live in the same process. Reports delivered at the same frozen game instant
// still have an arrival order when the public map or leadership graph merges them.
let sightingSequence = 0;

export interface Cell {
  biome: number;
  floor: number;
  obj: ObjStack;
  t: number; // ms when last updated
  /** player whose action last changed this cell (MX responsible id), if any */
  by?: number;
  /** the object that was here before the last map change (MX), if we saw one */
  prev?: number;
  /** wall ms since the object here has been this id (for decay timers) */
  since?: number;
  /** true if we saw it appear (MX); false if it was already there when first seen */
  sinceExact?: boolean;
}

/** When an object came to be, as far as this client knows: wall ms, and whether we saw it happen. */
export interface Since {
  t: number;
  exact: boolean;
}

/** an object that left a cell or our hands within this many ms is the same one turning up elsewhere */
const HANDOFF_MS = 3000;

export interface Player {
  id: number;
  displayId: number;
  x: number;
  y: number;
  /** x,y are the destination while moving */
  moving: boolean;
  moveEndsAt: number;
  /** the current walk (from PM): start tile, waypoints, wall ms it takes in total */
  move?: { from: [number, number]; path: [number, number][]; totalMs: number };
  age: number;
  ageAt: number; // ms when age was reported
  /** wall seconds per game year, as the server reports it (60 x TIME_SCALE) */
  ageRate: number;
  /** tiles per wall second, as the server reports it (0 = unknown) */
  moveSpeed: number;
  held: ObjStack;
  clothing: ObjStack[];
  heat: number;
  name: string | null;
  female: boolean | null;
  dying: boolean;
  /** dying of a sickness (DY isSick), not bleeding from a wound */
  dyingSick?: boolean;
  /** Arrival order of the latest PU/PM across World views; used only to choose the newest sighting. */
  lastSeen: number;
  ancestors: number[]; // mother first
  eveId: number | null;
  /** a dead person as their grave names them (seen lines about a grave; GRAVE_NAMES decides the name) */
  onGrave?: true;
}

export interface Heard {
  t: number;
  speakerId: number | null; // null = location speech (sign read etc.)
  x: number;
  y: number;
  text: string;
  /** a server notice (MS), not speech */
  notice?: boolean;
  /** this line named that player (see markNamings) */
  named?: number;
  /** Original server speech in records made by clients that appended naming marks to the text. */
  spoken?: string;
  /** read aloud from a written thing (a ":TEXT" line), not said; `text` is without the ":" */
  read?: boolean;
  /** our own reading: the written thing it came from, as named in the game ("Written Paper"), if known */
  readFrom?: string;
  /** our own reading of a map: the place it marks */
  map?: MapMark;
}

/** Our own child (we are the mother), as last seen: kept while they're out of range. */
export interface ChildRecord {
  id: number;
  name: string | null;
  female: boolean | null;
  age: number;
  ageAt: number;
  ageRate: number;
  /** where and when (World.now) we last saw them */
  x: number;
  y: number;
  t: number;
}

/** a child's record is dropped once they would be this old (the labels say woman/man from 14) */
export const CHILD_RECORD_MAX_AGE = 14;

export interface SeenDeath {
  t: number;
  id: number;
  name: string | null;
  female: boolean | null;
  age: number;
  x: number;
  y: number;
  ancestors: number[];
  eveId: number | null;
}

/** Whose body a fresh grave is: the dead person as last seen (enough to describe them). */
export interface DeadPerson {
  id: number;
  name: string | null;
  female: boolean | null;
  /** age at death; -1 = unknown (a grave the server told us of, of someone we didn't see die) */
  age: number;
  ancestors: number[];
  eveId: number | null;
  /** the flower they wore, if known */
  flower?: string | null;
}

export interface GraveEntry {
  x: number;
  y: number;
  /** wall ms when linked */
  t: number;
  person: DeadPerson;
}

/** fresh graves forgotten after this long (wall ms; a Fresh Grave decays in minutes), and at most this many kept */
const GRAVE_KEEP_MS = 6 * 3600_000;
const GRAVE_MAX = 1000;
/** a death and a fresh grave this close (tiles) and this close in time (World.now ms) are the same body */
export const GRAVE_LINK_TILES = 2;
const GRAVE_LINK_MS = 10_000;

/**
 * Fresh graves and whose body each is (World links a death it saw to the grave the server
 * put down at or next to that spot). The identity of a body is visible to anyone who sees it,
 * so the agents of one world share one book (Population); the name shown still follows each
 * viewer's name rules (people.ts). Saved to `file` on change when given.
 */
export class GraveBook {
  private graves = new Map<string, GraveEntry>();
  private loaded = false;
  /** the flower a player wears (set by Population), noted with the death */
  flowerOf?: (playerId: number) => string | null;

  constructor(readonly file: string | null = null) {}

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const arr = JSON.parse(readFileSync(this.file, "utf8")) as GraveEntry[];
      for (const e of arr) if (e && Number.isFinite(e.x) && Number.isFinite(e.y) && e.person && Number.isFinite(e.person.id)) this.graves.set(`${e.x},${e.y}`, e);
    } catch {
      // none saved yet
    }
  }

  private save() {
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.graves.values()]));
      renameSync(tmp, this.file);
    } catch (e) {
      console.error("grave book save failed", e);
    }
  }

  at(x: number, y: number): GraveEntry | undefined {
    this.load();
    return this.graves.get(`${x},${y}`);
  }

  /** the flower a dead person wore, if a grave of theirs is known */
  flowerOfDead(id: number): string | null {
    this.load();
    for (const e of this.graves.values()) if (e.person.id === id) return e.person.flower ?? null;
    return null;
  }

  link(x: number, y: number, person: DeadPerson, now = Date.now()) {
    this.load();
    const k = `${x},${y}`;
    const cur = this.graves.get(k);
    if (cur && cur.person.id === person.id) return;
    this.graves.delete(k);
    this.graves.set(k, { x, y, t: now, person: { ...person, flower: person.flower ?? this.flowerOf?.(person.id) ?? null } });
    for (const [key, e] of this.graves) if (now - e.t > GRAVE_KEEP_MS || this.graves.size > GRAVE_MAX) this.graves.delete(key);
    this.save();
  }

  /** the grave at x,y is gone or decayed */
  forget(x: number, y: number) {
    this.load();
    if (this.graves.delete(`${x},${y}`)) this.save();
  }

  get size(): number {
    this.load();
    return this.graves.size;
  }
}

/** tiles: things (and animals) this close are in view; people within PEOPLE_RADIUS (both set in config.ts) */
export { VIEW_RADIUS, PEOPLE_RADIUS };
/** events kept in World.seen (the observation shows the last 10 of about 5 turns) */
const SEEN_KEEP = 50;
/** "did" lines kept per person per turn; more are counted on the last one */
const SEEN_DID_PER_TURN = 4;

/**
 * Someone's world-acting step that changed nothing (Body.lastNoop): use, drop,
 * swap, take out, or feeding a person. No client sees such a try (nothing in the
 * world changed); Population relays it to our other agents nearby (World.seeTried),
 * a deliberate beyond-human cue. Ids are object ids (0 = bare hands / empty tile).
 */
export interface TriedNothing {
  kind: "use" | "drop" | "swap" | "take_out" | "feed";
  x: number;
  y: number;
  /** what the actor held (> 0 an object; 0 bare hands) */
  held: number;
  /** the object on the tile before the try (0 = empty) */
  target: number;
  /** feed: the person it was offered to */
  person?: number;
}

/**
 * Something this character saw happen nearby (World.seen): one line of the
 * observation's WHAT YOU SAW NEARBY. `text` names people as {0}, {1}...
 * (an entry of `people`: a snapshot when it happened, or just the id), so the
 * line shows names learned later.
 */
export interface SeenEvent {
  t: number;
  kind: "view" | "born" | "died" | "baby" | "named" | "did" | "tried" | "ate" | "animal_seen" | "animal_move" | "wounded" | "emote" | "wiggle" | "rocket" | "flight" | "war";
  text: string;
  people: (Player | { id: number })[];
  /** a later event with the same key within a turn replaces this one */
  key?: string;
  /** further changes by the same person this turn, folded into this line */
  more?: number;
  /** further tries that did nothing by the same person this turn, folded into this line */
  moreTries?: number;
  /** "tried": the same try seen this many times this turn (one line, counted) */
  times?: number;
}

export interface WorldEvents {
  onSelfDied?(reason: string, age: number): void;
  onPlayerDied?(p: Player, reason: string): void;
  onPlayerAppeared?(p: Player): void;
  onHeard?(h: Heard): void;
  onMapChange?(x: number, y: number, before: ObjStack | null, after: ObjStack, responsibleId: number): void;
  onSelfUpdate?(u: PlayerUpdate): void;
  onAte?(foodId: number): void;
  /** a new line in World.seen (not called when one is merged into an earlier line) */
  onSeen?(e: SeenEvent): void;
  /**
   * The server's private cue over our own head ("+HOMESICK+", "+HOME+", "+FREE REIN+"):
   * a feeling the client shows with an emote, not words we said. `wasHomesick`: before this cue.
   */
  onCue?(word: string, wasHomesick: boolean): void;
  /** PJ: someone started an attack on us (targetId = our id), or gave one up (targetId 0); only the target is told */
  onPosse?(killerId: number, targetId: number): void;
}

/**
 * Feeling homesick (server.cpp, on every walk: start and end tile against
 * isBirthland): the server says "+HOMESICK+" over our head, only to us, when a
 * walk leaves the family's homeland, and "+HOME+" when one ends back inside it
 * ("+FREE REIN+": a person with no homeland, out of someone else's). Being
 * carried is no walk: a baby carried out gets no cue.
 */
export interface Homesick {
  t: number;
  /** compass word toward the homeland ("south"): back toward where the walk that left it started; null if unknown */
  toward: string | null;
}

/** "You feel homesick: ..." as the agent is told when it leaves (nothing about births: that's for it to find out) */
export function homesickNotice(h: Homesick | null): string {
  return `You feel homesick: you have left your family's homeland.${h?.toward ? ` It lies back the way you came, to the ${h.toward}.` : ""}`;
}

/** the YOU line while outside the homeland */
export const HOMESICK_LINE = "You feel homesick: you are outside your family's homeland.";

/** a +WORD+ cue in a speech line (the server's client cues: +HOMESICK+, +FREE REIN+, +FAMILY+) */
const CUE_RE = /\+([A-Z](?:[A-Z ]*[A-Z])?)\+/g;
/** cues over our own head that are not shown as notices: feelings (World.homesick) and the offspring marker */
const SELF_CUES_HANDLED = new Set(["HOMESICK", "HOME", "FREE REIN", "FAMILY"]);
/** a MOVE we sent this long ago (World.now ms) is the walk the server's homeland cue is about */
const CUE_MOVE_MS = 5000;

/** "south", "northeast": the compass word from `from` toward `to` (y grows north); null for the same tile */
export function compassWord(from: [number, number], to: [number, number]): string | null {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  if (!dx && !dy) return null;
  const ns = Math.abs(dy) * 2 >= Math.abs(dx) ? (dy > 0 ? "north" : dy < 0 ? "south" : "") : "";
  const ew = Math.abs(dx) * 2 >= Math.abs(dy) ? (dx > 0 ? "east" : dx < 0 ? "west" : "") : "";
  return ns + ew;
}

/**
 * Emotes by the server's emotion index (OneLifeData7 contentSettings/emotionWords.ini, in order).
 * A player-sent one ("/word") is named by the word the sender typed. One the server puts on someone
 * ("*word": killEmotionIndex 16, victimTerrifiedEmotionIndex 27, homesick 28, home 19, refuseFood 30,
 * starving 31, satisfied 32, sicknesses and tattoos) is described by what it shows, from the names of
 * its sprite objects (contentSettings/emotionObjects.ini), not by a diagnosis.
 */
export const EMOTE_NAMES: (string | { shows: string })[] = [
  "happy", "mad", "angry", "sad", "devious", "joy", "blush",
  { shows: "yellow skin" }, // 7 yellowFever: Jaundice Head, Jaundice Body
  { shows: "snow splattered on the face" }, // 8 snowSplat: Snowball Splat Face
  "hubba", "ill", "yoohoo", "hmph", "love", "oreally", "shock",
  { shows: "anger brows and a fierce mouth" }, // 16 murderFace: Anger Brows, Murder Mouth
  { shows: "a tattoo on the chest" }, // 17
  { shows: "pale skin and a sad mouth" }, // 18 pneumonia: Sad Mouth, Palor Head, Palor Body
  { shows: "a relieved mouth" }, // 19 biomeRelief: Relief Mouth
  { shows: "a sad mouth and a parched look" }, // 20 dehydration: Sad Mouth, Dehydration Head and Body
  { shows: "a sad mouth and a flushed look" }, // 21 heatStroke: Sad Mouth, Heat Stroke Head and Body
  { shows: "a tattoo on the back" }, { shows: "a tattoo on the mouth" }, { shows: "a tattoo on the head" }, { shows: "a tattoo on the face" }, { shows: "a tattoo on the stomach" }, // 22-26
  { shows: "a terrified mouth" }, // 27 terrified: Terrified Mouth
  { shows: "a homesick mouth" }, // 28 homesick: Homesick Mouth
  { shows: "a shocked mouth and a flushed look" }, // 29 spicyFood: Shock Mouth, Heat Stroke Head and Body
  { shows: "a refusing mouth" }, // 30 refuseFood: Refuse Mouth
  { shows: "sad brows and a starving mouth" }, // 31 starving: Sad Brows, Starving Mouth
  { shows: "a satisfied mouth" }, // 32 satisfied: Satisfied Mouth
  { shows: "no head" }, // 33 headless (hidden)
  "point", "wait", "wave", "here", "upyours",
  { shows: "no body" }, // 39 bodyless (ghosts; hidden)
];
/**
 * One or two words per emote for the stream viewer (AgentView.emote), by the same index; null = not shown there (no face to
 * show, or homesick/home relief, which the stream already shows as cues).
 */
export const EMOTE_WORDS: (string | null)[] = [
  "happy", "mad", "angry", "sad", "devious", "joy", "blush", "jaundice", "snow splat",
  "hubba", "ill", "yoohoo", "hmph", "love", "oreally", "shock", "fierce", "tattoo", "pneumonia", null, "parched", "overheated",
  "tattoo", "tattoo", "tattoo", "tattoo", "tattoo", "terrified", null, "spicy", "refuses food", "starving", "satisfied", null,
  "point", "wait", "wave", "here", "upyours", null,
];

/** not shown: no face to show (33 headless, 39 bodyless: ghosts, off here); our own homesick/home cues are told as feelings */
const EMOTES_HIDDEN = new Set([33, 39]);
const EMOTES_SELF_TOLD = new Set([19, 28]);

/** OHOL: everyone dies of old age at 60 */
export const MAX_AGE = 60;

// --- time scale (TIME_SCALE; see server/patches/time-scale.patch) ---
// The server reports every duration and speed in wall seconds (PU age_r and
// move_speed, PM eta, HX food_time), so ages, move ETAs and food ETAs below
// use those numbers as-is. Only client-side constants scale with timeScale.
/** stock adult walking speed, tiles per game second */
export const STOCK_MOVE_SPEED = 3.75;
/** stock seconds per game year */
export const STOCK_SECONDS_PER_YEAR = 60;

/**
 * Wall ms to walk `tiles` at `speed` tiles per wall second (server-reported;
 * falls back to the stock speed slowed by timeScale when unknown).
 */
export function walkMs(tiles: number, speed: number, timeScale = config.timeScale): number {
  const v = speed > 0 ? speed : STOCK_MOVE_SPEED / timeScale;
  return (tiles / v) * 1000;
}

const EMPTY: ObjStack = { id: 0, contained: [] };
/** how long after a wound appears the attacker's map update is still taken as the attack (wall ms) */
const WOUND_SOURCE_MS = 3000;

export class World {
  cells = new Map<string, Cell>();
  players = new Map<number, Player>();
  heard: Heard[] = [];
  /** people who died within our view (we got their death update) */
  deaths: SeenDeath[] = [];
  selfId: number | null = null;
  /** A new self PU can arrive while game time is frozen, even before send() returns. */
  selfUpdates = 0;
  food = 0;
  foodCapacity = 0;
  heat = 0.5;
  foodTime = 0;
  yumBonus = 0;
  /** FX yum_multiplier: the yum chain the client shows on its "Nx" slip (unique foods in a row, minus one) */
  yumMultiplier = 0;
  /** PU held_yum for our own held food: the client's YUM slip (else MEH for food) */
  heldYum = false;
  /** when (World.now) food or yum bonus last went down: the server's next drain is foodTime after it */
  foodDropAt: number | null = null;
  /** our own living children, last seen position and time (see ChildRecord) */
  children = new Map<number, ChildRecord>();
  craving: number | null = null;
  learnedTools = new Set<number>();
  dead = false;
  deathReason: string | null = null;
  lastMoveSeq = 1;
  /** last done_moving seq the server confirmed for us */
  doneMovingSeq = 0;
  /** set when server forced our position; must FORCE-ack before acting */
  forcedPos: [number, number] | null = null;
  /**
   * A forced position that reached us while the server had us walking (done_moving 0): the update then gives the spot
   * part-way, but the server takes the acknowledgement only for where that walk ends (server.cpp FORCE: m.x == xd), and
   * until it has one it ignores everything we send but speech. So the acknowledgement is sent again from the update
   * that ends the walk (forceAgain; Body.syncForce). Seen in the pilot of 9 Dec: a carried child's walk and her mother's
   * put-down in the same server step left the child unable to act until she starved.
   */
  private forcedMidMove = false;
  forceAgain: [number, number] | null = null;
  /**
   * Home, as the official client tracks it: the Home Marker nearest the
   * centre of the first map chunk (within 16 tiles; a child born near its
   * family's marker inherits it), or a marker this character placed itself.
   */
  home: { x: number; y: number } | null = null;
  /** where this character's body first appeared (birth spot, or where an Eve spawned) */
  birthPos: [number, number] | null = null;
  /** outside the family's homeland, as the server's cues say (see Homesick); null = not homesick */
  homesick: Homesick | null = null;
  /** the last walk we sent (Body.move), on the World clock: which way a homeland crossing went */
  lastMove: { t: number; from: [number, number]; to: [number, number] } | null = null;
  /** who carried us at the last message (a put-down ends what the homeland cues can tell) */
  private carriedBy: number | null = null;
  private firstPU = true;
  /** client-side copy of TIME_SCALE (the server's game clock slowdown) */
  timeScale = config.timeScale;
  private warnedTimeScale = false;
  private firstChunk = true;
  /** when our held object became the one we hold (decay timers; a picked-up item keeps its timer) */
  heldSince: Since | null = null;
  /**
   * Our current wound: where we stood when it appeared and the attacker seen
   * next to us then (null while none has been seen). Kept while the wound
   * changes on the body (Hog Cut -> Clean Hog Cut).
   */
  private wound: { at: [number, number]; t: number; by: string | null } | null = null;
  /** objects that just left a cell or our hands, by id: their timers carry over when they turn up again */
  private handoff = new Map<number, Since & { at: number }>();
  /** what this character saw happen nearby, oldest first (see SeenEvent); this World is one life */
  seen: SeenEvent[] = [];
  /** events with the same key within this many ms (one turn of the clock `now` runs on) are one line */
  seenMergeMs = turnClock(config).cycleMs;
  /** people within PEOPLE_RADIUS at the last check; null until our own first update */
  private inView: Set<number> | null = null;
  /** where and when (World.now) each person was when they last went out of our view */
  lastInView = new Map<number, { x: number; y: number; t: number }>();
  private noteLeftView(p: Player, now = this.now()) {
    const [x, y] = this.posOf(p, now);
    this.lastInView.set(p.id, { x, y, t: now });
  }
  /** others' held object before their last change, for what a map change was done with */
  private heldBefore = new Map<number, { id: number; t: number }>();
  /** a dangerous animal's coalescing key, by the cell it is on */
  private animalKeys = new Map<string, string>();
  private animalSeq = 0;
  /** fresh graves and whose body each is: shared by the agents of one world (Agent sets Population's) */
  graveBook = new GraveBook();
  /** deaths and new fresh graves seen in the last moments, not linked yet */
  private pendingDeaths: { p: DeadPerson; x: number; y: number; t: number }[] = [];
  private pendingGraves: { x: number; y: number; t: number }[] = [];
  /**
   * The latest monument call (MN): where the client's second arrow points and its label word
   * (LivingLifePage.cpp: "LNCH" for a +rocketArrow object, "HELL" for +hellArrow, else "BELL").
   * One at a time; a child inherits its mother's (the server resends it).
   */
  monument: { x: number; y: number; id: number; label: string } | null = null;
  /** war or peace between pairs of families (WR; key "a,b" with a < b; unlisted = neutral) */
  wars = new Map<string, "war" | "peace">();
  private warsSeen = false;
  /** who owns each ownable thing the server told us about (OW), by tile */
  owners = new Map<string, number[]>();
  /** ownable things asked about (OWNER x y), so each is asked once while it stays */
  private ownerAsked = new Set<string>();
  /** the latest emote shown on each person (PE), when (World.now) */
  lastEmote = new Map<number, { emot: number; t: number; wall?: number }>();
  /**
   * RESULT_HINTS: what we learned about a baby's food when we last picked it up as a nursing woman (Body.pickUpBaby:
   * it nursed and is full, or it refused and so has more than 2), and since when (World.now) it has been out of a
   * nursing woman's arms (agent/babycare.ts keeps it; null while held)
   */
  babyCare = new Map<number, { food: number; cap: number; downAt: number | null }>();
  /** the server's "AS <TITLE>, YOU ISSUED AN ORDER TO YOUR N FOLLOWERS" notice: N, and a count of such notices */
  orderIssued: { followers: number; seq: number } | null = null;
  private orderIssuedSeq = 0;
  /** hand-pickable food this life's observations showed ("Nearest food by hand"), by "x,y" (agent.ts records it) */
  foodShown = new Map<string, { x: number; y: number; id: number }>();
  /** PERSON_NAMES: how this character names a person in a game notice (set by the agent; absent = "#id") */
  personRef?: (id: number) => string;
  /** player id -> the people who exiled them (EX) */
  exiledBy = new Map<number, Set<number>>();
  /** the emote we last asked for (Body.emote): its echo is not news to us */
  private emoteSent: { emot: number; t: number } | null = null;
  /** who lies in each grave the server told us of (GO), and when (World.now) it said so */
  oldGraves = new Map<string, OldGrave & { t: number }>();
  /** graves asked about (GRAVE x y), so each is asked once while it stays */
  private graveAsked = new Set<string>();

  /**
   * @param now the clock timestamps and extrapolation run on: wall time, or with
   * the turn clock (TURN_CLOCK=1) a game-paced clock that stands still while the
   * server's game clock is paused (TurnCoordinator.now), so ages, walks and
   * timers don't advance while everyone thinks
   */
  constructor(private gd: GameData, private ev: WorldEvents = {}, readonly now: () => number = Date.now) {}

  get self(): Player | undefined {
    return this.selfId == null ? undefined : this.players.get(this.selfId);
  }

  /**
   * When an object that just turned up (in a cell or in our hands) came to
   * be: if the same kind just left our hands or a cell (picked up, dropped),
   * it's that object and keeps its age; if `near` (our tile) has one next to
   * it, the pickup's map update hasn't arrived yet; else it is new now.
   */
  private arrivalOf(id: number, now: number, near?: [number, number]): Since {
    if (!(id > 0)) return { t: now, exact: true };
    const h = this.handoff.get(id);
    if (h && now - h.at < HANDOFF_MS) {
      this.handoff.delete(id);
      return { t: h.t, exact: h.exact };
    }
    const me = this.self;
    if (!near && me && me.held.id === id && this.heldSince) return { ...this.heldSince };
    if (near)
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const c = this.cells.get(`${near[0] + dx},${near[1] + dy}`);
          if (c && c.obj.id === id && c.since != null) return { t: c.since, exact: !!c.sinceExact };
        }
    return { t: now, exact: true };
  }

  /**
   * Who gave our current wound: the attacker that was next to us when it
   * appeared ("a Wild Boar"); if none was seen, every animal or weapon that
   * gives this wound ("a Wolf or a Grizzly Bear or ..."). Null if we have no
   * wound or nothing is known to give it.
   */
  woundSource(): string | null {
    const me = this.self;
    const c = me ? this.gd.condition(me.held.id) : null;
    if (!me || c?.kind !== "wound") return null;
    if (!this.wound) this.wound = { at: [me.x, me.y], t: this.now(), by: null };
    // the attacker's map update can arrive just after the wound
    if (!this.wound.by && this.now() - this.wound.t <= WOUND_SOURCE_MS) this.wound.by = this.attackerNear(this.wound.at, c);
    if (this.wound.by) return this.wound.by;
    return c.from.length ? c.from.map(withArticle).join(" or ") : null;
  }

  /** attackers that give this condition on or next to `at`, as they are now or were just before their last change */
  private attackerNear(at: [number, number], c: Condition): string | null {
    const names: string[] = [];
    const now = this.now();
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const cell = this.cell(at[0] + dx, at[1] + dy);
        if (!cell) continue;
        const ids = [cell.obj.id];
        if (cell.prev && now - cell.t <= WOUND_SOURCE_MS) ids.push(cell.prev);
        for (const id of ids) {
          if (!(id > 0) || !c.attackers.has(this.gd.base(id))) continue;
          const n = withArticle(this.gd.name(this.gd.base(id)));
          if (!names.includes(n)) names.push(n);
        }
      }
    return names.length ? names.join(" or ") : null;
  }

  /** When the object at x,y came to be (null if unknown). */
  sinceAt(x: number, y: number): Since | null {
    const c = this.cell(x, y);
    return c && c.since != null ? { t: c.since, exact: !!c.sinceExact } : null;
  }

  cell(x: number, y: number): Cell | undefined {
    return this.cells.get(`${x},${y}`);
  }

  objAt(x: number, y: number): ObjStack {
    return this.cell(x, y)?.obj ?? EMPTY;
  }

  /** Walkable as far as we know. Unknown cells count as walkable. */
  walkable(x: number, y: number): boolean {
    const c = this.cell(x, y);
    if (!c) return true;
    return !this.gd.blocksWalking(c.obj.id);
  }

  /** Who is carrying player p, if anyone we can see. */
  carrierOf(p: Player): Player | undefined {
    for (const q of this.players.values()) if (q.held.id === -p.id) return q;
    return undefined;
  }

  /** Wall ms to walk `tiles` at our own server-reported speed. */
  walkMs(tiles: number): number {
    return walkMs(tiles, this.self?.moveSpeed ?? 0, this.timeScale);
  }

  /**
   * Where someone is now: a carried baby is with its carrier; someone else
   * mid-walk is at their interpolated spot along the path (x,y already hold
   * the destination). Our own x,y is exact (actions wait for done_moving).
   */
  posOf(p: Player, now = this.now()): [number, number] {
    const c = this.carrierOf(p);
    if (c) return this.posOf(c, now);
    if (p.id === this.selfId || !this.isWalking(p, now) || !p.move) return [p.x, p.y];
    const { from, path, totalMs } = p.move;
    const left = (p.moveEndsAt - now) / Math.max(1, totalMs);
    const steps = path.length;
    const done = Math.max(0, Math.min(steps, Math.floor((1 - left) * steps)));
    return done === 0 ? from : path[done - 1];
  }

  /** someone else is walking right now (their x,y is where they're going) */
  isWalking(p: Player, now = this.now()): boolean {
    return p.moving && now < p.moveEndsAt;
  }

  /**
   * Age extrapolated from the last update, capped at OHOL's max age. Without
   * the cap a stalled server or a sleeping host (wall time passes, no updates)
   * made ages run past 60 (deaths were recorded at 82 and 84).
   */
  currentAge(p: Player): number {
    if (!p.ageRate) return Math.min(p.age, MAX_AGE);
    // ageRate is wall s/year from the server, so this already follows TIME_SCALE
    return Math.min(MAX_AGE, p.age + (this.now() - p.ageAt) / 1000 / p.ageRate);
  }

  handle(m: ServerMessage) {
    const now = this.now();
    switch (m.type) {
      case "MC": {
        const { chunk } = m;
        for (let cy = 0; cy < chunk.h; cy++)
          for (let cx = 0; cx < chunk.w; cx++) {
            const c = chunk.cells[cy * chunk.w + cx];
            if (!c) continue;
            const k = `${chunk.x + cx},${chunk.y + cy}`;
            const prev = this.cells.get(k);
            const keep = prev && prev.obj.id === c.obj.id && prev.since != null;
            this.cells.set(k, { biome: c.biome, floor: c.floor, obj: c.obj, t: now, since: keep ? prev.since : now, sinceExact: keep ? prev.sinceExact : false });
          }
        if (this.firstChunk) {
          this.firstChunk = false;
          this.findStartingHome(chunk);
        }
        break;
      }
      case "MX":
        for (const ch of m.changes) {
          const k = `${ch.x},${ch.y}`;
          const prev = this.cells.get(k);
          const by = ch.responsibleId < -1 ? -ch.responsibleId : ch.responsibleId;
          const same = prev && prev.obj.id === ch.obj.id && prev.since != null;
          if (!same && prev && prev.obj.id > 0 && prev.since != null) this.handoff.set(prev.obj.id, { t: prev.since, exact: !!prev.sinceExact, at: now });
          const since = same ? { t: prev.since!, exact: !!prev.sinceExact } : this.arrivalOf(ch.obj.id, now);
          this.cells.set(k, { biome: prev?.biome ?? -1, floor: ch.floor, obj: ch.obj, t: now, by: by > 0 ? by : undefined, prev: prev?.obj.id, since: since.t, sinceExact: since.exact });
          if (ch.from) {
            // moving object (animal) left its old cell
            const fk = `${ch.from.x},${ch.from.y}`;
            const fc = this.cells.get(fk);
            if (fc && fc.obj.id === ch.obj.id) this.cells.set(fk, { ...fc, obj: EMPTY, t: now, since: now, sinceExact: true });
          }
          this.trackPlacedHome(ch.x, ch.y, prev?.obj.id ?? 0, ch.obj.id, ch.responsibleId);
          this.seeMapChange(ch.x, ch.y, prev?.obj ?? null, ch.obj, by, ch.from ?? null);
          if (!ch.from) this.trackGrave(ch.x, ch.y, prev?.obj.id ?? 0, ch.obj.id, now);
          this.ev.onMapChange?.(ch.x, ch.y, prev?.obj ?? null, ch.obj, ch.responsibleId);
        }
        break;
      case "PU": {
        // client convention: our player is the last one in the first PU batch
        if (this.firstPU && m.updates.length && this.selfId == null) {
          this.selfId = m.updates[m.updates.length - 1].id;
        }
        this.firstPU = false;
        for (const u of m.updates) this.applyPU(u, now);
        break;
      }
      case "PM":
        for (const mv of m.moves) {
          const p = this.players.get(mv.id);
          if (!p) continue;
          const dest = mv.path.length ? mv.path[mv.path.length - 1] : mv.start;
          // track destination; PU with done_moving will confirm
          p.x = dest[0];
          p.y = dest[1];
          p.moving = true;
          p.moveEndsAt = now + mv.etaSec * 1000; // etaSec: wall seconds (TIME_SCALE applied by the server)
          p.move = { from: mv.start, path: mv.path, totalMs: Math.max(mv.totalSec, mv.etaSec) * 1000 };
          p.lastSeen = ++sightingSequence;
        }
        break;
      case "PO":
        for (const id of m.ids) {
          if (id === this.selfId) continue;
          const p = this.players.get(id);
          if (p && this.inView?.delete(id)) {
            this.noteLeftView(p);
            this.pushSeen("view", "{0} went out of view", [this.snap(p)], `view:${id}`);
          }
          this.players.delete(id);
        }
        break;
      case "PS":
        for (const s of m.says) {
          const p = this.players.get(s.id);
          const r = readSpeechTags(s.text, this.personRef);
          // a private line about someone else (your leader, mother, a new baby, an expert...), sent as if we said it:
          // the client shows it as a pointer, not speech
          if (r.notice) {
            // where that person or place is, as the client's arrow shows it: where we see them, else the server's mark
            const who = r.pointerId != null ? this.players.get(r.pointerId) : undefined;
            const me = this.selfId != null ? this.players.get(this.selfId) : undefined;
            if (OBS_LEGACY) {
              // as before the parity work: a place only for someone in view, rounded straight-line tiles
              const dist = who && me ? Math.round(Math.hypot(this.posOf(who)[0] - this.posOf(me)[0], this.posOf(who)[1] - this.posOf(me)[1])) : null;
              const where = who ? ` They are at (${this.posOf(who)[0]}, ${this.posOf(who)[1]})${dist != null ? `, ${dist} tiles from you` : ""}.` : "";
              this.pushHeard({ t: now, speakerId: null, x: 0, y: 0, text: cleanText(r.notice + where, SPEECH_MAX), notice: true });
              continue;
            }
            const at: [number, number] | null = who ? this.posOf(who) : r.map ? [r.map.x, r.map.y] : null;
            const dist = at && me ? Math.max(Math.abs(at[0] - this.posOf(me)[0]), Math.abs(at[1] - this.posOf(me)[1])) : null;
            const where = at ? ` ${r.pointerId != null || who ? "They are" : "It is"} at (${at[0]}, ${at[1]})${dist != null ? `, ${dist} tiles from you` : ""}.` : "";
            this.pushHeard({ t: now, speakerId: null, x: 0, y: 0, text: cleanText(r.notice + where, SPEECH_MAX), notice: true });
            continue;
          }
          // "+FAMILY+" (server makeOffspringSayMarker) and other +WORD+ markers are client cues, not words;
          // over our own head ("+HOMESICK+") they are a feeling, not something we said
          const cues: string[] = [];
          const words = r.text.replace(CUE_RE, (_m, w: string) => (cues.push(w), " ")).replace(/\s+/g, " ").trim();
          if (s.id === this.selfId) for (const c of cues) this.selfCue(c, now);
          if (!words) continue;
          // ":TEXT" is reading aloud (server forcePlayerToRead: picking up a written thing, or touching a fixed one);
          // players can't say ":" (it is not an allowed speech character), so a leading ":" is always reading
          const read = !OBS_LEGACY && /^:/.test(words);
          const said = read ? words.slice(1).trim() : words;
          if (read && !said) continue;
          const text = cleanText(said + (r.followerId != null && r.followerId === this.selfId && s.id !== this.selfId ? " [an order to you: you are their nearest follower]" : ""), SPEECH_MAX);
          const h: Heard = { t: now, speakerId: s.id, x: p?.x ?? 0, y: p?.y ?? 0, text };
          if (read) {
            h.read = true;
            if (s.id === this.selfId) {
              const from = this.readFrom();
              if (from) h.readFrom = from;
              // only our own reading carries the map's mark (server: *map is trimmed for everyone else)
              if (r.map) h.map = r.map;
            }
          }
          this.pushHeard(h);
        }
        break;
      case "LS":
        for (const s of m.says) this.pushHeard({ t: now, speakerId: null, x: s.x, y: s.y, text: cleanText(s.text, SPEECH_MAX) });
        break;
      case "FX":
        if (m.food.lastAteId > 0 && this.food !== m.food.food) this.ev.onAte?.(m.food.lastAteId);
        if (m.food.food + m.food.yumBonus < this.food + this.yumBonus) this.foodDropAt = now;
        this.food = m.food.food;
        this.foodCapacity = m.food.capacity;
        this.yumBonus = m.food.yumBonus;
        this.yumMultiplier = m.food.yumMultiplier;
        break;
      case "HX":
        this.heat = m.heat.heat;
        this.foodTime = m.heat.foodTime; // wall seconds per food pip (TIME_SCALE applied by the server)
        break;
      case "NM": {
        const names: { id: number; full: string }[] = [];
        for (const n of m.names) {
          if (n.first === "?") {
            // A founder's assigned surname is known before she has chosen a first name.
            const family = cleanText(n.last ?? "", NAME_MAX);
            if (family) this.founderSurnames.set(n.id, family);
          } else {
            names.push({ id: n.id, full: cleanText([n.first, n.last].filter(Boolean).join(" "), NAME_MAX) });
          }
        }
        const newNames = names.filter((n) => n.full && !(this.players.get(n.id)?.name ?? this.names.get(n.id)));
        const speakers = this.markNamings(newNames, now);
        for (const n of names) {
          const name = n.full || null;
          const p = this.players.get(n.id);
          const by = speakers.get(n.id);
          if (p) p.name = name;
          if (name && p && by != null) this.seeNaming(p, by);
          if (name) this.names.set(n.id, name);
          else this.names.delete(n.id);
        }
        break;
      }
      case "EX":
        // who exiled whom (the server sends changes to everyone): "<id> -1" starts id's list afresh
        for (const e of m.exiles) {
          if (e.by < 0) this.exiledBy.set(e.id, new Set());
          else (this.exiledBy.get(e.id) ?? this.exiledBy.set(e.id, new Set()).get(e.id)!).add(e.by);
        }
        break;
      case "FW":
        // who follows whom (server leadership; the client draws badges from this). -1 = follows no one
        for (const f of m.follows) {
          if (f.leaderId > 0) this.leaders.set(f.followerId, f.leaderId);
          else this.leaders.delete(f.followerId);
          this.leaderSeen.set(f.followerId, ++sightingSequence);
        }
        break;
      case "LN":
        for (const l of m.lineages) {
          this.lineage.set(l.id, { ancestors: l.ancestors, eveId: l.eveId });
          const p = this.players.get(l.id);
          if (p) {
            p.ancestors = l.ancestors;
            p.eveId = l.eveId;
          }
        }
        break;
      case "DY":
        for (const id of m.ids) {
          const p = this.players.get(id);
          if (p) {
            p.dying = true;
            p.dyingSick = !!m.sick?.includes(id);
          }
        }
        break;
      case "HE":
        for (const id of m.ids) {
          const p = this.players.get(id);
          if (p) {
            p.dying = false;
            p.dyingSick = false;
          }
        }
        break;
      case "GV":
        // the server says whose body a new grave holds (the client keeps it for the grave's hover label)
        for (const g of m.graves) this.graveOf(g.x, g.y, g.id, now);
        break;
      case "PE":
        if (OBS_LEGACY) break;
        for (const e of m.emotes) this.seeEmote(e.id, e.emot, e.ttl ?? 0, now);
        break;
      case "BW":
        if (OBS_LEGACY) break;
        // a baby on the ground wiggling (the client animates it)
        for (const id of m.ids) {
          const p = this.players.get(id);
          if (p && id !== this.selfId && this.inSight(this.posOf(p, now), PEOPLE_RADIUS)) this.pushSeen("wiggle", "{0} wiggled on the ground", [this.snap(p)], `wiggle:${id}`);
        }
        break;
      case "WR": {
        if (OBS_LEGACY) break;
        const next = new Map<string, "war" | "peace">();
        for (const p of m.pairs) next.set(`${Math.min(p.a, p.b)},${Math.max(p.a, p.b)}`, p.status);
        // a change between our family and another (an elders' PEACE or WAR): seen; the list sent at login is not news
        const mine = this.self?.eveId;
        if (this.warsSeen && mine != null) {
          const keys = new Set([...this.wars.keys(), ...next.keys()]);
          for (const k of keys) {
            const [a, b] = k.split(",").map(Number);
            if (a !== mine && b !== mine) continue;
            const before = this.wars.get(k) ?? "neutral", after = next.get(k) ?? "neutral";
            if (before === after) continue;
            const other = a === mine ? b : a;
            // which family: the people line of anyone of it in view says "[other family, at war]"
            this.pushSeen("war", after === "neutral" ? `your family and another family are no longer at ${before}` : `your family and another family are now at ${after}`, [], `war:${other}`);
          }
        }
        this.wars = next;
        this.warsSeen = true;
        break;
      }
      case "OW":
        if (OBS_LEGACY) break;
        this.owners.set(`${m.x},${m.y}`, m.owners);
        break;
      case "MN": {
        if (OBS_LEGACY) break;
        const raw = this.gd.get(m.id)?.name ?? "";
        this.monument = { x: m.x, y: m.y, id: m.id, label: /\+rocketArrow/.test(raw) ? "LNCH" : /\+hellArrow/.test(raw) ? "HELL" : "BELL" };
        break;
      }
      case "RR": {
        // the server shows every player the launch
        if (OBS_LEGACY) break;
        const p = this.players.get(m.playerId);
        this.pushSeen("rocket", `{0} rode the rocket`, [p ? this.snap(p) : { id: m.playerId }]);
        break;
      }
      case "FD": {
        // a flight landed: the person is there now (no walk)
        const p = this.players.get(m.playerId);
        if (p) {
          p.x = m.x;
          p.y = m.y;
          p.moving = false;
          p.move = undefined;
          if (!OBS_LEGACY && p.id !== this.selfId && this.inSight([m.x, m.y], PEOPLE_RADIUS)) this.pushSeen("flight", `{0} landed at (${m.x}, ${m.y})`, [this.snap(p)]);
        }
        break;
      }
      case "GO":
        for (const g of m.graves) this.oldGraves.set(`${g.x},${g.y}`, { ...g, t: now });
        break;
      case "CR":
        this.craving = m.craving.foodId;
        break;
      case "LR":
        for (const id of m.toolIds) this.learnedTools.add(id);
        break;
      case "PJ":
        this.ev.onPosse?.(m.killerId, m.targetId);
        break;
      case "MS":
        // The issuer already hears their own order. Recipients get a distinct ORDER FROM message.
        {
          const issued = /^AS [^,]+, YOU ISSUED AN ORDER TO YOUR (\d+) FOLLOWERS?:/i.exec(m.text);
          if (issued) {
            // not shown again, but the count is the order's outcome (phrases.ts)
            this.orderIssued = { followers: Number(issued[1]), seq: ++this.orderIssuedSeq };
            break;
          }
        }
        // shown to the player as an on-screen notice by the client
        // "**" is the client's line break ("ORDER FROM YOUR LADY:**PICK UP BABY")
        this.pushHeard({ t: now, speakerId: null, x: 0, y: 0, text: cleanText(m.text.replace(/:?\s*\*\*\s*/g, ": "), SPEECH_MAX), notice: true });
        break;
    }
    this.trackChildren(now);
    this.trackCarry();
    this.updateView(now);
  }

  /**
   * Graves in view to ask the server about (GRAVE x y), as the client does when the mouse is over
   * one: every grave or bones (origGrave) within VIEW_RADIUS not asked about yet and not already
   * known from a death we saw (GraveBook). Each is returned once; a grave that goes away is forgotten.
   */
  graveQueries(): [number, number][] {
    const me = this.self;
    if (!me || this.dead || OBS_LEGACY) return [];
    const [mx, my] = this.posOf(me);
    const out: [number, number][] = [];
    for (let dy = -VIEW_RADIUS; dy <= VIEW_RADIUS; dy++)
      for (let dx = -VIEW_RADIUS; dx <= VIEW_RADIUS; dx++) {
        const x = mx + dx, y = my + dy, k = `${x},${y}`;
        const id = this.objAt(x, y).id;
        if (!this.gd.isGrave?.(id)) {
          if (this.graveAsked.delete(k)) this.oldGraves.delete(k);
          continue;
        }
        if (this.graveAsked.has(k) || this.graveBook.at(x, y)) continue;
        this.graveAsked.add(k);
        out.push([x, y]);
      }
    return out;
  }

  /** War or peace between our family and the family `eveId` (WR), or null when neutral or unknown. */
  warWith(eveId: number | null): "war" | "peace" | null {
    const mine = this.self?.eveId;
    if (mine == null || eveId == null || mine === eveId) return null;
    return this.wars.get(`${Math.min(mine, eveId)},${Math.max(mine, eveId)}`) ?? null;
  }

  /**
   * Owned things in view to ask the server about (OWNER x y), as the client does on hover: every
   * ownable thing (+owned, +tempOwned, +followerOwned) within VIEW_RADIUS not asked about yet. Each
   * is returned once while it stays (the server sends changes itself); a thing that goes is forgotten.
   */
  ownerQueries(): [number, number][] {
    const me = this.self;
    if (!me || this.dead || OBS_LEGACY) return [];
    const [mx, my] = this.posOf(me);
    const out: [number, number][] = [];
    for (let dy = -VIEW_RADIUS; dy <= VIEW_RADIUS; dy++)
      for (let dx = -VIEW_RADIUS; dx <= VIEW_RADIUS; dx++) {
        const x = mx + dx, y = my + dy, k = `${x},${y}`;
        if (!this.gd.isOwnable?.(this.objAt(x, y).id)) {
          if (this.ownerAsked.delete(k)) this.owners.delete(k);
          continue;
        }
        if (this.ownerAsked.has(k)) continue;
        this.ownerAsked.add(k);
        if (!this.owners.has(k)) out.push([x, y]);
      }
    return out;
  }

  /** Body: we asked for this emote just now */
  noteEmoteSent(emot: number) {
    this.emoteSent = { emot, t: this.now() };
  }

  /**
   * PE: an emote on someone in view, as the client shows it on their face. -1 clears; ttl -2 is an
   * old permanent one (a tattoo) sent as we arrive: not news. Our own: only what the server put on
   * us (food refused, starving, terrified...), not the one we just asked for or the homesick cues.
   */
  private seeEmote(id: number, emot: number, ttl: number, now: number) {
    if (emot < 0) {
      this.lastEmote.delete(id);
      return;
    }
    this.lastEmote.set(id, { emot, t: now, wall: Date.now() });
    if (ttl === -2 || EMOTES_HIDDEN.has(emot)) return;
    const e = EMOTE_NAMES[emot] ?? { shows: `emote ${emot}` };
    const text = typeof e === "string" ? `{0} made the "${e}" emote` : `{0} now ${id === this.selfId ? "show" : "shows"} ${e.shows}`;
    if (id === this.selfId) {
      const asked = this.emoteSent && this.emoteSent.emot === emot && now - this.emoteSent.t < 3000;
      if (asked || EMOTES_SELF_TOLD.has(emot)) return;
      this.pushSeen("emote", text, [{ id }], `emote:${id}`);
      return;
    }
    const p = this.players.get(id);
    if (!p || !this.inSight(this.posOf(p, now), PEOPLE_RADIUS)) return;
    this.pushSeen("emote", text, [this.snap(p)], `emote:${id}`);
  }

  /** Body: a walk was sent from `from` to `to` */
  noteMoveSent(from: [number, number], to: [number, number]) {
    this.lastMove = { t: this.now(), from: [from[0], from[1]], to: [to[0], to[1]] };
  }

  /**
   * What we just read: the written thing in our hands (picked up), else a fixed written thing
   * next to us (touched: Way Stone). Null if neither is there.
   */
  private readFrom(): string | null {
    const me = this.self;
    if (!me) return null;
    if (me.held.id > 0 && this.gd.get(me.held.id)?.written) return this.gd.name(me.held.id);
    const [x, y] = this.posOf(me);
    for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const o = this.gd.get(this.objAt(x + dx, y + dy).id);
      if (o?.written && o.permanent) return this.gd.name(o.id);
    }
    return null;
  }

  /** a +WORD+ cue the server put over our own head */
  private selfCue(word: string, now: number) {
    const was = this.homesick != null;
    // the server's answer over our head (+NO MOTHER+, +NO LEADER+, +EXILED+, +NO PROPERTY+, +MORE FOOD+...): the client shows the words
    if (!OBS_LEGACY && !SELF_CUES_HANDLED.has(word)) this.pushHeard({ t: now, speakerId: null, x: 0, y: 0, text: cleanText(word, SPEECH_MAX), notice: true });
    if (word === "HOMESICK") {
      // the walk started inside the homeland (that's what made it a crossing): it lies back toward that start
      const m = this.lastMove && now - this.lastMove.t <= CUE_MOVE_MS ? this.lastMove : null;
      this.homesick = { t: now, toward: m ? compassWord(m.to, m.from) : null };
    } else if (word === "HOME" || word === "FREE REIN") this.homesick = null;
    this.ev.onCue?.(word, was);
  }

  /**
   * Put down after being carried: the server only checks our own walks, so a
   * carry in or out sends no cue. Whatever we felt before no longer says where
   * we are; drop it (the next walk across a border cues afresh).
   */
  private trackCarry() {
    const me = this.self;
    if (!me) return;
    const c = this.carrierOf(me)?.id ?? null;
    if (this.carriedBy != null && c == null) this.homesick = null;
    this.carriedBy = c;
  }

  /** A child's age now, extrapolated from the record (as currentAge does for a player). */
  childAge(c: ChildRecord): number {
    return c.ageRate ? c.age + (this.now() - c.ageAt) / 1000 / c.ageRate : c.age;
  }

  /** Refresh our children's records from the players in range; drop those who would be adults now. */
  private trackChildren(now: number) {
    const me = this.selfId;
    if (me == null) return;
    for (const p of this.players.values()) {
      if (p.id === me || p.ancestors[0] !== me) continue;
      const [x, y] = this.posOf(p, now);
      this.children.set(p.id, { id: p.id, name: p.name ?? this.names.get(p.id) ?? null, female: p.female, age: p.age, ageAt: p.ageAt, ageRate: p.ageRate, x, y, t: now });
    }
    for (const c of this.children.values()) {
      const n = this.names.get(c.id);
      if (n) c.name = n;
      if (this.childAge(c) >= CHILD_RECORD_MAX_AGE) this.children.delete(c.id);
    }
  }

  // LivingLifePage.cpp: "Found starting home marker" (closest to the birth chunk centre, dist^2 < 16*16)
  private findStartingHome(chunk: { x: number; y: number; w: number; h: number }) {
    const cx = chunk.x + Math.floor(chunk.w / 2), cy = chunk.y + Math.floor(chunk.h / 2);
    let best = 16 * 16;
    for (let y = chunk.y; y < chunk.y + chunk.h; y++)
      for (let x = chunk.x; x < chunk.x + chunk.w; x++) {
        if (!this.gd.isHomeMarker?.(this.objAt(x, y).id)) continue;
        const d = (x - cx) ** 2 + (y - cy) ** 2;
        if (d < best) {
          best = d;
          this.home = { x, y };
        }
      }
  }

  // the client adds a home when we place a marker, and drops it when we remove ours
  private trackPlacedHome(x: number, y: number, before: number, after: number, responsibleId: number) {
    const rid = responsibleId < -1 ? -responsibleId : responsibleId;
    if (this.selfId == null || rid !== this.selfId || !this.gd.isHomeMarker) return;
    if (this.gd.isHomeMarker(after)) this.home = { x, y };
    else if (this.gd.isHomeMarker(before) && this.home?.x === x && this.home?.y === y) this.home = null;
  }

  /** names and lineage persist even when players go out of range */
  names = new Map<number, string>();
  /** Explicitly assigned family surnames from NM; an entry alone never means a person has a first name. */
  founderSurnames = new Map<number, string>();

  /** A family surname the client has received for this person or their lineage. */
  familySurname(p: Pick<Player, "id" | "name" | "ancestors" | "eveId">): string | null {
    const founder = p.eveId ?? p.ancestors.at(-1) ?? p.id;
    return surnameOf(p.name) ?? this.founderSurnames.get(founder) ?? surnameOf(this.names.get(founder)) ?? surnameOf(this.names.get(p.ancestors[0]));
  }
  /** follower id -> leader id, from FW messages */
  leaders = new Map<number, number>();
  /** follower id -> arrival order of the latest FW, also for "follows no one" */
  leaderSeen = new Map<number, number>();
  lineage = new Map<number, { ancestors: number[]; eveId: number }>();

  /** NM confirms the name but has no speaker. Tag a line only when its speaker, words and target agree uniquely. */
  private markNamings(newNames: readonly { id: number; full: string }[], now: number): Map<number, number> {
    const speakers = new Map<number, number>();
    if (!newNames.length) return speakers;
    const matches = new Map<number, Heard | null>();
    for (let i = this.heard.length - 1; i >= 0; i--) {
      const h = this.heard[i];
      if (now - h.t > 2_000) break;
      const speakerId = h.speakerId;
      if (h.notice || h.read || h.named != null || speakerId == null) continue;
      const said = (h.spoken ?? h.text).toUpperCase();
      const held = this.players.get(speakerId)?.held.id;
      const candidates = newNames.filter((n) => {
        const self = speakerId === n.id;
        const lineage = this.lineage.get(n.id);
        if (this.founderSurnames.has(n.id)) return self && said === `I AM ${firstNameKey(n.full)}`;
        // Only founders can name themselves; a different speaker can only name a non-founder.
        if (lineage && self !== (lineage.eveId === n.id)) return false;
        if (!self && held != null && held < 0 && held !== -n.id) return false;
        const phrases = self ? FAMILY_NAMING_PHRASES : BABY_NAMING_PHRASES;
        // Depending on the server path a line can carry the given name or the full name.
        const given = firstNameKey(n.full);
        return phrases.some((p) => {
          if (said === `${p} ${n.full}` || said === `${p} ${given}`) return true;
          // A held baby is an unambiguous target even if only its given name survived translation.
          return !self && held === -n.id && said.startsWith(`${p} ${given} `) &&
            said.slice(p.length + 1).split(" ").length === n.full.split(" ").length;
        });
      });
      for (const n of candidates) {
        // An ambiguous line or two eligible lines for one recipient establish no speaker.
        matches.set(n.id, candidates.length === 1 && !matches.has(n.id) ? h : null);
      }
    }
    for (const [id, h] of matches) {
      if (h?.speakerId == null) continue;
      // The naming report is global. An ambiguous speaker still counts as a
      // competing explanation, even when we cannot see the reported target.
      if (h.speakerId !== id && h.speakerId !== this.selfId && id !== this.selfId) {
        const target = this.players.get(id);
        if (!target || !this.inSight(this.posOf(target, now), PEOPLE_RADIUS)) continue;
      }
      h.named = id;
      speakers.set(id, h.speakerId);
    }
    return speakers;
  }

  private pushHeard(h: Heard) {
    this.heard.push(h);
    if (this.heard.length > 100) this.heard.splice(0, this.heard.length - 100);
    this.ev.onHeard?.(h);
  }

  private applyPU(u: PlayerUpdate, now: number) {
    if (u.x == null || u.y == null) {
      const p = this.players.get(u.id);
      const reason = u.deathReason ?? "unknown";
      if (u.id === this.selfId) {
        this.dead = true;
        this.deathReason = reason;
        // the death update's own age is the server's (authoritative) age at death
        const age = Number.isFinite(u.age) && u.age > 0 ? Math.min(u.age, MAX_AGE) : p ? this.currentAge(p) : 0;
        this.ev.onSelfDied?.(reason, age);
      } else if (p) {
        const [dx, dy] = this.posOf(p);
        this.deaths.push({ t: now, id: p.id, name: p.name ?? this.names.get(p.id) ?? null, female: p.female, age: this.currentAge(p), x: dx, y: dy, ancestors: p.ancestors, eveId: p.eveId });
        if (this.deaths.length > 20) this.deaths.shift();
        const d = this.deaths[this.deaths.length - 1];
        this.pendingDeaths.push({ p: { id: d.id, name: d.name, female: d.female, age: d.age, ancestors: [...d.ancestors], eveId: d.eveId }, x: dx, y: dy, t: now });
        this.linkGraves(now);
        this.inView?.delete(p.id);
        if (this.inSight([dx, dy], PEOPLE_RADIUS)) {
          const cause = deathCause(this.gd, reason);
          this.pushSeen("died", `{0} died at (${dx}, ${dy})${cause ? `: ${cause}` : ""}`, [this.snap(p)]);
        }
        this.ev.onPlayerDied?.(p, reason);
      }
      if (u.id !== this.selfId) this.players.delete(u.id);
      this.children.delete(u.id);
      return;
    }
    let p = this.players.get(u.id);
    const isNew = !p;
    if (!p) {
      const lin = this.lineage.get(u.id);
      p = {
        id: u.id, displayId: u.displayId, x: u.x, y: u.y, moving: false, moveEndsAt: 0,
        age: u.age, ageAt: now, ageRate: u.ageRate, moveSpeed: u.moveSpeed, held: u.held, clothing: u.clothing, heat: u.heat,
        name: this.names.get(u.id) ?? null, female: this.gd.isFemaleDisplay(u.displayId), dying: false,
        lastSeen: 0, ancestors: lin?.ancestors ?? [], eveId: lin?.eveId ?? null,
      };
      this.players.set(u.id, p);
    }
    p.displayId = u.displayId;
    p.female = this.gd.isFemaleDisplay(u.displayId) ?? p.female;
    p.age = u.age;
    p.ageAt = now;
    p.ageRate = u.ageRate;
    p.moveSpeed = u.moveSpeed;
    // the server's seconds per year says which time scale it runs at
    if (!this.warnedTimeScale && u.ageRate > 0 && Math.abs(u.ageRate / (STOCK_SECONDS_PER_YEAR * this.timeScale) - 1) > 0.05) {
      this.warnedTimeScale = true;
      console.warn(`TIME_SCALE mismatch: server reports ${u.ageRate} s/year, client TIME_SCALE=${this.timeScale} expects ${STOCK_SECONDS_PER_YEAR * this.timeScale}`);
    }
    if (u.id === this.selfId && (isNew || p.held.id !== u.held.id || !this.heldSince)) {
      if (!isNew && p.held.id > 0 && this.heldSince) this.handoff.set(p.held.id, { ...this.heldSince, at: now });
      this.heldSince = isNew && u.held.id > 0 ? { t: now, exact: false } : this.arrivalOf(u.held.id, now, [u.x, u.y]);
    }
    if (u.id === this.selfId) {
      const c = this.gd.condition?.(u.held.id);
      if (c?.kind !== "wound") this.wound = null;
      else if (!this.wound) this.wound = { at: [u.x, u.y], t: now, by: this.attackerNear([u.x, u.y], c) };
    }
    if (u.id !== this.selfId) this.seePlayerUpdate(p, u, isNew, now);
    else if (!isNew) this.seeWound(p, u.held.id, now);
    p.held = u.held;
    p.clothing = u.clothing;
    p.heat = u.heat;
    p.lastSeen = ++sightingSequence;
    if (u.doneMovingSeq > 0 || u.forced) {
      p.x = u.x;
      p.y = u.y;
      p.moving = false;
    } else if (!p.moving || now > p.moveEndsAt + 500) {
      // a move the server ended without done_moving (e.g. picked up mid-crawl) mustn't freeze the position
      p.x = u.x;
      p.y = u.y;
      p.moving = false;
    }
    if (u.id === this.selfId) {
      this.selfUpdates++;
      this.heldYum = u.heldYum;
      if (!this.birthPos) this.birthPos = [u.x, u.y];
      if (u.doneMovingSeq > 0) this.doneMovingSeq = u.doneMovingSeq;
      if (u.forced) {
        this.forcedPos = [u.x, u.y];
        this.forcedMidMove = u.doneMovingSeq === 0;
        this.forceAgain = null;
      } else if (this.forcedMidMove && u.doneMovingSeq > 0) {
        this.forcedMidMove = false;
        this.forceAgain = [u.x, u.y];
      }
      this.ev.onSelfUpdate?.(u);
    }
    if (isNew && u.id !== this.selfId) {
      // a newborn: logged as born, not as coming into view
      if (this.inView && u.age < 0.2 && this.inSight(this.posOf(p, now), PEOPLE_RADIUS)) {
        this.inView.add(p.id);
        this.pushSeen("born", `{0} was born at (${p.x}, ${p.y})`, [this.snap(p)]);
      }
      this.ev.onPlayerAppeared?.(p);
    }
  }

  // --- what we saw happen nearby (WHAT YOU SAW NEARBY)

  private inSight(at: [number, number], radius: number): boolean {
    const me = this.self;
    if (!me) return false;
    const [mx, my] = this.posOf(me);
    return Math.max(Math.abs(at[0] - mx), Math.abs(at[1] - my)) <= radius;
  }

  private distToMe(at: [number, number]): number {
    const [mx, my] = this.self ? this.posOf(this.self) : at;
    return Math.max(Math.abs(at[0] - mx), Math.abs(at[1] - my));
  }

  /** a person as they are now, frozen (age stops at this moment) */
  private snap(p: Player): Player {
    return { ...p, age: this.currentAge(p), ageAt: this.now(), ageRate: 0, ancestors: [...p.ancestors], name: p.name ?? this.names.get(p.id) ?? null };
  }

  private who(id: number): Player | { id: number } {
    const p = this.players.get(id);
    return p ? this.snap(p) : { id };
  }

  private pushSeen(kind: SeenEvent["kind"], text: string, people: SeenEvent["people"], key?: string) {
    const now = this.now();
    const ids = people.map((p) => p.id).join(",");
    const k = key ?? `${kind}|${ids}|${text}`;
    let i = this.seen.length - 1;
    while (i >= 0 && !((this.seen[i].key ?? `${this.seen[i].kind}|${this.seen[i].people.map((p) => p.id).join(",")}|${this.seen[i].text}`) === k && now - this.seen[i].t < this.seenMergeMs)) i--;
    if (i >= 0) {
      const [e] = this.seen.splice(i, 1);
      // a dangerous animal that came into view this turn still did, wherever it went next
      const appeared = e.kind === "animal_seen" && kind === "animal_move";
      // the same try again: one line with a count
      const times = kind === "tried" ? { times: (e.times ?? 1) + 1 } : {};
      this.seen.push({ ...e, t: now, kind: appeared ? e.kind : kind, text: appeared ? text.replace(" moved to ", " came into view at ") : text, people, ...times });
      return;
    }
    // a person busy with many things: at most SEEN_DID_PER_TURN lines a turn (doings and tries together), the rest counted on the last
    if (kind === "did" || kind === "tried") {
      const mine = this.seen.filter((e) => (e.kind === "did" || e.kind === "tried") && e.people[0]?.id === people[0]?.id && now - e.t < this.seenMergeMs);
      if (mine.length >= SEEN_DID_PER_TURN) {
        const last = mine[mine.length - 1];
        if (kind === "did") last.more = (last.more ?? 0) + 1;
        else last.moreTries = (last.moreTries ?? 0) + 1;
        return;
      }
    }
    const e: SeenEvent = { t: now, kind, text, people, ...(key ? { key } : {}) };
    this.seen.push(e);
    if (this.seen.length > SEEN_KEEP) this.seen.splice(0, this.seen.length - SEEN_KEEP);
    try {
      this.ev.onSeen?.(e);
    } catch {
      // a listener must not break message handling
    }
  }

  /** people coming into and going out of view; the first check after we appear only notes who is there */
  private updateView(now: number) {
    const me = this.self;
    if (!me || this.dead) return;
    const seed = !this.inView;
    const view = (this.inView ??= new Set());
    for (const p of this.players.values()) {
      if (p.id === me.id) continue;
      const inR = this.inSight(this.posOf(p, now), PEOPLE_RADIUS);
      if (inR && !view.has(p.id)) {
        view.add(p.id);
        if (!seed) {
          const [x, y] = this.posOf(p, now);
          this.pushSeen("view", `{0} came into view at (${x}, ${y})`, [this.snap(p)], `view:${p.id}`);
        }
      } else if (!inR && view.has(p.id)) {
        view.delete(p.id);
        this.noteLeftView(p, now);
        if (!seed) this.pushSeen("view", "{0} went out of view", [this.snap(p)], `view:${p.id}`);
      }
    }
  }

  /** another person's update: a baby picked up or put down, a wound, something eaten */
  private seePlayerUpdate(p: Player, u: PlayerUpdate, isNew: boolean, now: number) {
    if (isNew) return;
    const before = p.held.id, after = u.held.id;
    if (before !== after) this.heldBefore.set(p.id, { id: before, t: now });
    if (!this.inView?.has(p.id) && !this.inSight(this.posOf(p, now), PEOPLE_RADIUS)) return;
    if (before !== after) {
      if (after < 0) this.pushSeen("baby", "{0} picked up {1}", [this.snap(p), this.who(-after)]);
      if (before < 0) this.pushSeen("baby", "{0} put down {1}", [this.snap(p), this.who(-before)]);
    }
    this.seeWound(p, after, now);
    if (u.justAte && u.lastAteId > 0) this.pushSeen("ate", `{0} ate ${withArticle(this.gd.name(u.lastAteId))}`, [this.snap(p)]);
  }

  /** a wound appeared on someone in view (ourselves included): who or what gave it, when seen */
  private seeWound(p: Player, after: number, now: number) {
    const c = this.gd.condition?.(after);
    if (c?.kind !== "wound" || this.gd.condition?.(p.held.id)?.kind === "wound") return;
    const at = this.posOf(p, now);
    if (!this.inSight(at, PEOPLE_RADIUS)) return;
    const by = this.attackerNear(at, c);
    const name = this.gd.name(after);
    this.pushSeen("wounded", by ? `${by} attacked {0}: ${name}` : `{0} was wounded: ${name}`, [p.id === this.selfId ? { id: p.id } : this.snap(p)]);
  }

  private seeNaming(p: Player, by: number | null) {
    // no naming line heard (names of people already named, sent as we arrive): nothing seen; ours: in YOUR LAST ACTIONS
    if (by == null || by === this.selfId) return;
    const speaker = by != null ? this.players.get(by) : undefined;
    if (!this.inSight(this.posOf(p), PEOPLE_RADIUS) && !(speaker && this.inSight(this.posOf(speaker), PEOPLE_RADIUS))) return;
    const target = p.id === this.selfId ? { id: p.id } : this.snap(p);
    if (by === p.id) this.pushSeen("named", "{0} named themself", [target]);
    else this.pushSeen("named", `{0} named {1}`, [this.who(by), target]);
  }

  /** a map change in view: another person's doing, or a dangerous animal moving */
  private seeMapChange(x: number, y: number, before: ObjStack | null, after: ObjStack, by: number, from: { x: number; y: number } | null) {
    const gd = this.gd;
    const a = before?.id ?? 0, b = after.id;
    // dangerous animals
    if (b > 0 && (gd.dangerRadius?.(b) ?? 0) > 0) {
      const fk = from ? `${from.x},${from.y}` : null;
      const key = (fk && this.animalKeys.get(fk)) || `animal:${++this.animalSeq}`;
      if (fk) this.animalKeys.delete(fk);
      this.animalKeys.set(`${x},${y}`, key);
      if (this.animalKeys.size > 200) this.animalKeys.delete(this.animalKeys.keys().next().value!);
      if (!this.inSight([x, y], VIEW_RADIUS)) return;
      const d = this.distToMe([x, y]);
      const what = withArticle(gd.name(b));
      const there = `(${x}, ${y}), ${d} tile${d === 1 ? "" : "s"} from you`;
      const wasInView = from ? this.inSight([from.x, from.y], VIEW_RADIUS) : a > 0 && gd.base(a) === gd.base(b);
      if (!wasInView && !(a > 0 && (gd.dangerRadius?.(a) ?? 0) > 0)) return this.pushSeen("animal_seen", `${what} came into view at ${there}`, [], key);
      if (!from) return;
      const merged = this.seen.some((e) => e.key === key && this.now() - e.t < this.seenMergeMs);
      // closer than it was (or already on this turn's line: the line keeps its latest position)
      if (merged || d < this.distToMe([from.x, from.y])) this.pushSeen("animal_move", `${what} moved to ${there}`, [], key);
      return;
    }
    if (!(by > 0) || by === this.selfId || from) return;
    if (!this.inSight([x, y], VIEW_RADIUS)) return;
    const actor = this.players.get(by);
    const people: SeenEvent["people"] = [actor ? this.snap(actor) : { id: by }];
    const at = `(${x}, ${y})`;
    const n = (id: number) => withArticle(gd.name(id));
    // a fresh grave whose body is known: "a Fresh Grave of {1}" (each viewer sees the name by its own rules)
    const grave = (id: number) => {
      const e = gd.isFreshGrave?.(id) ? this.graveBook.at(x, y) : undefined;
      // (someone we never saw: too little to describe them in a line)
      if (!e || e.person.age < 0) return "";
      people.push({ ...deadAsPlayer(e.person), onGrave: true });
      return ` of {${people.length - 1}}`;
    };
    let text: string | null = null;
    if (!a && b) text = `put down ${n(b)} at ${at}`;
    else if (a && !b) text = `picked up ${n(a)}${grave(a)} from ${at}`;
    else if (a && b && a !== b && gd.name(a) !== gd.name(b)) {
      const hb = this.heldBefore.get(by);
      const held = hb && this.now() - hb.t <= 1000 ? hb.id : actor?.held.id ?? 0;
      const tool = held > 0 && !gd.condition?.(held) ? n(held) : null;
      text = `used ${tool ?? "bare hands"} on ${n(a)}${grave(a)} at ${at}: it became ${gd.name(b)}`;
    } else if (a && a === b && before) {
      const count = (s: ObjStack) => {
        const m = new Map<number, number>();
        for (const c of s.contained) m.set(c.id, (m.get(c.id) ?? 0) + 1);
        return m;
      };
      const was = count(before), now = count(after);
      const added = [...now].find(([id, k]) => k > (was.get(id) ?? 0))?.[0];
      const removed = [...was].find(([id, k]) => k > (now.get(id) ?? 0))?.[0];
      if (added && added > 0) text = `put ${n(added)} into ${n(a)}${grave(a)} at ${at}`;
      else if (removed && removed > 0) text = `took ${n(removed)} out of ${n(a)}${grave(a)} at ${at}`;
    }
    if (text) this.pushSeen("did", `{0} ${text}`, people);
  }

  /** GV: the grave at x,y holds player `id`: described from their death if we saw it, else from what we know of them */
  private graveOf(x: number, y: number, id: number, now: number) {
    const seen = [...this.deaths].reverse().find((d) => d.id === id);
    const lin = this.lineage.get(id);
    const person: DeadPerson = seen
      ? { id, name: seen.name ?? this.names.get(id) ?? null, female: seen.female, age: seen.age, ancestors: [...seen.ancestors], eveId: seen.eveId }
      : { id, name: this.names.get(id) ?? null, female: null, age: -1, ancestors: lin?.ancestors ?? [], eveId: lin?.eveId ?? null };
    this.graveBook.link(x, y, person);
    this.pendingDeaths = this.pendingDeaths.filter((d) => d.p.id !== id);
    this.pendingGraves = this.pendingGraves.filter((g) => g.x !== x || g.y !== y);
  }

  /** a fresh grave appeared (link it to a death), changed into another fresh grave (kept), or decayed or went (forgotten) */
  private trackGrave(x: number, y: number, before: number, after: number, now: number) {
    const gd = this.gd;
    if (!gd.isFreshGrave) return;
    if (gd.isFreshGrave(after)) {
      if (!gd.isFreshGrave(before)) {
        this.pendingGraves.push({ x, y, t: now });
        this.linkGraves(now);
      }
    } else if (this.graveBook.at(x, y)) this.graveBook.forget(x, y);
  }

  /**
   * Link recent deaths to recent fresh graves, nearest first (within GRAVE_LINK_TILES and
   * GRAVE_LINK_MS). A pair is only linked when it is the one clear choice: if another death
   * is as near the same grave, or another grave as near the same death, neither is labelled.
   */
  private linkGraves(now: number) {
    this.pendingDeaths = this.pendingDeaths.filter((d) => now - d.t <= GRAVE_LINK_MS);
    this.pendingGraves = this.pendingGraves.filter((g) => now - g.t <= GRAVE_LINK_MS);
    const pairs: { g: { x: number; y: number; t: number }; d: { p: DeadPerson; x: number; y: number; t: number }; dist: number }[] = [];
    for (const g of this.pendingGraves)
      for (const d of this.pendingDeaths) {
        const dist = Math.max(Math.abs(g.x - d.x), Math.abs(g.y - d.y));
        if (dist <= GRAVE_LINK_TILES) pairs.push({ g, d, dist });
      }
    pairs.sort((a, b) => a.dist - b.dist);
    const done = new Set<object>();
    for (const pr of pairs) {
      if (done.has(pr.g) || done.has(pr.d)) continue;
      const rivals = pairs.filter((o) => o !== pr && o.dist === pr.dist && (o.g === pr.g || o.d === pr.d) && !done.has(o.g) && !done.has(o.d));
      done.add(pr.g);
      done.add(pr.d);
      // ambiguous: everyone involved stays unlabelled (no guessing later either)
      for (const o of rivals) {
        done.add(o.g);
        done.add(o.d);
      }
      if (!rivals.length) this.graveBook.link(pr.g.x, pr.g.y, pr.d.p);
    }
    this.pendingDeaths = this.pendingDeaths.filter((d) => !done.has(d));
    this.pendingGraves = this.pendingGraves.filter((g) => !done.has(g));
  }

  /**
   * Another person's try that changed nothing (relayed by Population from that
   * person's agent; no client gets it): a WHAT YOU SAW NEARBY line if they are
   * within VIEW_RADIUS of us. Facts only: what they tried, on what, and the outcome.
   */
  seeTried(by: number, t: TriedNothing) {
    if (this.dead || by === this.selfId) return;
    const actor = this.players.get(by);
    if (!actor || !this.inSight(this.posOf(actor), VIEW_RADIUS)) return;
    const gd = this.gd;
    const n = (id: number) => withArticle(gd.name(id));
    const at = `(${t.x}, ${t.y})`;
    const hand = t.held > 0 ? n(t.held) : "bare hands";
    const people: SeenEvent["people"] = [this.snap(actor)];
    let text: string;
    if (t.kind === "feed" && t.person != null) {
      people.push(this.who(t.person));
      text = t.held > 0 && gd.isFood(t.held) ? `tried to feed ${n(t.held)} to {1}: refused` : `tried ${hand} on {1}: nothing happened`;
    } else if (t.kind === "drop") text = `tried to put down ${n(t.held)}${t.target > 0 ? ` on ${n(t.target)}` : ""} at ${at}: nothing happened`;
    else if (t.kind === "swap") text = `tried to swap ${t.held > 0 ? n(t.held) : "empty hands"} for ${t.target > 0 ? n(t.target) : "an empty tile"} at ${at}: nothing happened`;
    else if (t.kind === "take_out") text = `tried to take something out of ${t.target > 0 ? n(t.target) : "an empty tile"} at ${at}: nothing happened`;
    else text = `tried ${hand} on ${t.target > 0 ? n(t.target) : "the empty ground"} at ${at}: nothing happened`;
    this.pushSeen("tried", `{0} ${text}`, people);
  }
}

/** a dead person as a frozen Player (for labels) */
export function deadAsPlayer(d: DeadPerson): Player {
  return {
    id: d.id, displayId: 0, x: 0, y: 0, moving: false, moveEndsAt: 0, age: d.age, ageAt: 0, ageRate: 0, moveSpeed: 0, held: EMPTY, clothing: [], heat: 0,
    name: d.name, female: d.female, dying: false, lastSeen: 0, ancestors: [...d.ancestors], eveId: d.eveId,
  };
}

/** a death's cause as the server reports it: "starved", "old age", "killed by a Wolf"; null if unknown */
export function deathCause(gd: GameData, reason: string): string | null {
  const r = reason.replace(/^reason_/, "");
  if (r === "hunger") return "starved";
  if (r === "age") return "old age";
  const k = /^killed_(\d+)$/.exec(r);
  if (k) return `killed by ${withArticle(gd.name(Number(k[1])))}`;
  if (!r || r === "unknown" || r === "disconnected") return null;
  return r.replace(/_/g, " ");
}


/** private-line tags (server.cpp PS "... *leader <id> *map x y"): what the line points at */
const NOTICE_TAGS: Record<string, string> = {
  leader: "your leader", baby: "a new baby in your family", mother: "your mother", expert: "an expert", owner: "the owner", visitor: "a visitor", prop: "your property",
};

/** a place a speech line points at (`*map x y [seconds]`): absolute coordinates (absolute-coords.patch), and how old, if given */
export interface MapMark {
  x: number;
  y: number;
  /** seconds since the map was made (only on a map we read ourselves) */
  ageS: number | null;
}

/**
 * Speech lines can carry client metadata the real client turns into arrows:
 * "ORDER, DIG *follower 3 *map 82 15" (public: the leader's order, marking the
 * nearest follower), "MY LADY *leader 2 *map 82 15" (private: who your leader
 * is and where), or ":TEXT *map 82 15 3600" (a map we read: the place it marks
 * and its age in seconds). Returns the spoken words without tags, the marked
 * place if any, and for a private pointer line a plain notice instead
 * ("Your leader is #2 (your lady).").
 */
/** `who`: how the character names a pointed-at person (PERSON_NAMES, people.ts PeopleView.ref); absent = "#id" as before */
export function readSpeechTags(raw: string, who?: (id: number) => string): { text: string; notice: string | null; followerId: number | null; pointerId?: number | null; map?: MapMark } {
  if (OBS_LEGACY) return readSpeechTagsLegacy(raw, who);
  const tags: { k: string; nums: number[] }[] = [];
  const text = raw
    .replace(/\s*\*([a-z]+)((?:\s+-?\d+(?:\.\d+)?)*)/gi, (_m, k: string, nums: string) => {
      tags.push({ k: k.toLowerCase(), nums: nums.trim() ? nums.trim().split(/\s+/).map(Number) : [] });
      return "";
    })
    .replace(/#\s*$/, "")
    .trim();
  const m = tags.find((t) => t.k === "map" && t.nums.length >= 2 && t.nums.slice(0, 2).every(Number.isFinite));
  const map = m ? { map: { x: m.nums[0], y: m.nums[1], ageS: m.nums.length > 2 && Number.isFinite(m.nums[2]) ? m.nums[2] : null } } : {};
  const first = (t: { nums: number[] } | undefined) => (t && t.nums.length && Number.isFinite(t.nums[0]) ? t.nums[0] : null);
  const follower = tags.find((t) => t.k === "follower");
  const pointer = tags.find((t) => t.k in NOTICE_TAGS);
  if (!pointer) return { text, notice: null, followerId: first(follower), ...map };
  const pointerId = pointer.k === "prop" ? null : first(pointer);
  const id = pointerId != null ? ` ${who ? who(pointerId) : `#${pointerId}`}` : "";
  if (pointer.k === "leader") {
    const title = /^MY\s+(.+)$/i.exec(text)?.[1]?.toLowerCase();
    return { text, notice: `Your leader is${id || " someone"}${title ? ` (your ${title})` : ""}.`, followerId: null, pointerId, ...map };
  }
  if (pointer.k === "mother") return { text, notice: `Your mother is${id || " someone"}${/^MY MOTHER\s+(.+)$/i.test(text) ? ` (${/^MY MOTHER\s+(.+)$/i.exec(text)![1]})` : ""}.`, followerId: null, pointerId, ...map };
  if (pointer.k === "prop") return { text, notice: `Your property${/'([^']+)'/.test(text) ? ` '${/'([^']+)'/.exec(text)![1]}'` : ""}.`, followerId: null, pointerId, ...map };
  return { text, notice: `${text || NOTICE_TAGS[pointer.k]}${id ? ` (${NOTICE_TAGS[pointer.k]}:${id})` : ""}`, followerId: null, pointerId, ...map };
}

/**
 * readSpeechTags as before the parity work (OBS_LEGACY=1): no map marks; mother and property lines as plain text.
 * `who` (PERSON_NAMES): the pointed-at person as the character names them, as readSpeechTags; absent = "#id" as before.
 */
function readSpeechTagsLegacy(raw: string, who?: (id: number) => string): { text: string; notice: string | null; followerId: number | null; pointerId?: number | null } {
  const tags: { k: string; n: number | null }[] = [];
  const text = raw
    .replace(/\s*\*([a-z]+)((?:\s+-?\d+(?:\.\d+)?)*)/gi, (_m, k: string, nums: string) => {
      const first = nums.trim().split(/\s+/)[0];
      tags.push({ k: k.toLowerCase(), n: first ? Number(first) : null });
      return "";
    })
    .replace(/#\s*$/, "")
    .trim();
  const names: Record<string, string> = { ...NOTICE_TAGS, prop: "property" };
  const follower = tags.find((t) => t.k === "follower");
  const pointer = tags.find((t) => t.k in names);
  if (!pointer) return { text, notice: null, followerId: follower?.n ?? null };
  const pointerId = pointer.n != null && Number.isFinite(pointer.n) ? pointer.n : null;
  const id = pointerId != null ? ` ${who ? who(pointerId) : `#${pointerId}`}` : "";
  if (pointer.k === "leader") {
    const title = /^MY\s+(.+)$/i.exec(text)?.[1]?.toLowerCase();
    return { text, notice: `Your leader is${id || " someone"}${title ? ` (your ${title})` : ""}.`, followerId: null, pointerId };
  }
  return { text, notice: `${text || names[pointer.k]}${id ? ` (${names[pointer.k]}:${id})` : ""}`, followerId: null, pointerId };
}
