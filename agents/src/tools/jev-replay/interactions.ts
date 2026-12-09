import { gd, type ReplayWorld } from "./scene.ts";

// server.cpp USE checks the age for the item the player would receive. The
// game-data dump retains the upper age limit in the raw object description.
function canHold(id: number, age: number) {
  if (id === 0) return age >= 3; // defaultActionAge for a transition leaving empty hands
  const item = gd.get(id);
  if (!item || age < item.minPickupAge) return false;
  const max = /maxPickupAge_(\d+)/.exec(item.name);
  return !max || age <= Number(max[1]);
}

type Tile = { x: number; y: number; id: number };

// Mirror FakeGame's direct USE order. A real transition takes precedence over
// loose pickup and container insertion, even when the transition is ineligible.
function lookupUse(world: ReplayWorld, tile: Tile) {
  const { me, game } = world;
  const { x, y, id } = tile;
  if (id <= 0 || Math.max(Math.abs(x - me.x), Math.abs(y - me.y)) > 8) return null;
  if (game.tile(x, y) !== id || game.world.objAt(x, y).id !== id) return null;
  const target = gd.get(id);
  if (!target || target.person || me.held < 0 || gd.condition(me.held)) return null;

  // Use the exact IDs, including depletion stages. A base-object recipe can
  // describe an operation that is unavailable on this particular tile.
  const t = gd.transition(me.held, id);
  if (t) return (t.newActor !== me.held || t.newTarget !== id) && canHold(t.newActor, me.age) ? t : null;
  if (me.held === 0) return !target.permanent && canHold(id, me.age) ? "pickup" : null;
  if (target.numSlots <= 0) return null;
  return gd.whyNotInto(id, me.held, game.contents.get(`${x},${y}`)?.length ?? 0) === null ? "store" : null;
}

/** Check a direct USE on an occupied tile. Pathfinding and actual effects stay with Body. */
export function canUse(world: ReplayWorld, tile: Tile): boolean {
  return lookupUse(world, tile) !== null;
}

/** Immediate effect if the target is reached unchanged. Never issue a command or advance time. */
export function previewUse(world: ReplayWorld, tile: Tile): string | null {
  const effect = lookupUse(world, tile);
  if (effect === null) return null;
  const { held } = world.me;
  const { id } = tile;
  if (effect === "pickup") return `pick up ${gd.name(id)}`;
  if (effect === "store") return `store ${gd.name(held)} in ${gd.name(id)}, hands empty`;

  const { newActor, newTarget } = effect;
  // Only call it putting something back when taking from the replenished
  // source exactly reverses this change, down to the remaining uses.
  if (held > 0 && !newActor && newTarget !== id && gd.isPermanent(id) && gd.base(newTarget) === gd.base(id)) {
    const take = gd.transition(0, newTarget);
    if (take?.newActor === held && take.newTarget === id) {
      const capacity = gd.get(gd.base(id))?.numUses ?? 0;
      const quantity = capacity > 1 ? ` (${gd.usesLeft(newTarget)}/${capacity})` : "";
      return `put ${gd.name(held)} back${quantity}, hands empty`;
    }
  }
  const hand = !newActor ? "hands empty" : (held === newActor ? "keep " : "get ") + gd.name(newActor);
  if (newTarget === id) return hand;
  return hand + (newTarget > 0 ? ", leave " + gd.name(newTarget) : ", clear the tile");
}
