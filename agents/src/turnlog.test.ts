// The turn index and its endpoints (turnlog.ts) against log files written the way the agents service writes them,
// and the laptop tool's copy (tools/logreader.ts + logreader-remote.cjs) against a folder standing in for the volume.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TurnLog, describeTraceCall, describeTurnAction, fileLives, handleTurnsApi, openingAge, pageAge, pageName, parseTraceCall, worldMessageParts, type TurnFull, type TurnLife } from "./turnlog.ts";
import { applyPiece, haveOf, resolveLogs, safeRel, type Piece } from "./tools/logreader.ts";

const RUN = "pilot-x-r1-abc";
const SHA = "a".repeat(64);

// the compact page (OBS_COMPACT=1): people by name and flower, no "#N"
const PAGE = (age: number, last: string) =>
  `== YOU ==\nYou: YUKARI YOSHITAKE (woman, ${age}), the first of the Yoshitake family.\nAge ${age}. At (-276, 461), grassland.\n\n` +
  `== PEOPLE NEAR YOU ==\n- LIRA (woman, 18, red rose in hair) at (-275, 467)\n\n== YOUR LAST ACTIONS ==\n- just now: ${last}\n\n` +
  `Holding: nothing. Wearing: nothing.\nFood: 15 of 20 (fine).\n\nChoose one action for this turn from the options above. Reply with a JSON object only.`;

interface Fix {
  logDir: string;
  dir: string;
  t: number;
  seq: number;
}

function fixture(): Fix {
  const logDir = mkdtempSync(path.join(tmpdir(), "turnlog-"));
  const dir = path.join(logDir, `${RUN}-2026-12-10T04-31-09-032Z`);
  mkdirSync(path.join(dir, "prompts"), { recursive: true });
  writeFileSync(path.join(dir, "prompts", `${SHA}.txt`), "You are a person in a wild world.");
  return { logDir, dir, t: 1_000_000, seq: 0 };
}

function decision(f: Fix, agentId: string, playerId: number, reply: string, extra: Record<string, unknown> = {}, last = "use (1, 2) -> nothing happened") {
  const page = PAGE(18, last);
  const d = {
    t: (f.t += 1000), agentId, playerId, lifeIndex: 1, round: f.t / 1000, nudge: false, repeatNudge: false, observation: page.split("\n\nChoose one")[0], reply,
    latencyMs: 2000, promptTokens: 4000, completionTokens: 50, reasoningTokens: 0, model: "m", systemSha: SHA,
    messages: [{ role: "system", sha: SHA }, { role: "user", content: page }], content: reply, request: { model: "m", max_tokens: 400 }, finishReason: "stop", ...extra,
  };
  appendFileSync(path.join(f.dir, "llm.jsonl"), JSON.stringify(d) + "\n");
  return d;
}

function event(f: Fix, kind: string, agentId: string, playerId: number, text: string, data?: Record<string, unknown>) {
  appendFileSync(path.join(f.dir, "events.jsonl"), JSON.stringify({ seq: ++f.seq, t: f.t + 5, kind, agentId, playerId, name: null, text, ...(data ? { data } : {}) }) + "\n");
}

const act = (type: string, more: Record<string, unknown> = {}) => JSON.stringify({ thought: `I will ${type}.`, action: { type, ...more } });

const LIVES: TurnLife[] = [
  { lifeId: `${RUN}:4`, runId: RUN, agentId: "a03", lifeIndex: 1, playerId: 4, name: "YUKARI YOSHITAKE", female: true, generation: 1, flower: "yellow cactus flower", flowerHex: "#f0c000", motherLifeId: null, lineageId: `${RUN}:4`, bornAt: 999_000, diedAt: null, lostAt: null, ageAtDeath: null, deathReason: null },
  { lifeId: `${RUN}:9`, runId: RUN, agentId: "a08", lifeIndex: 1, playerId: 9, name: "AYAME YOSHITAKE", female: true, generation: 2, flower: "orange wild rose", flowerHex: "#ff8000", motherLifeId: `${RUN}:4`, lineageId: `${RUN}:4`, bornAt: 1_000_500, diedAt: null, lostAt: null, ageAtDeath: null, deathReason: null },
];

test("reads the page fields the reader shows", () => {
  assert.equal(pageAge(PAGE(18, "x")), 18);
  assert.equal(pageAge("== YOU ==\n#18 HINA YOSHITAKE (girl, 11), generation 2.\nAge 11.4 of at most 60. At (1, 2)."), 11.4);
  assert.equal(pageName(PAGE(18, "x")), "YUKARI YOSHITAKE");
  assert.equal(pageName("== YOU ==\n#18 HINA YOSHITAKE (girl, 11), generation 2."), "HINA YOSHITAKE");
  assert.equal(describeTurnAction({ type: "use", x: -276, y: 462 }), "use (-276, 462)");
  assert.equal(describeTurnAction({ type: "give", person: "LIRA" }), "give LIRA");
  assert.equal(describeTurnAction({ type: "give", person: 4 }), "give #4");
  assert.equal(describeTurnAction({ type: "say", text: "HELLO" }), 'say "HELLO"');
});

test("turns, their results and their marks", async () => {
  const f = fixture();
  try {
    decision(f, "a03", 4, act("use", { x: 1, y: 2 }));
    event(f, "thought", "a03", 4, "I will use.");
    event(f, "action", "a03", 4, "use (1, 2) -> use: tile (1,2) Flint -> nothing; holding nothing -> Flint", { action: { type: "use", x: 1, y: 2 } });
    decision(f, "a03", 4, act("use", { x: 1, y: 2 }), { nudge: true });
    event(f, "action", "a03", 4, "use (1, 2) -> use at (1,2): nothing happened (the tile is empty)", { action: { type: "use", x: 1, y: 2 } });
    decision(f, "a03", 4, act("think"), { repeatNudge: true });
    event(f, "action", "a03", 4, "think -> you couldn't settle into thought again so soon", { action: { type: "think" } });
    decision(f, "a03", 4, '{"thought":"hm","action":{"type":"pick_up"}}');
    event(f, "system", "a03", 4, 'invalid action: "pick_up" is not an action you can choose, so you did nothing.', { invalidAction: true });
    decision(f, "a03", 4, "I think I will just rest", { finishReason: "length" });
    // a year note between two turns: a background line
    appendFileSync(path.join(f.dir, "llm.jsonl"), JSON.stringify({ t: (f.t += 100), kind: "yearline", agentId: "a03", playerId: 4, lifeIndex: 1, input: "Transcript", reply: "You tried things.", memory: ["Age 18: You tried things."], systemSha: SHA, messages: [{ role: "system", sha: SHA }, { role: "user", content: "Transcript" }] }) + "\n");
    decision(f, "a03", 4, act("say", { text: "HELLO LIRA" }));
    event(f, "action", "a03", 4, 'say "HELLO LIRA" -> said "HELLO LIRA"', { action: { type: "say", text: "HELLO LIRA" } });
    event(f, "say", "a03", 4, "HELLO LIRA", { heardBy: ["a08"] });
    // another agent, and an event of a body with no line yet (its birth): joined to nothing
    decision(f, "a08", 9, act("wait"));
    event(f, "birth", "a03", 77, "a03 appeared");
    // a failed call, a held turn, a thinking turn, and the death
    appendFileSync(path.join(f.dir, "llm.jsonl"), JSON.stringify({ t: (f.t += 1000), agentId: "a03", playerId: 4, lifeIndex: 1, round: 9, error: "Error: timed out" }) + "\n");
    appendFileSync(path.join(f.dir, "llm.jsonl"), JSON.stringify({ t: (f.t += 1000), agentId: "a03", playerId: 4, lifeIndex: 1, held: "adapter not ready" }) + "\n");
    appendFileSync(path.join(f.dir, "llm.jsonl"), JSON.stringify({ t: (f.t += 1000), kind: "think", agentId: "a03", playerId: 4, lifeIndex: 1, round: 12, outcome: "kept", observation: PAGE(19, "think"), reply: '{"goal":"Make rope"}', reasoning: "Let me see what LIRA needs.", set: { thought: "Rope first.", goal: "Make rope", remember: [] }, systemSha: SHA, messages: [{ role: "system", sha: SHA }, { role: "user", content: PAGE(19, "think") }] }) + "\n");
    event(f, "action", "a03", 4, 'think -> you thought for 6 turns; goal set: "Make rope"', { action: { type: "think" }, think: { outcome: "kept" } });
    event(f, "death", "a03", 4, "YUKARI YOSHITAKE died at age 19.2 (hunger)", { age: 19.2, reason: "reason_hunger" });

    const tl = new TurnLog(f.logDir, () => LIVES, { minRefreshMs: 0 });
    assert.equal(await tl.refresh(), RUN);
    const { entries } = tl.list({ agent: "a03.1" });
    assert.deepEqual(entries.map((e) => e.kind), ["decision", "decision", "decision", "decision", "decision", "decision", "error", "held", "think"]);
    assert.deepEqual(entries.map((e) => e.n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(entries.map((e) => [...e.marks].sort()), [
      [], ["failed", "nudge", "repeat"], ["refused", "repeat-nudge", "think"], ["invalid"], ["cut", "invalid"], ["said"], ["error"], ["held"], ["died", "think"],
    ]);
    assert.equal(entries[0].action, "use (1, 2)");
    assert.equal(entries[0].result, "use: tile (1,2) Flint -> nothing; holding nothing -> Flint");
    assert.equal(entries[0].age, 18);
    assert.equal(entries[5].say, "HELLO LIRA");
    assert.match(entries[8].result!, /goal set: "Make rope".*you thought for 6 turns.*died at age 19\.2/);
    // background lines only when asked for
    assert.equal(tl.list({ agent: "a03.1", background: true }).entries.filter((e) => e.kind === "note").length, 1);

    // a turn in full: the prompt and the page word for word, the events that followed, no thought event
    const full = tl.one(entries[5].seq)!;
    assert.equal(full.system?.text, "You are a person in a wild world.");
    assert.equal(full.messages.length, 1);
    assert.equal(full.messages[0].content, PAGE(18, "use (1, 2) -> nothing happened"));
    assert.equal(full.reply, act("say", { text: "HELLO LIRA" }));
    assert.deepEqual(full.events.map((e) => e.kind), ["action", "say"]);
    assert.deepEqual(full.meta.request, { model: "m", max_tokens: 400 });
    assert.equal(tl.one(entries[8].seq)!.reasoning, "Let me see what LIRA needs.");
    assert.equal(tl.one(entries[6].seq)!.error, "Error: timed out");
    assert.equal(tl.one(99999), null);

    // the people: records and turn counts, the dead one, the mother's name
    const a = tl.agents();
    assert.equal(a.run, RUN);
    const y = a.agents.find((x) => x.agent === "a03.1")!;
    assert.deepEqual([y.name, y.flower, y.family, y.generation, y.turns, y.age], ["YUKARI YOSHITAKE", "yellow cactus flower", "YOSHITAKE", 1, 9, 19]);
    const c = a.agents.find((x) => x.agent === "a08.1")!;
    assert.deepEqual([c.motherName, c.turns, c.alive], ["YUKARI YOSHITAKE", 1, true]);

    // cursors: after a seq, from a time on, the most recent
    const all = tl.list({}).entries;
    assert.equal(all.length, 10);
    assert.deepEqual(tl.list({ after: all[3].seq, limit: 2 }).entries.map((e) => e.seq), [all[4].seq, all[5].seq]);
    assert.equal(tl.list({ after: all[3].seq, limit: 2 }).more, true);
    assert.deepEqual(tl.list({ since: all[8].t }).entries.map((e) => e.seq), [all[8].seq, all[9].seq]);
    assert.deepEqual(tl.list({ recent: true, limit: 3 }).entries.map((e) => e.seq), all.slice(-3).map((e) => e.seq));
  } finally {
    rmSync(f.logDir, { recursive: true, force: true });
  }
});

test("keeps up with a growing log: an unfinished line waits, a rotated file is not read twice", async () => {
  const f = fixture();
  try {
    const tl = new TurnLog(f.logDir, () => [], { minRefreshMs: 0, chunkBytes: 700 });
    decision(f, "a03", 4, act("wait"));
    await tl.refresh();
    assert.equal(tl.list({}).entries.length, 1);
    // half a line: not a turn yet
    const d = decision(f, "a03", 4, act("go", { x: 3, y: 4 }));
    const whole = readFileSync(path.join(f.dir, "llm.jsonl"));
    const cut = whole.length - 40;
    writeFileSync(path.join(f.dir, "llm.jsonl"), whole.subarray(0, cut));
    await tl.refresh();
    assert.equal(tl.list({}).entries.length, 1);
    appendFileSync(path.join(f.dir, "llm.jsonl"), whole.subarray(cut));
    await tl.refresh();
    assert.equal(tl.list({}).entries.length, 2);
    // an action's event that arrives after its line was indexed still finds it
    event(f, "action", "a03", 4, "go (3, 4) -> arrived", { action: d.reply });
    await tl.refresh();
    assert.equal(tl.list({}).entries[1].result, "arrived");
    // the live file is rotated and a new one starts
    renameSync(path.join(f.dir, "llm.jsonl"), path.join(f.dir, "llm.20261210T044833Z.jsonl"));
    decision(f, "a03", 4, act("eat"));
    await tl.refresh();
    const e = tl.list({}).entries;
    assert.deepEqual(e.map((x) => x.action), ["wait", "go (3, 4)", "eat"]);
    assert.equal(tl.one(e[1].seq)!.reply, act("go", { x: 3, y: 4 }), "a line read before the rotation is found under the new name");
    // a new reader over the same files sees the same turns
    const fresh = new TurnLog(f.logDir, () => [], { minRefreshMs: 0 });
    await fresh.refresh();
    assert.deepEqual(fresh.list({}).entries.map((x) => [x.seq, x.t, x.action]), e.map((x) => [x.seq, x.t, x.action]));
  } finally {
    rmSync(f.logDir, { recursive: true, force: true });
  }
});

test("the endpoints", async () => {
  const f = fixture();
  let tl: TurnLog | null = null;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (!handleTurnsApi(url, res, () => tl, () => ({ sync: { ok: true } }))) {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (p: string) => {
    const r = await fetch(base + p);
    return { status: r.status, body: (await r.json()) as any };
  };
  try {
    // before there is a log: empty answers, not errors
    assert.deepEqual((await get("/api/turns/agents")).body.agents, []);
    assert.deepEqual((await get("/api/turns")).body.turns, []);
    for (let i = 0; i < 5; i++) {
      decision(f, "a03", 4, act("go", { x: i, y: 0 }));
      event(f, "action", "a03", 4, `go (${i}, 0) -> arrived`);
    }
    tl = new TurnLog(f.logDir, () => LIVES, { minRefreshMs: 0 });
    const agents = await get("/api/turns/agents");
    assert.equal(agents.status, 200);
    assert.equal(agents.body.run, RUN);
    assert.equal(agents.body.sync.ok, true);
    assert.equal(agents.body.agents.find((a: any) => a.agent === "a03.1").turns, 5);
    const list = await get("/api/turns?agent=a03.1&after=1&limit=2");
    assert.deepEqual(list.body.turns.map((t: any) => t.seq), [2, 3]);
    assert.equal(list.body.more, true);
    assert.equal(list.body.turns[0].messages, undefined, "summaries carry no page");
    // what a watchdog asks for: the latest turns of everyone, in full
    const recent = await get("/api/turns?recent=1&limit=2&full=1");
    assert.deepEqual(recent.body.turns.map((t: any) => t.seq), [3, 4]);
    assert.equal((recent.body.turns[1] as TurnFull).messages[0].content, PAGE(18, "use (1, 2) -> nothing happened"));
    assert.equal((await get("/api/turns?full=1&limit=5000")).body.turns.length, 5);
    const one = await get("/api/turns/4");
    assert.equal(one.body.result, "arrived");
    assert.equal(one.body.system.text, "You are a person in a wild world.");
    // a new line shows up on the next request
    decision(f, "a03", 4, act("eat"));
    assert.deepEqual((await get("/api/turns?after=4")).body.turns.map((t: any) => t.action), ["eat"]);
    assert.equal((await get("/api/turns/999")).status, 404);
    assert.equal((await get("/api/turns/abc")).status, 404);
    assert.equal((await get("/api/turns?after=-1")).status, 400);
    assert.equal((await get("/api/turns?agent=../x")).status, 400);
    assert.equal((await get("/api/turns?run=nope")).status, 404);
    assert.equal((await get(`/api/turns?run=${RUN}`)).status, 200);
    assert.equal((await get("/api/other")).status, 404);
  } finally {
    server.close();
    rmSync(f.logDir, { recursive: true, force: true });
  }
});

test("life records from the files on disk: the journal's last line wins", () => {
  const logDir = mkdtempSync(path.join(tmpdir(), "turnlog-lives-"));
  try {
    mkdirSync(path.join(logDir, "research"));
    const rec = (name: string | null, diedAt: number | null) => ({ lifeId: `${RUN}:4`, runId: RUN, agentId: "a03", lifeIndex: 1, playerId: 4, name, female: true, generation: 1, flower: { shape: "rose", color: "red", label: "red rose" }, diedAt });
    writeFileSync(path.join(logDir, "research", "lives.snapshot.json"), JSON.stringify([rec(null, null), { ...rec("X", null), lifeId: "other:1", runId: "other" }]));
    writeFileSync(path.join(logDir, "research", "lives.journal.jsonl"), JSON.stringify(rec("LIRA NOLING", null)) + "\n" + JSON.stringify(rec("LIRA NOLING", 5)) + "\n{torn");
    const lives = fileLives(logDir)(RUN);
    assert.equal(lives.length, 1);
    assert.deepEqual([lives[0].name, lives[0].flower, lives[0].diedAt], ["LIRA NOLING", "red rose", 5]);
    assert.match(lives[0].flowerHex ?? "", /^#[0-9a-f]{6}$/);
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
});

// ---- the laptop tool's copy ---------------------------------------------------

const REMOTE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "tools/logreader-remote.cjs");

/** one call of the remote script against `root` standing in for the volume, applied to the copy */
function sync(root: string, copy: string, budget = 1 << 30): { folder: string | null; behind: number; pieces: Piece[]; did: string[] } {
  const arg = Buffer.from(JSON.stringify({ root, run: null, have: haveOf(copy), budget })).toString("base64");
  const script = Buffer.from(readFileSync(REMOTE, "utf8")).toString("base64");
  const out = execFileSync(process.execPath, ["-e", `eval(Buffer.from('${script}','base64').toString())`, arg], { encoding: "utf8", maxBuffer: 1 << 28 });
  const lines = out.split("\n").filter((l) => l.startsWith("@@LR ")).map((l) => JSON.parse(l.slice(5)));
  const done = lines.find((l) => l.done);
  const pieces = lines.filter((l) => !l.done) as Piece[];
  return { folder: done.folder, behind: done.behind, pieces, did: pieces.map((p) => applyPiece(copy, p)) };
}

test("the copy: only log paths are ever written", () => {
  assert.equal(safeRel(`${RUN}-2026-12-10T04-31-09-032Z/llm.jsonl`), true);
  assert.equal(safeRel(`${RUN}-2026-12-10T04-31-09-032Z/llm.20261210T044833Z-2.jsonl`), true);
  assert.equal(safeRel(`${RUN}-2026-12-10T04-31-09-032Z/prompts/${SHA}.txt`), true);
  assert.equal(safeRel("research/lives.snapshot.json"), true);
  for (const bad of ["../x/llm.jsonl", "../../etc/passwd", "/etc/passwd", "a/../llm.jsonl", "research/pause.flag", "a/settings.json", "a/b/llm.jsonl", "a/prompts/x.txt", 5, null]) assert.equal(safeRel(bad), false, String(bad));
  const copy = mkdtempSync(path.join(tmpdir(), "turnlog-copy-"));
  try {
    assert.match(applyPiece(copy, { p: "../evil.jsonl", from: 0, size: 1, data: "" }), /^skipped/);
    assert.match(applyPiece(copy, { p: "research/pause.flag", from: 0, size: 0, data: "", whole: true }), /^skipped/);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test("the copy follows the volume: new bytes only, a rotation is a rename, the reader sees the same turns", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "turnlog-vol-"));
  const copyRoot = mkdtempSync(path.join(tmpdir(), "turnlog-mirror-"));
  try {
    const logs = path.join(root, "pilot-x", "logs");
    const dir = path.join(logs, `${RUN}-2026-12-10T04-31-09-032Z`);
    mkdirSync(path.join(dir, "prompts"), { recursive: true });
    mkdirSync(path.join(logs, "research"));
    writeFileSync(path.join(dir, "prompts", `${SHA}.txt`), "You are a person in a wild world.");
    writeFileSync(path.join(dir, "settings.json"), '{"llmApiKey":"<set>"}');
    writeFileSync(path.join(logs, "research", "current-run.json"), "{}");
    writeFileSync(path.join(logs, "research", "pause.flag"), "");
    writeFileSync(path.join(logs, "research", "lives.snapshot.json"), JSON.stringify([]));
    writeFileSync(path.join(logs, "research", "lives.journal.jsonl"), JSON.stringify({ lifeId: `${RUN}:4`, runId: RUN, agentId: "a03", lifeIndex: 1, playerId: 4, name: "YUKARI YOSHITAKE" }) + "\n");
    const f: Fix = { logDir: logs, dir, t: 1_000_000, seq: 0 };
    for (let i = 0; i < 6; i++) {
      decision(f, "a03", 4, act("go", { x: i, y: 0 }));
      event(f, "action", "a03", 4, `go (${i}, 0) -> arrived`);
    }
    const copy = path.join(copyRoot, "logs");
    mkdirSync(copy);
    const before = readFileSync(path.join(dir, "llm.jsonl"));

    // a small budget: decision lines first; no events until every line is there
    const first = sync(root, copy, 3000);
    assert.equal(first.folder, "pilot-x");
    assert.ok(first.behind > 0);
    assert.equal(first.pieces.some((p) => p.p.endsWith("events.jsonl")), false);
    assert.equal(first.pieces.some((p) => /settings|pause/.test(p.p)), false, "only the files the reader needs");
    let rounds = 0;
    while (sync(root, copy, 3000).behind > 0) assert.ok(++rounds < 50);
    const rel = `${RUN}-2026-12-10T04-31-09-032Z`;
    assert.deepEqual(readFileSync(path.join(copy, rel, "llm.jsonl")), before);
    assert.deepEqual(readFileSync(path.join(copy, rel, "events.jsonl")), readFileSync(path.join(dir, "events.jsonl")));
    assert.equal(readFileSync(path.join(copy, rel, "prompts", `${SHA}.txt`), "utf8"), "You are a person in a wild world.");
    // nothing new: nothing sent
    assert.deepEqual(sync(root, copy).pieces, []);

    const tl = new TurnLog(copy, fileLives(copy), { minRefreshMs: 0 });
    await tl.refresh();
    assert.equal(tl.list({}).entries.length, 6);
    assert.equal(tl.agents().agents[0].name, "YUKARI YOSHITAKE");

    // the volume's live file is rotated, a new one starts, the journal is cut back, the snapshot rewritten
    decision(f, "a03", 4, act("eat"));
    renameSync(path.join(dir, "llm.jsonl"), path.join(dir, "llm.20261210T044833Z.jsonl"));
    decision(f, "a03", 4, act("wait"));
    writeFileSync(path.join(logs, "research", "lives.journal.jsonl"), "");
    writeFileSync(path.join(logs, "research", "lives.snapshot.json"), JSON.stringify([{ lifeId: `${RUN}:4`, runId: RUN, agentId: "a03", lifeIndex: 1, playerId: 4, name: "YUKARI II YOSHITAKE" }]));
    const rot = sync(root, copy);
    const moved = rot.pieces.find((p) => p.renameFrom)!;
    assert.equal(moved.p, `${rel}/llm.20261210T044833Z.jsonl`);
    assert.equal(moved.from, before.length, "only the tail of the rotated file is sent");
    assert.deepEqual(rot.did.filter((d) => d.startsWith("skipped")), []);
    assert.deepEqual(readFileSync(path.join(copy, rel, "llm.20261210T044833Z.jsonl")), readFileSync(path.join(dir, "llm.20261210T044833Z.jsonl")));
    assert.deepEqual(readFileSync(path.join(copy, rel, "llm.jsonl")), readFileSync(path.join(dir, "llm.jsonl")));
    assert.equal(statSync(path.join(copy, "research", "lives.journal.jsonl")).size, 0);
    await tl.refresh();
    assert.deepEqual(tl.list({}).entries.map((e) => e.action).slice(-3), ["go (5, 0)", "eat", "wait"]);
    assert.equal(tl.agents().agents[0].name, "YUKARI II YOSHITAKE");
    // nothing on the volume was touched
    assert.deepEqual(readFileSync(path.join(dir, "llm.20261210T044833Z.jsonl")).subarray(0, before.length), before);
    assert.equal(statSync(path.join(logs, "research", "pause.flag")).size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(copyRoot, { recursive: true, force: true });
  }
});

// ---- the trace format (one running conversation per agent) ----------------------

const TRACE_FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures/turnlog-trace");

test("trace format: a reply is a thought and one tool call; a world message has its parts", () => {
  assert.deepEqual(parseTraceCall('The Stone is right there.\n<tool_call>\n{"name": "use", "arguments": {"target": "Stone"}}\n</tool_call>'), { call: { thought: "The Stone is right there.", name: "use", args: { target: "Stone" } } });
  assert.deepEqual(parseTraceCall("Fed and cold.", [{ function: { name: "wait", arguments: '{"turns": 4}' } }]), { call: { thought: "Fed and cold.", name: "wait", args: { turns: 4 } } });
  assert.deepEqual(parseTraceCall("I made progress but have no fire yet."), { error: "it held no tool call" });
  assert.deepEqual(parseTraceCall(""), { error: "it was empty" });
  assert.deepEqual(parseTraceCall('<tool_call>\n{"name": "use", "arguments": {"target": "St'), { error: "the tool call was cut off or not readable" });
  assert.equal(describeTraceCall({ thought: "", name: "use", args: { target: "Stone" } }), "use Stone");
  assert.equal(describeTraceCall({ thought: "", name: "go", args: { x: -300, y: 459 } }), "go (-300, 459)");
  assert.equal(describeTraceCall({ thought: "", name: "say", args: { text: "I AM Willow" } }), 'say "I AM Willow"');
  assert.equal(describeTraceCall({ thought: "", name: "wait", args: { turns: 4 } }), "wait 4 turns");
  assert.equal(describeTraceCall({ thought: "", name: "drop", args: {} }), "drop");
  const msg = "<tool_response>\nYou walked 4 tiles to (-298, 435) and ate a Wild Onion.\nYou are now 7.\nNow in view: Wild Onion 3 north-east.\nMeanwhile: LENA II said \"MAMA\", beside you.\nYou could choose \"think\" to reflect.\n\nHands: Stone. Food: 19 of 20. Heat: very cold.\n</tool_response>";
  assert.deepEqual(worldMessageParts(msg, "eat"), {
    result: "You walked 4 tiles to (-298, 435) and ate a Wild Onion.", notices: ["You are now 7."], view: "Now in view: Wild Onion 3 north-east.",
    meanwhile: 'Meanwhile: LENA II said "MAMA", beside you.', nudge: 'You could choose "think" to reflect.', closing: "Hands: Stone. Food: 19 of 20. Heat: very cold.",
  });
  // look and recall answer over many lines: all of it is the result
  const look = worldMessageParts("You are at (1, 2) on grassland.\nPeople: LIRA beside you.\nClose by: Stone 1 north.\n\nHands: empty. Food: 5 of 20. Heat: cold.", "look");
  assert.equal(look.result.split("\n").length, 3);
  assert.deepEqual(look.notices, []);
  assert.equal(openingAge("Your earlier years:\n- Ages 14 to 18: ...\n\nYou are LENA KRETZSCHMER, 23, the first of the Kretzschmer family."), 23);
  assert.equal(openingAge("You are a baby girl, newborn, of the Noling family. You have no first name yet."), 0);
});

test("trace format, a Qwen run: calls, answers, marks, the conversation only when asked for", async () => {
  const logs = resolveLogs(path.join(TRACE_FIX, "qwen"));
  assert.equal(logs, path.join(TRACE_FIX, "qwen", "logs"), "a run folder is accepted for its logs folder");
  const tl = new TurnLog(logs, fileLives(logs), { minRefreshMs: 0 });
  await tl.refresh();
  const e = tl.list({ agent: "a01.1" }).entries;
  assert.equal(e.length, 13);
  assert.equal(e.every((x) => x.format === "trace"), true);
  assert.equal(e.some((x) => /unreadable/.test(x.action ?? "")), false);
  assert.deepEqual(e.slice(0, 6).map((x) => x.action!.split(" ")[0]), ["go", "say", "wait", "say", "look", "use"]);
  assert.equal(e[0].action, "go woman with orange forget-me-not");
  assert.match(e[0].thought ?? "", /\w/);
  // the answer to a call is the newest world message of her next decision: its first line is the result
  for (const x of e.slice(0, 5)) assert.match(x.result ?? "", /^(You |Nothing happened)/, x.action ?? "");
  assert.match(e[1].result!, /^You said: "HELLO, AIKO/);
  assert.equal(e[1].marks.includes("said"), true);
  assert.equal(e[4].marks.includes("look"), true);
  assert.match(e[4].result!, /^You are at \(/);
  assert.equal(e[0].age, 14);
  // the think call, the thinking turn's own line, and the answer after it
  assert.deepEqual([e[6].kind, e[6].marks.includes("think"), e[7].kind], ["decision", true, "think"]);
  assert.match(e[6].result!, /^You thought for 6 turns\./);
  assert.equal(e[6].marks.includes("refused"), false);
  assert.match(e[7].action!, /^thinking turn \(/);
  // the window was cut before the turn whose line counts one more cut
  assert.deepEqual(e.map((x) => x.marks.includes("window-cut")), [false, false, false, false, false, false, false, false, false, false, false, true, false]);

  const full = tl.one(e[1].seq)!;
  assert.deepEqual(full.messages, [], "the conversation is not loaded with the turn");
  assert.equal(full.trace!.messageCount, 3);
  assert.equal(full.trace!.call!.name, "say");
  assert.match(full.trace!.call!.thought, /\w/);
  assert.deepEqual(full.trace!.window, { turns: 1, dropped: 0, cuts: 0 });
  assert.equal(typeof full.trace!.cachedTokens, "number");
  assert.equal(typeof full.promptTokens, "number");
  assert.match(full.trace!.answer!, /^You said: "HELLO, AIKO[\s\S]*\n\nHands: .* Food: \d+ of \d+\. Heat: /);
  assert.match(full.trace!.told!, /Hands: /);
  assert.equal(full.trace!.tools, null);
  assert.ok(JSON.stringify(full).length < 20_000, "a trace turn without its conversation is small");
  assert.equal(full.events.some((ev) => ev.kind === "action"), true, "the raw results are still there");
  // the last turn in the log has no answer yet
  assert.equal(tl.one(e[12].seq)!.trace!.answer, null);

  const conv = tl.one(e[1].seq, null, { conversation: true })!;
  assert.deepEqual(conv.messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.match(conv.messages[1].content, /<tool_call>\n\{"name": "go"/);
  assert.match(conv.messages[2].content, /^<tool_response>\n[\s\S]*\n<\/tool_response>$/);
  assert.equal(conv.messages[2].content.includes(conv.trace!.told!), true, "the newest message is the one she answered");
  assert.match(conv.system!.text!, /^You are a person in a world\./);
  assert.equal(conv.trace!.tools!.some((t) => t.name === "look" && /See the people/.test(t.description)), true);

  // the thinking turn: its reasoning and what it set
  const think = tl.one(e[7].seq)!;
  assert.match(think.reasoning ?? "", /\w{3}/);
  assert.equal(typeof (think.meta.set as { goal?: unknown }).goal, "string");
  assert.match(think.trace!.told!, /^You are thinking\./);
});

test("trace format, a Sonnet run on the native route: the kept text form, replies with no call, several starts as one run", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "turnlog-sonnet-"));
  try {
    cpSync(path.join(TRACE_FIX, "sonnet"), tmp, { recursive: true });
    // the same world started again: its later lines are in a second folder of the same run
    const logs = path.join(tmp, "logs");
    const first = readdirSync(logs).find((d) => d.endsWith("Z"))!;
    const second = first.replace(/T08-47-17-260Z$/, "T09-02-26-997Z");
    assert.notEqual(first, second);
    const lines = readFileSync(path.join(logs, first, "llm.jsonl"), "utf8").trimEnd().split("\n");
    mkdirSync(path.join(logs, second, "prompts"), { recursive: true });
    cpSync(path.join(logs, first, "prompts"), path.join(logs, second, "prompts"), { recursive: true });
    writeFileSync(path.join(logs, first, "llm.jsonl"), lines.slice(0, 6).join("\n") + "\n");
    writeFileSync(path.join(logs, second, "llm.jsonl"), lines.slice(6).join("\n") + "\n");
    const evs = readFileSync(path.join(logs, first, "events.jsonl"), "utf8").trimEnd().split("\n");
    const cutT = JSON.parse(lines[6]).t;
    writeFileSync(path.join(logs, first, "events.jsonl"), evs.filter((l) => JSON.parse(l).t < cutT).join("\n") + "\n");
    writeFileSync(path.join(logs, second, "events.jsonl"), evs.filter((l) => JSON.parse(l).t >= cutT).join("\n") + "\n");

    const tl = new TurnLog(resolveLogs(tmp), fileLives(logs), { minRefreshMs: 0 });
    await tl.refresh();
    assert.equal(tl.runs().length, 1, "one run, whatever the number of starts");
    const e = tl.list({ agent: "a02.1" }).entries;
    assert.equal(e.length, 9);
    assert.deepEqual(e.map((x) => x.n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(e.slice(0, 3).map((x) => x.action!.split(" ")[0]), ["say", "recall", "set_goal"]);
    assert.equal(e[1].marks.includes("recall"), true);
    // words alone: no valid call, and the world says so
    assert.equal(e[4].marks.includes("invalid"), true);
    assert.match(e[4].action!, /^\(no tool call: it held no tool call\)$/);
    assert.match(e[4].result!, /^Nothing happened: your reply could not be used \(it held no tool call\)/);
    assert.match(tl.one(e[4].seq)!.trace!.answer!, /could not be used/);
    assert.match(tl.one(e[4].seq)!.reply!, /\*\*Goal:\*\*/);
    assert.deepEqual(e.map((x) => x.marks.includes("window-cut")), [false, false, false, true, false, false, true, false, false]);
    // a line in the second start answers the call before it in the first
    assert.match(e[6].result ?? "", /\w/);

    const asked = tl.one(e[7].seq)!;
    assert.match(asked.trace!.firstReply ?? "", /\w/, "the first reply, which held no call, is kept");
    assert.equal(asked.trace!.call!.name, "look");
    const conv = tl.one(e[7].seq, null, { conversation: true })!;
    assert.equal(conv.trace!.canonical, true);
    assert.equal(conv.messages.every((m) => m.role === "user" || m.role === "assistant"), true, "the text form, not the native tool messages");
    assert.match(conv.messages[conv.messages.length - 1].content, /^<tool_response>/);
    assert.equal("canonical" in conv.meta, false);
    assert.ok(JSON.stringify(asked).length < 20_000);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("--dir takes a logs folder or a run folder", () => {
  const f = fixture();
  try {
    assert.equal(resolveLogs(f.logDir), f.logDir);
    const run = mkdtempSync(path.join(tmpdir(), "turnlog-run-"));
    mkdirSync(path.join(run, "data", "logs", `${RUN}-2026-12-10T04-31-09-032Z`), { recursive: true });
    assert.equal(resolveLogs(run), path.join(run, "data", "logs"));
    rmSync(run, { recursive: true, force: true });
    assert.equal(resolveLogs(path.join(TRACE_FIX, "sonnet")), path.join(TRACE_FIX, "sonnet", "logs"));
  } finally {
    rmSync(f.logDir, { recursive: true, force: true });
  }
});
