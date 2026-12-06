// Fault injection (tools/fault-inject.ts) as a test: a small world of real agents on the fake TCP game server, the fake
// model provider, and each failure in turn, each on a fresh world. The world must freeze (with no bound for a transport
// failure; for a life's own failure at most its bound, then go on without that life), resume, keep every life intact, and
// flag lives only as the validity rule says. model-errors-all (the provider outage pause, with its real backoff) runs from
// the CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CASE_NAMES, runFaultCases } from "./tools/fault-inject.ts";

test("fault injection: every failure freezes the world cleanly (bounded only for a life's own failure), it resumes, lives stay intact, flags follow the rule", { timeout: 900_000 }, async () => {
  const results = await runFaultCases(CASE_NAMES.filter((n) => n !== "model-errors-all"), (r) => { if (!r.ok) console.log(`FAULT CASE ${r.name}: ${r.problems.join("; ")}`); });
  const bad = results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.problems.join("; ")}`);
  assert.deepEqual(bad, []);
  const kill9 = results.find((r) => r.name === "server-kill9")!;
  assert.ok(Object.values(kill9.flagged).length >= 1 && Object.values(kill9.flagged).every((why) => why.includes("restored-changed")), "a rollback flags the lives it changed");
  const one = results.find((r) => r.name === "single-agent-permanent")!;
  assert.deepEqual(Object.values(one.flagged), [["missed-turns"]], "the life the world went on without is flagged for its missed turns, nobody else");
});
