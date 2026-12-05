// Per-life routing for the study arm (router.ts) against the fake mixer and a fake provider: genome to
// coefficients, registration, holding while the mixer is down, release at death, pods, the control arm.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LifeStore } from "../lifestore.ts";
import { FakeEvents } from "../test-helpers.ts";
import { drawGenome, genomeParamsFromEnv, lifeSeed, poleCoefficients, simplexFounder, type GenomeParams } from "../traits.ts";
import { LifeRouter, coefficientProblem, type RouterConfig } from "./router.ts";
import { parseControlAdapter, parsePods } from "./pods.ts";
import { Llm, llmLogFields } from "./llm.ts";
import type { Config } from "../config.ts";
import { startFakeMixer } from "../tools/fake-mixer.ts";

async function fakeProvider() {
  const calls: { url: string; body: any; raw: string }[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      calls.push({ url: req.url ?? "", body, raw });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: '{"action":{"type":"wait"}}' }, finish_reason: "stop" }], usage: {} }));
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, close: () => (server.closeAllConnections(), server.close()) };
}

function setup(genome: GenomeParams = genomeParamsFromEnv({})) {
  const dir = mkdtempSync(path.join(tmpdir(), "router-"));
  const f = new FakeEvents();
  const lives = new LifeStore({ logDir: dir, genome, traitSource: "adapter", now: () => f.t });
  lives.load();
  const runDir = path.join(dir, "run1-x");
  const written: Record<string, unknown>[] = [];
  const events: string[] = [];
  const router = (over: Partial<RouterConfig> = {}) =>
    new LifeRouter(
      {
        studyArm: "mixed", llmModel: "base-model", pods: parsePods(undefined, "http://unused/v1", "http://unused"), mixerApiKey: "", mixerSet: "cleaned",
        mixerTimeoutMs: 2000, mixerRetryMaxMs: 40, motherWaitMs: 200, mixerRetryBaseMs: 5, ...over,
      },
      { lives, write: (r) => written.push(r), event: (t) => events.push(t), now: () => f.t },
    );
  return { dir, f, lives, runDir, written, events, router, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("mixed arm: an Eve's genome becomes pole coefficients, registered on the mixer; every call uses the returned model", async () => {
  const s = setup();
  const mixer = await startFakeMixer({ key: "mk" });
  const prov = await fakeProvider();
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    const life = s.lives.get("run1:10")!;
    assert.equal(life.genome!.kind, "founder");
    // founder 0 = vertex 0 of the run's simplex
    assert.deepEqual(life.genome!.g, simplexFounder(genomeParamsFromEnv({}), 0).g);
    assert.deepEqual(life.genome!.p, life.genome!.g.map((g, i) => Math.max(-1, Math.min(1, g + life.genome!.e[i]))));
    const r = s.router({ pods: parsePods(undefined, prov.base, mixer.url), mixerApiKey: "mk" });
    const h = r.open("run1:10")!;
    const route = await h.wait(2000);
    assert.ok(route);
    const coef = poleCoefficients(life.genome!.traits, life.genome!.p);
    assert.equal(Object.keys(coef).length, 5);
    assert.deepEqual(mixer.calls[0].body, { id: "run1:10", coefficients: coef, set: "cleaned" });
    assert.match(route!.model, /^agent-run1_10-[0-9a-f]{10}$/);
    assert.equal(route!.baseUrl, null, "single pod: calls go to LLM_BASE_URL as before");
    const a = s.lives.get("run1:10")!.adapter!;
    assert.deepEqual([a.arm, a.status, a.model, a.attempts], ["mixed", "ready", route!.model, 1]);
    assert.deepEqual(a.coefficients, coef);
    assert.ok(s.written.some((w) => w.kind === "registered" && w.model === route!.model));
    // a call with the route: the adapter's model name, and it still counts as the agents' model
    const llm = new Llm({ llmBaseUrl: prov.base, llmApiKey: "k", llmModel: "base-model", llmMaxTokens: 10, maxCostUsd: 0 } as unknown as Config);
    const res = await llm.chat([{ role: "user", content: "hi" }], { route });
    assert.equal(prov.calls.at(-1)!.body.model, route!.model);
    assert.equal(res.model, route!.model);
    assert.deepEqual(res.route, { model: route!.model, pod: null });
    // death: released on the mixer
    r.close("run1:10", true);
    for (let i = 0; i < 50 && mixer.registry.size; i++) await new Promise((x) => setTimeout(x, 10));
    assert.equal(mixer.registry.size, 0);
    assert.equal(s.lives.get("run1:10")!.adapter!.status, "released");
    r.stop();
  } finally {
    await mixer.close();
    prov.close();
    s.cleanup();
  }
});

test("mixer down: turns are held (no route, never the base model) until registration succeeds; failures are logged and announced", async () => {
  const s = setup();
  const mixer = await startFakeMixer();
  try {
    mixer.fault(503, 4);
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    const r = s.router({ pods: parsePods(undefined, "http://llm/v1", mixer.url) });
    const h = r.open("run1:10")!;
    assert.equal(await h.wait(0), null);
    assert.equal(h.route(), null);
    h.held();
    const route = await h.wait(3000);
    assert.ok(route && route.model !== "base-model");
    const a = s.lives.get("run1:10")!.adapter!;
    assert.equal(a.attempts, 5);
    assert.equal(a.heldTurns, 1);
    assert.equal(a.lastError, null);
    assert.equal(s.written.filter((w) => w.kind === "register-failed").length, 4);
    assert.ok(s.events.some((e) => /not ready .*503/.test(e)));
    assert.ok(s.events.some((e) => /registered after 5 attempts/.test(e)));
    r.stop();
  } finally {
    await mixer.close();
    s.cleanup();
  }
});

test("a mixer that answers the base model for a non-zero genome is refused (failed, the life stays held)", async () => {
  const s = setup();
  const fake = (async (_u: string, init: RequestInit) => {
    void init;
    return new Response(JSON.stringify({ model: "base" }), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    const r = new LifeRouter(
      { studyArm: "mixed", llmModel: "base", pods: parsePods(undefined, "http://llm/v1", "http://mixer"), mixerApiKey: "", mixerSet: "cleaned", mixerTimeoutMs: 1000, mixerRetryMaxMs: 20, motherWaitMs: 100, mixerRetryBaseMs: 5 },
      { lives: s.lives, write: (x) => s.written.push(x), fetch: fake },
    );
    const h = r.open("run1:10")!;
    assert.equal(await h.wait(150), null);
    assert.match(s.lives.get("run1:10")!.adapter!.lastError!, /base/);
    assert.equal(s.lives.get("run1:10")!.adapter!.status, "failed", "a contract breach: not retried, the life stays held");
    r.stop();
  } finally {
    s.cleanup();
  }
});

test("an all-zero genome uses the base model and never calls the mixer", async () => {
  const s = setup(genomeParamsFromEnv({ TRAIT_FOUNDERS: "normal", TRAIT_FOUNDER_SD: "0", TRAIT_NOISE_SD: "0" }));
  const mixer = await startFakeMixer();
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    assert.deepEqual(s.lives.get("run1:10")!.genome!.p, [0, 0, 0, 0, 0]);
    const r = s.router({ pods: parsePods(undefined, "http://llm/v1", mixer.url) });
    const route = await r.open("run1:10")!.wait(1000);
    assert.deepEqual(route, { model: "base-model", baseUrl: null, pod: null });
    assert.equal(mixer.calls.length, 0);
    assert.equal(s.lives.get("run1:10")!.adapter!.status, "base");
    r.close("run1:10", true);
    await new Promise((x) => setTimeout(x, 30));
    assert.equal(mixer.calls.length, 0, "nothing to release");
    r.stop();
  } finally {
    await mixer.close();
    s.cleanup();
  }
});

test("control arm: base model at once, no mixer calls, genome still drawn and recorded", async () => {
  const s = setup();
  const mixer = await startFakeMixer();
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    const r = s.router({ studyArm: "control", pods: parsePods(undefined, "http://llm/v1", mixer.url) });
    const h = r.open("run1:10")!;
    assert.deepEqual(h.route(), { model: "base-model", baseUrl: null, pod: null }, "ready without waiting");
    r.close("run1:10", true);
    await new Promise((x) => setTimeout(x, 30));
    assert.equal(mixer.calls.length, 0);
    const l = s.lives.get("run1:10")!;
    assert.equal(l.adapter!.status, "base");
    assert.ok(l.genome && l.genome.e.some((x) => x !== 0));
    r.stop();
  } finally {
    await mixer.close();
    s.cleanup();
  }
});

test("control arm with CONTROL_ADAPTER: every life requests the adapter's name, no mixer; the life, the router log and every call record the adapter", async () => {
  const s = setup();
  const mixer = await startFakeMixer();
  const prov = await fakeProvider();
  const sha = "ab".repeat(32);
  const fixed = parseControlAdapter({ CONTROL_ADAPTER: "concise", CONTROL_ADAPTER_SOURCE: "concise/entry_a", CONTROL_ADAPTER_EXPECT_B_SHA256: sha, CONTROL_ADAPTER_EXPECT_SCALE: "2.2" })!;
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    const r = s.router({ studyArm: "control", controlAdapter: fixed, pods: parsePods(undefined, "http://llm/v1", mixer.url) });
    const route = r.open("run1:10")!.route()!;
    assert.deepEqual(route, { model: "concise", baseUrl: null, pod: null, adapter: { name: "concise", source: "concise/entry_a", bSha256: sha, scale: 2.2 } });
    assert.equal(r.registeredRoute()?.model, "concise", "the cut's recovery probe uses it too");
    const l = s.lives.get("run1:10")!;
    assert.equal(l.adapter!.model, "concise");
    assert.deepEqual(l.adapter!.controlAdapter, fixed);
    assert.deepEqual(s.written.find((w) => w.kind === "base")?.controlAdapter, fixed);
    const llm = new Llm({ llmBaseUrl: `${prov.base}/v1`, llmApiKey: "k", llmModel: "base-model", llmMaxTokens: 100, llmReasoningCap: false } as unknown as Config);
    const res = await llm.chat([{ role: "user", content: "hi" }], { route });
    assert.equal(prov.calls[0].body.model, "concise");
    const rec = llmLogFields(res);
    assert.equal(rec.requestedModel, "concise");
    assert.deepEqual(rec.controlAdapter, fixed);
    await new Promise((x) => setTimeout(x, 30));
    assert.equal(mixer.calls.length, 0);
    r.stop();
  } finally {
    prov.close();
    await mixer.close();
    s.cleanup();
  }
});

test("CONTROL_ADAPTER settings: name, manifest key and the pinned B hash and scale, all required; bad values stop the start", () => {
  const sha = "a".repeat(64);
  const ok = { CONTROL_ADAPTER: "concise", CONTROL_ADAPTER_SOURCE: "concise/entry_a", CONTROL_ADAPTER_EXPECT_B_SHA256: sha.toUpperCase(), CONTROL_ADAPTER_EXPECT_SCALE: "2.2" };
  assert.equal(parseControlAdapter({}), null);
  assert.equal(parseControlAdapter({ CONTROL_ADAPTER: "" }), null);
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER: "" }), /CONTROL_ADAPTER is empty \(plain base\) but CONTROL_ADAPTER_SOURCE, CONTROL_ADAPTER_EXPECT_B_SHA256, CONTROL_ADAPTER_EXPECT_SCALE are set/);
  assert.throws(() => parseControlAdapter({ CONTROL_ADAPTER_ALLOW_CANDIDATE: "1" }), /CONTROL_ADAPTER_ALLOW_CANDIDATE is set/);
  assert.deepEqual(parseControlAdapter(ok), { name: "concise", source: "concise/entry_a", bSha256: sha, scale: 2.2 });
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER_SOURCE: "" }), /CONTROL_ADAPTER_SOURCE/);
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER_SOURCE: "entry_a" }), /<kind>\/<entry>/);
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER_EXPECT_B_SHA256: "" }), /CONTROL_ADAPTER_EXPECT_B_SHA256/);
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER_EXPECT_B_SHA256: "aec120" }), /CONTROL_ADAPTER_EXPECT_B_SHA256/);
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER_EXPECT_SCALE: "" }), /CONTROL_ADAPTER_EXPECT_SCALE/);
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER_EXPECT_SCALE: "0" }), /CONTROL_ADAPTER_EXPECT_SCALE/);
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER: "base" }), /base model's name/);
  assert.throws(() => parseControlAdapter({ ...ok, CONTROL_ADAPTER: "con cise" }), /served model name/);
});

test("no arm: no routing at all", () => {
  const s = setup();
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    const r = s.router({ studyArm: null });
    assert.equal(r.open("run1:10"), null);
    r.stop();
  } finally {
    s.cleanup();
  }
});

test("several pods: each life is pinned to the least loaded pod, and keeps it on a reconnect", async () => {
  const s = setup();
  const m1 = await startFakeMixer();
  const m2 = await startFakeMixer();
  try {
    const pods = parsePods(JSON.stringify([{ name: "p1", llm: "http://p1/v1", mixer: m1.url }, { name: "p2", llm: "http://p2/v1/", mixer: m2.url }]), "http://unused/v1", undefined);
    const r = s.router({ pods });
    const routes = [];
    for (let i = 0; i < 4; i++) {
      s.lives.handle("run1", s.runDir, s.f.eve(`a0${i + 1}`, 10 + i));
      routes.push(await r.open(`run1:${10 + i}`)!.wait(1000));
    }
    assert.deepEqual(routes.map((x) => x!.pod), ["p1", "p2", "p1", "p2"]);
    assert.deepEqual(routes.map((x) => x!.baseUrl), ["http://p1/v1", "http://p2/v1", "http://p1/v1", "http://p2/v1"]);
    assert.equal(m1.registry.size, 2);
    assert.equal(m2.registry.size, 2);
    // a restarted service opens the same life again: same pod, same registration (idempotent)
    const r2 = s.router({ pods });
    const again = await r2.open("run1:11")!.wait(1000);
    assert.deepEqual(again, routes[1]);
    assert.equal(m2.registry.size, 2);
    r.stop();
    r2.stop();
  } finally {
    await m1.close();
    await m2.close();
    s.cleanup();
  }
});

test("reconcile releases registrations of our dead or lost lives, and leaves other ids alone", async () => {
  const s = setup();
  const mixer = await startFakeMixer();
  try {
    const r = s.router({ pods: parsePods(undefined, "http://llm/v1", mixer.url) });
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    s.lives.handle("run1", s.runDir, s.f.eve("a02", 11));
    await r.open("run1:10")!.wait(1000);
    await r.open("run1:11")!.wait(1000);
    mixer.registry.set("other-world:5", { id: "other-world:5", model: "agent-x", set: "cleaned", coefficients: { O_high: 0.1 } });
    // a01 dies while the service is down (no close() call); a02 lives on
    s.lives.handle("run1", s.runDir, s.f.death("a01", 10));
    assert.equal(await r.reconcile(), 1);
    assert.deepEqual([...mixer.registry.keys()].sort(), ["other-world:5", "run1:11"]);
    r.stop();
  } finally {
    await mixer.close();
    s.cleanup();
  }
});

test("a child's genome: 0.90 mother + 0.05 mean of the living adults + mutation, then noise; logged to genomes.jsonl", () => {
  const s = setup();
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    s.lives.handle("run1", s.runDir, s.f.eve("a02", 11));
    s.lives.livingAdults = () => ["run1:10", "run1:11"];
    s.lives.handle("run1", s.runDir, s.f.child("a03", 12, 10));
    const kid = s.lives.get("run1:12")!;
    const mom = s.lives.get("run1:10")!.genome!;
    const aunt = s.lives.get("run1:11")!.genome!;
    const civ = mom.g.map((g, i) => (g + aunt.g[i]) / 2);
    const params = genomeParamsFromEnv({});
    const want = drawGenome(params, { kind: "child", motherG: mom.g, civMean: civ }, lifeSeed(params.seed, "run1:12"));
    assert.equal(kid.genome!.kind, "child");
    assert.deepEqual(kid.genome!.g, want.g);
    assert.deepEqual(kid.genome!.e, want.e);
    assert.deepEqual(kid.genome!.civ, { n: 2, mean: civ, lifeIds: ["run1:10", "run1:11"], source: "game" });
    assert.deepEqual(kid.genome!.motherG, mom.g);
    assert.equal(kid.inherited, true);
    assert.deepEqual(kid.traits, Object.fromEntries(kid.genome!.traits.map((t, i) => [t, want.p[i]])));
    // second founder is vertex 1
    assert.equal(s.lives.get("run1:11")!.genome!.founderVertex, 1);
    const lines = readFileSync(path.join(s.runDir, "genomes.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.lifeId), ["run1:10", "run1:11", "run1:12"]);
    assert.deepEqual(lines[2].e, want.e, "e recoverable exactly from the log");
    assert.deepEqual(lines[2].seed, lifeSeed(params.seed, "run1:12"));
  } finally {
    s.cleanup();
  }
});

test("a baby recorded before its mother waits for her; one whose mother never comes is drawn without her", async () => {
  const s = setup();
  try {
    s.lives.handle("run1", s.runDir, s.f.child("a02", 21, 20));
    assert.equal(s.lives.get("run1:21")!.genome, null);
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 20));
    const kid = s.lives.get("run1:21")!;
    assert.equal(kid.motherLifeId, "run1:20");
    assert.equal(kid.genome!.kind, "child");
    assert.deepEqual(kid.genome!.motherG, s.lives.get("run1:20")!.genome!.g);
    // an orphan for good: after TRAIT_MOTHER_WAIT_S (200 ms here) the router draws it without a mother
    s.lives.handle("run1", s.runDir, s.f.child("a03", 31, 99));
    const r = s.router({ studyArm: null });
    r.open("run1:31");
    for (let i = 0; i < 100 && !s.lives.get("run1:31")!.genome; i++) await new Promise((x) => setTimeout(x, 10));
    s.f.wait(500);
    for (let i = 0; i < 100 && !s.lives.get("run1:31")!.genome; i++) await new Promise((x) => setTimeout(x, 10));
    const o = s.lives.get("run1:31")!;
    assert.equal(o.genome!.kind, "no-mother");
    assert.equal(o.inherited, false);
    r.stop();
    assert.ok(existsSync(path.join(s.runDir, "genomes.jsonl")));
  } finally {
    s.cleanup();
  }
});

test("pods and arm settings: parsing and refusals", () => {
  assert.deepEqual(parsePods(undefined, "http://a/v1/", " http://m:8002/ "), { pods: [{ name: "default", llm: "http://a/v1", mixer: "http://m:8002" }], explicit: false });
  assert.throws(() => parsePods("{}", "x", undefined));
  assert.throws(() => parsePods('[{"name":"a b","llm":"http://x"}]', "x", undefined));
  assert.throws(() => parsePods('[{"name":"a","llm":"http://x"},{"name":"a","llm":"http://y"}]', "x", undefined));
  const s = setup();
  try {
    assert.throws(() => s.router({ studyArm: "mixed", pods: parsePods(undefined, "http://llm/v1", undefined) }), /needs a mixer/);
  } finally {
    s.cleanup();
  }
});

test("coefficients never break the mixer's rules: one pole per trait, each in (0, 1], over many genomes and the edges", () => {
  const params = genomeParamsFromEnv({});
  const names = params.traits;
  const edge = [-1, -0.9999999, -1e-300, -0, 0, 1e-300, 0.5, 1, -2, 2];
  for (let i = 0; i < 4000; i++) {
    const d = drawGenome(params, { kind: "child", motherG: names.map((_, k) => edge[(i + k) % edge.length]), civMean: names.map(() => 0.9) }, [3, i]);
    const c = poleCoefficients(names, d.p);
    assert.equal(coefficientProblem(c), null, JSON.stringify(c));
    for (const t of names) assert.ok(!(`${t}_high` in c && `${t}_low` in c));
    assert.ok(Object.values(c).every((v) => v > 0 && v <= 1));
  }
  // straight from clipped settings at the bounds
  assert.deepEqual(poleCoefficients(["O", "C", "E"], [1, -1, 0]), { O_high: 1, C_low: 1 });
  assert.equal(coefficientProblem(poleCoefficients(["O", "C"], [-0, 0])), null);
  assert.match(coefficientProblem({ O_high: 1.2 })!, /not in/);
  assert.match(coefficientProblem({ O_high: 0.2, O_low: 0.1 })!, /two poles/);
  assert.match(coefficientProblem({ O_hi: 0.2 })!, /pole name/);
});

test("422 (vLLM rejected the adapter): no retry, the life is held and the failure announced", async () => {
  const s = setup();
  const mixer = await startFakeMixer();
  try {
    mixer.fault(422);
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    const r = s.router({ pods: parsePods(undefined, "http://llm/v1", mixer.url) });
    assert.equal(await r.open("run1:10")!.wait(500), null);
    await new Promise((x) => setTimeout(x, 100));
    assert.equal(mixer.calls.filter((c) => c.method === "POST").length, 1, "not retried");
    const a = s.lives.get("run1:10")!.adapter!;
    assert.equal(a.status, "failed");
    assert.match(a.lastError!, /422/);
    assert.ok(s.events.some((e) => /FAILED permanently/.test(e)));
    assert.ok(s.written.some((w) => w.kind === "failed"));
    r.stop();
  } finally {
    await mixer.close();
    s.cleanup();
  }
});

test("409 stale (pole files changed): DELETE, POST again, logged as a rebuild; stale rows of living lives are reported", async () => {
  const s = setup();
  const mixer = await startFakeMixer();
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    const r = s.router({ pods: parsePods(undefined, "http://llm/v1", mixer.url) });
    const first = await r.open("run1:10")!.wait(1000);
    mixer.registry.get("run1:10")!.stale = true;
    assert.equal(await r.reconcile(), 0);
    assert.ok(s.events.some((e) => /run1:10: stale/.test(e)));
    // a restarted service opens the life again: the mixer answers 409 stale, the router rebuilds it
    const r2 = s.router({ pods: parsePods(undefined, "http://llm/v1", mixer.url) });
    const again = await r2.open("run1:10")!.wait(1000);
    assert.equal(again!.model, first!.model);
    assert.deepEqual(mixer.calls.filter((c) => c.path !== "/health").map((c) => `${c.method} ${c.status}`).slice(-4), ["GET 200", "POST 409", "DELETE 200", "POST 200"]);
    assert.ok(s.written.some((w) => w.kind === "rebuild"));
    assert.equal(mixer.registry.get("run1:10")!.stale, undefined);
    r.stop();
    r2.stop();
  } finally {
    await mixer.close();
    s.cleanup();
  }
});

test("the pole set is frozen for the run: a changed signature fails new registrations and refuses a 409 rebuild, with an alert", async () => {
  const s = setup();
  const mixer = await startFakeMixer();
  const poleFile = path.join(s.dir, "poles.json");
  try {
    const mk = () => new LifeRouter(
      { studyArm: "mixed", llmModel: "base-model", pods: parsePods(undefined, "http://llm/v1", mixer.url), mixerApiKey: "", mixerSet: "cleaned", mixerTimeoutMs: 2000, mixerRetryMaxMs: 40, motherWaitMs: 200, mixerRetryBaseMs: 5 },
      { lives: s.lives, write: (r) => s.written.push(r), event: (t) => s.events.push(t), now: () => s.f.t, poleFile },
    );
    const r = mk();
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    assert.ok(await r.open("run1:10")!.wait(1000));
    assert.ok(s.written.some((w) => w.kind === "pole-set-recorded" && w.signature === "sig-1"));
    mixer.setPoleSignature("sig-2");
    // a new birth: refused, held for good, alerted
    s.lives.handle("run1", s.runDir, s.f.eve("a02", 11));
    assert.equal(await r.open("run1:11")!.wait(500), null);
    assert.equal(s.lives.get("run1:11")!.adapter!.status, "failed");
    assert.deepEqual(r.summary().failed.map((x) => x.lifeId), ["run1:11"]);
    assert.ok(s.events.some((e) => /^ALERT: adapter for run1:11 FAILED permanently: pole set/.test(e)));
    // a restarted service (pole file kept) re-opens run1:10: the mixer answers 409 stale, and it is not rebuilt
    const deletes = () => mixer.calls.filter((c) => c.method === "DELETE").length;
    const before = deletes();
    const r2 = mk();
    assert.equal(await r2.open("run1:10")!.wait(500), null);
    assert.equal(deletes(), before, "no DELETE: not rebuilt from other pole files");
    assert.match(s.lives.get("run1:10")!.adapter!.lastError!, /changed since the run started/);
    r.stop();
    r2.stop();
  } finally {
    await mixer.close();
    s.cleanup();
  }
});

test("founders always get distinct simplex vertices, even two recorded in the same millisecond", () => {
  const s = setup();
  try {
    // the second Eve's lifeId sorts before the first's and both have the same birth time
    const e1 = s.f.eve("a01", 20);
    const e2 = { ...s.f.eve("a02", 3), t: e1.t };
    s.lives.handle("run1", s.runDir, e1);
    s.lives.handle("run1", s.runDir, e2);
    for (let i = 0; i < 4; i++) s.lives.handle("run1", s.runDir, s.f.eve(`a1${i}`, 30 + i));
    const v = ["run1:20", "run1:3", "run1:30", "run1:31", "run1:32", "run1:33"].map((id) => s.lives.get(id)!.genome!.founderVertex);
    assert.deepEqual([...v].sort(), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(s.lives.genomeProblems("run1", 60_000), []);
  } finally {
    s.cleanup();
  }
});

test("a child whose mother's record has no genotype is held, not drawn at random; after the wait it is drawn as a distinct, announced row", async () => {
  const s = setup();
  try {
    s.lives.handle("run1", s.runDir, s.f.eve("a01", 10));
    // the mother's genome is missing (e.g. a record from before genomes)
    const mom = s.lives.book.get("run1:10")!;
    mom.genome = null;
    mom.traits = null;
    s.lives.handle("run1", s.runDir, s.f.child("a02", 11, 10));
    assert.equal(s.lives.get("run1:11")!.genome, null, "held");
    s.f.wait(120_000);
    assert.ok(s.lives.genomeProblems("run1", 90_000).some((p) => p.lifeId === "run1:11" && p.problem === "no genome yet"));
    const r = s.router({ studyArm: "control" });
    r.open("run1:11");
    for (let i = 0; i < 100 && !s.lives.get("run1:11")!.genome; i++) {
      s.f.wait(50);
      await new Promise((x) => setTimeout(x, 10));
    }
    const g = s.lives.get("run1:11")!.genome!;
    assert.equal(g.kind, "no-mother");
    assert.equal(g.fallback, "mother-without-genotype");
    assert.ok(s.events.some((e) => /^GENOME: run1:11 drawn WITHOUT its mother's genotype \(her record has no genotype\)/.test(e)));
    assert.ok(s.lives.genomeProblems("run1", 90_000).some((p) => p.lifeId === "run1:11" && /without its mother's genotype \(mother-without-genotype\)/.test(p.problem)));
    r.stop();
  } finally {
    s.cleanup();
  }
});

test("registeredRoute (the thinking cut's recovery probe): a living life's adapter route first, else any ready route, never a dead life's", () => {
  const r = Object.create(LifeRouter.prototype) as LifeRouter;
  const entries = new Map<string, any>();
  (r as any).entries = entries;
  assert.equal(r.registeredRoute(), null);
  entries.set("a", { lifeId: "a", route: { model: "base", baseUrl: null, pod: null }, closed: false });
  assert.equal(r.registeredRoute()?.model, "base");
  entries.set("b", { lifeId: "b", route: { model: "agent-b", baseUrl: "u", pod: "p" }, closed: true });
  assert.equal(r.registeredRoute()?.model, "base", "a dead life's adapter is not used");
  entries.set("c", { lifeId: "c", route: { model: "agent-c", baseUrl: "u", pod: "p" }, closed: false });
  assert.equal(r.registeredRoute()?.model, "agent-c");
  entries.set("d", { lifeId: "d", route: null, closed: false });
  assert.equal(r.registeredRoute()?.model, "agent-c");
});
