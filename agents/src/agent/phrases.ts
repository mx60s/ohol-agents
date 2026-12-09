// Who a special phrase applied to (I FOLLOW, I EXILE, I REDEEM, ORDER, the naming phrases): read from what the game
// server sends every client (FW, EX, the order notice, NM naming marks), for the run's logs (a "phrase" event) and for
// the speaker's result line. Pure helpers; agent.ts waits for the server and emits the event.

import { BABY_NAMING_PHRASES, FAMILY_NAMING_PHRASES, namingRest } from "./naming.ts";

export type PhraseKind = "follow" | "exile" | "redeem" | "order" | "naming" | "self-naming";

/** the kind of special phrase this line (as sent: upper case, single spaces) is, or null */
export function phraseKind(said: string): PhraseKind | null {
  if (/^I FOLLOW\b/.test(said)) return "follow";
  if (/^I EXILE\b/.test(said)) return "exile";
  if (/^I REDEEM\b/.test(said)) return "redeem";
  if (/^ORDER,/.test(said)) return "order";
  if (namingRest(said, BABY_NAMING_PHRASES) != null) return "naming";
  if (namingRest(said, FAMILY_NAMING_PHRASES) != null) return "self-naming";
  return null;
}

/** a copy of World.exiledBy */
export function exileSnapshot(m: ReadonlyMap<number, ReadonlySet<number>>): Map<number, Set<number>> {
  return new Map([...m].map(([k, v]) => [k, new Set(v)]));
}

/**
 * Who `me`'s exile or redemption changed: for exile, the people whose exilers now include `me` and did not before; for
 * redeem, the people who lost an exiler (the speaker's own, or one of its followers', as server.cpp clears them).
 */
export function exileChanges(kind: "exile" | "redeem", me: number, before: ReadonlyMap<number, ReadonlySet<number>>, after: ReadonlyMap<number, ReadonlySet<number>>): number[] {
  const out: number[] = [];
  const ids = new Set([...before.keys(), ...after.keys()]);
  for (const id of ids) {
    const b = before.get(id) ?? new Set<number>(), a = after.get(id) ?? new Set<number>();
    if (kind === "exile" && a.has(me) && !b.has(me)) out.push(id);
    if (kind === "redeem" && [...b].some((x) => !a.has(x))) out.push(id);
  }
  return out.sort((x, y) => x - y);
}

/** one person a phrase applied to, for the logs (true names: the logs see everything) */
export interface PhraseTarget {
  playerId: number;
  agentId: string | null;
  name: string | null;
}

/** the "phrase" event's data */
export interface PhraseRecord {
  kind: PhraseKind;
  said: string;
  targets: PhraseTarget[];
  /** nobody was affected */
  none: boolean;
  /** ORDER: how many followers the server said got it (its notice to the speaker), null when it sent none */
  followers?: number | null;
  /** said on a life's last turn and its life ended before its outcome could be read (no targets): see agent.ts flushPhrase */
  unresolved?: true;
}
