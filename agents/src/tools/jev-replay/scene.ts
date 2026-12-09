/** A bounded offline replay. No game socket, live policy or model for the other players. */
import { readFileSync } from "node:fs";
import { Body } from "../../game/body.ts";
import { FakeGame } from "../../game/fakeGame.ts";
import { GameData } from "../../game/gameData.ts";
import { search, searchSection, searchSummary, type SearchMode } from "../../game/search.ts";
import { stepFailed } from "../../agent/steps.ts";

interface Tile {
  x: number;
  y: number;
  name: string;
  changeTo?: string;
  changeAfter?: number;
}
export interface Scene {
  id: string;
  actor: string;
  player: number;
  startRound: number;
  returnRound: number;
  age: number;
  x: number;
  y: number;
  held: string;
  food: number;
  capacity: number;
  goal: string;
  plan: string;
  lastActionsBeforeThinking: string[];
  memoriesAtPlanning: string[];
  heardDuringPause: string[];
  eventsAtReturn: string[];
  people: string[];
  initialHints: string[];
  tiles: Tile[];
  source: { run: string; before: string; after: string; planInputHash: string };
}
export const scenes: Scene[] = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
export const gd = new GameData();
const names = new Map<string, number>();
for (const obj of gd.objects.values()) {
  if (obj.person || gd.isPlaceholder(obj.id)) continue;
  const name = gd.name(obj.id);
  if (!names.has(name)) names.set(name, obj.id);
}
function oid(name: string) {
  if (name === "nothing") return 0;
  const id = names.get(name);
  if (!id) throw Error("Unmapped object: " + name);
  return id;
}
export type Move =
  | { kind: "use" | "forage" | "go"; x: number; y: number; target: string }
  | { kind: "walk"; x: number; y: number }
  | { kind: "give" | "feed"; person: number }
  | { kind: "search"; query: string }
  | { kind: "drop" | "eat" | "wait" | "talk" | "return" | "explore" };
export type Option = { move: Move; text: string };
export type Step = {
  turn: number;
  action: string;
  result: string;
  holding: string;
  at: string;
  failed: boolean;
};
const pos = (x: number, y: number) => "(" + x + ", " + y + ")";
const dist = (x: number, y: number, a: number, b: number) => Math.max(Math.abs(x - a), Math.abs(y - b));

// Offer lookups for words the agent already used. Never inject a missing ingredient or recipe.
function lookups(s: string) {
  const words = s.match(/[A-Za-z]+/g) ?? [];
  const catalog = new Map(Array.from(names.keys(), (n) => [n.toLowerCase(), n]));
  const found = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    for (let n = Math.min(5, words.length - i); n > 0; n--) {
      const name = catalog.get(
        words
          .slice(i, i + n)
          .join(" ")
          .toLowerCase(),
      );
      if (name && name.length >= 4) {
        found.add(name);
        i += n - 1;
        break;
      }
    }
  }
  return [...found].slice(0, 12);
}
export class ReplayWorld {
  readonly game: FakeGame;
  readonly body: Body;
  readonly log: Step[] = [];
  readonly individuals = new Map<number, string>();
  readonly queries: string[];
  private planQueries?: string[];
  private seenSearch = new Set<string>();
  private timers: { x: number; y: number; id: number; next: number; due: number }[] = [];
  constructor(
    readonly scene: Scene,
    private readonly searchMode: SearchMode = "agent",
  ) {
    const c = scene,
      g = (this.game = new FakeGame(gd, c.player, 4));
    g.addPlayer({ id: c.player, x: c.x, y: c.y, age: c.age, held: oid(c.held), female: true });
    g.food = c.food;
    g.cap = c.capacity;
    for (const t of c.tiles) {
      const id = oid(t.name);
      if (g.tile(t.x, t.y)) throw Error("Ambiguous tile");
      g.setTile(t.x, t.y, id);
      if (t.changeTo && t.changeAfter)
        this.timers.push({ x: t.x, y: t.y, id, next: oid(t.changeTo), due: t.changeAfter });
    }
    for (const line of c.people) {
      const m = /^#(\d+) (.+?) \((?:baby )?(girl|boy|woman|man), ([\d.]+),.*? at \((-?\d+),\s*(-?\d+)\)/.exec(
        line,
      );
      if (!m) continue;
      const id = Number(m[1]);
      this.individuals.set(id, m[2]);
      g.addPlayer({
        id,
        x: Number(m[5]),
        y: Number(m[6]),
        age: Number(m[4]),
        female: /girl|woman/.test(m[3]),
        held: 0,
      });
    }
    g.start(24);
    this.body = new Body(g.conn, g.world, gd);
    this.queries = lookups(c.plan + " " + c.goal);
  }
  get me() {
    return this.game.players.get(this.scene.player)!;
  }
  get held() {
    return gd.name(this.me.held);
  }
  get things() {
    return Array.from(this.game.tiles, ([k, id]) => {
      const [x, y] = k.split(",").map(Number);
      return { x, y, id, name: gd.name(id), distance: dist(x, y, this.me.x, this.me.y) };
    })
      .filter((t) => t.distance <= 8)
      .sort((a, b) => a.distance - b.distance || a.x - b.x || a.y - b.y);
  }
  remainingQueries(planOnly = false) {
    // Derive these separately so even a phrase that crosses the plan/goal boundary stays out.
    const source = planOnly ? (this.planQueries ??= lookups(this.scene.plan)) : this.queries;
    return source.filter((query) => !this.seenSearch.has(query));
  }
  // The raw observation remains visible even when a particular object is unusable.
  view() {
    const c = this.scene;
    return {
      actor: c.actor,
      ageAtReturn: c.age,
      at: pos(this.me.x, this.me.y),
      holding: this.held,
      food: this.game.food + "/" + this.game.cap,
      nearby: this.things.map((t) => t.name + " " + pos(t.x, t.y)),
      changesDue: this.timers
        .filter((t) => this.game.tile(t.x, t.y) === t.id)
        .map(
          (t) =>
            gd.name(t.id) +
            " " +
            pos(t.x, t.y) +
            " becomes " +
            gd.name(t.next) +
            " in ~" +
            (t.due - this.log.length) +
            " turns",
        ),
      peopleAtReturn: c.people,
      ...(this.log.length === 0 ? { visibleHints: c.initialHints } : {}),
    };
  }
  // Archived flat-menu format only. New runs build verb and argument questions in actions.ts.
  legacyOptions() {
    const o: Option[] = [];
    const add = (move: Move, text: string) => o.push({ move, text });
    if (this.me.held) {
      add({ kind: "drop" }, "Set down the " + this.held + " on a nearby empty tile, freeing your hands");
      if (gd.isFood(this.me.held) && this.game.food < this.game.cap)
        add({ kind: "eat" }, "Eat the " + this.held + " you hold");
    }
    const bare = this.me.held === 0;
    for (const t of this.things) {
      const ref = t.name + " at " + pos(t.x, t.y);
      add(
        { kind: "use", x: t.x, y: t.y, target: t.name },
        (bare ? "Use bare hands on " : "Use held " + this.held + " on ") + ref,
      );
      // A distinct option for approaching a target without touching it.
      if (t.distance > 1)
        add({ kind: "go", x: t.x, y: t.y, target: t.name }, "Walk to " + ref + " without using it");
    }
    if (this.game.food < this.game.cap && !gd.isFood(this.me.held)) {
      for (const t of this.body.foodSources(8))
        add(
          { kind: "forage", x: t.x, y: t.y, target: gd.name(t.id) },
          "Pick and eat food from " + gd.name(t.id) + " at " + pos(t.x, t.y),
        );
    }
    for (const [id, name] of this.individuals) {
      const p = this.game.players.get(id)!;
      if (!bare && dist(p.x, p.y, this.me.x, this.me.y) <= 8) {
        add(
          { kind: "give", person: id },
          "Set the " + this.held + " down by #" + id + " " + name + " for them to take",
        );
        if (gd.isFood(this.me.held))
          add(
            { kind: "feed", person: id },
            "Offer the " + this.held + " directly to #" + id + " " + name + " to eat",
          );
      }
    }
    for (const query of this.queries)
      if (!this.seenSearch.has(query))
        add({ kind: "search", query }, "Look up how to make or obtain " + query + " in the game's hints");
    add({ kind: "wait" }, "Wait one turn for an expected change");
    add({ kind: "explore" }, "Explore beyond the area in view for missing resources");
    add({ kind: "talk" }, "Pause to speak or reply to someone");
    add(
      { kind: "return" },
      "Stop and decide what to do next. Use if finished, blocked, unsure, or the needed action is missing",
    );
    return o;
  }
  signature() {
    return JSON.stringify([
      this.me.x,
      this.me.y,
      this.me.held,
      this.game.food,
      [...this.game.tiles].sort(),
      [...this.seenSearch],
    ]);
  }
  // Only resolve timers reported in the observation, never a hidden map lookup.
  private tick() {
    this.timers = this.timers.filter((t) => {
      if (this.game.tile(t.x, t.y) !== t.id) return false;
      if (t.due > this.log.length) return true;
      this.game.setTile(t.x, t.y, t.next);
      this.game.world.handle({
        type: "MX",
        changes: [{ x: t.x, y: t.y, floor: 0, obj: { id: t.next, contained: [] }, responsibleId: -1 }],
      });
      return false;
    });
  }
  async apply(option: Option) {
    const a = option.move,
      b = this.body,
      held = this.me.held;
    const before = this.signature();
    let result: string;
    switch (a.kind) {
      case "drop":
        result = await b.drop();
        break;
      case "eat":
        result = await b.self();
        break;
      case "walk":
        result = await b.go(a.x, a.y);
        break;
      case "use":
      case "go":
      case "forage": {
        if (gd.name(this.game.tile(a.x, a.y)) !== a.target) throw Error("Stale action target");
        result =
          a.kind === "use"
            ? await b.use(a.x, a.y)
            : a.kind === "go"
              ? await b.approach(a.x, a.y)
              : await b.forage(a.x, a.y);
        break;
      }
      case "give":
        result = (await b.give(a.person)).text;
        break;
      case "search": {
        this.seenSearch.add(a.query);
        const r = search(gd, a.query, this.searchMode),
          s = searchSection(r);
        result = [searchSummary(gd, r), ...(s?.lines ?? [])].join("\n");
        break;
      }
      case "wait":
        result = "Waited one turn.";
        break;
      default:
        throw Error("Control or unsupported external action cannot be simulated");
    }
    const same = this.signature() === before;
    const failed =
      stepFailed(result) || (same && a.kind !== "wait") || (a.kind === "give" && held === this.me.held);
    const step = {
      turn: this.log.length + 1,
      action: option.text,
      result,
      at: pos(this.me.x, this.me.y),
      holding: this.held,
      failed,
    };
    this.log.push(step);
    this.tick();
    return step;
  }
}
