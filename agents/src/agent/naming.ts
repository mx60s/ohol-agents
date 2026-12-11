// Naming rules, checked on an agent's speech before it is sent.
//
// 1. No repeated family surnames, ever: an unnamed Eve's "I AM <FIRST> <FAMILY>"
//    is not sent when FAMILY was used by any family before (living or extinct,
//    from the persistent lineage records and what this character has seen).
//    The server patch (free-names.patch) refuses the same naming as a safety net.
// 2. Numbered repeat first names within a family: a mother's "YOU ARE AURORA"
//    becomes "YOU ARE AURORA II" (III, IV, ... X) when AURORA was already used
//    by anyone in her family. The server keeps the numeral as part of the first
//    name: the baby is AURORA II DAWN, family DAWN.
//
// The phrase lists mirror the server's settings (familyNamingPhrases.ini,
// babyNamingPhrases.ini) and how server.cpp isNamingSay() matches them: the
// phrase must open the line and be followed by a space; the first listed
// phrase that matches wins. Names are cleaned like mtsCleanName(): runs of
// letters, upper case, at most 16 letters per word.

export const FAMILY_NAMING_PHRASES = [
  "CALL ME EVE", "CALL ME", "I AM EVE", "I'M EVE", "IM EVE", "I AM CALLED EVE", "I AM NAMED EVE",
  "I AM CALLED", "I AM NAMED", "I AM", "I'M", "IM", "MY NAME IS EVE", "MY NAME IS",
];
export const BABY_NAMING_PHRASES = ["YOU ARE CALLED", "YOU ARE NAMED", "YOU ARE", "YOU'RE", "YOURE", "YOUR NAME IS", "I NAME YOU", "I CALL YOU"];

/** taken surnames listed in a refusal or an observation */
export const TAKEN_SHOWN = 15;

const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
/** the numerals a repeated first name can carry (server patch: II..X) */
export const MAX_NUMERAL = 10;

/** II..X (the numerals used for repeated first names). */
export function isNumeral(word: string): boolean {
  const i = ROMAN.indexOf(word.toUpperCase());
  return i >= 2 && i <= MAX_NUMERAL;
}

export function roman(n: number): string {
  return ROMAN[n] ?? String(n);
}

/** Speech as the server receives it from Body.say: upper case, single spaces. */
export function normalizeSpeech(text: string): string {
  return text.toUpperCase().replace(/[^\x20-\x22\x24-\x7E]/g, " ").replace(/\s+/g, " ").trim();
}

/** The words after a naming phrase that opens `said`, or null (server isNamingSay). */
export function namingRest(said: string, phrases: readonly string[]): string | null {
  if (said.startsWith(":")) return null; // reading written words aloud
  for (const p of phrases) {
    if (!said.startsWith(p)) continue;
    const rest = said.slice(p.length);
    if (!rest.startsWith(" ")) continue; // "I AM EVERHARD" is not "I AM EVE ..."
    return rest.trimStart();
  }
  return null;
}

/**
 * The step after which a baby-naming line must be spoken, or -1 to speak it
 * first as usual. The server names a baby only while the speaker holds it
 * (server.cpp: with empty arms "YOU ARE X" names the nearest nameless person
 * aged 5 or older), and the reply's say goes out before its actions, so
 * "YOU ARE AURORA" with pick_up_baby in the same reply would reach the server
 * before the pickup and name no one. Such a line waits for the first
 * pick_up_baby step. `holdingBaby`: already carrying someone.
 */
export function namingSayAfterStep(say: string, steps: readonly { type: string }[], holdingBaby: boolean): number {
  if (holdingBaby || namingRest(normalizeSpeech(say), BABY_NAMING_PHRASES) == null) return -1;
  return steps.findIndex((s) => s.type === "pick_up_baby");
}

/** Letter runs, upper case, each cut to 16 letters (mtsCleanName). */
export function letterWords(s: string): string[] {
  return (s.toUpperCase().match(/[A-Z]+/g) ?? []).map((w) => w.slice(0, 16));
}

/**
 * The name an unnamed Eve gets from the words after "I AM": "MARIA HOPE" ->
 * MARIA HOPE, "HOPE" -> EVE HOPE. Numerals are skipped (an Eve has no
 * namesakes to count). Null when there are no letters.
 */
export function eveNameFrom(rest: string): { first: string; family: string } | null {
  const w = letterWords(rest).filter((x) => !isNumeral(x)).slice(0, 2);
  if (!w.length) return null;
  return w.length === 2 ? { first: w[0], family: w[1] } : { first: "EVE", family: w[0] };
}

/** A baby's first name from the words after "YOU ARE": the first word, plus a numeral if one follows it. */
export function babyNameFrom(rest: string): { first: string; numeral: string | null } | null {
  const w = letterWords(rest);
  if (!w.length) return null;
  return { first: w[0], numeral: w[1] && isNumeral(w[1]) ? w[1] : null };
}

/**
 * Family surname of a full name: the last word, ignoring a numeral.
 * "AURORA II DAWN" -> DAWN, "MIRA SOL" -> SOL; a lone first name ("AURORA",
 * "AURORA II": named before the family had a name) has none.
 */
export function surnameOf(name: string | null | undefined): string | null {
  const w = letterWords(name ?? "");
  if (w.length < 2) return null;
  const last = w[w.length - 1];
  return isNumeral(last) ? null : last;
}

/** First name with its numeral: "AURORA II DAWN" -> "AURORA II", "AURORA DAWN" -> "AURORA". */
export function firstNameKey(name: string | null | undefined): string | null {
  const w = letterWords(name ?? "");
  if (!w.length) return null;
  return w[1] && isNumeral(w[1]) ? `${w[0]} ${w[1]}` : w[0];
}

/** The name to give: `wanted` if unused in the family, else FIRST II, III, ... X (null when even X is used). */
export function freeFirstName(first: string, numeral: string | null, used: ReadonlySet<string>): string | null {
  const wanted = numeral ? `${first} ${numeral}` : first;
  if (!used.has(wanted)) return wanted;
  for (let n = 2; n <= MAX_NUMERAL; n++) {
    const k = `${first} ${roman(n)}`;
    if (!used.has(k)) return k;
  }
  return null;
}

export interface NamingContext {
  /** this character is an Eve with no name yet (her "I AM ..." founds her family) */
  unnamedEve: boolean;
  /** Set only when the server has reserved a surname for this founder. */
  assignedSurname?: string;
  /** the unnamed baby in this character's arms ("YOU ARE ..." names it), else null */
  unnamedBaby: { female: boolean | null } | null;
  /** family surnames used before, most recent first (upper case) */
  takenSurnames: readonly string[];
  /** first names (with numerals, "AURORA II") used by anyone in this character's family */
  familyFirstNames: ReadonlySet<string>;
  /**
   * TRACE_FORMAT: a founder with an assigned surname and no first name yet who says "I AM <one word>" or "MY NAME IS
   * <one word>" somewhere in a longer line is named by it: the exact form goes to the game in her line's place
   */
  founderNameAnywhere?: boolean;
}

/** words after "I AM" that say how she is, not who: never taken as a name from a longer line */
const NOT_A_NAME = new Set(("A AN THE NOT NO SO VERY TOO ALSO JUST STILL NOW HERE THERE BACK YOUR YOU MY NEW FIRST CALLED NAMED GOING COMING LOOKING TRYING WAITING LEAVING STAYING " +
  "COLD HOT WARM FREEZING HUNGRY STARVING THIRSTY FULL TIRED LOST ALONE READY FINE OK OKAY GOOD WELL SORRY SURE DONE HAPPY SAD GLAD AFRAID SCARED YOUNG OLD SICK HURT WOUNDED DYING " +
  "PREGNANT BUSY CLOSE NEAR FAR AWAKE NOBODY UNNAMED NAMELESS MOTHER WOMAN FOUNDER").split(" "));

/**
 * The first name in a line that holds "I AM <one word>" or "MY NAME IS <one word>" anywhere (`said` as normalizeSpeech
 * gives it), or null. The word must end the line or be followed by punctuation, by her family name, or by OF or FROM
 * ("HELLO, I AM ALINA.", "MY NAME IS SABINE, DAUGHTER OF THE KRETZSCHMER", "I AM ALINA LAGRO"); so "I AM GOING TO THE
 * POND" names nobody, and neither does a word that says how she is ("I AM COLD."), a numeral, or her family name.
 */
export function founderNameIn(said: string, surname?: string): string | null {
  if (said.startsWith(":")) return null; // reading written words aloud
  const fam = (surname ?? "").toUpperCase();
  for (const m of said.matchAll(/(?<![A-Z'])(?:I AM|MY NAME IS) ([A-Z]{1,16})(?![A-Z'])/g)) {
    const word = m[1];
    const rest = said.slice(m.index! + m[0].length);
    const follows = rest === "" || /^\s*[,.!?;:]/.test(rest) || /^ (?:OF|FROM)\b/.test(rest) || (!!fam && new RegExp(`^ ${fam}(?![A-Z'])`).test(rest));
    if (follows && !NOT_A_NAME.has(word) && !isNumeral(word) && word !== fam) return word;
  }
  return null;
}

export type SpeechReview =
  /** send `say`; `note` explains a change for the action result; `founderForm`: `say` is the exact naming form, sent in the place of her own longer line */
  | { ok: true; say: string; note?: string; founderForm?: true }
  /** don't send; `reason` is the action result */
  | { ok: false; reason: string };

/** "DAWN, HOPE, SOL" (at most TAKEN_SHOWN) */
export function takenList(taken: readonly string[]): string {
  const shown = taken.slice(0, TAKEN_SHOWN).join(", ");
  return taken.length > TAKEN_SHOWN ? `${shown}, ...` : shown;
}

/** Apply the naming rules to one line of speech. */
export function reviewSpeech(text: string, ctx: NamingContext): SpeechReview {
  const said = normalizeSpeech(text);
  if (ctx.unnamedEve && ctx.assignedSurname) {
    // the game names an assigned founder only on the exact line "I AM <one word>" (server zzz-founder-names.patch,
    // mtsSpokenFounderFirst): a longer line that holds her name is sent as that line
    if (ctx.founderNameAnywhere && !/^I AM [A-Z]{1,16}$/.test(said)) {
      const first = founderNameIn(said, ctx.assignedSurname);
      if (first) return { ok: true, say: `I AM ${first}`, founderForm: true };
    }
    if (said.startsWith("I AM ") && !/^I AM [A-Z]{1,16}$/.test(said)) {
      return { ok: true, say: text, note: `your surname is ${ctx.assignedSurname}; to choose your first name, say I AM followed by one word of up to 16 letters` };
    }
  } else if (ctx.unnamedEve) {
    const rest = namingRest(said, FAMILY_NAMING_PHRASES);
    const name = rest != null ? eveNameFrom(rest) : null;
    if (name && ctx.takenSurnames.includes(name.family)) {
      return { ok: false, reason: `family name ${name.family} is already taken by an earlier family; choose a new one (taken: ${takenList(ctx.takenSurnames)})` };
    }
  }
  if (ctx.unnamedBaby) {
    const rest = namingRest(said, BABY_NAMING_PHRASES);
    const name = rest != null ? babyNameFrom(rest) : null;
    if (name) {
      const wanted = name.numeral ? `${name.first} ${name.numeral}` : name.first;
      const free = freeFirstName(name.first, name.numeral, ctx.familyFirstNames);
      if (free && free !== wanted) {
        const her = ctx.unnamedBaby.female === true ? "her" : ctx.unnamedBaby.female === false ? "him" : "the baby";
        return { ok: true, say: `YOU ARE ${free}`, note: `named ${her} ${free}; ${wanted} was taken in your family` };
      }
    }
  }
  return { ok: true, say: text };
}

/** Taken surnames from several sources, most recent first, deduplicated. */
export function mergeSurnames(...lists: Iterable<string | null | undefined>[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of lists)
    for (const s of l) {
      const u = s?.toUpperCase();
      if (!u || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
    }
  return out;
}


/**
 * With empty arms, a naming line can reach a nameless non-founder within 3 tiles, else one
 * aged 5 or older within 20 (server.cpp). When nobody fits, the speaker hears that nobody
 * was named (otherwise a line said far from the baby looks like it worked). `others`: the people we can see.
 */
export function namingMissNote(said: string, holdingBaby: boolean, me: [number, number], others: readonly { pos: [number, number]; age: number; named: boolean; founder?: boolean }[]): string | null {
  if (holdingBaby || namingRest(normalizeSpeech(said), BABY_NAMING_PHRASES) == null) return null;
  const d = (q: [number, number]) => Math.hypot(q[0] - me[0], q[1] - me[1]);
  const hit = others.some((o) => !o.named && !o.founder && (d(o.pos) <= 3.5 || (o.age >= 5 && d(o.pos) <= 20)));
  if (hit) return null;
  if (others.some((o) => o.founder && !o.named && d(o.pos) <= 20)) return "nobody was named: founders choose their own first names";
  return "nobody was named: no one eligible was in reach";
}
