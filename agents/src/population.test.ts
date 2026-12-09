// Run status and limits in continuous vs normal mode (no game, no LLM calls).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { config, type Config } from "./config.ts";
import { EventLog } from "./events.ts";
import { MAP_MAX_CELLS, Population, readBirthReady, type BirthReady } from "./population.ts";
import type { GameData } from "./game/gameData.ts";
import { LlmHealth, LlmHttpError } from "./agent/llm.ts";

const gd = {} as GameData;

function withPop(over: Partial<Config>, gate: { paused: string | null }, fn: (p: Population, log: EventLog) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0, ...over };
    const log = new EventLog(dir, "t");
    const pop = new Population(cfg, gd, log, {
      spend: { onCost: () => {}, pausedReason: () => gate.paused, last24hUsd: () => 12.5, resumesAt: () => (gate.paused ? 123 : null) },
    });
    fn(pop, log);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const birth = (log: EventLog, generation: number) =>
  log.emitEvent("birth", { agentId: "a01", playerId: generation, text: "born", data: { playerId: generation, generation } });

test("normal mode: generation limit halts the run", () => {
  withPop({ continuous: false, maxGeneration: 3 }, { paused: null }, (pop, log) => {
    birth(log, 4);
    assert.equal(pop.halted, true);
    assert.equal(pop.state().run.status, "halted");
  });
});

test("continuous mode: no generation/lives halts", () => {
  withPop({ continuous: true, maxGeneration: 3, maxLives: 2 }, { paused: null }, (pop, log) => {
    for (let g = 1; g <= 10; g++) birth(log, g);
    assert.equal(pop.halted, false);
    assert.equal(pop.state().run.continuous, true);
  });
});

test("RunInfo.timeScale reports TIME_SCALE (game year = 60 s x k)", () => {
  withPop({ timeScale: 3 }, { paused: null }, (pop) => assert.equal(pop.state().run.timeScale, 3));
});

test("daily cap shows status paused with reason and resume time, then running again", () => {
  const gate = { paused: "daily spend cap reached" as string | null };
  withPop({ continuous: true, dailyCostUsd: 10 }, gate, (pop) => {
    assert.equal(pop.state().run.status, "idle");
    pop.started = true;
    let run = pop.state().run;
    assert.equal(run.status, "paused");
    assert.equal(run.pauseReason, "daily spend cap reached");
    assert.equal(run.resumesAt, 123);
    assert.deepEqual(run.dailySpend, { last24hUsd: 12.5, capUsd: 10 });
    assert.equal(pop.llm.overBudget, true);
    assert.equal(pop.halted, false);
    gate.paused = null;
    run = pop.state().run;
    assert.equal(run.status, "running");
    assert.equal(run.pauseReason, null);
    assert.equal(pop.state().traitSource, "mock");
  });
});

test("LLM provider failures: llmStatus in /api/state, one announcement each way, health shared across runs", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0 };
    const health = new LlmHealth();
    const log = new EventLog(dir, "t");
    const pop = new Population(cfg, gd, log, { llmHealth: health });
    assert.deepEqual(pop.state().run.llmStatus, { ok: true, lastError: null, since: null, consecutiveFailures: 0, retryAt: null, outageSince: null });
    const sys = () => log.recent.filter((e) => e.kind === "system").map((e) => e.text);
    health.failure(new LlmHttpError(402, "Insufficient credits"));
    health.failure(new LlmHttpError(402, "Insufficient credits"));
    const check = () => (pop as unknown as { checkLimits(): void }).checkLimits();
    check();
    check();
    const st = pop.state().run.llmStatus!;
    assert.equal(st.ok, false);
    assert.equal(st.consecutiveFailures, 2);
    assert.equal(st.lastError, "HTTP 402: Insufficient credits");
    assert.equal(pop.llm.overBudget, true, "agents/narrator/director/story stop calling");
    assert.deepEqual(sys(), ["LLM provider failing (HTTP 402: Insufficient credits); agents are idle until it recovers"]);
    // a new run (new Population) keeps the backoff
    const pop2 = new Population(cfg, gd, new EventLog(dir, "t2"), { llmHealth: health });
    assert.equal(pop2.llm.overBudget, true);
    health.success();
    check();
    assert.equal(sys().at(-1), "LLM provider recovered");
    assert.equal(pop.state().run.llmStatus!.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/api/map stays bounded: capped cell store, last-known centre while nobody is alive, short cache", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0 };
    const pop = new Population(cfg, { name: () => "Stone" } as unknown as GameData, new EventLog(dir, "t"));
    const cells = new Map<string, { biome: number; floor: number; obj: { id: number; contained: [] }; t: number }>();
    // a long run's worth of exploration: a 500x500 area
    for (let x = 0; x < 500; x++) for (let y = 0; y < 500; y++) cells.set(`${x},${y}`, { biome: 1, floor: 0, obj: { id: 0, contained: [] }, t: x * 500 + y });
    const agent = { status: "alive", world: { self: { x: 490, y: 490 }, cells } };
    pop.agents.push(agent as never);
    const m1 = pop.map(60, 1_000);
    assert.ok(m1.cells.length <= 121 * 121);
    assert.ok((pop as unknown as { merged: Map<string, unknown> }).merged.size <= MAP_MAX_CELLS, "merged map capped");
    assert.equal(pop.map(60, 1_500), m1, "cached for a moment");
    agent.status = "dead";
    const m2 = pop.map(60, 5_000);
    assert.ok(m2.cells.length > 0 && m2.cells.length <= 121 * 121, "nobody alive: still only around the last centre, not the whole world");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: CONTINUOUS=1 turns spend caps off by default; explicit values still apply", () => {
  const agentsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const read = (env: Record<string, string>) => {
    const out = execFileSync(
      process.execPath,
      ["--import", "tsx", "-e", "import('./src/config.ts').then(m => console.log(JSON.stringify({ c: m.config.continuous, max: m.config.maxCostUsd, daily: m.config.dailyCostUsd, dims: m.config.traitDims })))"],
      { cwd: agentsDir, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, encoding: "utf8" },
    );
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  // .env files could override unset vars; pass explicit empties where it matters
  assert.deepEqual(read({ CONTINUOUS: "1", MAX_COST_USD: "", DAILY_COST_USD: "" }), {
    c: true, max: 0, daily: 0, dims: ["O", "C", "E", "A", "N"],
  });
  // the older mock mechanism's names come back with TRAIT_MODEL=legacy
  assert.deepEqual(read({ TRAIT_MODEL: "legacy" }).dims, ["openness", "conscientiousness", "extraversion", "agreeableness", "neuroticism"]);
  assert.equal(read({ CONTINUOUS: "0", MAX_COST_USD: "" }).max, 10);
  const explicit = read({ CONTINUOUS: "1", MAX_COST_USD: "25", DAILY_COST_USD: "40", TRAIT_DIMS: "x,y" });
  assert.deepEqual([explicit.max, explicit.daily, explicit.dims], [25, 40, ["x", "y"]]);
});

test("speechScrambled: the hearer's words differ from the speaker's echo (languages on from 1 player, server minActivePlayersForLanguages)", () => {
  withPop({}, { paused: null }, (pop) => {
    const agent = (playerId: number) => ({ id: `a${playerId}`, status: "alive", world: { selfId: playerId }, emit: () => {} }) as never;
    const P = pop as unknown as { agents: unknown[] };
    for (let i = 1; i <= 2; i++) P.agents.push(agent(i));
    pop.spoke(agent(1), "HELLO SISTER", 0, 0);
    assert.equal(pop.speechScrambled(1, "HELLO SISTER"), false, "same words as said");
    assert.equal(pop.speechScrambled(1, "HOBA KESTEL"), true);
    assert.equal(pop.speechScrambled(2, "HOBA"), null, "never heard #2 speak");
  });
});

test("speech comparisons survive a frozen decision and expire after 120 game seconds", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  withPop({}, { paused: null }, (pop) => {
    const agent = { id: "a01", status: "alive", world: { selfId: 1 }, emit: () => {} } as never;
    pop.agents.push(agent);
    let game = 500;
    Object.assign(pop, { turns: { gameTimeNow: () => game } });
    pop.spoke(agent, "HELLO SISTER", 0, 0);
    t.mock.timers.tick(2 * 60 * 60 * 1000);
    assert.equal(pop.speechScrambled(1, "HOBA KESTEL"), true);
    game += 120;
    assert.equal(pop.speechScrambled(1, "HOBA KESTEL"), null);
  });
});

test("merged map keeps a known biome when a newer object-only update for that cell comes from another agent", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0 };
    const pop = new Population(cfg, { name: () => "Stone" } as unknown as GameData, new EventLog(dir, "t"));
    const cell = (biome: number, t: number) => new Map([["5,5", { biome, floor: 0, obj: { id: 0, contained: [] }, t }]]);
    // agent A saw the cell in a map chunk (biome known), agent B later only saw an object change there
    pop.agents.push({ status: "alive", world: { self: { x: 5, y: 5 }, cells: cell(-1, 200) } } as never);
    pop.agents.push({ status: "alive", world: { self: { x: 5, y: 5 }, cells: cell(3, 100) } } as never);
    const m = pop.map(60, 1_000);
    assert.equal(m.cells.find((c) => c[0] === 5 && c[1] === 5)?.[2], 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("family room respects the early birth cap; an Eve outside the burst holds joins for a while", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0, earlyMaxBabies: 3, earlyMaxGenerations: 5, eveMinGapMs: 300_000 };
    const kids: Record<string, string[]> = { "t:1": ["t:5", "t:6", "t:8"], "t:2": [] };
    const lives = {
      playerFields: (pid: number) => ({ lifeId: `t:${pid}`, lineageId: "t:1", flower: null }),
      get: (id: string) => (id in kids ? { lifeId: id, generation: 2, childLifeIds: kids[id] } : null),
    };
    const pop = new Population(cfg, { name: () => "Stone" } as unknown as GameData, new EventLog(dir, "t"), { lives: lives as never });
    const woman = (id: number) => ({ status: "alive", world: { self: { id, female: true }, currentAge: () => 22 } });
    pop.agents.push(woman(1) as never, { status: "alive", world: { self: { id: 7, female: false }, currentAge: () => 1 } } as never);
    // the only fertile woman is capped: she isn't counted, so it's "no mother at all" and a new Eve is welcome
    assert.equal(pop.familyRoom(), true);
    pop.agents.push(woman(2) as never);
    // now an uncapped mother exists, but with a baby already for each counted mother: wait for room
    assert.equal(pop.familyRoom(), false, "babies (1) not < counted mothers (1)");
    pop.agents.pop();
    pop.agents.push(woman(2) as never, woman(3) as never);
    kids["t:3"] = [];
    assert.equal(pop.familyRoom(), true, "two mothers who can still have babies, one baby");
    // an Eve appears outside the starting burst: joins wait
    (pop.logins as unknown as { phase: string }).phase = "join";
    (pop as unknown as { log: EventLog }).log.emitEvent("birth", { agentId: "a09", text: "Eve", data: { eve: true, playerId: 9 } } as never);
    assert.equal(pop.familyRoom(), false, "held after an unexpected Eve");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("minimap: explored land is never forgotten, and survives a restart of the service", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0 };
    const pop = new Population(cfg, { name: () => "Stone" } as unknown as GameData, new EventLog(dir, "t"));
    const cells = new Map<string, { biome: number; floor: number; obj: { id: number; contained: [] }; t: number }>();
    for (let x = 0; x < 20; x++) cells.set(`${x},0`, { biome: 2, floor: 0, obj: { id: 0, contained: [] }, t: 1 });
    const agent = { status: "alive", world: { self: { x: 0, y: 0 }, cells } };
    pop.agents.push(agent as never);
    const a = pop.minimap(1_000);
    assert.ok(a.cells.length >= 10);
    // the agent forgets (moved on, or the service restarted with fresh views): the minimap keeps it
    cells.clear();
    (pop as unknown as { merged: Map<string, unknown> }).merged.clear();
    const b = pop.minimap(100_000);
    assert.equal(b.cells.length, a.cells.length, "nothing erased");
    // a new process on the same run reads it back from disk
    const pop2 = new Population(cfg, { name: () => "Stone" } as unknown as GameData, new EventLog(dir, "t"));
    assert.equal(pop2.minimap(200_000).cells.length, a.cells.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("family room with the server's mtsBirthReady.txt: no ready mother but one on cooldown = wait; none coming = Eve is fine", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0, earlyMaxBabies: 0, eveMinGapMs: 0 };
    let br: BirthReady | null = null;
    const pop = new Population(cfg, { name: () => "Stone" } as unknown as GameData, new EventLog(dir, "t"), { birthReady: () => br });
    const woman = (id: number) => ({ status: "alive", world: { self: { id, female: true }, currentAge: () => 22 } });
    pop.agents.push(woman(1) as never, woman(2) as never, woman(3) as never);
    assert.equal(pop.familyRoom(), true, "no file: today's rule (3 mothers, no babies)");
    br = { ready: 0, soonest: 1795052853 };
    assert.equal(pop.familyRoom(), false, "all on cooldown: a login now would be an Eve");
    assert.equal(pop.motherComing(), true);
    br = { ready: 2, soonest: 0 };
    assert.equal(pop.familyRoom(), true, "two ready: go");
    assert.equal(pop.motherComing(), false);
    br = { ready: 0, soonest: 0 };
    assert.equal(pop.familyRoom(), true, "nobody can take a baby or will soon: an Eve is what the server makes anyway");
    assert.equal(pop.motherComing(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readBirthReady: parses '<ready> <soonest>'; missing or stale = null", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "br-"));
  try {
    assert.equal(readBirthReady(dir), null);
    const f = path.join(dir, "mtsBirthReady.txt");
    writeFileSync(f, "0 1795052853\n");
    assert.deepEqual(readBirthReady(dir), { ready: 0, soonest: 1795052853 });
    writeFileSync(f, "1 0 1795052853.627125 19\n");
    assert.deepEqual(readBirthReady(dir), { ready: 1, soonest: 0, sampledGameS: 1795052853.627125, highestPlayerId: 19 });
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(f, old, old);
    assert.equal(readBirthReady(dir), null, "not rewritten for a minute: the server isn't writing it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lockstep admission waits for the confirmed game instant and the last birth before trusting the server's ready count", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "birth-boundary-"));
  try {
    let report: BirthReady | null = { ready: 1, soonest: 0, sampledGameS: 10, highestPlayerId: 1 };
    const cfg = { ...config, logDir: dir, runId: "birth", turnClock: true, noNewEves: true };
    const pop = new Population(cfg, gd, new EventLog(dir, cfg.runId), { birthReady: () => report });
    const state = pop as unknown as {
      started: boolean; admissionReport?: BirthReady | null; lastAdmittedPlayer: { id: number; gameS: number };
      roomReportReady(g: number): Promise<boolean>;
    };
    state.started = true;
    state.lastAdmittedPlayer = { id: 2, gameS: 12.4 };
    let confirmed = false;
    const settled = state.roomReportReady(12.4).then(ok => { confirmed = ok; });
    report = { ready: 1, soonest: 0, sampledGameS: 12.4, highestPlayerId: 1 };
    await new Promise(r => setTimeout(r, 30));
    assert.equal(confirmed, false);
    report = { ready: 0, soonest: 100, sampledGameS: 12.4, highestPlayerId: 2 };
    await settled;
    assert.equal(confirmed, true);
    assert.equal(pop.familyRoom(), false, "the last available mother has gone on cooldown");
    state.admissionReport = undefined;
    report = null;
    assert.equal(await state.roomReportReady(14.8), false, "a lost report cannot create a new Eve");
    const old = new Population(cfg, gd, new EventLog(dir, cfg.runId), { birthReady: () => ({ ready: 1, soonest: 0 }) });
    assert.equal(await (old as unknown as typeof state).roomReportReady(10), true, "a two-field server still uses its compatible readiness protocol");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("positions.jsonl: one compact line of every living player, merged across views (freshest sighting wins)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0 };
    const log = new EventLog(dir, "t");
    const pop = new Population(cfg, gd, log);
    const P = (id: number, x: number, lastSeen: number, held = 0, moving = false) => ({ id, x, y: -x, age: 12.345, held: { id: held }, lastSeen, moving });
    const world = (players: ReturnType<typeof P>[]) => ({
      players: new Map(players.map((p) => [p.id, p])),
      posOf: (p: ReturnType<typeof P>) => [p.x, p.y],
      currentAge: (p: ReturnType<typeof P>) => p.age,
      isWalking: (p: ReturnType<typeof P>) => p.moving,
    });
    pop.agents.push({ status: "alive", world: world([P(7, 1, 100), P(3, 5, 100, 33)]) } as never);
    pop.agents.push({ status: "alive", world: world([P(7, 2, 200, -3, true)]) } as never);
    pop.agents.push({ status: "dead", world: world([P(9, 9, 900)]) } as never);
    pop.logPositions(12, 34.5);
    pop.agents.splice(0);
    pop.logPositions(13, 36.9); // nobody alive: no line
    const lines = readFileSync(path.join(log.dir, "positions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(typeof lines[0].t, "number");
    assert.deepEqual({ ...lines[0], t: 0 }, { t: 0, turn: 12, gameTime: 34.5, players: [[3, 5, -5, 12.3, 33, 0], [7, 2, -2, 12.3, -3, 1]] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no new Eves (NO_NEW_EVES or the live flag file): a login that would be an Eve keeps waiting", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0, earlyMaxBabies: 0, eveMinGapMs: 0, noNewEves: false };
    let br: BirthReady | null = null;
    const pop = new Population(cfg, { name: () => "Stone" } as unknown as GameData, new EventLog(dir, "t"), { birthReady: () => br });
    pop.agents.push({ status: "alive", world: { self: { id: 1, female: false }, currentAge: () => 30 } } as never);
    assert.equal(pop.familyRoom(), true, "no mother at all: an Eve is fine by default");
    mkdirSync(path.join(dir, "research"), { recursive: true });
    writeFileSync(path.join(dir, "research", "no-new-eves"), "");
    assert.equal(pop.familyRoom(), false, "flag file: wait instead");
    br = { ready: 0, soonest: 0 };
    assert.equal(pop.familyRoom(), false, "server says no mother ready or coming: still wait");
    pop.agents.push({ status: "alive", world: { self: { id: 2, female: true }, currentAge: () => 22 } } as never);
    br = { ready: 1, soonest: 0 };
    assert.equal(pop.familyRoom(), true, "a mother can take a baby: log in");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("personality: agents, players and the run carry the family's descriptor when PERSONALITIES is set; null when off", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pop-"));
  try {
    // two families of this run: "t:1" founded first (index 0), "t:2" second (index 1); "old:9" is an earlier run's
    const founder: Record<string, number> = { "t:1": 0, "t:2": 1 };
    const lineageOfPlayer: Record<number, string> = { 1: "t:1", 3: "t:1", 2: "t:2", 9: "old:9" };
    const lives = {
      playerFields: (pid: number) => ({ lifeId: `t:${pid}`, lineageId: lineageOfPlayer[pid] ?? null, flower: null }),
      agentFields: (_run: string, _a: string, pid: number | null) => ({ lifeId: `t:${pid}`, lineageId: pid != null ? (lineageOfPlayer[pid] ?? null) : null, traits: null, flower: null }),
      founderIndexOf: (_run: string, pid: number) => founder[lineageOfPlayer[pid]] ?? null,
      founderIndexOfLineage: (_run: string, id: string) => founder[id] ?? null,
      flowerLabel: () => null,
    };
    const person = (id: number) => ({ id, held: { id: 0 }, female: true, name: `P${id} Stone`, dying: false, displayId: 19, lastSeen: 1 });
    const world = {
      selfId: 1, homesick: false, players: new Map([1, 2, 3].map((id) => [id, person(id)])), names: new Map(),
      posOf: () => [0, 0], currentAge: () => 20, isWalking: () => false,
    };
    const agent = (id: string, pid: number) => ({ id, status: "alive", world: { ...world, selfId: pid }, view: () => ({ agentId: id, playerId: pid, status: "alive", generation: 1, eveId: pid }) });
    const make = (personalities: string[]) => {
      const cfg: Config = { ...config, logDir: dir, runId: "t", narratorIntervalMs: 0, personalities };
      const pop = new Population(cfg, { name: () => "Stone" } as unknown as GameData, new EventLog(dir, "t"), { lives: lives as never });
      pop.agents.push(agent("a01", 1) as never, agent("a02", 2) as never, agent("a03", 3) as never);
      return pop;
    };

    const on = make(["sociable and sentimental", "adventurous and creative"]).state();
    assert.deepEqual(on.run.personalities, ["sociable and sentimental", "adventurous and creative"]);
    const byAgent = Object.fromEntries(on.agents.map((a) => [a.agentId, a.personality]));
    assert.deepEqual(byAgent, { a01: "sociable and sentimental", a02: "adventurous and creative", a03: "sociable and sentimental" });
    const byPlayer = Object.fromEntries(on.players.map((p) => [p.id, p.personality]));
    assert.deepEqual(byPlayer, { 1: "sociable and sentimental", 2: "adventurous and creative", 3: "sociable and sentimental" });
    const popOn = make(["sociable and sentimental", "adventurous and creative"]);
    assert.equal(popOn.personalityOfLineage("t:2"), "adventurous and creative");
    assert.equal(popOn.personalityOfLineage("old:9"), null, "an earlier run's family has none");
    assert.equal(popOn.personalityOfLineage(null), null);

    const off = make([]).state();
    assert.equal(off.run.personalities, null);
    assert.ok(off.agents.every((a) => a.personality == null));
    assert.ok(off.players.every((p) => p.personality == null));
    assert.equal(make([]).personalityOfLineage("t:1"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a give's notice to the receiver: one article, also for a baby already described (PERSON_NAMES)", async () => {
  const { givenNotice } = await import("./population.ts");
  assert.equal(givenNotice("LIRA", "Stone", [3, 4]), "LIRA put a Stone down next to you at (3, 4)");
  assert.equal(givenNotice("LIRA", "Apple", [3, 4]), "LIRA put an Apple down next to you at (3, 4)");
  assert.equal(givenNotice("#8 LIRA", "baby #13 MIRA", [3, 4]), "#8 LIRA put a baby #13 MIRA down next to you at (3, 4)");
  assert.equal(givenNotice("LIRA", "the baby girl with the orange milkweed", [3, 4]), "LIRA put the baby girl with the orange milkweed down next to you at (3, 4)");
});
