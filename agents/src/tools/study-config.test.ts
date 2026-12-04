// deploy/study: the two arms' effective configurations differ only in the allow-list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diffArms, effective, parseEnvFile } from "./study-config.ts";

const study = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../deploy/study");
const files = { shared: path.join(study, "shared.env"), mixed: path.join(study, "mixed.env"), control: path.join(study, "control.env") };

test("the study's settings files: mixed and control differ only in the arm switch, endpoints, keys, ports, paths and run id", () => {
  const d = diffArms(files.shared, files.mixed, files.control);
  assert.deepEqual(d.unexpected, []);
  assert.deepEqual(d.badArmKeys, []);
  assert.ok(d.allowed.some((x) => x.path === "config.studyArm"));
  assert.ok(d.compared > 150);
});

test("the shared settings are the study's: 2,000-token thinking in 4,000, six founders together, no new Eves, no regeneration, study genome", () => {
  const e = effective([files.shared, files.mixed]) as any;
  const c = e.config;
  assert.deepEqual([c.llmReasoningStyle, c.llmReasoningCap, c.llmReasoningMaxTokens, c.llmDecisionMaxTokens], ["vllm", true, 2000, 4000]);
  assert.deepEqual([c.initialEves, c.noNewEves, c.turnClock, c.promptBaseline, c.personalities], [6, true, true, "new", []]);
  assert.equal(c.studyArm, "mixed");
  assert.equal(c.genome.model, "study");
  assert.equal(e.regen.enabled, false);
  assert.equal(e.server.mtsEveScatterStartCount, "6");
  assert.equal(e.server.mtsForceEveSpread, "0");
  assert.equal(e.server.mtsTurnClock, "1");
  // the endgame settings of human-parity are in force
  assert.deepEqual([e.server.allowPeriodicPlacements, e.server.rocketEnabled, e.server.mtsNoHomelandBirthRule, e.server.mtsNoCurses, e.server.lineageLimitOtherLineHours], ["1", "1", "1", "1", "0"]);
  assert.match(e.mapSeed, /^\d+ \d+$/);
  assert.equal(c.llmApiKey, "<unset>", "keys are never read by the tool");
});

test("a play setting changed in one arm file, or a server setting, is caught", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const bad = path.join(dir, "control.env");
    writeFileSync(bad, readFileSync(files.control, "utf8") + "\nTRAIT_NOISE_SD=0.1\nOHOL_SETTING_maxPlayers=80\nAGENT_COUNT=30\n");
    const d = diffArms(files.shared, files.mixed, bad);
    const paths = d.unexpected.map((x) => x.path);
    for (const p of ["config.genome.noiseSd", "server.maxPlayers", "config.agentCount"]) assert.ok(paths.includes(p), p);
    assert.deepEqual(d.badArmKeys.sort(), ["control.env: AGENT_COUNT", "control.env: OHOL_SETTING_maxPlayers", "control.env: TRAIT_NOISE_SD"]);
    assert.deepEqual(parseEnvFile(bad).AGENT_COUNT, "30");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
