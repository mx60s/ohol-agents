// The model requests one agent's life sends, byte for byte, for the arm test (agent/wire.test.ts):
//
//   npx tsx src/tools/wire-capture.ts none|control|control-adapter|mixed > out.json
//
// One character on a fake world (game/fakeGame.ts, a fixed clock) plays four decisions against a local
// capture server, then writes one year line: a normal reply, a reply cut off with nothing visible (the
// vLLM retry with the full budget), two normal replies, and the year-line call. The capture server records
// each request's path, headers and raw body. Settings: the study's (vLLM style, thinking on, 2,000-token
// thinking budget in 4,000 tokens, year lines), set below before config.ts is loaded.
//
// "none" uses only what existed before the study arms (Agent, Llm, FakeGame), so this same file run in a
// checkout of human-parity produces fixtures/wire-human-parity.json (see wire.test.ts). Output:
// {"requests": [{path, headers, body}], "mixerCalls": [...]} (mixer calls only in "mixed"). "control" and "mixed" route the life
// through agent/router.ts (a LifeStore with the birth recorded; mixed: the fake mixer). "control-adapter" is the control
// arm with CONTROL_ADAPTER=concise (the study's control: every call names the served adapter).

import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const variant = process.argv[2] ?? "none";
if (!["none", "control", "control-adapter", "mixed"].includes(variant)) throw new Error("arm: none | control | control-adapter | mixed");
const arm = variant === "control-adapter" ? "control" : variant;

const captured: { path: string; headers: Record<string, string>; body: string }[] = [];
const replies = [
  { content: '{"thought":"look around","action":{"type":"wait"}}', finish: "stop", completion: 60 },
  { content: "", finish: "length", completion: 4000 },
  { content: '{"thought":"try again","say":"HELLO","action":{"type":"wait"}}', finish: "stop", completion: 80 },
  { content: '{"thought":"rest","action":{"type":"wait"}}', finish: "stop", completion: 50 },
  { content: '{"thought":"rest","action":{"type":"wait"}}', finish: "stop", completion: 50 },
  { content: "Year 20: waited and said hello.", finish: "stop", completion: 30 },
];
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const headers: Record<string, string> = {};
    for (const k of ["content-type", "authorization", "x-title"]) headers[k] = String(req.headers[k] ?? "");
    captured.push({ path: req.url ?? "", headers, body: raw });
    const r = replies[Math.min(captured.length - 1, replies.length - 1)];
    const model = JSON.parse(raw).model;
    res.end(JSON.stringify({ model, choices: [{ message: { content: r.content }, finish_reason: r.finish }], usage: { prompt_tokens: 1000, completion_tokens: r.completion } }));
  });
});
server.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

const logDir = mkdtempSync(path.join(tmpdir(), "wire-"));
Object.assign(process.env, {
  LLM_BASE_URL: base, LLM_API_KEY: "test-key", LLM_MODEL: "Qwen/Qwen3-32B-FP8", LLM_MODEL_NAME: "", OPENROUTER_API_KEY: "",
  LLM_REASONING_STYLE: "vllm", LLM_REASONING_CAP: "1", LLM_REASONING_MAX_TOKENS: "2000", LLM_DECISION_MAX_TOKENS: "4000", LLM_MAX_TOKENS: "2000",
  LLM_REASONING_EFFORT: "", LLM_PROVIDER_SORT: "", LLM_PROVIDER_ORDER: "", LLM_STREAM: "0", LLM_PROMPT_CACHE: "1",
  MEMORY_SUMMARY: "years", PROMPT_BASELINE: "new", RECIPE_HINTS: "1", ACTION_LIST_MAX: "4", TURN_CLOCK: "0", TIME_SCALE: "1", FOOD_BONUS_S: "18",
  PERSONALITIES: "", TESTER_GOALS: "", OBS_LEGACY: "0", RUN_ID: "wire", LOG_DIR: logDir,
  // the study arm's own settings (ignored by code without arms)
  STUDY_ARM: arm === "none" ? "" : arm, TRAIT_MODEL: "study", TRAIT_SEED: "20261204", LLM_PODS: "", MIXER_URL: "",
  // the pins only with the adapter (an empty CONTROL_ADAPTER with leftover pins stops the start)
  ...(variant === "control-adapter"
    ? { CONTROL_ADAPTER: "concise", CONTROL_ADAPTER_SOURCE: "concise/entry_a", CONTROL_ADAPTER_EXPECT_B_SHA256: "ab".repeat(32), CONTROL_ADAPTER_EXPECT_SCALE: "2.2" }
    : { CONTROL_ADAPTER: "" }),
});

const { config } = await import("../config.ts");
const { GameData } = await import("../game/gameData.ts");
const { FakeGame } = await import("../game/fakeGame.ts");
const { Body } = await import("../game/body.ts");
const { Agent } = await import("../agent/agent.ts");
const { Llm } = await import("../agent/llm.ts");

const gd = new GameData();
let clock = 1_800_000_000_000;
const now = () => clock;
const g = new FakeGame(gd, 1, 1, now);
g.addPlayer({ id: 1, x: 0, y: 0, age: 20, held: 0, female: true });
g.addPlayer({ id: 2, x: 2, y: 1, age: 30, held: 0, female: false });
g.setTile(3, 0, gd.idByName("Stone")!);
g.setTile(-2, 2, gd.idByName("Big Hard Rock")!);
g.food = 12;
g.start();

const cfg = { ...config, runId: "wire", decisionIntervalMs: 0, babyDecisionIntervalMs: 0 };
const log = { emitEvent: () => {}, write: () => {}, dir: null } as never;
let hooks: Record<string, unknown> = {};
let cleanup = async () => {};
let mixerCalls: { method: string; path: string; body: unknown; status: number }[] = [];
if (arm !== "none") {
  const { LifeStore } = await import("../lifestore.ts");
  const { LifeRouter } = await import("../agent/router.ts");
  const lives = new LifeStore({ logDir, genome: (config as any).genome, traitSource: (config as any).traitSource, now });
  lives.load();
  lives.handle("wire", path.join(logDir, "wire"), {
    seq: 1, t: clock, kind: "birth", agentId: "a01", playerId: 1, name: null, text: "birth",
    data: { playerId: 1, motherId: null, eve: true, generation: 1, lifeIndex: 1, x: 0, y: 0, age: 20, female: true, displayId: 19 },
  } as never);
  let pods = (config as any).pods;
  if (arm === "mixed") {
    const { startFakeMixer } = await import("./fake-mixer.ts");
    const mixer = await startFakeMixer();
    mixerCalls = mixer.calls;
    pods = { pods: [{ ...pods.pods[0], mixer: mixer.url }], explicit: false };
    cleanup = () => mixer.close();
  }
  const router = new LifeRouter({ ...(config as any), pods, studyArm: arm }, { lives });
  hooks = { openLife: () => router.open("wire:1"), closeLife: (_a: unknown, _pid: number, died: boolean) => router.close("wire:1", died) };
  cleanup = ((c) => async () => {
    router.stop();
    await c();
  })(cleanup);
}

const llm = new Llm(cfg as never);
const a = new Agent("a01", cfg as never, gd, llm, log, undefined, hooks as never);
const A = a as unknown as Record<string, any>;
A.world = g.world;
A.conn = { closed: false, close() {} };
A.body = new Body(g.conn, g.world, gd);
A.body.interrupt = () => A.urgentSinceActionStart();
A.sleepInterruptible = async () => {};
A.status = "alive";
A.lifeIndex = 1;
A.route = (hooks.openLife as (() => unknown) | undefined)?.() ?? null;
for (let i = 0; i < 4; i++) {
  await A.turn();
  clock += 8000;
}
// one year line, through the agent's own memory call
await A.mem.o.call([{ role: "system", content: "Write one line about this year." }, { role: "user", content: "transcript" }]);
// the life ends: the router releases its adapter (mixed)
(hooks.closeLife as ((a: unknown, pid: number, died: boolean) => void) | undefined)?.(a, 1, true);
for (let i = 0; i < 100 && arm === "mixed" && !mixerCalls.some((c) => c.method === "DELETE"); i++) await new Promise((r) => setTimeout(r, 10));
await cleanup();
server.close();
rmSync(logDir, { recursive: true, force: true });
process.stdout.write(JSON.stringify({ requests: captured, mixerCalls }, null, 1) + "\n");
process.exit(0);
