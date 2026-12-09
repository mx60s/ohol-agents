import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DECISIONS_URL, type DecisionsRequest } from "../../jev.ts";
import { createLive, validateChoice } from "./client.ts";

const req: DecisionsRequest = {
  model: "typesafe/jev-1.13",
  state: "private observation",
  questions: { act: { type: "choice", criteria: { a: "first", b: "second" } } },
};
const answer = { type: "choice", choice: "b", probabilities: { a: 0.08, b: 0.92 }, confidence: 0.9 };

function ledger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "jev-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "ledger.jsonl");
}

test("choice keeps separate confidence, accepts ties and missing confidence", () => {
  assert.deepEqual(validateChoice(answer, ["a", "b"]), {
    choice: "b",
    probabilities: answer.probabilities,
    confidence: 0.9,
  });
  const tie = { ...answer, probabilities: { a: 0.5, b: 0.5 }, confidence: undefined };
  assert.equal(validateChoice(tie, ["a", "b"]).confidence, null);
});

test("refusals, invalid choices and malformed distributions fail explicitly", () => {
  assert.throws(() => validateChoice({ type: "refusal" }, ["a", "b"]), /refusal/);
  for (const patch of [
    { type: "noul" },
    { choice: "other" },
    { confidence: -1 },
    { confidence: NaN },
    ...[
      null,
      [0.5, 0.5],
      { a: 1 },
      { a: 1, c: 0 },
      { a: 0, b: 1, c: 0 },
      { a: 0.4, b: 0.3 },
      { a: "0.5", b: 0.5 },
      { a: NaN, b: 1 },
      { a: -1, b: 2 },
    ].map((probabilities) => ({ probabilities })),
  ])
    assert.throws(() => validateChoice({ ...answer, ...patch }, ["a", "b"]), /Invalid Jev/);
});

test("reserves before sending, keeps real cost and respects the cap after reopening", async (t) => {
  const file = ledger(t);
  const mock = t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    assert.equal(url, DECISIONS_URL);
    assert.equal(init?.redirect, "error");
    const line = readFileSync(file, "utf8");
    assert.equal(JSON.parse(line).reservedUsd, 0.0027);
    assert.doesNotMatch(line, /test-key|private observation/);
    return Response.json({
      model: "typesafe/jev-1.13-20260917",
      answers: { act: answer },
      usage: { input_tokens: 1000, output_tokens: 0, cost: 0.000042 },
    });
  });
  const result = await createLive("test-key", file, 0.0027)(req);
  assert.deepEqual(result.answers.act, answer);
  assert.equal(result.usage.costUsd, 0.000042);
  assert.ok(result.latencyMs >= 0);
  await assert.rejects(createLive("test-key", file, 0.0027)(req), /budget cap/);
  assert.equal(mock.mock.callCount(), 1);
});

test("failed and malformed responses consume slots without retries", async (t) => {
  const file = ledger(t);
  const call = createLive("test-key", file, 0.0054);
  const replies = [new Response("private body", { status: 429 }), Response.json({ answers: [] })];
  const mock = t.mock.method(globalThis, "fetch", async () => replies.shift()!);
  await assert.rejects(call(req), { message: "Jev HTTP 429" });
  await assert.rejects(call(req), /no answers object/);
  await assert.rejects(call(req), /budget cap/);
  assert.equal(mock.mock.callCount(), 2);
});

test("invalid model, UTF-8 size and cap fail before reservation or fetch", async (t) => {
  const file = ledger(t);
  const mock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unexpected fetch");
  });
  const call = createLive("test-key", file, 1);
  assert.throws(() => createLive("test-key", file, NaN), /budget cap/);
  await assert.rejects(call({ ...req, model: "other" }), /model/);
  await assert.rejects(call({ ...req, state: "界".repeat(17_000) }), /bytes/);
  await assert.rejects(createLive("test-key", file, 0)(req), /budget cap/);
  assert.equal(existsSync(file), false);
  assert.equal(mock.mock.callCount(), 0);
});
