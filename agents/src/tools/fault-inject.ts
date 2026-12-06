// Fault injection: a small local world (real Population and Agents, the fake TCP game server game/fakeServer.ts with a
// turn clock, a local fake model provider) and each failure in turn. For every case it checks that the world froze
// (no act window and no game time without the agents' turns), that it resumed, that every life is intact (same player
// ids, alive, no new lives, memory kept) and that the validity flags follow the rule (docs/data-format.md "Validity").
// No game build, no paid calls, nothing leaves the machine.
//
//   npx tsx src/tools/fault-inject.ts [--repeat N] [--speed S] [case ...]
//
// Default: every case once, on a fake server running 24 game s per wall s; --speed 1 runs the game clock at real speed
// (2.4 wall s per act window). --repeat N runs the whole list N times, each on a fresh world, and prints a tally per case.
// Exits 1 if any case broke its stated guarantee (including a case that never got to run act windows).
//
// The fast cases also run in npm test (src/faultinject.test.ts).

import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config, type Config } from "../config.ts";
import { EventLog } from "../events.ts";
import { Population } from "../population.ts";
import { LifeStore } from "../lifestore.ts";
import { Llm, LlmHealth } from "../agent/llm.ts";
import { GameData } from "../game/gameData.ts";
import { FakeOholServer, playerSavesText, type FakeSave } from "../game/fakeServer.ts";
import { legacyGenome } from "../test-helpers.ts";
import type { Agent } from "../agent/agent.ts";
import { MISSED_TURNS_FLAG } from "../lives.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** the fake provider: replies with a one-tile walk; can fail (HTTP status), be slow, or hang */
function fakeProvider() {
  /** mode "list": reply with a two-step list (a slash command, whose answer the fake server never sends, so it waits 2.5 wall s; then a step east) */
  const st = { status: 200, latencyMs: 20, calls: 0, mode: "single" as "single" | "list" };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      st.calls++;
      let body: { messages?: { content?: string }[] } = {};
      try {
        body = JSON.parse(raw);
      } catch {
        // ignore
      }
      const status = st.status;
      setTimeout(() => {
        if (status !== 200) {
          res.statusCode = status;
          return res.end(JSON.stringify({ error: { message: `injected ${status}`, code: status } }));
        }
        const obs = String(body.messages?.at(-1)?.content ?? "");
        const m = obs.match(/At \((-?\d+), (-?\d+)\)/);
        const [x, y] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
        const n = st.calls;
        // always one tile east: positions never repeat, so a rollback shows
        const reply = st.mode === "list"
          ? { thought: `step ${n}`, goal: "walk east", actions: [{ type: "command", name: "MOTHER" }, { type: "go", x: x + 1, y }] }
          : { thought: `step ${n}`, goal: "walk east", action: { type: "go", x: x + 1, y } };
        if (!res.writableEnded) res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "stop" }], usage: { cost: 0, prompt_tokens: 10, completion_tokens: 10 } }));
      }, st.latencyMs).unref();
    });
  });
  server.listen(0, "127.0.0.1");
  return {
    st,
    ready: new Promise<string>((r) => server.once("listening", () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
    close: () => (server.closeAllConnections(), server.close()),
    /** the requests in flight fail (a host waking up: their connections are gone) */
    dropInflight: () => server.closeAllConnections(),
  };
}

export interface CaseResult {
  name: string;
  ok: boolean;
  /** game seconds that passed after the fault was injected until the world stood still */
  gameSAfterFault: number;
  /** act windows opened while the fault lasted (after the one in progress) */
  windowsDuringFault: number;
  /** lives flagged by the rule after this case, with their reasons */
  flagged: Record<string, string[]>;
  problems: string[];
  notes: string[];
}

interface World {
  /** agents in this world */
  n: number;
  /** closed when the case ends (extra fake providers) */
  closers?: (() => void)[];
  dir: string;
  cfg: Config;
  srv: FakeOholServer;
  prov: ReturnType<typeof fakeProvider>;
  gd: GameData;
  health: LlmHealth;
  lives: LifeStore;
  log: EventLog;
  pop: Population;
}

const RUN = "fi";
const DEBUG = !!process.env.FAULT_DEBUG;
const N_AGENTS = 3;
/** game s per wall s of the fake server's clock (--speed; 1 = real speed) */
let SPEED = 24;
/** a life's first hold for its own cause, every later one in the same life, and one absence, in this small world (wall ms) */
const STUCK_HOLD_MS = 4000;
const REHOLD_MS = 1000;
const AWAY_HOLD_MS = 6000;
/** LLM_OUTAGE_PAUSE_S here: a hold with no bound becomes a recorded pause after this long */
const OUTAGE_PAUSE_MS = 1500;

async function makeWorld(n = N_AGENTS): Promise<World> {
  const dir = mkdtempSync(path.join(tmpdir(), "fault-inject-"));
  const srv = new FakeOholServer({ speed: SPEED, foodS: 40, food: 20, maxWaitMs: 600_000 });
  const port = await srv.start();
  const prov = fakeProvider();
  const base = await prov.ready;
  const cfg: Config = {
    ...config, logDir: dir, runId: RUN, oholHost: "127.0.0.1", oholPort: port, llmBaseUrl: base, llmApiKey: "x", llmModel: "fake",
    overheadBaseUrl: base, overheadApiKey: "x", llmStream: false, llmReasoningCap: false, llmPromptCache: false, llmMaxTokens: 400,
    agentCount: n, initialEves: n, joinStaggerMs: 50, joinJitter: 0, respawnDelayMinMs: 60_000, respawnDelayMaxMs: 60_000,
    turnClock: true, turnGameS: 2.4, timeScale: 1, turnDecideTimeoutMs: 400, clockDir: dir,
    turnStuckHoldMs: STUCK_HOLD_MS, turnStuckReholdMs: REHOLD_MS, turnAwayHoldMs: AWAY_HOLD_MS, turnStuckRetryMs: 1000, babyIdleTurns: 10, llmCallDeadlineMs: 3000, llmAttemptTimeoutMs: 3000,
    llmTimeoutRetries: 0, llmOutagePauseMs: OUTAGE_PAUSE_MS, continuous: true, narratorIntervalMs: 0, memorySummary: false, memoryYears: false,
    thinkTurn: false, thinkNudge: false, studyArm: null, founderGraceYears: 0, maxCostUsd: 0, dailyCostUsd: 0, actionListMax: 2,
    lifeStages: false, craftMacro: false, maxRuntimeMin: 1e9, maxLives: 1e9, maxGeneration: 1e9,
  } as Config;
  const gd = new GameData();
  const health = new LlmHealth();
  const w = { n, dir, cfg, srv, prov, gd, health } as World;
  startPop(w, false);
  return w;
}

function startPop(w: World, resume: boolean) {
  w.lives = new LifeStore({ logDir: w.dir, genome: legacyGenome(["x"], 0.1, 1), traitSource: "mock", gameClockLags: true });
  w.lives.load(resume ? (l) => l.runId === RUN : undefined);
  w.log = new EventLog(w.dir, RUN);
  w.lives.attach(w.log, RUN);
  const slots = resume ? w.lives.book.resumeRun(RUN) : [];
  w.pop = new Population(w.cfg, w.gd, w.log, {
    lives: w.lives, llmHealth: w.health, clockPort: w.srv, birthReady: () => null, alert: () => {},
    resume: resume ? { startedAt: Date.now(), slots } : undefined,
    loginDeps: { familyRoom: () => true },
    // (the act timeout covers one window at the fake server's speed: 2.4 game s / SPEED wall s)
    turnOptions: { holdMs: 50, pollMs: 10, idleMs: 30, actTimeoutMs: Math.round((2.4 / SPEED) * 1000 * 4 + 1500) },
  });
  if (DEBUG) w.log.on("event", (e) => { if (e.kind !== "thought" && e.kind !== "action") console.log("EV", e.kind, e.agentId, e.text.slice(0, 120)); });
  void w.pop.start();
}

/** the old process goes away: its population stops (as at SIGTERM; in a real process the timers die with it) */
async function stopPop(w: World) {
  await w.pop.stop();
  const P = w.pop as unknown as { limitTimer: NodeJS.Timeout | null };
  if (P.limitTimer) clearInterval(P.limitTimer);
  w.lives.close();
}

async function until(pred: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out (${ms} ms) waiting for ${what}`);
    await sleep(20);
  }
}

const agents = (w: World) => w.pop.agents as Agent[];
const readyAll = (w: World) => agents(w).length === w.n && agents(w).every((a) => a.turnStatus().ready);

/** who is alive as which player, memory markers, and counts */
function snap(w: World) {
  const by = new Map<string, { pid: number | null; historyN: number; goal: string | null; firstN: number | null }>();
  for (const a of agents(w)) {
    const A = a as unknown as { historyN: number; history: { n?: number }[] };
    by.set(a.id, { pid: a.world?.selfId ?? null, historyN: A.historyN, goal: a.goal, firstN: A.history[0]?.n ?? null });
  }
  return { gameTime: w.srv.gameTime, windows: w.srv.targets.length, created: w.srv.created, by, deaths: [...w.srv.players.values()].filter((p) => !p.alive).length };
}

/** wait for k more act windows */
async function windows(w: World, k: number, ms = 15_000) {
  const n = w.srv.targets.length;
  await until(() => w.srv.targets.length >= n + k, ms, `${k} act windows`);
}

function outages(w: World): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const d of readdirSync(w.dir)) {
    const f = path.join(w.dir, d, "outages.jsonl");
    if (existsSync(f)) out.push(...readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  }
  return out;
}

function rowsSince(w: World, t0: number, event: string) {
  return outages(w).filter((o) => Number(o.t) >= t0 && o.event === event);
}

function flagged(w: World): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const l of w.lives.book.lives.values()) if (l.validForStudy === false) out[l.lifeId] = l.interruptions?.reasons ?? ["(old rule)"];
  return out;
}

interface Fault {
  /** agents in the world (default N_AGENTS) */
  agents?: number;
  /** cause the failure; returns how to end it */
  inject(w: World): Promise<() => Promise<void>> | (() => Promise<void>);
  /** how long the failure lasts (ms) */
  holdMs: number;
  /**
   * game seconds allowed after injection before the world stands still: the act window open at the fault (TURN_GAME_S),
   * and for failures of the model one more whose decisions had all come in before the fault (no life loses a turn)
   */
  allowGameS: number;
  /** the world keeps running through it (monitor/backup death) */
  runsOn?: boolean;
  /** expected flags after the case: lifeId pattern -> reason; default none */
  expectFlags?: (w: World, before: ReturnType<typeof snap>) => Record<string, string>;
  /** memory must be the same (a restart restores it from the saved state) */
  sameMemory?: boolean;
  /** a crash: the results of the action list running at the crash may be missing (the agent is told it was cut short) */
  historyMayLag?: boolean;
  /** turns go on (slowly) through it: each with every agent's decision; checked by no missed turns instead of a frozen clock */
  slowTurns?: boolean;
  /**
   * the world goes on without these agents after the bound (they held the world at most this long, wall ms): checked by
   * the clock standing still until then and moving after, a "without" record for each, missed turns for them only, no pause
   */
  boundedFor?: { agents: string[]; ms: number; why: string; within?: number; pausesFirst?: boolean };
  /**
   * a hold with no bound: the clock stands still for the whole fault however long, nobody is gone on without, no missed
   * turn, and a recorded pause of one of these kinds ("held:outage", "held:systemic", "provider") began
   */
  unbounded?: { pause: string[] };
  /** these agents' lives may change (a rollback case): skip the intact-life checks for them */
  changes?: string[];
  /** missed turns are expected for these agents */
  mayMiss?: string[];
  /** set up before the fault (not counted as part of it) */
  prepare?: (w: World) => Promise<void>;
  /** more checks after the case (problems) */
  check?: (w: World, before: ReturnType<typeof snap>, t0: number) => string[] | Promise<string[]>;
}

/** wrap one agent's model: its calls fail while `on()` (with `err()`: e.g. a provider's 400 for that request) */
function failCalls(a: Agent, on: () => boolean, err: () => Error = () => new Error("injected failure for this agent")) {
  const A = a as unknown as { llm: { chat: (...x: unknown[]) => Promise<unknown> } };
  const real = A.llm;
  A.llm = new Proxy(real, {
    get(t, k, r) {
      if (k === "chat") return (...args: unknown[]) => (on() ? Promise.reject(err()) : (t.chat as (...x: unknown[]) => Promise<unknown>)(...args));
      return Reflect.get(t, k, r);
    },
  });
}

/**
 * These agents' calls go to a provider that answers `status` (sharing the world's provider health, as the real client
 * does): 400 / 422 = a refusal of that life's request, 503 = a transport failure. Returns how to end it; `onSet` gets a
 * switch to turn it on and off again later.
 */
async function refuseFor(w: World, ids: string[], status: number, onSet?: (set: (on: boolean) => void) => void, latencyMs?: number): Promise<() => Promise<void>> {
  const bad = fakeProvider();
  bad.st.status = status;
  if (latencyMs != null) bad.st.latencyMs = latencyMs;
  const url = await bad.ready;
  const saved = new Map<string, unknown>();
  const set = (on: boolean) => {
    for (const id of ids) {
      const a = agents(w).find((x) => x.id === id)! as unknown as { llm: unknown };
      if (on) {
        if (!saved.has(id)) saved.set(id, a.llm);
        a.llm = new Llm({ ...w.cfg, llmBaseUrl: url }, undefined, w.health);
      } else if (saved.has(id)) {
        a.llm = saved.get(id);
        saved.delete(id);
      }
    }
  };
  set(true);
  onSet?.(set);
  (w.closers ??= []).push(() => bad.close());
  return async () => set(false);
}

/** one act window in wall ms at the current speed (a refusal is seen only at the next decide phase) */
const windowMs = () => (2.4 / SPEED) * 1000;

/** these agents' lives are expected flagged missed-turns if they missed MISSED_TURNS_FLAG or more (at real speed a short fault may cost fewer) */
function missedFlags(w: World, ids: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ids) {
    const life = lifeOf(w, id);
    const rec = life ? w.lives.get(life) : null;
    if (life && (rec?.interruptions?.missedTurns ?? 0) >= MISSED_TURNS_FLAG) out[life] = "missed-turns";
  }
  return out;
}

/** the shared provider health was never touched (no backoff, no outage clock, no outage pause) */
function healthUntouched(w: World): string[] {
  const out: string[] = [];
  const h = w.health.status();
  if (!h.ok || h.retryAt != null) out.push(`the shared health was poisoned: ${JSON.stringify(h)}`);
  if (w.pop.outage) out.push(`an outage pause started: ${w.pop.outage.reason}`);
  return out;
}

/** an agent's character's player id */
const pidOf = (w: World, id: string) => agents(w).find((a) => a.id === id)?.world?.selfId ?? null;
/** an agent's current life id */
const lifeOf = (w: World, id: string) => {
  const pid = pidOf(w, id);
  return pid == null ? null : w.lives.agentFields(RUN, id, pid).lifeId ?? null;
};

const CASES: Record<string, Fault> = {
  "model-errors-all": {
    holdMs: 9000, allowGameS: 4.8,
    inject: (w) => {
      w.prov.st.status = 500;
      return async () => void (w.prov.st.status = 200);
    },
  },
  "model-errors-some": {
    // two of three agents' calls fail in transport (not a refusal of their request): an outage, held with no bound and
    // nobody released, even past the per-life bound; the recorded pause begins after LLM_OUTAGE_PAUSE_S
    holdMs: STUCK_HOLD_MS + 1500, allowGameS: 4.8, unbounded: { pause: ["held:outage"] },
    inject: (w) => {
      let on = true;
      for (const a of agents(w).slice(1)) failCalls(a, () => on);
      return async () => void (on = false);
    },
  },
  "model-slow": {
    holdMs: 3000, allowGameS: Infinity, slowTurns: true,
    inject: (w) => {
      w.prov.st.latencyMs = 1200;
      return async () => void (w.prov.st.latencyMs = 20);
    },
  },
  "connection-drop": {
    holdMs: 0, allowGameS: 1.2,
    inject: (w) => {
      w.srv.drop(`${RUN}-a02@mts.local`);
      return async () => {};
    },
  },
  "agents-restart": {
    holdMs: 300, allowGameS: 1.2, sameMemory: true,
    inject: async (w) => {
      await stopPop(w);
      return async () => startPop(w, true);
    },
  },
  "delayed-login-after-restart": {
    // a graceful restart where one slot can't log back in for 2.5 s: the world holds for it (it counts as away from the
    // start), nobody misses a turn
    holdMs: 2500, allowGameS: 1.2, sameMemory: true,
    inject: async (w) => {
      await stopPop(w);
      w.srv.refuseLogins(`${RUN}-a02@mts.local`, 2500);
      startPop(w, true);
      return async () => {};
    },
  },
  "login-never-back-after-restart": {
    // the same, but the slot stays out longer than TURN_AWAY_HOLD_S: the world waits that long, then goes on without it
    // (each window a missed turn for its life, which is flagged); when it is back, the world waits for it again
    holdMs: AWAY_HOLD_MS + 4000, allowGameS: 4.8, sameMemory: true,
    boundedFor: { agents: ["a02"], ms: AWAY_HOLD_MS, why: "away" }, mayMiss: ["a02"],
    inject: async (w) => {
      await stopPop(w);
      w.srv.refuseLogins(`${RUN}-a02@mts.local`, AWAY_HOLD_MS + 4000);
      startPop(w, true);
      return async () => {};
    },
    expectFlags: (w) => missedFlags(w, ["a02"]),
  },
  "single-agent-permanent": {
    // one agent's requests are refused for good (a provider 400, e.g. an observation too long), the others are fine: the
    // world waits TURN_STUCK_HOLD_S for it, then goes on without it; the shared health is never touched (no backoff for
    // the others or for newborns, no outage pause)
    holdMs: STUCK_HOLD_MS + 4000, allowGameS: 4.8,
    boundedFor: { agents: ["a02"], ms: STUCK_HOLD_MS, why: "refused" }, mayMiss: ["a02"],
    inject: (w) => refuseFor(w, ["a02"], 400),
    expectFlags: (w) => missedFlags(w, ["a02"]),
    check: (w) => healthUntouched(w),
  },
  "refused-three-of-many": {
    // three of eight agents get a 400 (over-long observations): each is its own life's cause, bounded, however many
    // there are; the old count ("more than 2 missing is shared") froze this world for good
    agents: 8, holdMs: STUCK_HOLD_MS + 4000, allowGameS: 4.8,
    boundedFor: { agents: ["a02", "a05", "a07"], ms: STUCK_HOLD_MS, why: "refused" }, mayMiss: ["a02", "a05", "a07"],
    inject: (w) => refuseFor(w, ["a02", "a05", "a07"], 400),
    expectFlags: (w) => missedFlags(w, ["a02", "a05", "a07"]),
    check: (w) => healthUntouched(w),
  },
  "refused-lone-agent": {
    // the last life in the world gets a 400: bounded too (a lone survivor), the world goes on without it
    agents: 1, holdMs: STUCK_HOLD_MS + 4000, allowGameS: 4.8,
    boundedFor: { agents: ["a01"], ms: STUCK_HOLD_MS, why: "refused" }, mayMiss: ["a01"],
    inject: (w) => refuseFor(w, ["a01"], 400),
    expectFlags: (w) => missedFlags(w, ["a01"]),
    check: (w) => healthUntouched(w),
  },
  "partial-503-few-due": {
    // one agent of eight gets 503s (an overloaded pod behind it): a transport failure, so an outage whatever the count:
    // held with no bound past the per-life bound, nobody released or forgiven, the shared health fed, a recorded pause
    agents: 8, holdMs: STUCK_HOLD_MS + 2000, allowGameS: 4.8, unbounded: { pause: ["held:outage", "provider"] },
    inject: (w) => refuseFor(w, ["a04"], 503),
    check: (w, _b, t0) => (rowsSince(w, t0, "paused").length ? [] : ["no pause recorded"]),
  },
  "slow-agent": {
    // one agent of five always passes its call deadline (its calls hang) while the model server answers the others: at
    // first an outage (held, the provider's pause and its probe), but after TURN_SLOW_AFTER (3) timeouts in the held
    // stretch with the server answering, it is that life's own cause: bounded, then the world goes on without it, alerted
    // as timing out while the server answers others. (A timeout shared by several agents stays an outage: model-errors-some,
    // host-suspend.)
    agents: 5, holdMs: 45_000, allowGameS: 4.8,
    boundedFor: { agents: ["a03"], ms: STUCK_HOLD_MS, why: "slow", within: 44_000, pausesFirst: true }, mayMiss: ["a03"],
    inject: (w) => refuseFor(w, ["a03"], 200, undefined, 600_000),
    expectFlags: (w) => missedFlags(w, ["a03"]),
    check: (w, _b, t0) => {
      const out: string[] = [];
      const row = rowsSince(w, t0, "without").find((o) => o.agentId === "a03");
      if (row && !/time out while the model server answers the others/.test(String(row.error))) out.push(`the "without" record does not say its calls time out while the server answers others: ${row.error}`);
      return out;
    },
  },
  "same-life-twice": {
    // a02 is refused (400), held TURN_STUCK_HOLD_S, then decides again; refused again in the same life, it is let go after
    // TURN_STUCK_REHOLD_S: a decision does not give the long hold back; its held time adds up on the life
    holdMs: STUCK_HOLD_MS + 3000, allowGameS: 4.8,
    boundedFor: { agents: ["a02"], ms: STUCK_HOLD_MS, why: "refused" }, mayMiss: ["a02"],
    inject: (w) => {
      const W = w as World & { refuse?: (on: boolean) => void };
      return refuseFor(w, ["a02"], 400, (set) => (W.refuse = set));
    },
    expectFlags: (w) => missedFlags(w, ["a02"]),
    check: async (w, _b, t0) => {
      const out: string[] = [];
      const W = w as World & { refuse?: (on: boolean) => void };
      // (the end of the fault restored its model: it decided again; now the same life is refused once more)
      await until(() => rowsSince(w, t0, "back").some((o) => o.agentId === "a02"), 15_000, "a02 back");
      const t1 = Date.now();
      W.refuse!(true);
      try {
        await until(() => rowsSince(w, t0, "without").filter((o) => o.agentId === "a02").length === 2, 15_000, "a02 gone on without again");
      } catch (e) {
        out.push((e as Error).message);
      }
      const ms = Date.now() - t1;
      W.refuse!(false);
      const rows = rowsSince(w, t0, "without").filter((o) => o.agentId === "a02");
      if (rows[1] && rows[1].boundMs !== REHOLD_MS) out.push(`the second hold had bound ${rows[1].boundMs}, not TURN_STUCK_REHOLD_S ${REHOLD_MS}`);
      if (ms > REHOLD_MS + 2500 + windowMs() || ms >= STUCK_HOLD_MS + windowMs()) out.push(`the second hold lasted ${ms} ms (TURN_STUCK_REHOLD_S ${REHOLD_MS} ms)`);
      if (rows[1] && !(Number(rows[1].lifeHeldMs) > Number(rows[0].lifeHeldMs))) out.push(`the life's held time did not add up: ${rows.map((r) => r.lifeHeldMs).join(" -> ")}`);
      const rec = w.lives.get(lifeOf(w, "a02")!);
      if (!((rec?.interruptions?.heldWorldMs ?? 0) >= STUCK_HOLD_MS)) out.push(`the life record's heldWorldMs is ${rec?.interruptions?.heldWorldMs}`);
      await until(() => rowsSince(w, t0, "back").filter((o) => o.agentId === "a02").length === 2, 15_000, "a02 back again").catch((e) => out.push((e as Error).message));
      out.push(...healthUntouched(w));
      return out;
    },
  },
  "all-life-failing": {
    // every agent's requests are refused (a bad deploy: a template or weights every request trips on): no life is let go
    // while nobody else plays, the world holds (the safety net) and a recorded pause begins after LLM_OUTAGE_PAUSE_S
    holdMs: STUCK_HOLD_MS + 2000, allowGameS: 4.8, unbounded: { pause: ["held:systemic"] },
    inject: (w) => refuseFor(w, ["a01", "a02", "a03"], 422),
    check: (w, _b, t0) => [...healthUntouched(w), ...(rowsSince(w, t0, "resumed").some((o) => o.kind === "held") ? [] : ["the held pause never resumed"])],
  },
  "death-then-reconnect": {
    // a03 dies (its body still in the server's last periodic save, written before the death), then a02's connection drops
    // and it reconnects in the same process, the game server never restarted: the saves are not scanned, nobody logs in
    // out of turn, and a03's next life waits for its respawn delay (no baby, no extra Eve)
    holdMs: 0, allowGameS: 1.2, changes: ["a03"],
    prepare: async (w) => {
      const W = w as World & { deadPid?: number };
      writeFileSync(path.join(w.dir, "playerSaves.txt"), playerSavesText(w.srv.save()));
      const pid = pidOf(w, "a03")!;
      W.deadPid = pid;
      w.srv.kill(pid);
      await until(() => [...w.lives.book.lives.values()].some((l) => l.playerId === pid && l.diedAt != null), 10_000, "a03's death recorded");
      await windows(w, 1);
    },
    inject: (w) => {
      w.srv.drop(`${RUN}-a02@mts.local`);
      return async () => {};
    },
    check: async (w, _b, t0) => {
      await until(() => rowsSince(w, t0, "reconnected").some((o) => o.agentId === "a02"), 10_000, "a02 reconnected").catch(() => {});
      await sleep(2000);
      const out: string[] = [];
      const orphan = rowsSince(w, t0, "restored-orphan");
      if (orphan.length) out.push(`the saves were scanned after a same-process reconnect: ${JSON.stringify(orphan)}`);
      const a03 = [...w.srv.players.values()].filter((p) => p.alive && p.email === `${RUN}-a03@mts.local`);
      if (a03.length) out.push(`a03 logged in before its respawn delay (player ${a03.map((p) => p.id).join(", ")})`);
      return out;
    },
  },
  "adapter-failed-for-good": {
    // the mixed arm's router marks one life's adapter failed for good (router.fail; or its genome resolved to nothing): the
    // life is never played on another model; the world waits TURN_STUCK_HOLD_S for it, then goes on without it
    holdMs: STUCK_HOLD_MS + 4000, allowGameS: 4.8,
    boundedFor: { agents: ["a02"], ms: STUCK_HOLD_MS, why: "adapter" }, mayMiss: ["a02"],
    inject: (w) => {
      const a = agents(w).find((x) => x.id === "a02")! as unknown as { route: unknown };
      a.route = { lifeId: "x", route: () => null, wait: async () => null, held: () => {}, problem: () => "adapter failed permanently: injected 422" };
      return async () => void (a.route = null);
    },
    expectFlags: (w) => missedFlags(w, ["a02"]),
  },
  "list-after-reconnect": {
    // a two-step list is in its first step (a command waiting 2.5 wall s for an answer) when the connection drops; the agent
    // is back on a new connection before that step ends. The old list must not go on there (no "[step 2/2]" result after
    // the reconnect), and the agent is told the list was cut short
    holdMs: 0, allowGameS: 1.2,
    prepare: async (w) => {
      w.prov.st.mode = "list";
      const a = agents(w).find((x) => x.id === "a02")! as unknown as { stepNow: string | null };
      await until(() => a.stepNow === "command", 20_000, "a02 in the first step of its list");
      w.prov.st.mode = "single";
    },
    inject: async (w) => {
      w.srv.drop(`${RUN}-a02@mts.local`);
      (w as World & { droppedAt?: number }).droppedAt = Date.now();
      return async () => {};
    },
    check: async (w) => {
      // (until the old first step's 2.5 s are surely over)
      await sleep(3000);
      const a = agents(w).find((x) => x.id === "a02")! as unknown as { history: { action: string; result: string }[] };
      const out: string[] = [];
      const iCut = a.history.findIndex((h) => /lost touch with the world/.test(h.result));
      if (iCut < 0) out.push("the agent was not told its list was cut short");
      const after = a.history.slice(iCut + 1).filter((h) => /\[step 2\/2\]/.test(h.action));
      if (after.length) out.push(`the old list ran on after the reconnect: ${after.map((h) => `${h.action} -> ${h.result}`).join("; ")}`);
      return out;
    },
  },
  "agents-crash": {
    holdMs: 300, allowGameS: 2.4, sameMemory: true, historyMayLag: true, mayMiss: ["a01", "a02", "a03"],
    inject: async (w) => {
      // a crash: no freeze of the open window, no save at the stop, no "stopped" turn state
      const P = w.pop as unknown as { turns: { freeze: () => null }; writeTurnState: (p: string) => void };
      P.turns.freeze = () => null;
      const write = P.writeTurnState.bind(w.pop);
      P.writeTurnState = (p: string) => void (p !== "stopped" && write(p));
      for (const a of agents(w)) (a as unknown as { saveState: () => void }).saveState = () => {};
      await stopPop(w);
      return async () => startPop(w, true);
    },
  },
  "server-restart": {
    holdMs: 500, allowGameS: 0.5,
    inject: async (w) => {
      // a graceful restart (SIGTSTP saves at exit): every player comes back exactly as it was
      const save = w.srv.save();
      await w.srv.crash();
      return async () => w.srv.restart(save);
    },
  },
  "server-kill9": {
    holdMs: 500, allowGameS: 0.5,
    inject: async (w) => {
      // kill -9: players come back from the last periodic save, taken a few turns earlier (they had walked since)
      const save = (w as World & { periodicSave?: FakeSave }).periodicSave!;
      await w.srv.crash();
      return async () => w.srv.restart(save);
    },
    expectFlags: (w) => Object.fromEntries([...w.lives.book.lives.values()].filter((l) => l.diedAt == null).map((l) => [l.lifeId, "restored-changed"])),
  },
  "server-kill9-full": {
    holdMs: 800, allowGameS: 0.5,
    inject: async (w) => {
      // deploy/start.sh after the game server dies: the agents service is stopped too and the machine restarts; the
      // players come back from the last periodic save (they had walked since), the agents from their saved state
      const save = (w as World & { periodicSave?: FakeSave }).periodicSave!;
      await w.srv.crash();
      await sleep(300);
      await stopPop(w);
      return async () => {
        await w.srv.restart(save);
        startPop(w, true);
      };
    },
    expectFlags: (w) => Object.fromEntries([...w.lives.book.lives.values()].filter((l) => l.diedAt == null).map((l) => [l.lifeId, "restored-changed"])),
  },
  "kill9-after-death": {
    // a03 dies, then the game server is killed (kill -9) and comes back from a save taken before the death: its body is
    // back in the world. The dead life is not resumed; the body is ended (DIE) and recorded, the others reconnect
    holdMs: 500, allowGameS: 0.5, changes: ["a03"],
    prepare: (w) => killBeforeRollback(w),
    inject: (w) => rollbackDeath(w, false),
    expectFlags: (w) => Object.fromEntries([...w.lives.book.lives.values()].filter((l) => l.diedAt == null && l.agentId !== "a03").map((l) => [l.lifeId, "restored-changed"])),
    check: (w, before) => rollbackChecks(w, before),
  },
  "kill9-full-after-death": {
    // the same with deploy/start.sh restarting the agents too: the resumed run finds the restored body for a03's email
    // that is no open life and ends it at once
    holdMs: 800, allowGameS: 0.5, changes: ["a03"],
    prepare: (w) => killBeforeRollback(w),
    inject: (w) => rollbackDeath(w, true),
    expectFlags: (w) => Object.fromEntries([...w.lives.book.lives.values()].filter((l) => l.diedAt == null && l.agentId !== "a03").map((l) => [l.lifeId, "restored-changed"])),
    check: (w, before) => rollbackChecks(w, before),
  },
  "clock-stall": {
    // (0.1: the few ms between the last reading and the stall)
    holdMs: 2500, allowGameS: 0.1,
    inject: (w) => {
      w.srv.stall(true);
      return async () => w.srv.stall(false);
    },
  },
  "host-suspend": {
    holdMs: 2000, allowGameS: 4.8,
    inject: (w) => {
      // the host sleeps: the game server's process stops with it (on waking its clock catches up at most to the open
      // window's target), replies stop coming, and on waking the calls in flight fail; the service sees the wall jump
      const wall = Date.now(), mono = performance.now();
      w.pop.checkClock(wall, mono);
      w.srv.jump(600_000);
      w.prov.st.latencyMs = 60_000;
      return async () => {
        w.pop.checkClock(wall + 600_000 + 2000, mono + 2000);
        w.prov.st.latencyMs = 20;
        w.prov.dropInflight();
      };
    },
  },
  "monitor-death": {
    holdMs: 1500, allowGameS: Infinity, runsOn: true,
    inject: (w) => {
      // no monitor and no backup process: the backup's status file is old and says it failed; nothing may pause
      mkdirSync(path.join(w.dir, "backup"), { recursive: true });
      writeFileSync(path.join(w.dir, "backup", "status.json"), JSON.stringify({ ok: false, lastRunAt: Date.now() - 86_400_000, lastError: "process gone" }));
      return async () => {
        const st = w.pop.state().run;
        if (st.status !== "running") throw new Error(`run ${st.status} (${st.pauseReason})`);
      };
    },
  },
};

/** a periodic save, then the others move on and a03's character dies (before the kill -9 that rolls it back) */
async function killBeforeRollback(w: World) {
  const W = w as World & { deadPid?: number; rollbackSave?: FakeSave };
  W.rollbackSave = w.srv.save();
  await windows(w, 3);
  const pid = pidOf(w, "a03")!;
  W.deadPid = pid;
  w.srv.kill(pid);
  await until(() => [...w.lives.book.lives.values()].some((l) => l.playerId === pid && l.diedAt != null), 10_000, "a03's death recorded");
  await windows(w, 2);
}

/** kill -9 the game server and bring it back from the save taken before a03's death (killBeforeRollback) */
async function rollbackDeath(w: World, full: boolean): Promise<() => Promise<void>> {
  const save = (w as World & { rollbackSave?: FakeSave }).rollbackSave!;
  await w.srv.crash();
  if (full) {
    await sleep(300);
    await stopPop(w);
  }
  return async () => {
    writeFileSync(path.join(w.dir, "playerSaves.txt"), playerSavesText(save));
    await w.srv.restart(save);
    if (full) startPop(w, true);
  };
}

/** after rollbackDeath: the restored body was ended, the dead life stayed dead, nothing merged into it */
async function rollbackChecks(w: World, _before: ReturnType<typeof snap>): Promise<string[]> {
  const out: string[] = [];
  const pid = (w as World & { deadPid?: number }).deadPid!;
  try {
    await until(() => outages(w).some((o) => o.event === "rollback-body" && o.playerId === pid), 15_000, "the restored body ended");
  } catch (e) {
    out.push((e as Error).message);
  }
  const row = outages(w).find((o) => o.event === "rollback-body" && o.playerId === pid);
  if (row && row.ended !== true) out.push("the restored body was not ended");
  if (w.srv.players.get(pid)?.alive) out.push(`the restored body ${pid} is still alive in the game`);
  const recs = [...w.lives.book.lives.values()].filter((l) => l.playerId === pid);
  if (recs.length !== 1) out.push(`${recs.length} life records for player ${pid}`);
  if (recs.some((l) => l.diedAt == null)) out.push("the dead life was resumed");
  return out;
}

export const CASE_NAMES = Object.keys(CASES);

async function runCase(w: World, name: string): Promise<CaseResult> {
  const f = CASES[name];
  const problems: string[] = [];
  const notes: string[] = [];
  await until(() => readyAll(w), 20_000, "every agent in the world");
  await windows(w, 3);
  if (name === "server-kill9" || name === "server-kill9-full") {
    (w as World & { periodicSave?: FakeSave }).periodicSave = w.srv.save();
    await windows(w, 3);
  }
  if (f.prepare) await f.prepare(w);
  const before = snap(w);
  const flagsBefore = Object.keys(flagged(w));
  w.srv.read();
  const g0 = w.srv.gameTime;
  const end = await f.inject(w);
  // the world stands still: sample the game clock while the fault lasts
  const t0 = Date.now();
  let gMax = g0;
  let gAtSettle = g0;
  /** wall ms after the injection when the game clock first moved again past the settle allowance */
  let movedAt: number | null = null;
  const windows0 = w.srv.targets.length;
  // the game time the case allows after the fault takes allowGameS / SPEED wall s to pass (at real speed a whole window
  // is 2.4 s): the clock must stand still from then on
  // (a fault that ends at once, a dropped connection: sampled 300 ms, before the reconnect lets the world run again)
  const sampleMs = f.holdMs > 0 ? Math.max(f.holdMs, 250 + (Number.isFinite(f.allowGameS) ? (f.allowGameS / SPEED) * 1000 : 0) + 50, 300) : 300;
  const settleMs = Math.min(sampleMs - 50, 250 + (Number.isFinite(f.allowGameS) ? (f.allowGameS / SPEED) * 1000 : 0));
  while (Date.now() - t0 < sampleMs) {
    await sleep(20);
    gMax = Math.max(gMax, w.srv.gameTime);
    if (Date.now() - t0 < settleMs) gAtSettle = w.srv.gameTime;
    else if (movedAt == null && w.srv.gameTime > gAtSettle + 1e-6) movedAt = Date.now() - t0;
  }
  const windowsDuring = Math.max(0, w.srv.targets.length - windows0 - (w.srv.targets.length > windows0 ? 1 : 0));
  const gameSAfterFault = Math.round((gMax - g0) * 1000) / 1000;
  if (f.slowTurns) {
    const held = rowsSince(w, t0, "missed-turn").length;
    if (held) problems.push(`${held} missed turns while the model was slow`);
    const n = w.srv.targets.length - windows0;
    if (n < 1) problems.push("no act window ran while the model was slow (the case's guarantee is that turns go on)");
    notes.push(`${n} act windows while slow, each with every agent's decision`);
  } else if (f.boundedFor) {
    // frozen until the bound for those agents, then the world goes on without them
    const b = f.boundedFor;
    if (movedAt == null) problems.push(`the world never went on without ${b.agents.join(", ")} (held ${f.holdMs} ms, bound ${b.ms} ms)`);
    else {
      if (movedAt < b.ms - 300) problems.push(`the world went on after ${movedAt} ms, before the ${b.ms} ms bound`);
      if (movedAt > (b.within ?? b.ms + 3000)) problems.push(`the world went on only after ${movedAt} ms (bound ${b.ms} ms${b.within ? `, allowed ${b.within} ms` : ""})`);
      notes.push(`world held ${movedAt} ms (bound ${b.ms} ms), game s before it stood still: ${Math.round((gAtSettle - g0) * 1000) / 1000}`);
    }
    // (the window in progress and at most one more whose decisions were all in before the failure)
    if (gAtSettle - g0 > 4.8 + 1e-6) problems.push(`game time ran on ${(gAtSettle - g0).toFixed(2)} s after the fault before it froze`);
    for (const id of b.agents) {
      const without = rowsSince(w, t0, "without").filter((o) => o.agentId === id);
      if (without.length !== 1 || without[0].why !== b.why) problems.push(`expected one "without" record for ${id} (${b.why}), got ${JSON.stringify(without)}`);
    }
    const missedRows = rowsSince(w, t0, "missed-turn");
    if (!missedRows.length) problems.push("no missed turn recorded while the world went on without it");
    const others = missedRows.filter((o) => !b.agents.includes(String(o.agentId)));
    if (others.length) problems.push(`missed turns for other agents: ${others.map((o) => o.agentId).join(", ")}`);
    const paused = rowsSince(w, t0, "paused");
    if (paused.length && !b.pausesFirst) problems.push(`a bounded hold paused the run: ${JSON.stringify(paused)}`);
  } else if (f.unbounded) {
    // held for the whole fault, past every per-life bound: never released, no missed turn, a recorded pause
    if (gameSAfterFault > f.allowGameS + 1e-6) problems.push(`game time ran on ${gameSAfterFault} s after the fault (allowed ${f.allowGameS})`);
    if (gMax - gAtSettle > 1e-6) problems.push(`the clock moved ${(gMax - gAtSettle).toFixed(2)} s after the first ${Math.round(settleMs)} ms of the fault (held ${f.holdMs} ms, past the ${STUCK_HOLD_MS} ms per-life bound)`);
    const without = rowsSince(w, t0, "without");
    if (without.length) problems.push(`the world went on without ${without.map((o) => `${o.agentId} (${o.why})`).join(", ")} during a hold with no bound`);
    const kinds = rowsSince(w, t0, "paused").map((o) => (o.kind === "held" ? `held:${o.cause}` : String(o.kind)));
    if (!kinds.some((k) => f.unbounded!.pause.includes(k))) problems.push(`no recorded pause of kind ${f.unbounded.pause.join(" or ")} (got ${JSON.stringify(kinds)})`);
  } else if (!f.runsOn) {
    if (gameSAfterFault > f.allowGameS + 1e-6) problems.push(`game time ran on ${gameSAfterFault} s after the fault (allowed ${f.allowGameS})`);
    if (gMax - gAtSettle > 1e-6 && f.holdMs > 0) problems.push(`the clock still moved ${(gMax - gAtSettle).toFixed(2)} s after the first ${Math.round(settleMs)} ms of the fault`);
  } else if (w.srv.targets.length - windows0 < 1) problems.push("no act window ran through it (the case's guarantee is that the world runs on)");
  try {
    await end();
  } catch (e) {
    problems.push((e as Error).message);
  }
  // resumed: act windows again, everyone back in the world (a rollback case: everyone but the changed ones)
  const back = () => agents(w).length === w.n && agents(w).every((a) => f.changes?.includes(a.id) || a.turnStatus().ready);
  const windowsBeforeResume = w.srv.targets.length;
  try {
    await until(back, 30_000, "every agent back in the world");
    await windows(w, 3, 30_000);
  } catch (e) {
    problems.push(`did not resume: ${(e as Error).message}`);
  }
  if (w.srv.targets.length - windowsBeforeResume < 3) problems.push(`only ${w.srv.targets.length - windowsBeforeResume} act windows after the fault ended`);
  if (f.check) {
    try {
      problems.push(...(await f.check(w, before, t0)));
    } catch (e) {
      problems.push(`check failed: ${(e as Error).message}`);
    }
  }
  const after = snap(w);
  for (const [id, b] of before.by) {
    if (f.changes?.includes(id)) continue;
    const a = after.by.get(id);
    if (!a || a.pid !== b.pid) problems.push(`${id}: player ${b.pid} became ${a?.pid}`);
    if (a && a.historyN < b.historyN && !f.historyMayLag) problems.push(`${id}: history went back (${b.historyN} -> ${a.historyN})`);
    // (a long case may have shifted the oldest entries out: only a history that should still reach back is checked)
    if (a && b.firstN != null && (a.firstN == null || (a.firstN > b.historyN && a.historyN - b.historyN < 30))) problems.push(`${id}: memory lost (history starts at ${a.firstN})`);
    if (a && f.sameMemory && a.goal !== b.goal) problems.push(`${id}: goal not restored`);
  }
  if (after.created !== before.created) problems.push(`${after.created - before.created} new lives`);
  if (after.deaths !== before.deaths && !f.changes) problems.push(`${after.deaths - before.deaths} deaths`);
  const missedRows = [...rowsSince(w, t0, "missed-turn"), ...rowsSince(w, t0, "reconnected").filter((o) => o.missedTurn)];
  if (missedRows.length) notes.push(`${missedRows.length} missed turn(s)`);
  const unexpected = missedRows.filter((o) => !f.mayMiss?.includes(String(o.agentId)));
  if (unexpected.length) problems.push(`${unexpected.length} missed turns (${[...new Set(unexpected.map((o) => o.agentId))].join(", ")})`);
  const fl = flagged(w);
  const fresh = Object.fromEntries(Object.entries(fl).filter(([id]) => !flagsBefore.includes(id)));
  const want = f.expectFlags?.(w, before) ?? {};
  // (a life an earlier case already flagged for the same reason counts)
  for (const [id, why] of Object.entries(want)) if (!fl[id]?.includes(why)) problems.push(`${id} should be flagged ${why}, has ${JSON.stringify(fl[id] ?? [])}`);
  for (const id of Object.keys(fresh)) if (!(id in want)) problems.push(`${id} flagged ${JSON.stringify(fresh[id])}`);
  const rows = outages(w).filter((o) => Number(o.t) >= t0);
  const kinds = [...new Set(rows.map((o) => String(o.event)))];
  if (kinds.length) notes.push(`outages.jsonl: ${kinds.join(", ")}`);
  return { name, ok: problems.length === 0, gameSAfterFault, windowsDuringFault: windowsDuring, flagged: fresh, problems, notes };
}

/** run each case on a fresh world (a running world of N_AGENTS agents), in order */
export async function runFaultCases(names: string[] = CASE_NAMES, onResult?: (r: CaseResult) => void, opts: { speed?: number } = {}): Promise<CaseResult[]> {
  if (opts.speed) SPEED = opts.speed;
  const out: CaseResult[] = [];
  for (const name of names) {
    if (!CASES[name]) throw new Error(`unknown case ${name} (known: ${CASE_NAMES.join(", ")})`);
    const w = await makeWorld(CASES[name].agents ?? N_AGENTS);
    let r: CaseResult;
    try {
      r = await runCase(w, name);
    } catch (e) {
      r = { name, ok: false, gameSAfterFault: NaN, windowsDuringFault: NaN, flagged: {}, problems: [String((e as Error).message ?? e)], notes: [] };
    } finally {
      w.pop.halt("fault injection over");
      await w.pop.stop();
      w.lives.close();
      await w.srv.crash();
      w.prov.close();
      for (const c of w.closers ?? []) c();
      await sleep(300);
      rmSync(w.dir, { recursive: true, force: true });
    }
    out.push(r);
    onResult?.(r);
  }
  return out;
}

const line = (r: CaseResult) =>
  `${r.ok ? "ok  " : "FAIL"} ${r.name.padEnd(30)} game s after the fault: ${String(r.gameSAfterFault).padEnd(6)} windows during: ${r.windowsDuringFault}  flagged: ${Object.keys(r.flagged).length ? JSON.stringify(r.flagged) : "none"}${r.problems.length ? `\n     ${r.problems.join("\n     ")}` : ""}${r.notes.length ? `\n     ${r.notes.join("; ")}` : ""}`;

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let repeat = 1;
  let speed = 24;
  const names: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--repeat") repeat = Math.max(1, Number(args[++i]));
    else if (args[i] === "--speed") speed = Number(args[++i]);
    else names.push(args[i]);
  }
  const list = names.length ? names : CASE_NAMES;
  const tally = new Map<string, { ok: number; fail: number; gameS: number[]; problems: string[] }>();
  for (let k = 0; k < repeat; k++) {
    const res = await runFaultCases(list, (r) => console.log(`${repeat > 1 ? `[${k + 1}/${repeat}] ` : ""}${line(r)}`), { speed });
    for (const r of res) {
      const t = tally.get(r.name) ?? { ok: 0, fail: 0, gameS: [], problems: [] };
      if (r.ok) t.ok++;
      else {
        t.fail++;
        t.problems.push(...r.problems);
      }
      if (Number.isFinite(r.gameSAfterFault)) t.gameS.push(r.gameSAfterFault);
      tally.set(r.name, t);
    }
  }
  let bad = 0;
  console.log(`\nspeed ${speed} game s per wall s, ${repeat} run(s) per case:`);
  for (const [name, t] of tally) {
    bad += t.fail;
    console.log(`${name.padEnd(30)} ${t.ok}/${t.ok + t.fail} ok   game s after the fault: max ${t.gameS.length ? Math.max(...t.gameS) : "-"}${t.fail ? `   problems: ${[...new Set(t.problems)].join(" | ")}` : ""}`);
  }
  process.exit(bad ? 1 : 0);
}
