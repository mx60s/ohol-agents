// RESULT_HINTS: what a mother can tell about her baby's food (pilot of 9 Dec: mothers picked a fed baby up and put it
// down every turn, and babies on the ground with full food thought they had to be held to survive).
//
// The facts, from the server (server.cpp, the BABY message and the food decrement):
// - a woman of 14-40 who picks up a baby under 3 fills its food only if it is at babyFeedingLevel (2) or lower;
//   above that the baby refuses (the "refusing mouth" emote) and nothing changes. From 3 to 5 it is always filled;
// - every such pick-up costs the woman nurseCost (1) food, nursed or refused;
// - in her arms the baby's food doesn't drain; out of them it drains like anyone's, one pip per drain time
//   (4 to 24 game seconds by heat), and its capacity is 4 + its age in whole years;
// - a newborn starts at 2.
// The mother is not told the baby's food. She knows it was full (nursed) or above 2 (refused) at her last pick-up, and
// the time since it left her arms; the drain time used is her own here (same ground, same weather), so every figure is
// "about".
import type { Player, World } from "../game/world.ts";

const NURSE_MIN = 14, NURSE_MAX = 40;
/** server babyFeedingLevel: a baby under 3 nurses only at this food or lower */
export const BABY_FEEDING_LEVEL = 2;
/** server refuseFood emote (emotionWords.ini index 30) */
export const REFUSE_FOOD_EMOTE = 30;

export function nurses(w: World, p: Player | undefined | null): boolean {
  if (!p || !p.female) return false;
  const a = w.currentAge(p);
  return a >= NURSE_MIN && a <= NURSE_MAX;
}

/** server computeFoodCapacity for the young: lrint(age) + 4 */
export function babyFoodCapacity(age: number): number {
  return Math.round(Math.min(16, Math.max(0, age))) + 4;
}

/** pips a record has lost on the ground so far, by our own drain time (0 when that is not known yet) */
function drained(w: World, rec: { downAt: number | null }): number {
  const per = w.foodTime * 1000;
  if (rec.downAt == null || !(per > 0)) return 0;
  return Math.max(0, Math.floor((w.now() - rec.downAt) / per));
}

/** keep the records current: called when a page is built (a baby in a nursing woman's arms stops draining) */
export function trackBabyCare(w: World): void {
  for (const [id, rec] of w.babyCare) {
    const p = w.players.get(id);
    if (!p || w.currentAge(p) >= 3) {
      w.babyCare.delete(id);
      continue;
    }
    if (nurses(w, w.carrierOf(p))) {
      if (rec.downAt != null) {
        rec.food = Math.max(0, rec.food - drained(w, rec));
        rec.downAt = null;
      }
    } else if (rec.downAt == null) rec.downAt = w.now();
  }
}

/** after a pick-up by us (a nursing woman): the baby nursed (full) or refused (more than 2) */
export function notePickup(w: World, baby: Player, nursed: boolean): { food: number; cap: number } {
  const cap = babyFoodCapacity(w.currentAge(baby));
  const old = w.babyCare.get(baby.id);
  const est = old ? old.food - drained(w, old) : 0;
  const food = nursed ? cap : Math.min(cap, Math.max(est, BABY_FEEDING_LEVEL + 1));
  w.babyCare.set(baby.id, { food, cap, downAt: null });
  return { food, cap };
}

/**
 * A baby out of a nursing woman's arms: wall seconds until its food is at 2 (0 or less = hungry now), or null when we
 * have no record of it or don't know the drain time
 */
export function fedSecondsLeft(w: World, id: number): number | null {
  const rec = w.babyCare.get(id);
  const per = w.foodTime;
  if (!rec || !(per > 0)) return null;
  const since = rec.downAt == null ? 0 : Math.max(0, (w.now() - rec.downAt) / 1000);
  return (rec.food - BABY_FEEDING_LEVEL) * per - since;
}
