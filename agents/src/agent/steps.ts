// Action lists: a reply may carry a few steps ("actions":[...]) that run back
// to back, like a human clicking quickly while thinking. The list stops at the
// first step that didn't do what it was meant to, or as soon as something
// salient happens, and every step's result is reported.

/**
 * True if a step's result text (from Body / Agent.execute) means it didn't
 * achieve its purpose, so the following steps (which assume it did) must not
 * run. Successful results: "arrived", "use: tile ... -> ...", "ate ...",
 * "picked up ...", "said ...", "waited ...".
 */
export function stepFailed(result: string): boolean {
  return FAIL.some((re) => re.test(result));
}

const FAIL: RegExp[] = [
  /nothing happened/i,
  /couldn'?t/i,
  /\bcan'?t\b/i,
  /no path found/i,
  /movement interrupted/i,
  /stopped walking/i,
  /still on the way/i,
  /not holding anything/i,
  /hands are full/i,
  /^need /i,
  /^unknown action/i,
  /^error/i,
  /isn't nearby|person #\d+ left/i,
  /you're full|you're a baby/i,
  /^no food|nothing at \(/i,
  /no empty spot/i,
  /\bnot found\b/i,
  /changed since you looked|is gone since you looked/i,
  /blocks walking/i,
  /didn't wait/i,
  /did nothing/i,
  /wounded you/i,
  /tried to (get|pick)/i,
];

/** "use (3, 4) [step 2/3]" */
export function stepLabel(desc: string, i: number, n: number): string {
  return n > 1 ? `${desc} [step ${i + 1}/${n}]` : desc;
}
