// OBS_LEGACY=1 restores the observation and system prompt of the commit before the human-parity work
// (branch integrate at 39c621d). The expected text in fixtures/legacy-obs.json was rendered by that
// commit (tools/legacy-fixtures.ts write, run in a checkout of it); here the same scenarios are rendered
// by this code in a child process with OBS_LEGACY=1 (the switch is read at startup) and compared byte for byte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures/legacy-obs.json");
const script = path.join(here, "../tools/legacy-fixtures.ts");

function renderWith(env: Record<string, string>) {
  const r = spawnSync(process.execPath, ["--import", "tsx", script, "check", fixture], {
    env: { ...process.env, TURN_CLOCK: "0", TIME_SCALE: "1", DECISION_CYCLE_MS: "8000", VIEW_RADIUS: "", PEOPLE_RADIUS: "", OBS_MAX_KINDS: "", OBS_MAX_PEOPLE: "", ...env },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as { name: string; observation: string; systemPrompt: string }[];
}

test("OBS_LEGACY=1: observations and the system prompt are byte-identical to the pre-parity commit on the stored camps", () => {
  const expected = JSON.parse(readFileSync(fixture, "utf8")) as { name: string; expected: { observation: string; systemPrompt: string } }[];
  const got = renderWith({ OBS_LEGACY: "1" });
  assert.equal(got.length, expected.length);
  expected.forEach((e, i) => {
    assert.equal(got[i].observation, e.expected.observation, e.name);
    assert.equal(got[i].systemPrompt, e.expected.systemPrompt, e.name);
  });
  // and the switch matters: without it the same camps render differently
  const now = renderWith({ OBS_LEGACY: "0" });
  assert.notEqual(now[0].observation, expected[0].expected.observation);
  assert.match(now[0].observation, /== THINGS \(within 8, nearest first\) ==/);
});

test("env settings: VIEW_RADIUS, PEOPLE_RADIUS and the listing caps change the observation", () => {
  const [a] = renderWith({ VIEW_RADIUS: "5", PEOPLE_RADIUS: "3", OBS_MAX_KINDS: "4", OBS_MAX_PEOPLE: "2" });
  assert.match(a.observation, /== THINGS \(within 5, nearest first\) ==/);
  assert.equal((a.observation.split("== THINGS")[1].split("\n\n")[0].match(/^- (?!\.\.\.)/gm) ?? []).length, 4);
  assert.match(a.observation, /^- \.\.\.and \d+ more kinds$/m);
  assert.equal((a.observation.split("== PEOPLE ==")[1].split("\n\n")[0].match(/^- (?!\.\.\.)/gm) ?? []).length, 2);
});
