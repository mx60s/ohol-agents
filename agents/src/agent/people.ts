// Who an agent knows by name, and how it sees everyone else.
//
// Per agent and per life, a character knows by name: itself; its own family
// (same Eve); anyone whose naming it heard ("YOU ARE X" or an Eve's "I AM X Y",
// linked to its target by World.markNamings); anyone it heard introduce
// themself ("I AM X", "MY NAME IS X"); and anyone it recorded a name for in a
// "remember" note (its own name for them, not checked, replaced by the real
// one if it later hears it). A line heard in another family's language only
// teaches a name that came through unscrambled. Once known, a name stays known
// for the life.
//
// Everyone else is a stranger, shown with no #id and no name: by what is
// visible (sex and age, the flower they wear), plus what they hold or where they
// stand when two would read alike. The stream and the site still show
// everyone's true names (viewers see everything).

import { GRAVE_NAMES, OBS_LEGACY } from "../config.ts";
import { BABY_NAMING_PHRASES, FAMILY_NAMING_PHRASES } from "./naming.ts";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withArticle, type GameData } from "../game/gameData.ts";
import { FLOWER_COLORS } from "../flowers.ts";
import type { World, Player, Heard, DeadPerson } from "../game/world.ts";

/**
 * An age as shown: one decimal under 3 (else whole years), rounded down so a label never passes a
 * threshold early ("baby girl, 2.9", not "baby girl, 3.0"; "girl, 13", not "girl, 14").
 */
export function ageText(age: number, decimals = age < 3 ? 1 : 0): string {
  const f = 10 ** decimals;
  return (Math.floor(age * f + 1e-9) / f).toFixed(decimals);
}

/** "woman", "girl", "baby boy", "person" (sex unknown) */
export function sexWord(female: boolean | null, age: number): string {
  if (female == null) return "person";
  if (age < 3) return female ? "baby girl" : "baby boy";
  if (age < 14) return female ? "girl" : "boy";
  return female ? "woman" : "man";
}

/**
 * "#7 AURORA BREEZE (woman, 30, red rose)", "#8 (no name, baby boy, 0.4)": someone known (or everyone, without name rules).
 * PERSON_NAMES (noIds): "AURORA BREEZE (woman, 30, red rose)", "a baby boy, 0.4, with a red rose (no name)".
 */
export function playerLabel(w: World, _gd: GameData, p: Player, flower?: string | null, noIds = false): string {
  const age = w.currentAge(p);
  const sex = sexWord(p.female, age);
  if (noIds) {
    if (p.name) return `${p.name} (${sex}, ${ageText(age)}${flower ? `, ${flower}` : ""})`;
    const family = !OBS_LEGACY && w.familySurname(p);
    const why = family ? `no first name${p.id === w.selfId ? "" : `, ${family} family`}` : "no name";
    return `${withArticle(sex)}, ${ageText(age)}${flower ? `, with ${withArticle(flower)}` : ""} (${why})`;
  }
  // no name: say so inside the parentheses; a bare "unnamed" in name position got copied as a name ("I AM UNNAMED THORN")
  const name = p.name ? `${p.name} ` : "";
  const family = !OBS_LEGACY && !p.name && w.familySurname(p);
  const pending = family ? `no first name, ${p.id === w.selfId ? "" : `${family} family, `}` : "no name, ";
  return `#${p.id} ${name}(${p.name ? "" : pending}${sex}, ${ageText(age)}${flower ? `, ${flower}` : ""})`;
}

/** a name the character knows; own = its own name for them (from a "remember" note), not the real one */
export interface KnownName {
  name: string;
  own?: boolean;
}

/** what is saved per agent (one file, the current life) */
export interface KnownNamesFile {
  playerId: number;
  names: [number, KnownName][];
}

/** A first-person introduction can appear anywhere in a line. */
const INTRO = /(?:^|[^A-Z'])(?:I AM|I'M|IM|MY NAME IS|CALL ME|THIS IS|IT'S|ITS)\s+/gi;

const realName = (w: World, id: number): string | null => w.players.get(id)?.name ?? w.names.get(id) ?? null;

/** The consecutive name words that actually came through at the start of the uttered name. */
function audibleName(registered: string | null, said: string): string | null {
  if (!registered) return null;
  const words = said.toUpperCase().match(/^[A-Z0-9'-]+(?:\s+[A-Z0-9'-]+)*/)?.[0].split(/\s+/) ?? [];
  const name = registered.toUpperCase().split(/\s+/);
  let i = 0;
  while (i < name.length && words[i] === name[i]) i++;
  return i ? name.slice(0, i).join(" ") : null;
}

function heardNamingName(w: World, h: Heard): string | null {
  if (h.notice || h.read || h.named == null || h.speakerId == null) return null;
  const words = (h.spoken ?? h.text).toUpperCase();
  const phrases = h.speakerId === h.named ? FAMILY_NAMING_PHRASES : BABY_NAMING_PHRASES;
  for (const phrase of phrases) {
    if (!words.startsWith(phrase + " ")) continue;
    const name = audibleName(realName(w, h.named), words.slice(phrase.length + 1));
    if (name) return name;
  }
  return null;
}

/** Who one character knows by name (see the top of this file). Saved to `file` on every change when given. */
export class Acquaintances {
  /** the life (player id) these names belong to */
  playerId: number | null = null;
  readonly names = new Map<number, KnownName>();
  /** heard lines already read: true once read with their naming mark (a mark can arrive after the line) */
  private read = new WeakMap<Heard, boolean>();

  constructor(readonly file: string | null = null) {}

  /** a new life: nobody known yet */
  reset(playerId: number | null) {
    this.playerId = playerId;
    this.names.clear();
    this.read = new WeakMap();
  }

  /** the same life after a restart: the names saved for it (false if none were saved for this player) */
  restore(playerId: number): boolean {
    this.reset(playerId);
    if (!this.file) return false;
    try {
      const d = JSON.parse(readFileSync(this.file, "utf8")) as KnownNamesFile;
      if (d?.playerId !== playerId || !Array.isArray(d.names)) return false;
      for (const [id, k] of d.names) {
        if (!Number.isFinite(id) || typeof k?.name !== "string" || !k.name) continue;
        this.names.set(id, k.own ? { name: k.name, own: true } : { name: k.name });
      }
      return true;
    } catch {
      return false;
    }
  }

  toJSON(): KnownNamesFile {
    return { playerId: this.playerId ?? 0, names: [...this.names] };
  }

  private save() {
    if (!this.file || this.playerId == null) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.toJSON()) + "\n");
      renameSync(tmp, this.file);
    } catch (e) {
      console.error("known names save failed", e);
    }
  }

  /** Learn a name. A real name replaces the character's own name for someone; its own never replaces a real one. */
  learn(id: number, name: string, own = false): boolean {
    const cur = this.names.get(id);
    if (cur && !cur.own && (own || cur.name.startsWith(name + " "))) return false;
    if (cur && cur.name === name && !!cur.own === own) return false;
    this.names.set(id, own ? { name, own: true } : { name });
    this.save();
    return true;
  }

  /** same family: mother, child, grandmother, grandchild, sibling, or the same Eve */
  isFamily(w: World, id: number, known?: { ancestors: number[]; eveId: number | null }): boolean {
    const me = w.self;
    if (!me) return false;
    if (id === me.id) return true;
    if (me.ancestors.includes(id)) return true;
    const p = w.players.get(id);
    const lin = p ?? w.lineage.get(id) ?? known;
    if (!lin) return false;
    if (lin.ancestors.includes(me.id)) return true;
    if (me.ancestors[0] && lin.ancestors[0] === me.ancestors[0]) return true;
    const myEve = me.eveId ?? (me.ancestors.length === 0 ? me.id : null);
    return myEve != null && (lin.eveId === myEve || id === myEve);
  }

  /** knows this person's real name (or that they have none yet): self, family, heard */
  knowsTruly(w: World, id: number, lineage?: { ancestors: number[]; eveId: number | null }): boolean {
    if (id === w.selfId) return true;
    const k = this.names.get(id);
    return (!!k && !k.own) || this.isFamily(w, id, lineage);
  }

  /** shown with a #id: known truly, or by its own name for them */
  knows(w: World, id: number): boolean {
    return this.names.has(id) || this.knowsTruly(w, id);
  }

  /** Learn from heard lines (naming marks, introductions). Cheap: call after every server message. */
  sync(w: World) {
    for (const h of w.heard) {
      const r = this.read.get(h);
      if (r === true || (r === false && h.named == null)) continue;
      this.read.set(h, h.named != null);
      this.hear(w, h);
    }
  }

  private hear(w: World, h: Heard) {
    // reading aloud is someone else's words: no naming or introduction
    if (h.notice || h.read || h.speakerId == null) return;
    // the words as they reached us (another family's language scrambles them): a name counts only if it came through
    const words = h.spoken ?? h.text;
    if (h.named != null) {
      const named = heardNamingName(w, h);
      if (named) this.learn(h.named, named);
    }
    if (h.speakerId !== w.selfId) {
      const registered = realName(w, h.speakerId);
      for (const intro of words.matchAll(INTRO)) {
        const name = audibleName(registered, words.slice(intro.index! + intro[0].length));
        if (name) this.learn(h.speakerId, name);
      }
    }
  }
}

const pronoun = (female: boolean | null) => (female == null ? "them" : female ? "her" : "him");

/**
 * How one character sees people this moment: labels by what it knows (see
 * Acquaintances). Built per observation (stranger descriptions are made
 * unique among the people in view). Without Acquaintances everyone is shown
 * as known (#id and name), as before the name rules.
 */
export class PeopleView {
  /** what tells two strangers apart who would read alike: ", holding a Stone" / ", at (3, 4)" */
  private extra = new Map<number, string>();
  /** strangers told apart by where they stand (their extra is ", at (x, y)") */
  private byPos = new Set<number>();

  /** how graves name the dead (config.ts GRAVE_NAMES): "shown" = always by name, "as-heard" = by the rules above */
  graveNames: "shown" | "as-heard" = GRAVE_NAMES;

  /**
   * PERSON_NAMES=1: no "#N" anywhere. People are named as this character knows them, the unnamed and strangers by
   * sex, age and flower (flowers are unique among the living, lives.ts), and actions find them by those words
   * (resolvePerson).
   */
  noIds = false;

  constructor(readonly w: World, readonly gd: GameData, readonly acq: Acquaintances | null = null, readonly flowerOf?: (id: number) => string | null, readonly hideOtherFamily = false, noIds = false) {
    this.noIds = noIds;
    if (!acq) return;
    const groups = new Map<string, Player[]>();
    for (const p of w.players.values()) {
      if (p.id === w.selfId || this.known(p.id)) continue;
      const k = this.base(p);
      const g = groups.get(k);
      if (g) g.push(p);
      else groups.set(k, [p]);
    }
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const holds = g.map((p) => this.holding(p));
      g.forEach((p, i) => {
        if (holds.filter((h) => h === holds[i]).length === 1) this.extra.set(p.id, `, ${holds[i]}`);
        else {
          const [x, y] = w.posOf(p);
          this.extra.set(p.id, `, at (${x}, ${y})`);
          this.byPos.add(p.id);
        }
      });
    }
  }

  /** shown with #id (and name if they have one) */
  known(id: number): boolean {
    return !this.acq || this.acq.knows(this.w, id);
  }

  private flower(id: number): string | null {
    return this.flowerOf?.(id) ?? this.w.graveBook.flowerOfDead(id);
  }

  private nameOf(p: { id: number; name?: string | null }): string | null {
    return p.name ?? this.w.names.get(p.id) ?? null;
  }

  /** Living and remembered relatives know their family name. For others, use only what this life learned. */
  visibleName(id: number, registered: string | null, lineage?: { ancestors: number[]; eveId: number | null }): string | null {
    return !this.acq || this.acq.isFamily(this.w, id, lineage) ? registered : this.acq.names.get(id)?.name ?? null;
  }

  /** "a woman, 30, with a red rose" */
  private base(p: Player): string {
    const age = this.w.currentAge(p);
    const f = this.flower(p.id);
    return `${withArticle(sexWord(p.female, age))}, ${ageText(age)}${f ? `, with ${withArticle(f)}` : ""}`;
  }

  private holding(p: Player): string {
    if (p.held.id < 0) return "carrying a baby";
    if (p.held.id > 0 && !this.gd.condition(p.held.id)) return `holding ${withArticle(this.gd.name(p.held.id))}`;
    return "empty-handed";
  }

  /**
   * a stranger as seen: "a woman, 30, with a red rose" (+ what tells them apart from a look-alike in view);
   * posShown: the line prints their position right after, so ", at (x, y)" is not added again
   */
  describe(p: Player, posShown = false): string {
    return `${this.base(p)}${posShown && this.byPos.has(p.id) ? "" : this.extra.get(p.id) ?? ""}`;
  }

  /** how this character calls someone it named itself: "the woman with the red rose" */
  shortDescribe(p: Player): string {
    const f = this.flower(p.id);
    const [x, y] = this.w.posOf(p);
    return `the ${sexWord(p.female, this.w.currentAge(p))}${f ? ` with the ${f}` : ` at (${x}, ${y})`}`;
  }

  /**
   * A person in a list or line: known, "#7 AURORA BREEZE (woman, 30, red rose)" (flower when asked);
   * named by this character itself, "#7 LIRA (as you know her), woman, 30, with a red rose";
   * a stranger, "a woman, 30, with a red rose (you don't know their name yet)" or "(no name)" if they have none.
   * posShown: the caller prints their position right after (PEOPLE), so a look-alike's ", at (x, y)" is left out.
   */
  label(p: Player, withFlower = false, posShown = false): string {
    const name = this.nameOf(p);
    if (!this.acq || this.acq.knowsTruly(this.w, p.id)) {
      const shown = this.visibleName(p.id, name, p);
      // without ids an unnamed person is told apart by the flower, so it is always shown
      const f = withFlower || (this.noIds && !shown) ? this.flower(p.id) : null;
      return playerLabel(this.w, this.gd, shown === p.name ? p : { ...p, name: shown }, f, this.noIds);
    }
    const own = this.acq.names.get(p.id);
    if (own) {
      const age = this.w.currentAge(p);
      const f = this.flower(p.id);
      return `${this.noIds ? "" : `#${p.id} `}${own.name} (as you know ${pronoun(p.female)}), ${sexWord(p.female, age)}, ${ageText(age)}${f ? `, with ${withArticle(f)}` : ""}`;
    }
    if (!name && this.w.founderSurnames.has(p.id)) return `${this.describe(p, posShown)} (has yet to choose her first name)`;
    return `${this.describe(p, posShown)} (${name ? "you don't know their name yet" : !OBS_LEGACY && this.w.familySurname(p) ? "no first name" : "no name"})`;
  }

  /**
   * A short mention by id ("carried by ...", "You follow ..."): "#7 AURORA BREEZE" if known, its own
   * name for them, else a stranger's description if in view, else `fallback`.
   */
  ref(id: number, fallback = "someone"): string {
    const p = this.w.players.get(id);
    if (!this.acq || this.acq.knowsTruly(this.w, id)) {
      const n = this.visibleName(id, this.nameOf(p ?? { id }), p);
      if (!this.noIds) return `#${id}${n ? ` ${n}` : ""}`;
      if (n) return n;
      if (p) return this.shortDescribe(p);
      const f = this.flower(id);
      return f ? `the one with the ${f}` : fallback;
    }
    const own = this.acq.names.get(id);
    if (own) return `${this.noIds ? "" : `#${id} `}${own.name} (as you know ${pronoun(p?.female ?? null)})`;
    return p ? this.describe(p) : fallback;
  }

  /** PERSON_NAMES: what an action's "person" may say for someone in view: the name this character knows, else the flower */
  handle(p: Player): string {
    const n = this.knownName(p);
    if (n) return n;
    const f = this.flower(p.id);
    if (f) return `the ${sexWord(p.female, this.w.currentAge(p))} with the ${f}`;
    // no flower yet (a newborn whose life record isn't there yet): the mother's own baby, or where they are
    if (this.w.selfId != null && p.ancestors[0] === this.w.selfId && this.w.currentAge(p) < 3) return "your newborn baby";
    const [x, y] = this.w.posOf(p);
    return `the ${sexWord(p.female, this.w.currentAge(p))} at (${x}, ${y})`;
  }

  /**
   * PERSON_NAMES: a handle for each of `people` that is unique among them (resolvePerson matches a handle exactly before
   * anything else, so each resolves to its own person): handle(), then for look-alikes the flower after a shared name,
   * then an ordinal by age, oldest first ("the second woman at (4, 4)", "your first newborn baby").
   */
  handles(people: readonly Player[]): Map<number, string> {
    const out = new Map(people.map((p) => [p.id, this.handle(p)] as const));
    const dups = () => {
      const groups = new Map<string, Player[]>();
      for (const p of people) {
        const k = handleKey(out.get(p.id)!);
        groups.set(k, [...(groups.get(k) ?? []), p]);
      }
      return [...groups.values()].filter((g) => g.length > 1);
    };
    for (const g of dups()) {
      for (const p of g) {
        const h = out.get(p.id)!;
        const f = this.flower(p.id);
        if (f && !/^(the|your) /.test(h)) out.set(p.id, `${h} with the ${f}`);
      }
    }
    for (const g of dups()) {
      // by the age as shown (ageText), so the order can be read back from the page (tools/retrofit-turn.ts)
      const shown = (p: Player) => Number(ageText(this.w.currentAge(p)));
      g.sort((a, b) => shown(b) - shown(a) || a.id - b.id);
      g.forEach((p, i) => {
        const h = out.get(p.id)!;
        const nth = ORDINALS[i] ?? `number ${i + 1}`;
        const m = /^(the|your) (.*)$/.exec(h);
        out.set(p.id, m ? `${m[1]} ${nth} ${m[2]}` : `the ${nth} ${h}`);
      });
    }
    return out;
  }

  /** the name this character knows for someone (their real one, or its own for them), or null */
  knownName(p: Player): string | null {
    const known = !this.acq || this.acq.knowsTruly(this.w, p.id);
    return (known ? this.visibleName(p.id, this.nameOf(p), p) : this.acq!.names.get(p.id)?.name) ?? null;
  }

  /**
   * Whose body a fresh grave is: "your mother LIRA TIDEWICK", "AURORA WILLOWHOLLOW [same family]",
   * "LIRA (as you knew her)", or a stranger, "a woman, 60, with a yellow tulip [other family]".
   * `rel` as the observation words relations ("your mother", "other family"), or null.
   */
  deadLabel(d: DeadPerson, rel: string | null): string {
    if (this.hideOtherFamily && rel === "other family") rel = null;
    const before = rel?.startsWith("your ") ? `${rel} ` : "";
    const after = rel && !before ? ` [${rel}]` : "";
    const sex = sexWord(d.female, Math.max(0, d.age));
    const age = d.age >= 0 ? `, ${ageText(d.age)}` : "";
    if (!this.acq || this.acq.knowsTruly(this.w, d.id, d)) {
      const name = this.visibleName(d.id, d.name ?? this.w.names.get(d.id) ?? null, d);
      return `${before}${name ?? `someone with no name (${sex}${age})`}${after}`;
    }
    const own = this.acq.names.get(d.id);
    if (own) return `${before}${own.name} (as you knew ${pronoun(d.female)})${after}`;
    const f = d.flower ?? this.flower(d.id);
    return `${withArticle(sex)}${age}${f ? `, with ${withArticle(f)}` : ""}${after}`;
  }

  /** Quote exactly the words the server delivered. Show a verified naming result separately. */
  quotedSpeech(h: Heard): string {
    const words = `"${h.spoken ?? h.text}"`;
    if (h.named == null || (this.acq && !heardNamingName(this.w, h))) return words;
    const target = h.named === this.w.selfId ? "you" : this.known(h.named) && !this.noIds ? `#${h.named}` : this.ref(h.named);
    if (OBS_LEGACY) return `"${h.spoken ?? h.text} [this named ${target}]"`;
    return `${words} [game: this named ${target}]`;
  }

  /** visible people this character doesn't know truly (strangers, and those it named itself) */
  strangers(): Player[] {
    if (!this.acq) return [];
    return [...this.w.players.values()].filter((p) => p.id !== this.w.selfId && !this.acq!.knowsTruly(this.w, p.id));
  }
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** a handle or a "person" text compared as a whole: lower case, single spaces, "my" read as "your", "(4,4)" as "(4, 4)" */
function handleKey(s: string): string {
  return cleanQuote(s).toLowerCase().replace(/\s*,\s*/g, ", ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").replace(/^my /, "your ").replace(/[.!]+$/, "").trim();
}

/** lower case, letters/digits/hyphens/apostrophes as words, single spaces, padded for whole-word search */
const normWords = (s: string) => ` ${s.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9'-]+/g, " ").trim()} `;

/**
 * PERSON_NAMES: the person an action's "person" text means, among `people` (those in view, not the agent itself).
 * Case-insensitive and tolerant of extra words ("the woman with the red poppy", "LIRA (as you know her)"). In order:
 * 1. the whole text is someone's name or flower label (colour + flower): that person;
 * 2. names and flower labels found inside the text: the longest match wins ("ANNA STONE II" over "ANNA STONE", "red
 *    rose" over a person named ROSE, "pink wild rose" over "rose");
 * 3. looser: a first name, a flower without its colour (the whole flower name: "wild rose" is not "rose"), coordinates
 *    within a tile, "newborn" / "my baby" for the speaker's own baby that has no flower yet; again the longest wins.
 * Sex and age words ("woman", "baby") narrow a tie. Names the character has not learned never match. Returns the player
 * id, or a message listing each candidate, or everyone in view, by a reference that resolves.
 */
export function resolvePerson(view: PeopleView, text: string, people: readonly Player[]): { id: number } | { error: string } {
  let t = normWords(text);
  const said = cleanQuote(text);
  const handles = view.handles(people);
  const list = (ps: readonly Player[]) => ps.slice(0, 8).map((p) => `"${handles.get(p.id)}"`).join(", ") + (ps.length > 8 ? ` and ${ps.length - 8} more` : "");
  const choices = () => (people.length ? `people in view: ${list(people)}` : "nobody is in view");
  if (!t.trim()) return { error: `"person" is empty; ${choices()}` };
  // 0. a handle as listed (unique among the people in view)
  const key = handleKey(text);
  const listed = people.filter((p) => handleKey(handles.get(p.id)!) === key);
  if (listed.length === 1) return { id: listed[0].id };
  const bare = t.trim().replace(/^(the|a|an|my|your) /, "");
  // the speaker's own full name is not someone else's shorter name inside it (a stranger it calls STONE)
  const me = view.w.self;
  const myName = me ? me.name ?? view.w.names.get(me.id) ?? null : null;
  const mine = myName && myName.trim().includes(" ") ? normWords(myName) : null;
  const isMe = !!mine && bare === mine.trim();
  const has = (phrase: string) => !!phrase.trim() && t.includes(normWords(phrase));
  const flowerOf = (p: Player) => view.flowerOf?.(p.id) ?? null;
  const shapeOf = (f: string) => {
    const c = FLOWER_COLORS.find((x) => f.startsWith(`${x.name} `));
    return c ? f.slice(c.name.length + 1) : null;
  };
  /** the person(s) with the longest phrase found; [] when none */
  const longest = (phrases: (p: Player) => (string | null | undefined)[]) => {
    let best = 0;
    let out: Player[] = [];
    for (const p of people) {
      const len = Math.max(0, ...phrases(p).filter((x): x is string => !!x && has(x)).map((x) => normWords(x).trim().length));
      if (len > best) [best, out] = [len, [p]];
      else if (len && len === best) out.push(p);
    }
    return out;
  };
  const narrow = (found: Player[], strict = false) => {
    if (found.length < 2 && !strict) return found;
    const female = /\b(woman|lady|girl|she|her)\b/.test(t);
    const male = /\b(man|boy|he|him)\b/.test(t);
    let n = female !== male ? found.filter((p) => p.female === female) : found;
    const stage = /\bbab(y|ies)\b|\bnewborn\b/.test(t) ? "baby" : /\b(girl|boy|child|kid)\b/.test(t) ? "child" : /\b(woman|man|lady)\b/.test(t) ? "adult" : null;
    if (stage) {
      n = n.filter((p) => {
        const a = view.w.currentAge(p);
        return stage === "baby" ? a < 3 : stage === "child" ? a >= 3 && a < 14 : a >= 14;
      });
    }
    return n.length || strict ? n : found;
  };
  // 1. the whole text
  let found = people.filter((p) => [view.knownName(p), flowerOf(p)].some((x) => x && normWords(x).trim() === bare));
  if (!found.length && isMe) return { error: `"${said}" is you; ${choices()}` };
  if (mine) t = t.split(mine).join(" ");
  // 2. full names and flower labels inside it
  if (!found.length) found = longest((p) => [view.knownName(p), flowerOf(p)]);
  // 3. looser
  if (!found.length) {
    const coords = [...text.matchAll(/(-?\d{1,6})\s*,\s*(-?\d{1,6})/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
    found = longest((p) => {
      const f = flowerOf(p);
      return [view.knownName(p)?.split(/\s+/)[0], f ? shapeOf(f) : null];
    });
    // coordinates: exactly there first, else within a tile
    for (const within of [0, 1]) {
      if (found.length || !coords.length) break;
      found = people.filter((p) => {
        const [x, y] = view.w.posOf(p);
        return coords.some(([cx, cy]) => Math.max(Math.abs(cx - x), Math.abs(cy - y)) <= within);
      });
      // exactly there, but not of the sex or age the text says: look within a tile
      if (within === 0) found = narrow(found, true);
    }
    if (!found.length && /\bnewborn\b|\b(my|your) baby\b/.test(t)) {
      found = people.filter((p) => view.w.selfId != null && p.ancestors[0] === view.w.selfId && view.w.currentAge(p) < 3 && !flowerOf(p) && !view.knownName(p));
    }
  }
  found = narrow(found);
  if (found.length === 1) return { id: found[0].id };
  if (found.length > 1) return { error: `"${said}" fits more than one person: ${list(found)}; use one of these` };
  return { error: `nobody in view is "${said}"; ${choices()}` };
}

/**
 * PERSON_NAMES: someone this character knows by name (family, a name it heard or gave) whom `text` names, by the full
 * name or a first name only one such person has, in view or not; `skip`: ids not to consider. For a result that says
 * "X is not in view" where the name is known, and for a search that asks for a person.
 */
export function knownByName(view: PeopleView, text: string, skip: ReadonlySet<number> = new Set()): { id: number; name: string } | null {
  const w = view.w;
  const said = normWords(text).trim().replace(/^(the|a|an|my|your) /, "");
  if (!said) return null;
  const known = new Map<number, string>();
  for (const [id, registered] of w.names) {
    const name = view.acq ? view.visibleName(id, registered, w.players.get(id) ?? w.lineage.get(id)) : registered;
    if (name) known.set(id, name);
  }
  for (const [id, k] of view.acq?.names ?? []) if (!known.has(id)) known.set(id, k.name);
  const people = [...known].filter(([id]) => id !== w.selfId && !skip.has(id)).map(([id, name]) => ({ id, name, key: normWords(name).trim() }));
  const full = people.filter((p) => p.key === said);
  if (full.length === 1) return full[0];
  if (full.length > 1) return null;
  const first = people.filter((p) => p.key.split(" ")[0] === said);
  return first.length === 1 ? first[0] : null;
}

/** a person text as quoted back in an error: short, no quotes or control characters */
function cleanQuote(s: string): string {
  return s.replace(/["\\\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}

/** words that read as a name in "... is X" but are not names (kept conservative: no match = nothing recorded) */
const NOT_NAMES = new Set(
  (
    "I ME MY MINE YOU YOUR YOURS HE HIM HIS SHE HER HERS IT ITS WE US OUR THEY THEM THEIR THE A AN AND OR BUT NOT NO YES OK OKAY " +
    "HERE THERE NEAR FAR AWAY GONE BACK HOME LOST ALONE SAFE DANGER DANGEROUS HOSTILE FRIENDLY KIND NICE MEAN BAD GOOD GREAT " +
    "HUNGRY STARVING FED FULL DEAD DYING SICK WOUNDED HURT COLD HOT WARM TIRED ASLEEP OLD YOUNG PREGNANT NAKED BUSY HELPFUL ANGRY " +
    "MOTHER MOM MOMMY MAMA FATHER DAD SISTER BROTHER DAUGHTER SON BABY CHILD KID FAMILY FRIEND ENEMY LEADER EVE STRANGER " +
    "WOMAN MAN GIRL BOY LADY LORD KING QUEEN PERSON SOMEONE NOBODY UNKNOWN UNNAMED NAMELESS NAMED CALLED " +
    "CARRYING HOLDING WORKING COMING LEAVING WAITING FOLLOWING FOLLOWER TRUSTED NEW OTHER SAME ONE TWO THREE " +
    "RED BLUE YELLOW WHITE PINK PURPLE ORANGE GREEN BLACK VIOLET ROSE DAISY LILY TULIP FLOWER " +
    "IN ON AT OF FROM WITH WITHOUT TO FOR BY SO TOO ALSO STILL NOW THEN"
  ).split(" "),
);

/** one name word: ALLCAPS or Capitalised letters, 2-12 long */
const NAME_WORD = /^(?:[A-Z][A-Z'-]{1,11}|[A-Z][a-z'-]{1,11})$/;

/** the name after "is", "is called", "name is"...: one or two name words, then the end or punctuation */
function nameIn(text: string): string | null {
  const trig = /\b(?:name is|is called|is named|called|named|is)\s+/gi;
  let found: string | null = null;
  for (let m = trig.exec(text); m; m = trig.exec(text)) {
    const rest = text.slice(m.index + m[0].length);
    const n = /^([A-Za-z'-]+)(?:\s+([A-Za-z'-]+))?\s*(?=$|[.,;!?)"])/.exec(rest) ?? /^([A-Za-z'-]+)\s*(?=$|[.,;!?)"])/.exec(rest);
    if (!n) continue;
    const words = [n[1], n[2]].filter((x): x is string => !!x);
    if (!words.every((x) => NAME_WORD.test(x) && !NOT_NAMES.has(x.toUpperCase()))) continue;
    found = words.join(" ").toUpperCase();
  }
  return found;
}

/**
 * A name the character states for a visible stranger in its "remember" text
 * ("the woman with the red rose is LIRA", "the man at (-182, 44) is called
 * ASH", "red rose woman's name is LIRA TIDEWICK"): a name (one or two
 * capitalised or all-caps words after "is" / "is called" / "name is"...) and a
 * reference that fits exactly one visible stranger: their flower or their
 * position (within 1 tile), optionally narrowed by sex or age words. Anything
 * else: null (nothing is recorded).
 */
export function rememberedName(text: string, view: PeopleView): { id: number; name: string; who: string } | null {
  const name = nameIn(text);
  if (!name) return null;
  const lower = text.toLowerCase();
  let cands = view.strangers();
  if (!cands.length) return null;
  const w = view.w;
  // reference: a flower someone in view wears, and/or coordinates
  const byFlower = cands.filter((p) => {
    const f = view.flowerOf?.(p.id);
    return !!f && lower.includes(f.toLowerCase());
  });
  const coords = [...text.matchAll(/(-?\d{1,6})\s*,\s*(-?\d{1,6})/g)].map((m) => [Number(m[1]), Number(m[2])] as [number, number]);
  if (!byFlower.length && !coords.length) return null;
  if (byFlower.length) cands = byFlower;
  if (coords.length) {
    cands = cands.filter((p) => {
      const [x, y] = w.posOf(p);
      return coords.some(([cx, cy]) => Math.max(Math.abs(cx - x), Math.abs(cy - y)) <= 1);
    });
  }
  // sex and age words narrow it
  const female = /\b(woman|lady|girl|female|she|her)\b/i.test(text);
  const male = /\b(man|boy|male|he|him|his)\b/i.test(text);
  if (female !== male) cands = cands.filter((p) => p.female === female);
  const stage = /\bbab(y|ies)\b/i.test(text) ? "baby" : /\b(girl|boy|child|kid)\b/i.test(text) ? "child" : /\b(woman|man|lady)\b/i.test(text) ? "adult" : null;
  if (stage) {
    cands = cands.filter((p) => {
      const a = w.currentAge(p);
      return stage === "baby" ? a < 3 : stage === "child" ? a >= 3 && a < 14 : a >= 14;
    });
  }
  if (cands.length !== 1) return null;
  const p = cands[0];
  // the name is a word of the reference itself ("the Rose woman is ROSE")? not a name statement we can trust
  const f = view.flowerOf?.(p.id)?.toUpperCase() ?? "";
  if (name.split(" ").some((x) => f.split(" ").includes(x))) return null;
  return { id: p.id, name, who: view.shortDescribe(p) };
}

/** where an agent's known names are saved: LOG_DIR/research/known-names/<run>/<agent>.json */
export function knownNamesPath(logDir: string, runId: string, agentId: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_");
  return path.join(logDir, "research", "known-names", safe(runId), `${safe(agentId)}.json`);
}
