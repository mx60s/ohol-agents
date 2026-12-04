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
  assert.deepEqual(d.inconsistent, []);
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
  assert.deepEqual([e.server.mtsBirthCooldownMinSeconds, e.server.mtsBirthCooldownMaxSeconds], ["240", "300"]);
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

test("agents and server settings must agree: founders, the founders' grace and the Eve cooldown, the early cap", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const shared = path.join(dir, "shared.env");
    writeFileSync(shared, readFileSync(files.shared, "utf8").replace("INITIAL_EVES=6", "INITIAL_EVES=5").replace("FOUNDER_GRACE_YEARS=3", "FOUNDER_GRACE_YEARS=2"));
    const d = diffArms(shared, files.mixed, files.control);
    assert.deepEqual(d.unexpected, [], "both arms changed alike");
    assert.ok(d.inconsistent.some((x) => /INITIAL_EVES/.test(x)));
    assert.ok(d.inconsistent.some((x) => /FOUNDER_GRACE_YEARS/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the map seed and the founding spot are the recorded pair; the stream never calls a study pod", () => {
  const e = effective([files.shared, files.control]) as any;
  assert.equal(e.mapSeed, "818632245 2460700523");
  assert.deepEqual([e.server.forceEveLocationX, e.server.forceEveLocationY], ["-245", "100"]);
  assert.ok(e.config.narratorIntervalMs > 0 && e.config.directorIntervalMs > 0 && e.config.storyIntervalMs > 0 && e.config.fieldNotesIntervalMs > 0);
  assert.equal(e.config.overheadBaseUrl, "https://openrouter.ai/api/v1");
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const shared = path.join(dir, "shared.env");
    const text = readFileSync(files.shared, "utf8");
    writeFileSync(shared, text.replace("MAP_SEED=818632245 2460700523", "MAP_SEED=1206400121 3735928559"));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /no recorded founding spot/.test(x)));
    writeFileSync(shared, text.replace("OHOL_SETTING_forceEveLocationX=-245", "OHOL_SETTING_forceEveLocationX=-150"));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /not the one recorded/.test(x)));
    writeFileSync(shared, text.replace("OVERHEAD_BASE_URL=https://openrouter.ai/api/v1", "OVERHEAD_BASE_URL="));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /serving pod/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
