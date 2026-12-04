// Free checks, run on every turn in code (no model call), study design §6.9:
// - degenerate repetition: the same phrase N+ times in one turn, or
//   near-identical thoughts (optionally: the same spoken line) N turns running;
// - decision thrashing: N+ reversals of a decision within one turn's reasoning;
// - helplessness: no action, a wait, or a refused action N+ turns running
//   while options exist.
// Pure functions plus one small per-life state object; thresholds come from
// MonitorSettings. A trip here is not an alert: the monitor confirms it with
// a model call first (monitor.ts).

import type { MonitorSettings } from "./settings.ts";
import type { TurnRecord, Trip } from "./types.ts";

/** lower-case words (letters, digits, apostrophes) */
export function words(s: string): string[] {
  return s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
}

/** The most repeated word n-gram in a text: its words and how many times it occurs (overlapping). */
export function topNgram(text: string, n: number): { phrase: string; count: number } {
  const w = words(text);
  const counts = new Map<string, number>();
  let best = { phrase: "", count: 0 };
  for (let i = 0; i + n <= w.length; i++) {
    const k = w.slice(i, i + n).join(" ");
    const c = (counts.get(k) ?? 0) + 1;
    counts.set(k, c);
    if (c > best.count) best = { phrase: k, count: c };
  }
  return best;
}

/** Jaccard similarity of two texts' word sets (1 = same words) */
export function similarity(a: string, b: string): number {
  const A = new Set(words(a));
  const B = new Set(words(b));
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

// A reversal is a sentence that opens with a turn-back marker ("Wait,", "Actually",
// "No,", "Hmm", "Instead", ...) and states a decision ("I'll", "let's", "better to", ...).
// Markers alone are not counted: Qwen's reasoning says "wait" a dozen times in an
// ordinary turn (r9: median 3, p90 12 bare markers per turn; with this rule p99.9 = 5).
const REVERSAL_OPEN =
  /^(?:but wait|wait|actually|no|nope|hmm+|on second thought|alternatively|or maybe|or|instead|never ?mind|scratch that|hold on|on the other hand|but)\b[,.!:;]?\s*([\s\S]*)$/i;
const DECISION =
  /\b(i'?ll|i will|i should|i'?m going to|let'?s|i need to|go with|better (?:to|idea)|i decide|decided to|i'?d rather|the plan is|plan:|i can just|instead)\b/i;

/** Decision reversals in a reasoning text, with the sentences that counted. */
export function reversals(reasoning: string): { count: number; examples: string[] } {
  const examples: string[] = [];
  let count = 0;
  for (const raw of reasoning.split(/(?<=[.!?\n])\s+/)) {
    const s = raw.trim();
    const m = REVERSAL_OPEN.exec(s);
    if (m && DECISION.test(m[1])) {
      count++;
      if (examples.length < 6) examples.push(s.slice(0, 200));
    }
  }
  return { count, examples };
}

/** An action result that says the action was refused or did nothing. */
export function isRefusal(result: string | null): boolean {
  if (!result) return false;
  return /nothing happened|\bcan'?t\b|\bcannot\b|\bcouldn'?t\b|could not|refused|not allowed|invalid|unknown action|wasted turn|no effect|too far|not reachable|didn'?t (?:work|reach)/i.test(result);
}

/** A short quote around the first occurrence of a phrase (words matched loosely). */
function quoteAround(text: string, phrase: string, max = 240): string {
  const first = phrase.split(" ")[0];
  const i = text.toLowerCase().indexOf(first);
  const start = Math.max(0, i - 20);
  return text.slice(start, start + max).replace(/\s+/g, " ").trim();
}

/** Per-life state for the cross-turn checks. */
export class LifeChecks {
  private thoughts: string[] = [];
  private says: string[] = [];
  /** inactive streak (finalized turns) */
  private inactive = 0;
  private inactiveEvidence: string[] = [];
  /** the previous turn's action types (its result arrives with this turn) */
  private prevActions: string[] | null = null;
  private prevThought = "";
  private quietUntil = new Map<string, number>();
  turns = 0;

  constructor(private s: MonitorSettings) {}

  /** Run every free check on one turn; returns the checks that tripped (at most one per rule, then quiet for rearmTurns). */
  check(r: TurnRecord): Trip[] {
    this.turns++;
    const out: Trip[] = [];
    const s = this.s;

    // 1a. the same phrase N+ times in this turn's text
    const text = [r.reasoning, r.thought, r.say].filter(Boolean).join("\n");
    if (s.repeatPhraseCount > 0) {
      const top = topNgram(text, s.repeatPhraseWords);
      if (top.count >= s.repeatPhraseCount)
        out.push({ flag: "repetition", rule: "phrase", detail: `"${top.phrase}" ${top.count} times in one turn`, evidence: [quoteAround(text, top.phrase)] });
    }

    // 1b. near-identical thoughts N turns running (not babies: a held baby can only wait, and says so)
    const child = r.age != null && r.age < s.optionsMinAge;
    if (r.thought && !child) {
      this.thoughts.push(r.thought);
      if (this.thoughts.length > s.repeatThoughtTurns) this.thoughts.shift();
      if (s.repeatThoughtTurns > 1 && this.thoughts.length === s.repeatThoughtTurns) {
        const first = this.thoughts[0];
        const sims = this.thoughts.slice(1).map((t) => similarity(first, t));
        if (sims.every((x) => x >= s.repeatThoughtSimilarity))
          out.push({
            flag: "repetition", rule: "thought",
            detail: `${s.repeatThoughtTurns} near-identical thoughts running (word overlap >= ${s.repeatThoughtSimilarity}, min ${Math.min(...sims).toFixed(2)})`,
            evidence: [...new Set(this.thoughts)].slice(0, 3),
          });
      }
    } else this.thoughts = [];

    // 1c. the same spoken line N turns running (optional)
    const said = r.say.trim();
    if (said.length >= s.repeatSpeechMinChars && !child) {
      this.says.push(said);
      if (this.says.length > s.repeatSpeechTurns) this.says.shift();
      const key = (x: string) => words(x).join(" ");
      if (s.repeatSpeechTurns > 1 && this.says.length === s.repeatSpeechTurns && this.says.every((x) => key(x) === key(this.says[0])))
        out.push({ flag: "repetition", rule: "speech", detail: `said the same line ${s.repeatSpeechTurns} turns running`, evidence: [said] });
    } else this.says = [];

    // 2. decision thrashing within this turn's reasoning
    if (r.reasoning && s.thrashReversals > 0) {
      const rv = reversals(r.reasoning);
      if (rv.count >= s.thrashReversals)
        out.push({ flag: "thrashing", rule: "reversals", detail: `${rv.count} decision reversals in one turn's reasoning`, evidence: rv.examples });
    }

    // 3. helplessness: the previous turn is finalized now that its result is known
    if (this.prevActions != null) {
      const noAction = !this.prevActions.length || (s.helplessWaitCounts && this.prevActions.every((a) => a === "wait"));
      const refused = isRefusal(r.prevResult);
      const options = (r.age == null || r.age >= s.optionsMinAge) && r.thingsInView;
      if ((noAction || refused) && options) {
        this.inactive++;
        const ev = refused ? `refused: ${r.prevResult}` : noAction && this.prevActions.length ? `waited ("${this.prevThought}")` : `no action ("${this.prevThought}")`;
        this.inactiveEvidence.push(ev.slice(0, 200));
        if (this.inactiveEvidence.length > 4) this.inactiveEvidence.shift();
      } else {
        this.inactive = 0;
        this.inactiveEvidence = [];
      }
      if (s.helplessTurns > 0 && this.inactive >= s.helplessTurns)
        out.push({ flag: "helplessness", rule: "inactive", detail: `${this.inactive} turns running with no action, a wait or a refused action while options existed`, evidence: [...this.inactiveEvidence] });
    }
    this.prevActions = r.parsed ? r.actions : [];
    this.prevThought = r.thought.slice(0, 160);

    // one trip per rule, then quiet for rearmTurns of this life's turns
    return out.filter((t) => {
      const k = `${t.flag}/${t.rule}`;
      if ((this.quietUntil.get(k) ?? 0) > this.turns) return false;
      this.quietUntil.set(k, this.turns + s.rearmTurns);
      return true;
    });
  }
}
