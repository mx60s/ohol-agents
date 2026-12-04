// Reading observations back (OBS_LAYOUT, observe.ts renderObservation): for replaying logged prompts in another
// layout and for checking that two layouts show the same facts.
//
// parseObservation: a logged "current" observation -> the blocks observe.ts would have made (stamps as marks, on a
//   clock of whole turns), so renderObservation can write it again in either layout. Rendering it as "current"
//   gives back the logged text byte for byte (layout.test.ts checks this on the shakedown logs).
// observationFacts: an observation in either layout -> its lines as facts: each line with its section, and every
//   time written as the absolute turn it names. Two layouts show the same facts when the sorted lists are equal.
//   It reads the text itself (not the blocks), so it checks what the agent is shown.

import { nowHeading, stampMark, type BlockKey, type ObsBlock, type ObsLayout, type StampClock } from "./observe.ts";

const AGO = String.raw`(just now|\d+ turns? ago)`;
const agoTurns = (s: string) => (s === "just now" ? 0 : Number(s.split(" ")[0]));

const HEADINGS: [RegExp, BlockKey][] = [
  [/^== YOU ==$/, "you"],
  [/^== PEOPLE ==$/, "people"],
  [/^== WHAT YOU SAW NEARBY ==$/, "seen"],
  [/^== HEARD ==$/, "heard"],
  [/^== THINGS \(within \d+, nearest first\) ==$/, "things"],
  [/^== YOU COULD \(with what you hold\) ==$/, "could"],
  [/^== SEARCH: .* ==$/, "search"],
  [/^== YOUR LAST ACTIONS ==$/, "actions"],
  [/^== NOTES FROM YOUR PAST LIVES ==$/, "pastnotes"],
  [/^== YOUR NOTES \(this life\) ==$/, "notes"],
  [/^== THINGS YOU CHOSE TO REMEMBER ==$/, "kept"],
  [/^== YOUR PAST YEARS ==$/, "years"],
  [/^== JUST HAPPENED ==$/, "just"],
  [/^== NOW: turn -?\d+ ==$/, "now"],
];

const keyOf = (heading: string): BlockKey | null => HEADINGS.find(([re]) => re.test(heading))?.[1] ?? null;

/** the first line of YOU that changes (goal or home; home is always there): the stable layout's NOW starts here */
const NOW_START = /^(Your current goal\b|Home \(your family's Home Marker\)|No Home Marker known\.)/;

/** sections of an observation: split at blank lines followed by a heading; a first part without one is the task */
function sections(text: string): { key: BlockKey; lines: string[] }[] {
  return text.split(/\n\n(?=== )/).map((part, i) => {
    const lines = part.split("\n");
    const key = keyOf(lines[0]);
    if (key) return { key, lines };
    if (i === 0) return { key: "task" as const, lines };
    throw new Error(`unknown section heading: ${lines[0]}`);
  });
}

/**
 * A logged "current" observation as blocks, with every time as a stamp mark on a clock of whole turns: an event
 * n turns before `nowTurn` gets t = nowTurn - n. Render with stampClockForTurns(nowTurn).
 */
export function parseObservation(text: string, nowTurn: number): ObsBlock[] {
  const at = (s: string) => nowTurn - agoTurns(s);
  const out: ObsBlock[] = [];
  for (const { key, lines } of sections(text)) {
    if (key === "now") throw new Error("not a current-layout observation (it has a NOW section)");
    if (key === "you") {
      const cut = lines.findIndex((l) => NOW_START.test(l));
      if (cut < 0) throw new Error("YOU without a home line");
      out.push({ key: "you", lines: lines.slice(0, cut) });
      const now = lines.slice(cut);
      now[0] = now[0].replace(new RegExp(String.raw`^Your current goal \((just set|set (\d+ turns? ago))\): `), (_m, a: string, b?: string) => `Your current goal${stampMark("G", at(b ?? "just now"))}: `);
      out.push({ key: "now", lines: now });
      continue;
    }
    if (key === "people") {
      out.push({ key, lines: lines.map((l) => (l.startsWith("Your children out of sight: ") ? l.replace(new RegExp(String.raw`(last seen at \(-?\d+,-?\d+\), \d+ tiles? away), ${AGO}`, "g"), (_m, a: string, s: string) => `${a}, ${stampMark("S", at(s))}`) : l)) });
      continue;
    }
    if (key === "seen") {
      out.push({ key, lines: lines.map((l) => l.replace(new RegExp(`^- ${AGO}: `), (_m, s: string) => `- ${stampMark("A", at(s))}: `)) });
      continue;
    }
    if (key === "heard") {
      out.push({ key, lines: lines.map((l) => l.replace(new RegExp(`^- ${AGO}, `), (_m, s: string) => `- ${stampMark("A", at(s))}, `)) });
      continue;
    }
    if (key === "kept") {
      out.push({ key, lines: lines.map((l) => l.replace(new RegExp(String.raw`^(\d+)\. \(${AGO}\) `), (_m, n: string, s: string) => `${n}. (${stampMark("A", at(s))}) `)) });
      continue;
    }
    if (key === "actions") {
      // heading, the note, then "Your recent thoughts:" and the dated thoughts (or "Your previous thought: ..."), then actions
      const mark = (l: string) => l.replace(new RegExp(`^- ${AGO}: `), (_m, s: string) => `- ${stampMark("A", at(s))}: `);
      const head = lines.slice(0, 2);
      let i = 2;
      const th: string[] = [];
      if (lines[i] === "Your recent thoughts:") {
        th.push(lines[i++]);
        while (i < lines.length && new RegExp(`^- ${AGO}: "`).test(lines[i])) th.push(mark(lines[i++]));
      } else if (lines[i]?.startsWith("Your previous thought: ")) th.push(lines[i++]);
      out.push({ key: "actions", lines: [...head, ...lines.slice(i).map(mark)] });
      if (th.length) out.push({ key: "thoughts", lines: th });
      continue;
    }
    out.push({ key, lines });
  }
  return out;
}

/** The clock parseObservation's marks are on: one ms per turn, turn 0 at 0. */
export function stampClockForTurns(nowTurn: number): StampClock {
  return { now: nowTurn, clock: { cycleMs: 1, timeScale: 1 }, epoch: 0 };
}

/**
 * An observation's facts: "<section>\t<line>" for every line (headings included, the NOW heading excepted), with
 * each time written as "@<turn>", sorted. YOU and NOW are one section ("you"). `nowTurn` is the current turn
 * for a "current" observation; a "stable" one states it in its NOW heading (returned as `nowTurn`).
 */
export function observationFacts(text: string, layout: ObsLayout, nowTurn?: number): { nowTurn: number; facts: string[] } {
  const secs = sections(text);
  let now = nowTurn;
  if (layout === "stable") {
    const n = secs.find((s) => s.key === "now");
    if (!n) throw new Error("stable observation without a NOW section");
    now = Number(/^== NOW: turn (-?\d+) ==$/.exec(n.lines[0])![1]);
    n.lines = n.lines.slice(1);
  }
  if (now == null) throw new Error("observationFacts: a current observation needs nowTurn");
  const T = layout === "stable" ? String.raw`turn (-?\d+)` : AGO;
  const abs = (s: string) => (layout === "stable" ? Number(s) : now! - agoTurns(s));
  const facts: string[] = [];
  for (const { key, lines } of secs) {
    const sec = key === "now" ? "you" : key;
    for (let l of lines) {
      if (sec === "you") {
        if (layout === "stable") l = l.replace(/^Your current goal \(set at turn (-?\d+)\): /, (_m, k: string) => `Your current goal (@${abs(k)}): `);
        else l = l.replace(new RegExp(String.raw`^Your current goal \((just set|set (\d+ turns? ago))\): `), (_m, a: string, b?: string) => `Your current goal (@${abs(b ?? "just now")}): `);
      } else if (sec === "people" && l.startsWith("Your children out of sight: ")) {
        l = l.replace(new RegExp(String.raw`(last seen at \(-?\d+,-?\d+\), \d+ tiles? away), ${layout === "stable" ? `at ${T}` : T}`, "g"), (_m, a: string, s: string) => `${a}, @${abs(s)}`);
      } else if (sec === "seen" || sec === "actions") {
        l = l.replace(new RegExp(`^- ${T}: `), (_m, s: string) => `- @${abs(s)}: `);
      } else if (sec === "heard") {
        l = l.replace(new RegExp(`^- ${T}, `), (_m, s: string) => `- @${abs(s)}, `);
      } else if (sec === "kept") {
        l = l.replace(new RegExp(String.raw`^(\d+)\. \(${T}\) `), (_m, n: string, s: string) => `${n}. (@${abs(s)}) `);
      }
      facts.push(`${sec}\t${l}`);
    }
  }
  return { nowTurn: now, facts: facts.sort() };
}

export { nowHeading };
