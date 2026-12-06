// Launch probes tell "could not reach / not ready / timed out" (exit 75: launch-park.sh checks again in place) from "reached,
// and the answer was wrong" (exit 1: configuration, parked after three): tools/probe-exit.ts, mixed-probe.ts softIsTransient.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LlmDeadlineError, LlmHttpError, LlmUnavailableError } from "./agent/llm.ts";
import { PROBE_TRANSIENT_EXIT, ProbeTally, probeExitCode, transientProbeError } from "./tools/probe-exit.ts";
import { runMixedProbe, softIsTransient } from "./tools/mixed-probe.ts";
import type { MixedIdentity } from "./agent/mixed-identity.ts";

test("transient: network errors, timeouts, 5xx, 429, 408, a client backing off; not 4xx refusals or other errors", () => {
  const fetchFailed = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  for (const e of [fetchFailed, new DOMException("t", "TimeoutError"), new Error("HTTP 503 from /health: down"), new Error("HTTP 429 from /x"), new LlmHttpError(502, "bad gateway"), new LlmDeadlineError(1, 1), new LlmUnavailableError("backing off")]) {
    assert.equal(transientProbeError(e), true, String(e));
  }
  for (const e of [new Error("HTTP 401 from /v1/models: bad key"), new Error("HTTP 404 from /v1/completions: model not found"), new LlmHttpError(400, "x"), new Error("B sha256 differs")]) {
    assert.equal(transientProbeError(e), false, String(e));
  }
});

test("exit codes: 0 passed, 75 only transient failures, 1 as soon as one answer was wrong", () => {
  assert.equal(probeExitCode(0, 0), 0);
  assert.equal(probeExitCode(2, 2), PROBE_TRANSIENT_EXIT);
  assert.equal(probeExitCode(2, 1), 1);
  const lines: string[] = [];
  const t = new ProbeTally((l) => lines.push(l));
  t.failOn("pod1: GET /health", new Error("HTTP 504 from /health"));
  assert.equal(t.exitCode, 75);
  assert.match(lines[0], /transient/);
  t.fail("pod2: identity differs");
  assert.equal(t.exitCode, 1);
});

test("mixed-probe: a pod not ready yet (vLLM starting, canary pending) is transient; another identity is configuration", async () => {
  assert.equal(softIsTransient("vLLM is starting"), true);
  assert.equal(softIsTransient("the mixer's canary is not passing (pending): weights may not reach the model"), true);
  assert.equal(softIsTransient("the mixer reports no worker status (an older mixer, or not dense)"), false);
  const pin = { set: "raw", poles: { O_high: "a".repeat(64) }, a0Sha256: "b".repeat(64), scalingVersion: "v1", scalingSha256: "c".repeat(64), isolationAudit: false } as unknown as MixedIdentity;
  const pods = [{ name: "p1", llm: "http://pod/v1", mixer: "http://pod/mixer" }];
  // unreachable: every failure transient
  const down = await runMixedProbe({ pods, pin, llmKey: "", mixerKey: "", fetchFn: (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as typeof fetch });
  assert.equal(down.exitCode, PROBE_TRANSIENT_EXIT, down.lines.join("\n"));
  // reached, vLLM still starting
  const starting = await runMixedProbe({ pods, pin, llmKey: "", mixerKey: "", fetchFn: (async () => new Response(JSON.stringify({ vllm: "starting", canary: { ok: false, state: "pending" } }), { status: 200 })) as typeof fetch });
  assert.ok(starting.failed > 0);
  // reached, and it serves other files (a hard mismatch): configuration
  const wrong = await runMixedProbe({ pods, pin, llmKey: "", mixerKey: "", fetchFn: (async () => new Response(JSON.stringify({ vllm: "up", ok: true, canary: { ok: true }, mode: "lora" }), { status: 200 })) as typeof fetch });
  assert.equal(wrong.exitCode, 1, wrong.lines.join("\n"));
});
