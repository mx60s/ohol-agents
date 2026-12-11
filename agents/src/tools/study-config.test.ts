// deploy/study: the two arms' effective configurations differ only in the allow-list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diffArms, diffRuns, effective, parseEnvFile } from "./study-config.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { writeRunSettings } from "../runsettings.ts";
import { config } from "../config.ts";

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

test("the shared settings are the study's: ordinary turns without thinking (no cut), thinking turns, the control on plain base, six founders together, no new Eves, no regeneration, study genome", () => {
  const e = effective([files.shared, files.mixed]) as any;
  const c = e.config;
  assert.deepEqual([c.llmReasoningStyle, c.llmReasoningCap, c.llmReasoningMaxTokens, c.llmDecisionMaxTokens, c.llmMaxTokens], ["vllm", true, 600, 4000, 4000]);
  assert.deepEqual([c.llmThinkCut, c.llmOrdinaryThinking, c.llmReplyMaxTokens], ["hard", "off", 400]);
  assert.deepEqual([c.memoryYears, c.memoryYearThinking], [true, false]);
  assert.equal((effective([]) as any).config.memoryYearThinking, true, "the unset annual-memory mode preserves older runs");
  assert.equal(c.controlAdapter, null, "the mixed world records no control adapter");
  assert.equal((effective([files.shared, files.control]) as any).config.controlAdapter, null, "the control runs plain base");
  assert.equal(c.promptThinkingLimit, false);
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

test("the fresh world's first game second and the lockstep admission timing are compared between the arms", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const d0 = diffArms(files.shared, files.mixed, files.control);
    const e = effective([files.shared, files.control]) as { config: Record<string, any> };
    assert.equal(e.config.studyGameStartS, 1796688000);
    assert.deepEqual(e.config.gameAdmissions, { joinStaggerMs: 90_000, respawnDelayMinMs: 30_000, respawnDelayMaxMs: 90_000, familyRoomMaxHoldMs: 0, eveMinGapMs: 300_000 });
    assert.deepEqual(d0.unexpected, []);
    const bad = path.join(dir, "control.env");
    writeFileSync(bad, readFileSync(files.control, "utf8") + "\nSTUDY_GAME_START_S=1796688600\nJOIN_STAGGER_GAME_S=60\nRESPAWN_DELAY_MIN_GAME_S=20\nRESPAWN_DELAY_MAX_GAME_S=80\nEVE_MIN_GAP_GAME_S=200\nFAMILY_ROOM_MAX_HOLD_GAME_S=30\n");
    const d = diffArms(files.shared, files.mixed, bad);
    const paths = d.unexpected.map((x) => x.path);
    for (const p of ["config.studyGameStartS", "config.gameAdmissions.joinStaggerMs", "config.gameAdmissions.respawnDelayMinMs", "config.gameAdmissions.respawnDelayMaxMs", "config.gameAdmissions.eveMinGapMs", "config.gameAdmissions.familyRoomMaxHoldMs"]) assert.ok(paths.includes(p), p);
    assert.equal(d.badArmKeys.length, 6);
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
  assert.deepEqual([e.server.forceEveLocationX, e.server.forceEveLocationY], ["-300", "470"]);
  assert.ok(e.config.narratorIntervalMs > 0 && e.config.directorIntervalMs > 0 && e.config.storyIntervalMs > 0 && e.config.fieldNotesIntervalMs > 0);
  assert.equal(e.config.overheadBaseUrl, "https://openrouter.ai/api/v1");
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const shared = path.join(dir, "shared.env");
    const text = readFileSync(files.shared, "utf8");
    writeFileSync(shared, text.replace("MAP_SEED=818632245 2460700523", "MAP_SEED=1206400121 3735928559"));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /no recorded founding spot/.test(x)));
    writeFileSync(shared, text.replace("OHOL_SETTING_forceEveLocationX=-300", "OHOL_SETTING_forceEveLocationX=-150"));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /not the one recorded/.test(x)));
    writeFileSync(shared, text.replace("OVERHEAD_BASE_URL=https://openrouter.ai/api/v1", "OVERHEAD_BASE_URL="));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /serving pod/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run-world.sh starts from an empty environment: a stray MAX_LIVES or OHOL_SETTING_* in the calling shell never reaches the world", () => {
  const r = spawnSync("bash", [path.join(study, "run-world.sh"), "control", "--print-env"], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MAX_LIVES: "5", DECISION_INTERVAL_MS: "1", OHOL_SETTING_maxPlayers: "3", EXTINCT_GRACE_S: "1" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const keys = r.stdout.trim().split("\n").map((l) => l.split("=")[0]);
  for (const k of ["MAX_LIVES", "DECISION_INTERVAL_MS", "OHOL_SETTING_maxPlayers", "EXTINCT_GRACE_S"]) assert.ok(!keys.includes(k), k);
  for (const k of ["AGENT_COUNT", "STUDY_ARM", "MAP_SEED", "STUDY_COMMIT", "STUDY_SETTINGS_SHA256", "PATH", "OHOL_NO_DOTENV"]) assert.ok(keys.includes(k), k);
  // start.sh is pointed at this checkout, never /app, /opt/ohol or a hot-update override
  const repo = path.resolve(study, "../..");
  // the control world runs on Fly with the image's game server (control.env STUDY_OHOL_BUILD=/opt/ohol); the code paths are the checkout's
  for (const [k, v] of [["IMAGE_APP_DIR", repo], ["AGENTS_DIR", `${repo}/agents`], ["SERVER_DIR", `${repo}/server`], ["VIEWER_DIST", `${repo}/viewer/dist`], ["OHOL_BUILD", "/opt/ohol"]])
    assert.ok(r.stdout.includes(`\n${k}=${v}\n`), `${k}=${v}`);
  // the mixed world runs on Fly too (fly.mixed.toml), with the image's game server
  const m = spawnSync("bash", [path.join(study, "run-world.sh"), "mixed", "--print-env"], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" }, encoding: "utf8" });
  assert.ok(m.stdout.includes("\nOHOL_BUILD=/opt/ohol\n"), m.stderr);
  // without STUDY_OHOL_BUILD (pilot.env on the laptop empties it) the server comes from the checkout's .ohol-build
  const lap = spawnSync("bash", [path.join(study, "run-world.sh"), "mixed", "--print-env"], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", EXTRA_ENV_FILE: path.join(study, "pilot.env") }, encoding: "utf8" });
  assert.ok(lap.stdout.includes(`\nOHOL_BUILD=${repo}/.ohol-build\n`), lap.stderr);
  assert.doesNotMatch(r.stdout, /STUDY_ALLOW_DIRTY/);
  assert.match(r.stdout, /OPENROUTER_API_KEY_FILE=<set>/);
});

test("a run's recorded settings (settings.json): commit, server binary digest, the run dir's real server settings; two runs compared", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "runset-"));
  try {
    const mk = async (name: string, envOver: Record<string, string>, ini: Record<string, string>) => {
      const world = path.join(dir, name, "world");
      mkdirSync(path.join(world, "settings"), { recursive: true });
      for (const [k, v] of Object.entries(ini)) writeFileSync(path.join(world, "settings", `${k}.ini`), v);
      writeFileSync(path.join(world, "OneLifeServer"), `binary built on ${name}`);
      writeFileSync(path.join(world, "mtsPatches.txt"), `aa  a.patch\nsource OneLife ${envOver.ONELIFE ?? "1".repeat(40)}\ndigest d\nbinary x\n`);
      writeFileSync(path.join(world, "biomeRandSeed.txt"), "818632245 2460700523");
      const runDir = path.join(dir, name, "run");
      mkdirSync(runDir, { recursive: true });
      await writeRunSettings(runDir, { ...config, pods: { pods: [], explicit: false } } as never, { PATH: "/bin", WORLD_DIR: world, STUDY_COMMIT: "abc123", LLM_API_KEY: "secret-value", ...envOver });
      return path.join(runDir, "settings.json");
    };
    const a = await mk("a", { STUDY_ARM: "mixed" }, { maxPlayers: "50", mtsEveScatterStartCount: "6" });
    const b = await mk("b", { STUDY_ARM: "control", MAX_LIVES: "5" }, { maxPlayers: "80", mtsEveScatterStartCount: "6" });
    const rec = JSON.parse(readFileSync(a, "utf8"));
    assert.equal(rec.commit, "abc123");
    assert.match(rec.serverBinarySha256, /^[0-9a-f]{64}$/);
    assert.equal(rec.effective.server.maxPlayers, "50", "read from the world's own settings dir");
    assert.equal(rec.effective.mapSeed, "818632245 2460700523");
    assert.equal(rec.env.LLM_API_KEY, "set", "keys never recorded");
    assert.ok(!readFileSync(a, "utf8").includes("secret-value"));
    const d = diffRuns(a, b);
    const paths = d.unexpected.map((x) => x.path);
    assert.ok(paths.includes("env.MAX_LIVES"), JSON.stringify(paths));
    assert.ok(paths.includes("effective.server.maxPlayers"));
    assert.ok(d.allowed.some((x) => x.path === "env.STUDY_ARM") === false && !paths.includes("env.STUDY_ARM"), "the arm switch may differ");
    assert.ok(!paths.some((p) => /serverBinarySha256|binary/.test(p)), "binaries built in different places are listed, not compared");
    assert.ok(d.notes.some((n) => /A: server binary [0-9a-f]{64}; sources \{"OneLife":"1{40}"\}/.test(n)), JSON.stringify(d.notes));
    assert.deepEqual(rec.serverPatches.sources, { OneLife: "1".repeat(40) });
    // a real source difference is caught
    const c = await mk("c", { STUDY_ARM: "control", ONELIFE: "9".repeat(40) }, { maxPlayers: "50", mtsEveScatterStartCount: "6" });
    assert.ok(diffRuns(a, c).unexpected.some((x) => x.path === "serverPatches.sources.OneLife"), JSON.stringify(diffRuns(a, c).unexpected));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the thinking-limit line: off by default; on, one factual line from the budget, identical in both arms", async () => {
  const { systemPromptFor, thinkingLimitLine } = await import("../agent/prompt.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const off = [effective([files.shared, files.mixed]), effective([files.shared, files.control])].map((e: any) => systemPromptFor(e.config));
    assert.equal(off[0], off[1]);
    assert.doesNotMatch(off[0], /thinking before each reply/);
    const shared = path.join(dir, "shared.env");
    // the thinking-limit line needs thinking ordinary turns (the start refuses it with LLM_ORDINARY_THINKING=off)
    writeFileSync(shared, readFileSync(files.shared, "utf8").replace("PROMPT_THINKING_LIMIT=0", "PROMPT_THINKING_LIMIT=1").replace("LLM_ORDINARY_THINKING=off", "LLM_ORDINARY_THINKING=on"));
    const on = [effective([shared, files.mixed]), effective([shared, files.control])].map((e: any) => systemPromptFor(e.config));
    assert.equal(on[0], on[1], "both arms get identical text");
    assert.equal(thinkingLimitLine(600), "Your thinking before each reply is limited to 600 tokens.");
    assert.ok(on[0].endsWith("\n\nYour thinking before each reply is limited to 600 tokens."));
    assert.equal(on[0], `${off[0]}\n\n${thinkingLimitLine(600)}`, "only the line is added");
    assert.deepEqual(diffArms(shared, files.mixed, files.control).unexpected, []);
    writeFileSync(shared, readFileSync(files.shared, "utf8").replace("LLM_MAX_TOKENS=4000", "LLM_MAX_TOKENS=2000"));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /LLM_MAX_TOKENS/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the founders' tiles: spot + server offsets = STUDY_FOUNDER_TILES = the tiles checked on the seed", () => {
  const e = effective([files.shared, files.mixed]) as any;
  assert.equal(e.founderTiles, "-300,470;-295,470;-296,466;-300,465;-304,466;-304,472");
  assert.equal(e.server.mtsFounderOffsets, "0,0;5,0;4,-4;0,-5;-4,-4;-4,2");
  const t = e.founderTiles.split(";").map((p: string) => p.split(",").map(Number));
  for (let i = 0; i < t.length; i++) for (let j = i + 1; j < t.length; j++) {
    const d = Math.hypot(t[i][0] - t[j][0], t[i][1] - t[j][1]);
    assert.ok(d >= 3 && d <= 10, `founders ${i} and ${j} are ${d.toFixed(1)} apart`);
  }
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const shared = path.join(dir, "shared.env");
    writeFileSync(shared, readFileSync(files.shared, "utf8").replace("OHOL_SETTING_mtsFounderOffsets=0,0;5,0;", "OHOL_SETTING_mtsFounderOffsets=0,0;6,0;"));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /mtsFounderOffsets/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model call limits: the study's fit (one 30 s attempt, no re-send after a timeout); a misfit is caught", () => {
  const c = (effective([files.shared, files.mixed]) as any).config;
  assert.deepEqual([c.llmCallDeadlineMs, c.llmAttemptTimeoutMs, c.llmTimeoutRetries, c.turnDecideTimeoutMs, c.llmCallLimitProblems], [30_000, 30_000, 0, 30_000, []]);
  assert.equal(c.thinkDeadlineMs, 120_000, "a thinking turn keeps its own deadline");
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const shared = path.join(dir, "shared.env");
    writeFileSync(shared, readFileSync(files.shared, "utf8").replace("LLM_TIMEOUT_RETRIES=0", "LLM_TIMEOUT_RETRIES=2"));
    // the child process refuses to start with STUDY_ARM set: the dump fails
    assert.throws(() => diffArms(shared, files.mixed, files.control), /model call limits don't fit together/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the distress monitor's settings are shared: smtp and the outbox with the mail account, password and address as files (none committed), phrase threshold 40, judge off the study pods", () => {
  const d = diffArms(files.shared, files.mixed, files.control);
  assert.deepEqual(d.unexpected, []);
  assert.deepEqual(d.inconsistent, []);
  const e = effective([files.shared, files.mixed]) as any;
  const m = e.monitor;
  assert.deepEqual(m.transports, ["smtp", "file"]);
  assert.equal(m.repeatPhraseCount, 40);
  assert.equal(m.baseUrl, "https://openrouter.ai/api/v1");
  for (const k of ["SMTP_USER_FILE", "SMTP_PASS_FILE", "ALERT_EMAIL_TO_FILE"]) assert.equal(e.secrets[k], "file", k);
  for (const k of ["smtpPass", "emailTo", "smtpUser"]) assert.match(m[k], /^<(un)?set>$/, `${k} recorded only as set/unset`);
  for (const f of [files.shared, files.mixed, files.control]) assert.doesNotMatch(readFileSync(f, "utf8"), /@[a-z0-9-]+\.[a-z]{2,}/i, "no address committed");
  assert.match(m.pauseCommand, /^fly ssh console -a artificial-selection-mixed -C "touch \/data\/logs\/research\/pause.flag"$/);
  assert.ok(d.allowed.some((x) => x.path === "monitor.pauseCommand"));
  // a file-only transport is refused unless accepted explicitly; smtp without its files is refused
  const dir = mkdtempSync(path.join(tmpdir(), "mail-"));
  try {
    const sh = path.join(dir, "shared.env");
    writeFileSync(sh, readFileSync(files.shared, "utf8").replace("MONITOR_EMAIL=smtp,file", "MONITOR_EMAIL=file"));
    assert.ok(diffArms(sh, files.mixed, files.control).inconsistent.some((x) => /MONITOR_EMAIL is file-only/.test(x)));
    writeFileSync(sh, readFileSync(files.shared, "utf8").replace("MONITOR_EMAIL=smtp,file", "MONITOR_EMAIL=file").replace("ALLOW_FILE_ONLY_ALERTS=0", "ALLOW_FILE_ONLY_ALERTS=1"));
    assert.deepEqual(diffArms(sh, files.mixed, files.control).inconsistent, []);
    const arm = path.join(dir, "mixed.env");
    writeFileSync(arm, readFileSync(files.mixed, "utf8").split("\n").filter((l) => !l.startsWith("SMTP_PASS_FILE=")).join("\n"));
    assert.ok(diffArms(files.shared, arm, files.control).inconsistent.some((x) => /mixed\.env: MONITOR_EMAIL has smtp but SMTP_PASS_FILE is not set/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mail settings: addresses and credentials from files; a missing mail file refuses the launch; refusal alerts are rate-limited", async () => {
  const { monitorSettings } = await import("../monitor/settings.ts");
  const { launchAlertDue, refusalReason } = await import("./launch-alert.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "mailfiles-"));
  try {
    writeFileSync(path.join(dir, "to"), "owner@example.org\n");
    writeFileSync(path.join(dir, "pass"), "app-password\n");
    const s = monitorSettings({ ALERT_EMAIL_TO_FILE: path.join(dir, "to"), SMTP_PASS_FILE: path.join(dir, "pass"), SMTP_USER: "box@example.org", MONITOR_EMAIL: "smtp,file" });
    assert.deepEqual([s.emailTo, s.smtpPass, s.smtpUser, s.emailFrom], ["owner@example.org", "app-password", "box@example.org", "box@example.org"]);
    const run = (env: Record<string, string>) => spawnSync("bash", [path.join(study, "launch-checks.sh"), "/nonexistent", "/n", "/n"], { env: { ...process.env, ...env }, encoding: "utf8" });
    const missing = run({ MAIL_SMTP_PASS_FILE: path.join(dir, "nope") });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /SMTP_PASS_FILE=.*nope is missing or empty: the alerts would reach nobody \(on Fly: set the secret SMTP_PASS_B64/);
    assert.doesNotMatch(run({ MAIL_SMTP_PASS_FILE: path.join(dir, "pass"), MAIL_ALERT_EMAIL_TO_FILE: path.join(dir, "to") }).stderr, /missing or empty/);
    // at most one an hour for the same reason; a new reason after 10 minutes
    const t0 = 1_000_000_000;
    let st = launchAlertDue(null, "A", t0);
    assert.equal(st.send, true);
    st = launchAlertDue(st.state, "A", t0 + 5 * 60_000);
    assert.deepEqual([st.send, st.state.suppressed], [false, 1]);
    assert.equal(launchAlertDue(st.state, "B", t0 + 5 * 60_000).send, false, "a new reason within 10 minutes waits");
    assert.equal(launchAlertDue(st.state, "B", t0 + 11 * 60_000).send, true);
    assert.equal(launchAlertDue(st.state, "A", t0 + 61 * 60_000).send, true);
    assert.equal(refusalReason("a\n\nb\nc"), "a\nb\nc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launch checks: uncommitted changes, a hot-update override, or a server built from other patches refuse the start", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "launch-"));
  const run = (repo: string, build: string, appRoot: string) => spawnSync("bash", [path.join(study, "launch-checks.sh"), repo, build, appRoot], { encoding: "utf8" });
  const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" });
  try {
    const repo = path.join(dir, "repo");
    mkdirSync(path.join(repo, "server", "patches"), { recursive: true });
    writeFileSync(path.join(repo, "server", "patches", "a.patch"), "A\n");
    writeFileSync(path.join(repo, "server", "patches", "b.patch"), "B\n");
    writeFileSync(path.join(repo, "server", "sources.env"), "ONELIFE_COMMIT=1111111111111111111111111111111111111111\nMINORGEMS_COMMIT=2222222222222222222222222222222222222222\nDATA_COMMIT=3333333333333333333333333333333333333333\n");
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "x");
    const build = path.join(dir, "build");
    mkdirSync(path.join(build, "OneLife", "server"), { recursive: true });
    writeFileSync(path.join(build, "OneLife", "server", "OneLifeServer"), "#!/bin/sh\n", { mode: 0o755 });
    // the list server/build.sh writes
    const lines = spawnSync("bash", ["-c", `cd ${repo}/server/patches && for p in *.patch; do printf '%s  %s\\n' "$( (sha256sum 2>/dev/null || shasum -a 256) < "$p" | cut -d' ' -f1)" "$p"; done`], { encoding: "utf8" }).stdout;
    const sources = "source minorGems 2222222222222222222222222222222222222222\nsource OneLife 1111111111111111111111111111111111111111\nsource OneLifeData7 3333333333333333333333333333333333333333\n";
    const bin = path.join(build, "OneLife", "server", "OneLifeServer");
    const binSha = () => createHash("sha256").update(readFileSync(bin)).digest("hex");
    const list = path.join(build, "OneLife", "server", "mtsPatches.txt");
    const appRoot = path.join(dir, "app");
    // a list from before the binary digest: refused (can't tell the binary is the one built from it)
    writeFileSync(list, lines + sources + "digest x\n");
    const old = run(repo, build, appRoot);
    assert.equal(old.status, 1);
    assert.match(old.stderr, /no binary digest/);
    // patches only, without the sources it was built from (a build from before the source pins): refused
    writeFileSync(list, lines + `digest x\nbinary ${binSha()}\n`);
    assert.match(run(repo, build, appRoot).stderr, /not built from this checkout's patches and pinned sources/);
    // built from another OneLife commit: refused
    writeFileSync(list, lines + sources.replace("source OneLife " + "1".repeat(40), "source OneLife " + "9".repeat(40)) + `digest x\nbinary ${binSha()}\n`);
    assert.match(run(repo, build, appRoot).stderr, /not built from this checkout's patches and pinned sources/);
    writeFileSync(list, lines + sources + `digest x\nbinary ${binSha()}\n`);
    const ok = run(repo, build, appRoot);
    assert.equal(ok.status, 0, ok.stderr);
    // an old binary beside a new list (a rebuild that failed after the list was written; or the binary replaced)
    writeFileSync(bin, "#!/bin/sh\n# other build\n", { mode: 0o755 });
    const mismatch = run(repo, build, appRoot);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /digest differs/);
    writeFileSync(list, lines + sources + `digest x\nbinary ${binSha()}\n`);
    assert.match(ok.stdout, /^commit [0-9a-f]{40}\npatches [0-9a-f]{64}$/m);
    // a patch the binary wasn't built with
    writeFileSync(path.join(repo, "server", "patches", "c.patch"), "C\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "y");
    const stale = run(repo, build, appRoot);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /not built from this checkout's patches and pinned sources/);
    // a source pin left unfilled: refused
    writeFileSync(path.join(repo, "server", "sources.env"), "ONELIFE_COMMIT=FILL_AT_STAGING\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "z");
    assert.match(run(repo, build, appRoot).stderr, /does not pin every game server source/);
    // uncommitted changes (no bypass)
    writeFileSync(path.join(repo, "dirty.txt"), "x");
    const dirty = spawnSync("bash", [path.join(study, "launch-checks.sh"), repo, build, appRoot], { encoding: "utf8", env: { ...process.env, STUDY_ALLOW_DIRTY: "1" } });
    assert.equal(dirty.status, 1);
    assert.match(dirty.stderr, /uncommitted changes/);
    rmSync(path.join(repo, "dirty.txt"));
    // a hot-update override
    mkdirSync(path.join(appRoot, "current"), { recursive: true });
    const over = run(repo, build, appRoot);
    assert.equal(over.status, 1);
    assert.match(over.stderr, /hot-update override/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a local .env can't reach a study world (OHOL_NO_DOTENV=1 required); malformed founder offsets refuse the start", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const shared = path.join(dir, "shared.env");
    const text = readFileSync(files.shared, "utf8");
    writeFileSync(shared, text.replace("OHOL_NO_DOTENV=1", "OHOL_NO_DOTENV=0"));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /OHOL_NO_DOTENV=1 is required/.test(x)));
    writeFileSync(shared, text.replace("OHOL_SETTING_mtsFounderOffsets=0,0;5,0;", "OHOL_SETTING_mtsFounderOffsets=0,0;5;0;"));
    assert.ok(diffArms(shared, files.mixed, files.control).inconsistent.some((x) => /mtsFounderOffsets .* is malformed/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server/build.sh removes the patch list before the build and writes it (with the binary's digest) only after make succeeds", () => {
  const sh = readFileSync(path.join(study, "..", "..", "server", "build.sh"), "utf8");
  const at = (needle: string) => {
    const i = sh.indexOf(needle);
    assert.ok(i >= 0, `build.sh has ${needle}`);
    return i;
  };
  const rm = at('rm -f "$LIST"'), make = at('make -j"$JOBS"'), check = at("[ -x OneLifeServer ]"), write = at('mv "$LIST.tmp" "$LIST"');
  assert.ok(rm < make && make < check && check < write, "list removed, then make, then the binary checked, then the list written");
  assert.match(sh, /echo "binary \$\(filesha OneLifeServer\)"/);
  assert.match(sh, /^set -euo pipefail$/m, "a failed make stops the script before the list is written");
});

test("study-diff: an arm without a control token file is inconsistent (the owner pause would refuse everyone)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tok-"));
  try {
    const strip = (f: string) => {
      const out = path.join(dir, f);
      writeFileSync(out, readFileSync(path.join(study, f), "utf8").split("\n").filter((l) => !l.startsWith("CONTROL_TOKEN_FILE=")).join("\n"));
      return out;
    };
    const d = diffArms(path.join(study, "shared.env"), path.join(study, "mixed.env"), strip("control.env"));
    assert.ok(d.inconsistent.some((x) => /control\.env: no control token/.test(x)), JSON.stringify(d.inconsistent));
    assert.ok(!d.inconsistent.some((x) => /mixed\.env: no control token/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("thinking turns: on in both arms with the same settings; a THINK_* in one arm file is caught", () => {
  const c = (effective([files.shared, files.control]) as any).config;
  assert.deepEqual(
    [c.thinkTurn, c.thinkTurns, c.thinkTokens, c.thinkAnswerTokens, c.thinkCooldownTurns, c.thinkMaxConcurrent, c.thinkDeadlineMs, c.thinkModel, c.thinkRememberMax],
    [true, 6, 1400, 500, 25, 0, 120_000, "route", 2],
  );
  assert.deepEqual([c.llmOrdinaryThinking, c.llmReplyMaxTokens, c.thinkHint, c.thinkHintText], ["off", 400, true, 'When you have finished something and are not sure what to do next, you can spend this turn deep in thought ("think").']);
  const dir = mkdtempSync(path.join(tmpdir(), "study-"));
  try {
    const bad = path.join(dir, "control.env");
    writeFileSync(bad, readFileSync(files.control, "utf8") + "\nTHINK_TOKENS=900\nTHINK_TURNS=4\nLLM_ORDINARY_THINKING=on\nTHINK_HINT=0\nMEMORY_YEAR_THINKING=1\n");
    const d = diffArms(files.shared, files.mixed, bad);
    const paths = d.unexpected.map((x) => x.path);
    for (const p of ["config.thinkTokens", "config.thinkTurns", "config.llmOrdinaryThinking", "config.thinkHint", "config.memoryYearThinking"]) assert.ok(paths.includes(p), p);
    // off with the sentence cut still in shared.env: refused, not silently ignored
    const cut = path.join(dir, "mixed.env");
    writeFileSync(cut, readFileSync(files.mixed, "utf8") + "\nLLM_THINK_CUT=sentence\n");
    assert.throws(() => effective([files.shared, cut]), /no thought to cut/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the mixed arm's pinned identity: recorded only in the mixed world (allowed to differ), all ten poles, of MIXER_SET; missing or incomplete pins are caught", () => {
  const d = diffArms(files.shared, files.mixed, files.control);
  assert.ok(d.allowed.some((x) => x.path.startsWith("config.mixedIdentity")));
  const m = (effective([files.shared, files.mixed]) as any).config;
  assert.equal(m.mixerSet, "raw", "the study uses the raw adapters");
  assert.equal(m.mixedIdentity.set, "raw");
  assert.equal(Object.keys(m.mixedIdentity.poles).length, 10);
  assert.match(m.mixedIdentity.a0Sha256, /^[0-9a-f]{64}$/);
  assert.match(m.mixedIdentity.scalingSha256, /^[0-9a-f]{64}$/);
  assert.ok(m.mixedIdentity.scalingVersion);
  assert.equal((effective([files.shared, files.control]) as any).config.mixedIdentity, null, "the control world records none");
  const dir = mkdtempSync(path.join(tmpdir(), "mixpin-"));
  try {
    const edit = (f: (l: string) => string | null) => {
      const out = path.join(dir, `shared-${Math.random()}.env`);
      writeFileSync(out, readFileSync(files.shared, "utf8").split("\n").map(f).filter((l): l is string => l != null).join("\n"));
      return out;
    };
    const none = diffArms(edit((l) => (l.startsWith("MIXED_POLES_B_SHA256=") ? "MIXED_POLES_B_SHA256=" : l)), files.mixed, files.control);
    assert.ok(none.inconsistent.some((x) => /mixed\.env: STUDY_ARM=mixed without a pinned adapter identity/.test(x)), JSON.stringify(none.inconsistent));
    assert.ok(!none.inconsistent.some((x) => /control\.env/.test(x)), "the control arm doesn't need it");
    const nine = diffArms(edit((l) => (l.startsWith("MIXED_POLES_B_SHA256=") ? l.replace(/,O_low:[0-9a-f]{64}/, "").replace(/,O_high:[0-9a-f]{64}/, "") : l)), files.mixed, files.control);
    assert.ok(nine.inconsistent.some((x) => /MIXED_POLES_B_SHA256 pins 8 poles/.test(x)), JSON.stringify(nine.inconsistent));
    assert.throws(() => effective([edit((l) => (l.startsWith("MIXED_A0_SHA256=") ? "MIXED_A0_SHA256=xyz" : l)), files.control]), /MIXED_A0_SHA256/, "a malformed pin stops either start");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy scripts never put a key on a command line (curl bearer headers, --api-key)", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const root = path.resolve(study, "..");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = path.join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (f.endsWith(".sh")) files.push(p);
    }
  };
  walk(root);
  assert.ok(files.length > 5);
  for (const f of files) {
    const t = readFileSync(f, "utf8");
    assert.doesNotMatch(t, /-H "[Aa]uthorization: Bearer \$/, f);
    assert.doesNotMatch(t, /--api-key "?\$/, f);
  }
});

test("launch-checks.sh refuses an arm file whose pod id is still the placeholder", () => {
  for (const env of [{ CUT_BASE: "https://CONTROL_POD_1-8000.proxy.runpod.net/v1" }, { CUT_PODS: '[{"name":"mixed1","llm":"https://MIXED_POD_1-8000.proxy.runpod.net/v1"}]' }]) {
    const r = spawnSync("bash", [path.join(study, "launch-checks.sh"), "/nonexistent", "/nonexistent", "/nonexistent"], { env: { ...process.env, ...env }, encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /placeholder pod id/);
  }
});

test("launch-checks.sh refuses to play a new run on an old game world, and any world on other land", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "worldcheck-"));
  try {
    const world = path.join(dir, "world"), logs = path.join(dir, "logs");
    mkdirSync(world, { recursive: true });
    mkdirSync(path.join(logs, "research"), { recursive: true });
    const run = (extra: Record<string, string> = {}) =>
      spawnSync("bash", [path.join(study, "launch-checks.sh"), "/nonexistent", "/nonexistent", "/nonexistent"], {
        env: { ...process.env, WORLD_CHECK_DIR: world, WORLD_MAP_SEED: "818632245 2460700523", WORLD_RUN_ID: "study-control", ADAPTER_LOG_DIR: logs, ...extra }, encoding: "utf8",
      });
    assert.doesNotMatch(run().stderr, /game world/, "an empty world dir is fine");
    writeFileSync(path.join(world, "map.db"), "x");
    writeFileSync(path.join(world, "eve.db"), "x");
    const fresh = run();
    assert.equal(fresh.status, 1);
    assert.match(fresh.stderr, /already holds a game world \(eve\.db map\.db \) but no run of RUN_ID=study-control is being resumed.*Move the world aside/);
    // this RUN_ID's run is being resumed: its world is expected
    writeFileSync(path.join(logs, "research", "current-run.json"), JSON.stringify({ runId: "study-control-r1-abc", runCount: 1, halted: false }, null, 2));
    assert.doesNotMatch(run().stderr, /game world/);
    assert.match(run({ ADAPTER_NEW_RUN: "1" }).stderr, /already holds a game world/, "NEW_RUN=1: a new run on the old world is refused");
    writeFileSync(path.join(logs, "research", "current-run.json"), JSON.stringify({ runId: "study-control-r1-abc", halted: true }));
    assert.match(run().stderr, /already holds a game world/, "a halted run is not resumed");
    writeFileSync(path.join(logs, "research", "current-run.json"), JSON.stringify({ runId: "dev-r3-x", halted: false }));
    assert.match(run().stderr, /already holds a game world/, "another RUN_ID's world (a dev world on the volume)");
    // other land: refused even when resuming
    writeFileSync(path.join(logs, "research", "current-run.json"), JSON.stringify({ runId: "study-control-r1-abc", halted: false }));
    writeFileSync(path.join(world, "biomeRandSeed.txt"), "1 2");
    assert.match(run().stderr, /terrain seed 1 2.*not MAP_SEED=818632245 2460700523/);
    rmSync(world, { recursive: true, force: true });
    mkdirSync(world);
    writeFileSync(path.join(world, "playerSaves.txt"), "x");
    rmSync(path.join(logs, "research", "current-run.json"));
    assert.match(run().stderr, /already holds a game world \(playerSaves\.txt \)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fly-deploy.sh: the control app only with --allow-control; a placeholder pod id in the world's effective files refuses (it would refuse to start in a loop)", (t) => {
  // a fake fly first on PATH: the script must never reach the real CLI from a test (pilot.env may hold a real pod id)
  const fake = mkdtempSync(path.join(tmpdir(), "fakefly-"));
  const flyLog = path.join(fake, "calls.log");
  writeFileSync(path.join(fake, "fly"), `#!/usr/bin/env bash\necho "$*" >> "${flyLog}"\nif [ "$1 $2" = "machine list" ]; then echo "[]"; fi\nexit 0\n`, { mode: 0o755 });
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  const deploy = (...args: string[]) => spawnSync("bash", [path.join(study, "fly-deploy.sh"), ...args], { encoding: "utf8", env: { PATH: `${fake}:${process.env.PATH ?? ""}` } });
  const none = deploy();
  assert.equal(none.status, 2);
  assert.match(none.stderr, /usage: .*control\|pilot\|smoke\|mixed/);
  const ctl = deploy("control");
  assert.equal(ctl.status, 1);
  assert.match(ctl.stderr, /control app \(artificial-selection\): refusing without --allow-control/);
  const ctlOk = deploy("control", "--allow-control");
  assert.equal(ctlOk.status, 1);
  assert.match(ctlOk.stderr, /control world .* placeholder pod id/);
  const pilot = deploy("pilot");
  assert.equal(pilot.status, 1);
  assert.match(pilot.stderr, /pilot world \(fly\.pilot\.toml: .*pilot\.env deploy\/study\/fly-pilot\.env\) still has a placeholder pod id/);
  const mixed = deploy("mixed");
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /mixed world \(fly\.mixed\.toml: deploy\/study\/shared\.env deploy\/study\/mixed\.env\) still has a placeholder pod id/);
  const app = deploy("pilot", "--app", "artificial-selection");
  assert.equal(app.status, 2);
  assert.match(app.stderr, /decides the app/);
});

test("every test that runs a deploy script puts a fake fly first on PATH (never the real CLI)", () => {
  const src = path.resolve(study, "../../agents/src");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith(".test.ts")) files.push(path.join(d, e.name));
    }
  };
  walk(src);
  let runs = 0;
  for (const f of files) {
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!/spawnSync\(/.test(line) || !/fly-(deploy|machines)\.sh/.test(line)) continue;
      runs++;
      assert.match(line, /PATH: `\$\{(fake|dir)\}:/, `${path.basename(f)}: ${line.trim().slice(0, 120)}`);
    }
  }
  assert.ok(runs >= 2);
});

test("fly-machines.sh: a deploy leaves a stopped machine stopped (one it started, even late or after a refused stop, is stopped again; a running one never); the configs keep none running", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "flym-"));
  try {
    // a fake fly that behaves like the real one: each machine has a state (st/<id>); the deploy's plan ("<look> <id>
    // <state>") moves machines at the given machine list call, and a "replacing" machine becomes "started" only if it is
    // still replacing then; fly refuses to stop a machine that is replacing; a stopped machine is "stopping" until the next
    // list; the list fails at the looks named in fail.txt ("all": always)
    const log = path.join(dir, "calls.log");
    const st = path.join(dir, "st");
    const plan = path.join(dir, "plan.txt");
    const fail = path.join(dir, "fail.txt");
    const n = path.join(dir, "n");
    writeFileSync(path.join(dir, "fly"), `#!/usr/bin/env bash
echo "$*" >> "${log}"
if [ "$1 $2" = "machine list" ]; then
  i=$(( $(cat "${n}" 2>/dev/null || echo 0) + 1 )); echo "$i" > "${n}"
  for f in "${st}"/*; do [ "$(cat "$f")" = stopping ] && echo stopped > "$f"; done
  while read -r t id s; do
    [ "$t" = "$i" ] || continue
    cur="$(cat "${st}/$id")"
    if [ "$s" = started ] && [ "$cur" != replacing ]; then continue; fi
    echo "$s" > "${st}/$id"
  done < "${plan}"
  if grep -qx -e "$i" -e all "${fail}" 2>/dev/null; then echo "Error: failed to list machines: connection reset" >&2; exit 1; fi
  out=""; for f in "${st}"/*; do out="$out{\\\"id\\\":\\\"$(basename "$f")\\\",\\\"state\\\":\\\"$(cat "$f")\\\"},"; done
  echo "[\${out%,}]"
fi
if [ "$1 $2" = "machine stop" ]; then
  f="${st}/$3"; cur="$(cat "$f")"
  case "$cur" in
    replacing) echo "Error: failed to stop machine $3: machine is being replaced (state: replacing)" >&2; exit 1 ;;
    started|starting|created) echo stopping > "$f" ;;
  esac
fi
exit 0
`, { mode: 0o755 });
    const env = { PATH: `${dir}:${process.env.PATH ?? ""}`, FLY_KEEP_STOPPED_POLL_S: "0", FLY_KEEP_STOPPED_MIN_S: "0", FLY_KEEP_STOPPED_WAIT_S: "5" };
    const run = (args: string[], extra: Record<string, string> = {}) => spawnSync("bash", [path.join(study, "fly-machines.sh"), ...args], { encoding: "utf8", env: { ...env, ...extra, PATH: `${dir}:${process.env.PATH ?? ""}` } });
    const reset = (machines: Record<string, string>, steps: string[] = [], fails: string[] = []) => {
      rmSync(st, { recursive: true, force: true });
      mkdirSync(st);
      for (const [id, s] of Object.entries(machines)) writeFileSync(path.join(st, id), s + "\n");
      writeFileSync(plan, steps.map((l) => l + "\n").join(""));
      writeFileSync(fail, fails.map((l) => l + "\n").join(""));
      rmSync(n, { force: true });
      rmSync(log, { force: true });
    };
    const state = (id: string) => readFileSync(path.join(st, id), "utf8").trim();
    const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    const stops = () => calls().filter((c) => c.startsWith("machine stop"));
    reset({ m1: "stopped", m2: "started", m3: "suspended" });
    assert.equal(run(["stopped", "app-x"]).stdout, "m1\nm3\n");
    // the deploy (detached) replaces m1 and m2 on the first look (a stop then is refused) and starts both on the third; m2
    // ran before and keeps running; m3 stays suspended
    reset({ m1: "stopped", m2: "started", m3: "suspended" }, ["1 m1 replacing", "1 m2 replacing", "3 m1 started", "3 m2 started"]);
    const k = run(["keep-stopped", "app-x", "m1", "m3"]);
    assert.equal(k.status, 0, k.stderr);
    assert.match(k.stderr, /machine m1 of app-x was stopped before the deploy and is now replacing: stopping it again/);
    assert.match(k.stderr, /fly refused to stop machine m1 of app-x \(now replacing\); trying again/);
    assert.match(k.stderr, /machine m1 of app-x is still started: stopping it again/);
    assert.ok(stops().length >= 2 && stops().every((c) => c === "machine stop m1 -a app-x"), stops().join("; "));
    assert.equal(state("m1"), "stopped");
    assert.equal(state("m2"), "started", "running before the deploy: never touched");
    assert.equal(state("m3"), "suspended");
    // a failed machine list is tried again (the deploy starts m1 meanwhile), and m1 is still stopped
    reset({ m1: "stopped" }, ["1 m1 replacing", "2 m1 started"], ["2", "3"]);
    const flaky = run(["keep-stopped", "app-x", "m1"]);
    assert.equal(flaky.status, 0, flaky.stderr);
    assert.match(flaky.stderr, /fly machine list -a app-x failed \(2 in a row\); trying again/);
    assert.equal(state("m1"), "stopped");
    // the list keeps failing: after a bounded number of failures in a row, a last stop of every listed machine, and a
    // loud failure that says it cannot tell their states; m2 still never touched
    reset({ m1: "started", m2: "started" }, [], ["all"]);
    const blind = run(["keep-stopped", "app-x", "m1"], { FLY_KEEP_STOPPED_MAX_LIST_FAILS: "3" });
    assert.equal(blind.status, 1);
    assert.match(blind.stderr, /ERROR: fly machine list -a app-x failed 3 times in a row/);
    assert.match(blind.stderr, /ERROR: last attempt to stop machine m1 of app-x \(now: unknown\)/);
    assert.match(blind.stderr, /ERROR: {3}machine m1: unknown \(fly machine list failed\)/);
    assert.deepEqual(stops(), ["machine stop m1 -a app-x"]);
    assert.equal(state("m1"), "stopped");
    assert.equal(state("m2"), "started");
    // not settled in time (m1 stays replacing): stopped on every look, a last attempt, and each machine's state said
    reset({ m1: "stopped", m3: "stopped" }, ["1 m1 replacing"]);
    const late = run(["keep-stopped", "app-x", "m1", "m3"], { FLY_KEEP_STOPPED_WAIT_S: "1" });
    assert.equal(late.status, 1);
    assert.match(late.stderr, /ERROR: the machines of app-x \(m1 m3\) did not settle stopped within 1s/);
    assert.match(late.stderr, /ERROR: last attempt to stop machine m1 of app-x \(now: replacing\)/);
    assert.match(late.stderr, /ERROR: {3}machine m1: replacing -- NOT STOPPED: stop it with fly machine stop m1 -a app-x/);
    assert.match(late.stderr, /ERROR: {3}machine m3: stopped\n/);
    assert.ok(stops().length >= 3, stops().join("; "));
    // nothing was stopped before: nothing to do
    assert.equal(run(["keep-stopped", "app-x"]).status, 0);
    // the deploy script's trap runs the check also when fly deploy fails (set -e)
    const snippet = `set -euo pipefail; trap "${path.join(study, "fly-machines.sh")} keep-stopped 'app-x' m1" EXIT; fly deploy --fail; false`;
    reset({ m1: "started" });
    const failed = spawnSync("bash", ["-c", snippet], { encoding: "utf8", env });
    assert.notEqual(failed.status, 0);
    assert.deepEqual(stops(), ["machine stop m1 -a app-x"]);
    assert.equal(state("m1"), "stopped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const root = path.resolve(study, "../..");
  for (const f of ["fly.toml", "fly.pilot.toml", "fly.smoke.toml", "fly.mixed.toml"]) {
    assert.match(readFileSync(path.join(root, f), "utf8"), /^\s*min_machines_running = 0$/m, f);
    assert.match(readFileSync(path.join(root, f), "utf8"), /^\s*auto_stop_machines = "off"$/m, f);
  }
  const deploy = readFileSync(path.join(study, "fly-deploy.sh"), "utf8");
  assert.match(deploy, /fly-machines\.sh stopped "\$app"/);
  // the check is a trap set before the detached deploy, so it runs whether or not the deploy succeeds
  assert.match(deploy, /trap "deploy\/study\/fly-machines\.sh keep-stopped '\$app' \$stopped" EXIT\n\s*fly deploy [^\n]*--detach/);
});

test("the Fly configs: one per world, each its own app and volume, the arm and overlays only in the entrypoint, everything else as fly.toml", () => {
  const root = path.resolve(study, "../..");
  const read = (f: string) => readFileSync(path.join(root, f), "utf8");
  // comments, blank lines, and the lines that may differ (auto_start_machines: false outside the control app, so a stopped
  // world stays stopped)
  const norm = (t: string) => t.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#") && !/^\s*auto_start_machines = /.test(l))
    .map((l) => l.replace(/^app = .*/, "app = X").replace(/^(\s*)entrypoint = .*/, "$1entrypoint = X").replace(/^(\s*)source = .*/, "$1source = X")).join("\n");
  const want = norm(read("fly.toml"));
  // a pilot sends no mail: its configs leave out the three mail [[files]] (Fly needs every named secret to exist)
  const noMail = norm(read("fly.toml").replace(/\[\[files\]\]\n\s*guest_path = "\/run\/secrets\/(smtp_user|smtp_pass|alert_email_to)"\n\s*secret_name = "[A-Z0-9_]+"\n/g, ""));
  assert.notEqual(noMail, want);
  const line = (t: string, re: RegExp) => (re.exec(t) ?? [])[1];
  const seen = new Map<string, string>();
  for (const [f, app, vol, arm, extra] of [
    ["fly.toml", "artificial-selection", "as_data", "control", undefined],
    ["fly.pilot.toml", "artificial-selection-pilot", "pilot_data", "control", "/app/deploy/study/pilot.env:/app/deploy/study/fly-pilot.env"],
    ["fly.smoke.toml", "artificial-selection-pilot", "pilot_data", "control", "/app/deploy/study/pilot.env:/app/deploy/study/fly-pilot.env:/app/deploy/study/fly-smoke.env"],
    ["fly.mixed.toml", "artificial-selection-mixed", "mixed_data", "mixed", undefined],
  ] as const) {
    const t = read(f);
    assert.equal(norm(t), /pilot|smoke/.test(f) ? noMail : want, `${f} differs from fly.toml outside app, entrypoint and volume`);
    if (f !== "fly.toml") assert.match(t, /^\s*auto_start_machines = false$/m, f);
    assert.equal(line(t, /^app = "([^"]+)"/m), app, f);
    assert.equal(line(t, /^\s*source = "([^"]+)"/m), vol, f);
    const entry = line(t, /^\s*entrypoint = (.*)$/m)!;
    assert.match(entry, new RegExp(`/app/deploy/study/run-world\\.sh(", "| )${arm}"`), f);
    assert.equal(line(entry, /EXTRA_ENV_FILE=([^" ]+)/), extra, f);
    for (const x of (extra ?? "").split(":").filter(Boolean)) assert.ok(readFileSync(path.join(root, x.replace(/^\/app\//, ""))), x);
    // a volume belongs to one app
    if (seen.has(vol)) assert.equal(seen.get(vol), app, `${vol} in two apps`);
    seen.set(vol, app);
  }
  // the study's two worlds on different apps and volumes
  assert.notEqual(line(read("fly.toml"), /^app = "([^"]+)"/m), line(read("fly.mixed.toml"), /^app = "([^"]+)"/m));
});

test("the Fly host layers set only paths, ports, key files and pause commands; the pilot on Fly keeps every play setting of pilot.env", () => {
  const host = parseEnvFile(path.join(study, "fly-pilot.env"));
  const hostKeys = new Set(["LLM_API_KEY_FILE", "OPENROUTER_API_KEY_FILE", "CONTROL_TOKEN_FILE", "STUDY_OHOL_BUILD", "DATA_DIR", "WORLD_DIR", "LOG_DIR", "GAME_PORT", "PORT", "MONITOR_PAUSE_COMMAND", "MONITOR_RESUME_COMMAND", "MONITOR_LOG_LINK"]);
  for (const k of Object.keys(host)) assert.ok(hostKeys.has(k), `fly-pilot.env sets ${k}`);
  const pilot = path.join(study, "pilot.env"), fly = path.join(study, "fly-pilot.env");
  assert.deepEqual(diffArms(files.shared, files.mixed, files.control, [pilot, fly]).unexpected, []);
  assert.deepEqual(diffArms(files.shared, files.mixed, files.control, `${pilot}:${fly}`).inconsistent, []);
  const lap = (effective([files.shared, files.control, pilot]) as any).config, onFly = (effective([files.shared, files.control, pilot, fly]) as any).config;
  for (const k of Object.keys(lap)) if (!["logDir", "port", "oholPort", "clockDir"].includes(k)) assert.deepEqual(onFly[k], lap[k], k);
  assert.equal(onFly.logDir, "/data/pilot-comfort-p100-r1/logs");
  assert.equal(onFly.port, 8787);
  // the smoke test: the fake pod in the machine, its own run id and folder, never a pilot's
  const smoke = (effective([files.shared, files.control, pilot, fly, path.join(study, "fly-smoke.env")]) as any).config;
  assert.equal(smoke.runId, "pilot-smoke");
  assert.equal(smoke.logDir, "/data/smoke/logs");
  assert.equal(smoke.llmBaseUrl, "http://127.0.0.1:8791/v1");
  // the mixed world on Fly: its key files from the app's secrets, the volume at /data
  const mixed = parseEnvFile(files.mixed);
  assert.deepEqual([mixed.LLM_API_KEY_FILE, mixed.HF_TOKEN_FILE, mixed.DATA_DIR, mixed.STUDY_OHOL_BUILD], ["/run/secrets/llm_api_key", "/run/secrets/hf_token", "/data", "/opt/ohol"]);
});

test("the pilot overlay (EXTRA_ENV_FILE=pilot.env): on both arms the check passes; the control world gets the nudge for every life, outbox alerts, no backup, pilot- ids", () => {
  const pilot = path.join(study, "pilot.env");
  const d = diffArms(files.shared, files.mixed, files.control, pilot);
  assert.deepEqual(d.unexpected, []);
  assert.deepEqual(d.inconsistent, []);
  const c = (effective([files.shared, files.control, pilot]) as any).config;
  assert.deepEqual([c.thinkTurn, c.thinkHint, c.thinkNudge, c.thinkNudgeShare, c.thinkNudgeEveryTurns, c.llmOrdinaryThinking], [true, false, true, 1, 25, "off"]);
  assert.deepEqual([c.memoryYears, c.memoryYearThinking], [true, false]);
  assert.equal(c.thinkHintText, (effective([files.shared, files.control]) as any).config.thinkHintText, "the study's hint words");
  assert.match(c.runId, /^pilot-/);
  assert.deepEqual([c.backup.mode, c.backup.allowNoBackup, c.allowFileOnlyAlerts], ["off", true, true]);
  assert.match(c.logDir, /^~\/ohol-pilot\//);
  // the pilot's play settings (owner's decision 2026-12-07; docs/pilot.md "Play settings")
  const e = effective([files.shared, files.control, pilot]) as any;
  assert.deepEqual(
    { agentCount: c.agentCount, initialEves: c.initialEves, timeScale: c.timeScale, serverTimeScale: e.server.timeScale, actionList: c.actionList, actionListMax: c.actionListMax, obsActions: c.obsActions, thinkNudgeOnRepeat: c.thinkNudgeOnRepeat, thinkNudgeRepeatWording: c.thinkNudgeRepeatWording, lifeStages: c.lifeStages, lifeStagesClearNotes: c.lifeStagesClearNotes, rememberDedup: c.rememberDedup, goalWording: c.goalWording, rememberWording: c.rememberWording, obsTrims: c.obsTrims, obsYouCould: c.obsYouCould, summaryAtAct: c.summaryAtAct, resultHints: c.resultHints, promptFacts: c.promptFacts, babyCryWhenNursed: c.babyCryWhenNursed, waitWake: c.waitWake, obsLayout: c.obsLayout, traceFormat: c.traceFormat, traceTurnsMax: c.traceTurnsMax, traceTurnsKeep: c.traceTurnsKeep, traceOthersActions: c.traceOthersActions, traceToolChoice: c.traceToolChoice, traceToolResponse: c.traceToolResponse, traceThought: c.traceThought, memoryMaxEntries: c.memoryMaxEntries },
    { agentCount: 24, initialEves: 6, timeScale: 0.33, serverTimeScale: "0.33", actionList: false, actionListMax: 1, obsActions: 10, thinkNudgeOnRepeat: 5, thinkNudgeRepeatWording: "b", lifeStages: true, lifeStagesClearNotes: true, rememberDedup: true, goalWording: "owner", rememberWording: "examples", obsTrims: true, obsYouCould: false, summaryAtAct: true, resultHints: true, promptFacts: true, babyCryWhenNursed: false, waitWake: "urgent", obsLayout: "current", traceFormat: true, traceTurnsMax: 75, traceTurnsKeep: 50, traceOthersActions: false, traceToolChoice: "none", traceToolResponse: true, traceThought: "required", memoryMaxEntries: 100 },
  );
  // the next pilot (owner's decisions 2026-12-09): no wait between thinking turns, no thoughts and 10 actions shown, year blocks
  assert.deepEqual([c.thinkCooldownTurns, c.obsThoughts, c.memoryYearBlocks, c.memoryBlockYears, c.memoryYearLines], [0, 0, true, 5, 2]);
  assert.equal(c.exclusiveActions, true);
  assert.equal(c.personNames, true, "people by name or flower, no #N");
  assert.equal(c.thinkRememberMax, 0);
  assert.equal(c.thinkNudgeText, 'You could choose "think" to reflect on your goals and what you have learned.');
  assert.equal(e.server.mtsEveScatterStartCount, "6", "the six founders as in the study");
  assert.equal(c.goalAgeReminder, false, "the 25-turn schedule replaces the separate goal-age timer");
  assert.equal(c.followLanguageFraction, 0.8);
  assert.equal(e.server.mtsFollowLanguageFraction, "0.8");
  assert.equal(e.server.mtsFounderLanguagesShared, "1", "the founding families understand each other from the start");
  assert.equal(c.founderLanguagesShared, true);
  assert.equal((effective([files.shared, files.control]) as any).server.mtsFounderLanguagesShared, "0", "off for the study");
  assert.equal(e.server.mtsAssignFounderSurnames, "1", "the pilot assigns surnames at birth");
  assert.notEqual((effective([files.shared, files.control]) as any).server.mtsAssignFounderSurnames, "1");
  // the study's own files: nudge off, backup on, and every pilot play switch at the study's value
  const s = (effective([files.shared, files.control]) as any).config;
  assert.deepEqual([s.thinkNudge, s.backup.mode, s.backup.repo], [false, "hf", "FILL_AT_STAGING/ohol-study-logs"]);
  assert.equal(s.exclusiveActions, false);
  assert.equal(s.personNames, false);
  assert.equal(s.thinkRememberMax, 2);
  assert.deepEqual([s.thinkCooldownTurns, s.obsThoughts, s.memoryYearBlocks, s.memoryBlockYears], [25, 10, false, 5]);
  assert.deepEqual([s.agentCount, s.timeScale, s.actionList, s.actionListMax, s.obsActions, s.lifeStages, s.obsLayout], [36, 1, true, 4, 30, false, "current"]);
});

test("BACKUP=off is refused by the check unless ALLOW_NO_BACKUP=1", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nobackup-"));
  try {
    const off = path.join(dir, "off.env");
    writeFileSync(off, "BACKUP=off\n");
    assert.match(diffArms(files.shared, files.mixed, files.control, off).inconsistent.join(), /backup: BACKUP=off.*ALLOW_NO_BACKUP=1/);
    writeFileSync(off, "BACKUP=off\nALLOW_NO_BACKUP=1\n");
    assert.deepEqual(diffArms(files.shared, files.mixed, files.control, off).inconsistent, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run-world.sh EXTRA_ENV_FILE: loaded last, recorded, ~/ paths expanded; a file outside the checkout is refused", () => {
  const env = { PATH: process.env.PATH ?? "", HOME: "/home/someone", EXTRA_ENV_FILE: path.join(study, "pilot.env") };
  const r = spawnSync("bash", [path.join(study, "run-world.sh"), "control", "--print-env"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const last = (k: string) => r.stdout.split("\n").filter((l) => l.startsWith(`${k}=`)).at(-1);
  assert.equal(last("EXTRA_ENV_FILE"), `EXTRA_ENV_FILE=${path.join(study, "pilot.env")}`);
  assert.equal(last("RUN_ID"), "RUN_ID=pilot-comfort-p100-r1");
  assert.equal(last("LOG_DIR"), "LOG_DIR=/home/someone/ohol-pilot/data/logs");
  assert.equal(last("THINK_NUDGE_SHARE"), "THINK_NUDGE_SHARE=1.0");
  // several files, ":"-separated, loaded in order and recorded as given
  const two = `${path.join(study, "pilot.env")}:${path.join(study, "fly-pilot.env")}`;
  const r2 = spawnSync("bash", [path.join(study, "run-world.sh"), "control", "--print-env"], { env: { ...env, EXTRA_ENV_FILE: two }, encoding: "utf8" });
  assert.equal(r2.status, 0, r2.stderr);
  const last2 = (k: string) => r2.stdout.split("\n").filter((l) => l.startsWith(`${k}=`)).at(-1);
  assert.equal(last2("EXTRA_ENV_FILE"), `EXTRA_ENV_FILE=${two}`);
  assert.equal(last2("RUN_ID"), "RUN_ID=pilot-comfort-p100-r1");
  assert.equal(last2("LOG_DIR"), "LOG_DIR=/data/pilot-comfort-p100-r1/logs");
  assert.equal(last2("LLM_API_KEY_FILE"), "LLM_API_KEY_FILE=<set>");
  assert.match(r2.stderr, /with pilot\.env \+ fly-pilot\.env on top of both/);
  const outside = mkdtempSync(path.join(tmpdir(), "extra-"));
  try {
    writeFileSync(path.join(outside, "x.env"), "RUN_ID=x\n");
    const o2 = spawnSync("bash", [path.join(study, "run-world.sh"), "control", "--print-env"], { env: { ...env, EXTRA_ENV_FILE: `${path.join(study, "pilot.env")}:${path.join(outside, "x.env")}` }, encoding: "utf8" });
    assert.equal(o2.status, 2, "one file of the list outside the checkout");
    assert.match(o2.stderr, /outside .*commit it/);
    const o = spawnSync("bash", [path.join(study, "run-world.sh"), "control", "--print-env"], { env: { ...env, EXTRA_ENV_FILE: path.join(outside, "x.env") }, encoding: "utf8" });
    assert.equal(o.status, 2);
    assert.match(o.stderr, /outside .*commit it/);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("launch checks with BACKUP=hf: the staging placeholder and a missing token file refuse the start", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "backupcheck-"));
  try {
    const run = (env: Record<string, string>) => spawnSync("bash", [path.join(study, "launch-checks.sh"), "/nonexistent", "/n", "/n"], { env: { ...process.env, BACKUP: "hf", BACKUP_HF_REPO: "ohol-study-logs", ...env }, encoding: "utf8" });
    const ph = run({ BACKUP_HF_OWNER: "FILL_AT_STAGING", HF_TOKEN_FILE: path.join(dir, "t") });
    assert.equal(ph.status, 1);
    assert.match(ph.stderr, /BACKUP_HF_OWNER is not filled in/);
    const noTok = run({ BACKUP_HF_OWNER: "someone", HF_TOKEN_FILE: path.join(dir, "missing") });
    assert.equal(noTok.status, 1);
    assert.match(noTok.stderr, /HF_TOKEN_FILE .* is missing or empty/);
    // BACKUP=off: no backup check here (study-diff decides)
    assert.doesNotMatch(run({ BACKUP: "off" }).stderr, /BACKUP/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Fly image carries what launch-checks.sh reads from <repo>/server (the patches and the pinned sources), or every start on Fly refuses", () => {
  const df = readFileSync(path.resolve(study, "../Dockerfile"), "utf8");
  const checks = readFileSync(path.join(study, "launch-checks.sh"), "utf8");
  for (const f of new Set([...checks.matchAll(/\$repo\/(server\/[a-z.]+)/g)].map((m) => m[1])))
    assert.match(df, new RegExp(`^COPY ${f.replace(/\./g, "\\.")} /app/${f.replace(/\./g, "\\.")}$`, "m"), `deploy/Dockerfile must COPY ${f} to /app/${f}`);
});
