// Fault injection: a small local world (real Population and Agents, the fake TCP game server game/fakeServer.ts with a
// turn clock, a local fake model provider) and each failure in turn. For every case it checks that the world froze
// (no act window and no game time without the agents' turns), that it resumed, that every life is intact (same player
// ids, alive, no new lives, memory kept) and that the validity flags follow the rule (docs/data-format.md "Validity").
// No game build, no paid calls, nothing leaves the machine.
//
//   npx tsx src/tools/fault-inject.ts [case ...]        (default: every case; prints one line per case)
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
import { LlmHealth } from "../agent/llm.ts";
import { GameData } from "../game/gameData.ts";
import { FakeOholServer, type FakeSave } from "../game/fakeServer.ts";
import { legacyGenome } from "../test-helpers.ts";
import type { Agent } from "../agent/agent.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** the fake provider: replies with a one-tile walk; can fail (HTTP status), be slow, or hang */
function fakeProvider() {
  const st = { status: 200, latencyMs: 20, calls: 0 };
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
        const reply = { thought: `step ${n}`, goal: "walk east", action: { type: "go", x: x + 1, y } };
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

async function makeWorld(): Promise<World> {
  const dir = mkdtempSync(path.join(tmpdir(), "fault-inject-"));
  const srv = new FakeOholServer({ speed: 24, foodS: 40, food: 20 });
  const port = await srv.start();
  const prov = fakeProvider();
  const base = await prov.ready;
  const cfg: Config = {
    ...config, logDir: dir, runId: RUN, oholHost: "127.0.0.1", oholPort: port, llmBaseUrl: base, llmApiKey: "x", llmModel: "fake",
    overheadBaseUrl: base, overheadApiKey: "x", llmStream: false, llmReasoningCap: false, llmPromptCache: false, llmMaxTokens: 400,
    agentCount: N_AGENTS, initialEves: N_AGENTS, joinStaggerMs: 50, joinJitter: 0, respawnDelayMinMs: 60_000, respawnDelayMaxMs: 60_000,
    turnClock: true, turnGameS: 2.4, timeScale: 1, turnDecideTimeoutMs: 400, babyIdleTurns: 10, llmCallDeadlineMs: 3000, llmAttemptTimeoutMs: 3000,
    llmTimeoutRetries: 0, llmOutagePauseMs: 1500, continuous: true, narratorIntervalMs: 0, memorySummary: false, memoryYears: false,
    thinkTurn: false, thinkNudge: false, studyArm: null, founderGraceYears: 0, maxCostUsd: 0, dailyCostUsd: 0, actionListMax: 2,
    lifeStages: false, craftMacro: false, maxRuntimeMin: 1e9, maxLives: 1e9, maxGeneration: 1e9,
  } as Config;
  const gd = new GameData();
  const health = new LlmHealth();
  const w = { dir, cfg, srv, prov, gd, health } as World;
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
    turnOptions: { holdMs: 50, pollMs: 10, idleMs: 30, actTimeoutMs: 1500 },
  });
  if (DEBUG) w.log.on("event", (e) => { if (e.kind !== "thought" && e.kind !== "action") console.log("EV", e.kind, e.agentId, e.text.slice(0, 120)); });
  void w.pop.start();
}

/** the old process goes away: its population stops (as at SIGTERM; in a real process the timers die with it) */
function stopPop(w: World) {
  w.pop.stop();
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
const readyAll = (w: World) => agents(w).length === N_AGENTS && agents(w).every((a) => a.turnStatus().ready);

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
}

/** wrap one agent's model: its calls fail while `on()` */
function failCalls(a: Agent, on: () => boolean) {
  const A = a as unknown as { llm: { chat: (...x: unknown[]) => Promise<unknown> } };
  const real = A.llm;
  A.llm = new Proxy(real, {
    get(t, k, r) {
      if (k === "chat") return (...args: unknown[]) => (on() ? Promise.reject(new Error("injected failure for this agent")) : (t.chat as (...x: unknown[]) => Promise<unknown>)(...args));
      return Reflect.get(t, k, r);
    },
  });
}

const CASES: Record<string, Fault> = {
  "model-errors-all": {
    holdMs: 9000, allowGameS: 4.8,
    inject: (w) => {
      w.prov.st.status = 500;
      return async () => void (w.prov.st.status = 200);
    },
  },
  "model-errors-some": {
    holdMs: 1500, allowGameS: 4.8,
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
    inject: (w) => {
      stopPop(w);
      return async () => startPop(w, true);
    },
  },
  "agents-crash": {
    holdMs: 300, allowGameS: 2.4, sameMemory: true, historyMayLag: true,
    inject: (w) => {
      // a crash: no freeze of the open window, no save at the stop, no "stopped" turn state
      const P = w.pop as unknown as { turns: { freeze: () => null }; writeTurnState: (p: string) => void };
      P.turns.freeze = () => null;
      const write = P.writeTurnState.bind(w.pop);
      P.writeTurnState = (p: string) => void (p !== "stopped" && write(p));
      for (const a of agents(w)) (a as unknown as { saveState: () => void }).saveState = () => {};
      stopPop(w);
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
      stopPop(w);
      return async () => {
        await w.srv.restart(save);
        startPop(w, true);
      };
    },
    expectFlags: (w) => Object.fromEntries([...w.lives.book.lives.values()].filter((l) => l.diedAt == null).map((l) => [l.lifeId, "restored-changed"])),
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
  const before = snap(w);
  const flagsBefore = Object.keys(flagged(w));
  w.srv.read();
  const g0 = w.srv.gameTime;
  const end = await f.inject(w);
  // the world stands still: sample the game clock while the fault lasts
  const t0 = Date.now();
  let gMax = g0;
  let gAtSettle = g0;
  const windows0 = w.srv.targets.length;
  while (Date.now() - t0 < Math.max(f.holdMs, 300)) {
    await sleep(20);
    gMax = Math.max(gMax, w.srv.gameTime);
    if (Date.now() - t0 < 250) gAtSettle = w.srv.gameTime;
  }
  const windowsDuring = Math.max(0, w.srv.targets.length - windows0 - (w.srv.targets.length > windows0 ? 1 : 0));
  const gameSAfterFault = Math.round((gMax - g0) * 1000) / 1000;
  if (f.slowTurns) {
    const held = rowsSince(w, t0, "missed-turn").length;
    if (held) problems.push(`${held} missed turns while the model was slow`);
    notes.push(`${w.srv.targets.length - windows0} act windows while slow, each with every agent's decision`);
  } else if (!f.runsOn) {
    if (gameSAfterFault > f.allowGameS + 1e-6) problems.push(`game time ran on ${gameSAfterFault} s after the fault (allowed ${f.allowGameS})`);
    if (gMax - gAtSettle > 1e-6 && f.holdMs > 0) problems.push(`the clock still moved ${(gMax - gAtSettle).toFixed(2)} s after the first 250 ms of the fault`);
  }
  try {
    await end();
  } catch (e) {
    problems.push((e as Error).message);
  }
  // resumed: act windows again, everyone back in the world
  try {
    await until(() => readyAll(w), 30_000, "every agent back in the world");
    await windows(w, 3, 30_000);
  } catch (e) {
    problems.push(`did not resume: ${(e as Error).message}`);
  }
  const after = snap(w);
  for (const [id, b] of before.by) {
    const a = after.by.get(id);
    if (!a || a.pid !== b.pid) problems.push(`${id}: player ${b.pid} became ${a?.pid}`);
    if (a && a.historyN < b.historyN && !f.historyMayLag) problems.push(`${id}: history went back (${b.historyN} -> ${a.historyN})`);
    if (a && b.firstN != null && (a.firstN == null || a.firstN > b.historyN)) problems.push(`${id}: memory lost (history starts at ${a.firstN})`);
    if (a && f.sameMemory && a.goal !== b.goal) problems.push(`${id}: goal not restored`);
  }
  if (after.created !== before.created) problems.push(`${after.created - before.created} new lives`);
  if (after.deaths !== before.deaths) problems.push(`${after.deaths - before.deaths} deaths`);
  const missed = rowsSince(w, t0, "missed-turn").length + rowsSince(w, t0, "reconnected").filter((o) => o.missedTurn).length;
  if (missed) notes.push(`${missed} missed turn(s)`);
  if (missed && name !== "agents-crash") problems.push(`${missed} missed turns`);
  const tooSlow = w.log.recent.filter((e) => e.data?.tooSlow === true).length;
  if (tooSlow) problems.push(`${tooSlow} agents told they were too slow`);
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

/** run the cases in order on one world (each starts from a running world) */
export async function runFaultCases(names: string[] = CASE_NAMES, onResult?: (r: CaseResult) => void): Promise<CaseResult[]> {
  const w = await makeWorld();
  const out: CaseResult[] = [];
  try {
    for (const name of names) {
      if (!CASES[name]) throw new Error(`unknown case ${name} (known: ${CASE_NAMES.join(", ")})`);
      let r: CaseResult;
      try {
        r = await runCase(w, name);
      } catch (e) {
        r = { name, ok: false, gameSAfterFault: NaN, windowsDuringFault: NaN, flagged: {}, problems: [String((e as Error).message ?? e)], notes: [] };
      }
      out.push(r);
      onResult?.(r);
    }
  } finally {
    w.pop.halt("fault injection over");
    w.lives.close();
    await w.srv.crash();
    w.prov.close();
    await sleep(500);
    rmSync(w.dir, { recursive: true, force: true });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const names = process.argv.slice(2);
  const res = await runFaultCases(names.length ? names : CASE_NAMES, (r) =>
    console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name.padEnd(18)} game s after the fault: ${String(r.gameSAfterFault).padEnd(6)} windows during: ${r.windowsDuringFault}  flagged: ${Object.keys(r.flagged).length ? JSON.stringify(r.flagged) : "none"}${r.problems.length ? `\n     ${r.problems.join("\n     ")}` : ""}${r.notes.length ? `\n     ${r.notes.join("; ")}` : ""}`),
  );
  process.exit(res.every((r) => r.ok) ? 0 : 1);
}
