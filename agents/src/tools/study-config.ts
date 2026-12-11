// The study's two arms must run the identical build and settings apart from the arm switch. This tool
// computes a world's effective configuration from settings files and compares two of them.
//
//   npm run study-diff                       # deploy/study/shared.env + mixed.env vs shared.env + control.env
//   npx tsx src/tools/study-config.ts diff <shared.env> <a.env> <b.env>
//   npx tsx src/tools/study-config.ts diff --extra deploy/study/pilot.env   # an overlay on top of both arms (EXTRA_ENV_FILE)
//   npx tsx src/tools/study-config.ts diff --extra deploy/study/pilot.env:deploy/study/fly-pilot.env   # several, in order
//   npx tsx src/tools/study-config.ts dump <file.env>...        # one effective configuration as JSON
//   npx tsx src/tools/study-config.ts runs <run dir A>/settings.json <run dir B>/settings.json   # two launched runs
//
// "Effective" = what the agents service and the game server would actually use: the agents' config.ts
// evaluated in a clean child process with only the files' variables (no local .env), the module-level
// observation constants, the world-regeneration settings, every game server setting (server/settings/*.ini
// overlaid with OHOL_SETTING_*, TIME_SCALE and TURN_CLOCK as server/run.sh writes them), a hash of
// server/contentSettings/, and MAP_SEED. Keys are never read: *_KEY / *_KEY_FILE show only whether one is set.
//
// diff fails (exit 1) on any difference outside ALLOWED, on any arm-file variable not in ARM_KEYS, and when the
// agents and the game server disagree on a shared rule (consistency(): founders, grace, early cap, clock).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { thinkCutProblems } from "../agent/thinkcut.ts";
import { ordinaryThinkingProblems, thinkTurnProblems } from "../agent/thinkturn.ts";
import { thinkNudgeProblems } from "../agent/thinknudge.ts";
import { backupProblems } from "../backup/settings.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");

/** Variables an arm file may set: the switch, endpoints, keys, ports, paths, the run id. */
export const ARM_KEYS = new Set([
  "STUDY_ARM", "RUN_ID", "LLM_PODS", "LLM_BASE_URL", "MIXER_URL", "LLM_API_KEY", "LLM_API_KEY_FILE", "MIXER_API_KEY", "MIXER_API_KEY_FILE",
  "OPENROUTER_API_KEY", "OPENROUTER_API_KEY_FILE", "POD_LAUNCH_FLAGS", "MONITOR_PAUSE_COMMAND", "MONITOR_RESUME_COMMAND", "MONITOR_LOG_LINK",
  "MONITOR_OUTBOX", "ALERT_EMAIL_TO", "ALERT_EMAIL_FROM", "SMTP_USER", "SMTP_PASS", "SMTP_HOST", "SMTP_PORT", "SMTP_SECURITY", "MONITOR_GITHUB_REPO",
  "MONITOR_GITHUB_ISSUE", "MONITOR_GITHUB_TOKEN", "STUDY_OHOL_BUILD", "APP_ROOT", "SMTP_PASS_FILE", "SMTP_USER_FILE", "ALERT_EMAIL_TO_FILE",
  "ALERT_EMAIL_FROM_FILE", "HF_TOKEN_FILE",
  "DATA_DIR", "WORLD_DIR", "LOG_DIR", "GAME_PORT", "PORT", "MTS_CLOCK_DIR", "RUN_LABEL", "CONTROL_TOKEN", "CONTROL_TOKEN_FILE",
]);

/** Map seeds with the founding spot chosen on them (forceEveLocationX/Y): docs/study-config.md "Founding site" */
export const RECORDED_SITES: Record<string, [number, number]> = {
  "818632245 2460700523": [-300, 470],
};

/** The founders' tiles checked on each recorded seed (npm run founder-tiles-probe: walkable, no dangerous animal within 15) */
export const RECORDED_FOUNDER_TILES: Record<string, string> = {
  "818632245 2460700523": "-300,470;-295,470;-296,466;-300,465;-304,466;-304,472",
};

const tilesOf = (s: string) => s.split(";").filter(Boolean).map((t) => t.split(",").map((v) => Number(v.trim())));

/** Paths in the effective configuration allowed to differ between the arms (all follow from ARM_KEYS). */
export const ALLOWED: RegExp[] = [
  /^config\.studyArm$/, /^config\.traitSource$/, /^config\.runId$/, /^config\.runLabel$/, /^config\.pods\./, /^config\.llmBaseUrl$/,
  /^config\.overheadBaseUrl$/, /^config\.logDir$/, /^config\.port$/, /^config\.oholPort$/, /^config\.clockDir$/, /^secrets\./, /^deploy\./,
  /^server\.port$/,
  // the control arm's fixed adapter: the same CONTROL_ADAPTER* settings, in force (and recorded) only with STUDY_ARM=control
  /^config\.controlAdapter(\.|$)/,
  // the mixed arm's pinned adapter identity: the same MIXED_* / MIXER_SET settings, in force (and recorded) only with STUDY_ARM=mixed
  /^config\.mixedIdentity(\.|$)/,
  // the monitor's own pause/resume commands, log links, outbox and mail recipients/credentials follow each world's paths
  /^monitor\.(pauseCommand|resumeCommand|logLink|outboxDir|emailTo|emailFrom|smtpHost|smtpPort|smtpSecurity|smtpUser|smtpPass|githubRepo|githubIssue|githubToken)$/,
];

/**
 * Play settings compared before resuming a run (resume-check, launch-checks.sh). For older runs the check uses the
 * historical behavior of settings added later when known (resumedSettingsProblems in adapter-probe.ts).
 */
export const RESUME_FIELDS = [
  "llmOrdinaryThinking", "llmThinkCut", "llmReplyMaxTokens", "thinkTurn", "thinkTurns", "thinkTokens", "thinkAnswerTokens", "thinkCooldownTurns",
  "thinkMaxConcurrent", "thinkDeadlineMs", "thinkModel", "llmSideModel", "thinkRememberMax", "thinkHint", "thinkHintText", "thinkNudge", "thinkNudgeEveryTurns", "thinkNudgeText", "thinkNudgeShare", "thinkNudgeOnRepeat", "thinkNudgeRepeatGap", "thinkNudgeRepeatWording", "lifeStages", "lifeStagesClearNotes", "resultHints", "promptFacts", "babyCryWhenNursed", "waitWake", "obsYouCould", "obsTrims", "personNames", "obsCompact", "summaryAtAct", "obsLayout", "obsActions", "obsThoughts", "memoryYearBlocks", "memoryBlockYears", "actionList", "exclusiveActions", "rememberDedup", "traceFormat", "traceTurnsMax", "traceTurnsKeep", "traceOthersActions", "traceToolChoice", "traceToolResponse", "traceThought", "traceWire", "traceNativeToolChoice", "memoryMaxEntries", "rememberWording", "goalWording", "goalKeepStamp", "dangerAlertTiles", "dangerAlertCooldownRounds",
  "controlAdapter", "mixedIdentity", "goalAgeReminder", "assignedFounderSurnames", "followLanguageFraction", "founderLanguagesShared", "memoryYearThinking",
  // the lockstep admission timing (JOIN_STAGGER_GAME_S, RESPAWN_DELAY_MIN/MAX_GAME_S, EVE_MIN_GAP_GAME_S,
  // FAMILY_ROOM_MAX_HOLD_GAME_S) and the fresh world's first game second (STUDY_GAME_START_S, read by server/run.sh)
  "gameAdmissions", "studyGameStartS",
];

/** KEY=value lines; # comments and blank lines skipped; values literal (one pair of surrounding quotes removed). */
export function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  readFileSync(file, "utf8").split("\n").forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith("#")) return;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(t);
    if (!m) throw new Error(`${file}:${i + 1}: not KEY=value`);
    out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  });
  return out;
}

const isSecretKey = (k: string) => /(_API_KEY|_TOKEN|_SECRET|_PASS)(_FILE)?$/.test(k) || /^(ALERT_EMAIL_TO|ALERT_EMAIL_FROM|SMTP_USER)(_FILE)?$/.test(k) || k === "OPENROUTER_API_KEY";

/** The effective configuration of a world whose environment is these files, in order. */
export function effective(files: string[]): Record<string, unknown> {
  const vars: Record<string, string> = {};
  for (const f of files) Object.assign(vars, parseEnvFile(f));
  const secrets: Record<string, string> = {};
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", OHOL_NO_DOTENV: "1" };
  for (const [k, v] of Object.entries(vars)) {
    if (isSecretKey(k)) secrets[k] = v ? (k.endsWith("_FILE") ? "file" : "set") : "unset";
    else env[k] = v;
  }
  const r = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "child"], { env, encoding: "utf8", cwd: path.resolve(here, "../.."), maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`config failed for ${files.join(" + ")}:\n${r.stderr}`);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  out.secrets = secrets;
  // what the files say (the tool itself always runs the child without a .env)
  out.noDotenv = vars.OHOL_NO_DOTENV ?? null;
  out.deploy = { DATA_DIR: vars.DATA_DIR ?? null, WORLD_DIR: vars.WORLD_DIR ?? null, GAME_PORT: vars.GAME_PORT ?? null };
  return out;
}

/** dotted path -> JSON value, for comparing */
export function flatten(v: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const keys = Object.keys(v as object);
    if (!keys.length) out[prefix] = "{}";
    for (const k of keys) flatten((v as Record<string, unknown>)[k], prefix ? `${prefix}.${k}` : k, out);
  } else if (Array.isArray(v) && v.some((x) => x && typeof x === "object")) {
    v.forEach((x, i) => flatten(x, `${prefix}.${i}`, out));
    if (!v.length) out[prefix] = "[]";
  } else {
    out[prefix] = JSON.stringify(v);
  }
  return out;
}

export interface StudyDiff {
  allowed: { path: string; a: string | undefined; b: string | undefined }[];
  unexpected: { path: string; a: string | undefined; b: string | undefined }[];
  badArmKeys: string[];
  /** settings the agents and the game server must agree on, and don't (per arm) */
  inconsistent: string[];
  compared: number;
}

/**
 * Pairs the agents service and the game server must agree on: the founders, the founders' grace and the
 * Eve cooldown, the early birth cap, the clock, the food bonus, no cooldown bypass when founders get a grace.
 */
export function consistency(e: any): string[] {
  const c = e.config, sv = e.server, out: string[] = [];
  const eq = (what: string, a: unknown, b: unknown) => {
    if (String(a) !== String(b)) out.push(`${what}: ${a} vs ${b}`);
  };
  eq("INITIAL_EVES vs server mtsEveScatterStartCount", c.initialEves, sv.mtsEveScatterStartCount);
  eq("EARLY_MAX_BABIES vs server mtsEarlyMaxBabies", c.earlyMaxBabies, sv.mtsEarlyMaxBabies ?? 0);
  eq("EARLY_MAX_GENERATIONS vs server mtsEarlyMaxGenerations", c.earlyMaxGenerations, sv.mtsEarlyMaxGenerations ?? 5);
  eq("FOUNDER_GRACE_YEARS x 60 vs server mtsEveBirthCooldownSeconds", Math.round((c.founderGraceYears ?? 0) * 60), sv.mtsEveBirthCooldownSeconds ?? 0);
  eq("TURN_CLOCK vs server mtsTurnClock", c.turnClock ? 1 : 0, sv.mtsTurnClock ?? 0);
  for (const p of c.llmCallLimitProblems ?? []) out.push(`model call limits: ${p}`);
  // every reply path gets the same total: the decision (LLM_DECISION_MAX_TOKENS) and its out-of-tokens retry (LLM_MAX_TOKENS)
  if (c.llmReasoningCap) eq("LLM_MAX_TOKENS (the retry's total) vs LLM_DECISION_MAX_TOKENS", c.llmMaxTokens, c.llmDecisionMaxTokens);
  // the sentence / paragraph thinking cut (agent/thinkcut.ts): the same checks that stop the start
  for (const p of thinkCutProblems(c)) out.push(`thinking cut: ${p}`);
  // thinking turns (agent/thinkturn.ts): the same checks that stop the start
  for (const p of thinkTurnProblems(c)) out.push(`thinking turns: ${p}`);
  for (const p of thinkNudgeProblems(c)) out.push(`thinking nudge: ${p}`);
  // the off-site backup (docs/backup.md): BACKUP=hf with a repo, or BACKUP=off only with ALLOW_NO_BACKUP=1
  for (const p of backupProblems(c.backup)) out.push(`backup: ${p}`);
  for (const p of ordinaryThinkingProblems(c)) out.push(`ordinary thinking: ${p}`);
  // the owner pause (POST /api/pause) and start/halt need a control token; the launch's empty environment can only
  // carry it as a file. settings files: secrets.* (the child never sees keys); a launched run: config.controlToken
  const tokenSet = e.secrets ? e.secrets.CONTROL_TOKEN_FILE === "file" || e.secrets.CONTROL_TOKEN === "set" : c.controlToken === "<set>";
  if (!c.openControl && !tokenSet) out.push("no control token (CONTROL_TOKEN_FILE): POST /api/pause, /api/resume, /api/start and /api/halt would refuse everyone");
  // the mixed arm plays only on a pinned adapter build (MIXED_* in shared.env), of the pole set it asks the mixer for
  if (c.studyArm === "mixed") {
    if (!c.mixedIdentity) out.push("STUDY_ARM=mixed without a pinned adapter identity (MIXED_POLES_B_SHA256, MIXED_A0_SHA256, MIXED_SCALING_VERSION, MIXED_SCALING_SHA256)");
    else {
      const n = Object.keys(c.mixedIdentity.poles ?? {}).length;
      if (n !== 2 * (c.traitDims?.length ?? 5)) out.push(`MIXED_POLES_B_SHA256 pins ${n} poles; the genome has ${c.traitDims?.length ?? "?"} traits (two poles each)`);
      for (const t of c.traitDims ?? []) for (const p of ["high", "low"]) if (!c.mixedIdentity.poles?.[`${t}_${p}`]) out.push(`MIXED_POLES_B_SHA256 has no ${t}_${p}`);
    }
  }
  // the run's alerts must reach the owner: a file-only mail transport only with ALLOW_FILE_ONLY_ALERTS=1; smtp needs its
  // account, password and the address to alert, each as a file (settings files: secrets.*; never committed)
  if (e.monitor) {
    const tr: string[] = e.monitor.transports ?? [];
    if (!tr.some((t) => t !== "file") && !c.allowFileOnlyAlerts) out.push("MONITOR_EMAIL is file-only: alerts would only reach the outbox; set MONITOR_EMAIL=smtp,file with the mail files, or ALLOW_FILE_ONLY_ALERTS=1 to accept it");
    if (tr.includes("smtp") && e.secrets) {
      for (const k of ["SMTP_USER", "SMTP_PASS", "ALERT_EMAIL_TO"]) {
        if (e.secrets[`${k}_FILE`] !== "file" && e.secrets[k] !== "set") out.push(`MONITOR_EMAIL has smtp but ${k}_FILE is not set (the ${k === "ALERT_EMAIL_TO" ? "address to alert" : k === "SMTP_PASS" ? "app password" : "mailbox"}, as a file)`);
      }
    }
  }
  eq("TIME_SCALE vs server timeScale", c.timeScale, sv.timeScale ?? 1);
  if (sv.mtsNewPlayerFoodBonus === "1") eq("FOOD_BONUS_S vs server newPlayerFoodDecrementSecondsBonus", c.foodBonusS, sv.newPlayerFoodDecrementSecondsBonus);
  if ((c.founderGraceYears ?? 0) > 0 && sv.mtsNoCooldownBypass !== "1") out.push("FOUNDER_GRACE_YEARS needs server mtsNoCooldownBypass=1 (else a mother on cooldown still gets the baby)");
  // the founding spot was scored on one map seed: the pair must be a recorded one
  if (e.mapSeed != null || sv.forceEveLocationX != null) {
    const spot = RECORDED_SITES[String(e.mapSeed)];
    if (!spot) out.push(`MAP_SEED ${e.mapSeed} has no recorded founding spot (RECORDED_SITES)`);
    else if (String(sv.forceEveLocationX) !== String(spot[0]) || String(sv.forceEveLocationY) !== String(spot[1]))
      out.push(`founding spot (${sv.forceEveLocationX}, ${sv.forceEveLocationY}) is not the one recorded for MAP_SEED ${e.mapSeed}: (${spot[0]}, ${spot[1]})`);
  }
  // a local .env must not leak into a study world (config.ts reads <repo>/.env and agents/.env unless this is set)
  if (e.noDotenv !== "1") out.push("OHOL_NO_DOTENV=1 is required (else a local .env, ignored by git, can change settings)");
  // the founders' offsets must parse as a whole ("dx,dy;dx,dy;..."): the server would only log a malformed value
  if (sv.mtsFounderOffsets != null && !/^-?\d+,-?\d+(;-?\d+,-?\d+)*$/.test(String(sv.mtsFounderOffsets)))
    out.push(`mtsFounderOffsets "${sv.mtsFounderOffsets}" is malformed (expected "dx,dy;dx,dy;...")`);
  // the founders' tiles: spot + offsets (server) = STUDY_FOUNDER_TILES = the tiles checked on this seed, one per founder
  if (sv.mtsFounderOffsets != null || e.founderTiles != null) {
    const offs = tilesOf(String(sv.mtsFounderOffsets ?? ""));
    const fromServer = offs.map(([dx, dy]) => `${Number(sv.forceEveLocationX) + dx},${Number(sv.forceEveLocationY) + dy}`).join(";");
    eq("forceEveLocation + mtsFounderOffsets vs STUDY_FOUNDER_TILES", fromServer, e.founderTiles);
    eq("STUDY_FOUNDER_TILES vs the tiles checked on this map seed (RECORDED_FOUNDER_TILES)", e.founderTiles, RECORDED_FOUNDER_TILES[String(e.mapSeed)] ?? "(none recorded)");
    eq("number of founder offsets vs INITIAL_EVES", offs.length, c.initialEves);
  }
  // the monitor's judge calls must not go to a study pod either; it must start without mail credentials
  if (e.monitor) {
    const mon = e.monitor;
    const pods = new Set([c.llmBaseUrl, ...(c.pods?.pods ?? []).map((p: { llm: string }) => p.llm)].map((u: string) => String(u).replace(/\/+$/, "")));
    if (pods.has(String(mon.baseUrl).replace(/\/+$/, ""))) out.push("the distress monitor's judge would call the agents' serving pod: set MONITOR_BASE_URL elsewhere");
  }
  // the stream's overhead calls must not go to the agents' serving pods (load, shared backoff)
  const streamOn = [c.narratorIntervalMs, c.directorIntervalMs, c.storyIntervalMs, c.fieldNotesIntervalMs].some((x: number) => x > 0);
  const podUrls = new Set([c.llmBaseUrl, ...(c.pods?.pods ?? []).map((p: { llm: string }) => p.llm)].map((u: string) => String(u).replace(/\/+$/, "")));
  if (streamOn && podUrls.has(String(c.overheadBaseUrl).replace(/\/+$/, ""))) out.push("the stream services (narrator/director/story/field notes) would call the agents' serving pod: set OVERHEAD_BASE_URL elsewhere");
  return out;
}

/**
 * extra: an overlay applied on top of both arms (EXTRA_ENV_FILE, e.g. deploy/study/pilot.env for a pilot run; several files
 * in order as an array or ":"-separated): it may set anything, and the same files go on both sides, so the comparison still
 * finds any difference between the arm files.
 */
export function diffArms(shared: string, armA: string, armB: string, extra?: string | string[]): StudyDiff {
  const badArmKeys: string[] = [];
  for (const f of [armA, armB]) for (const k of Object.keys(parseEnvFile(f))) if (!ARM_KEYS.has(k)) badArmKeys.push(`${path.basename(f)}: ${k}`);
  const over = (Array.isArray(extra) ? extra : extra ? [extra] : []).flatMap((x) => x.split(":")).filter(Boolean);
  const ea = effective([shared, armA, ...over]), eb = effective([shared, armB, ...over]);
  const inconsistent = [...consistency(ea).map((x) => `${path.basename(armA)}: ${x}`), ...consistency(eb).map((x) => `${path.basename(armB)}: ${x}`)];
  const a = flatten(ea);
  const b = flatten(eb);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const res: StudyDiff = { allowed: [], unexpected: [], badArmKeys, inconsistent, compared: keys.length };
  for (const k of keys) {
    if (a[k] === b[k]) continue;
    (ALLOWED.some((re) => re.test(k)) ? res.allowed : res.unexpected).push({ path: k, a: a[k], b: b[k] });
  }
  return res;
}

/**
 * Environment variables of a launched run that may differ between the worlds: the arm files' (ARM_KEYS) and
 * what the launcher and the shell set per process (paths, ports, process bookkeeping).
 */
export const RUN_ENV_ALLOWED = new Set([
  ...ARM_KEYS, "PATH", "HOME", "USER", "LOGNAME", "PWD", "OLDPWD", "SHLVL", "_", "TERM", "LANG", "LC_ALL", "TZ", "TMPDIR", "SHELL", "HOSTNAME",
  "APP_VERSION", "GAME_SERVER_EPOCH", "OHOL_PORT", "PORT_OVERRIDE", "REGEN_REQUEST_FILE", "SUPERVISOR_PIDFILE", "VIEWER_DIST", "WORLDS_DIR",
  "APP_ROOT", "STUDY_COMMIT", "STUDY_SETTINGS_SHA256", "POD_LAUNCH_FLAGS", "NODE_OPTIONS", "INIT_CWD", "npm_config_cache",
  "IMAGE_APP_DIR", "SERVER_DIR", "AGENTS_DIR", "OHOL_BUILD", "STUDY_OHOL_BUILD",
]);

/**
 * Compare two runs' recorded settings (<run dir>/settings.json): the effective settings and every
 * environment variable outside RUN_ENV_ALLOWED must match, and so must the commit and the game server binary.
 * The pods' state and launch flags are listed for reading, not compared (the arms' pods differ by design).
 */
export function diffRuns(fileA: string, fileB: string): StudyDiff & { notes: string[] } {
  const A = JSON.parse(readFileSync(fileA, "utf8")), B = JSON.parse(readFileSync(fileB, "utf8"));
  const pick = (r: any) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.env ?? {})) if (!RUN_ENV_ALLOWED.has(k) && !/^npm_/.test(k)) env[k] = v as string;
    // the game server is compared by what it was built from (patches and pinned source commits): the two worlds' binaries
    // are built in different places (a laptop, the Fly image), so their digests differ even from the same sources; they
    // are listed in the notes
    const sp = r.serverPatches ?? null;
    return { effective: r.effective, env, commit: r.commit, serverPatches: sp ? { patches: sp.patches, sources: sp.sources ?? null, digest: sp.digest } : null };
  };
  const a = flatten(pick(A)), b = flatten(pick(B));
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const res: StudyDiff & { notes: string[] } = { allowed: [], unexpected: [], badArmKeys: [], inconsistent: [], compared: keys.length, notes: [] };
  for (const k of keys) {
    if (a[k] === b[k]) continue;
    (ALLOWED.some((re) => re.test(k.replace(/^effective\./, ""))) ? res.allowed : res.unexpected).push({ path: k, a: a[k], b: b[k] });
  }
  for (const [label, r] of [["A", A], ["B", B]] as const) {
    if (!r.commit) res.unexpected.push({ path: "commit", a: A.commit, b: B.commit });
    res.notes.push(`${label}: server binary ${r.serverBinarySha256 ?? "(no digest recorded)"}; sources ${JSON.stringify(r.serverPatches?.sources ?? null)}`);
    if (r.serverPatches && !Object.keys(r.serverPatches.sources ?? {}).length) res.unexpected.push({ path: `${label}.serverPatches.sources`, a: "(none recorded: built before the source pins)", b: "server/sources.env" });
    if (r.serverPatchesMatch === false) res.unexpected.push({ path: `${label}.serverPatches`, a: r.serverPatches?.digest, b: r.env?.STUDY_PATCHES_SHA256 });
    res.inconsistent.push(...consistency(r.effective).map((x) => `${label}: ${x}`));
    res.notes.push(`${label}: pods ${JSON.stringify((r.pods ?? []).map((p: any) => ({ name: p.name, models: p.models?.body?.data?.map((m: any) => m.id) ?? p.models, poleSets: p.mixerHealth?.body?.pole_sets ? Object.fromEntries(Object.entries(p.mixerHealth.body.pole_sets).map(([k, v]: [string, any]) => [k, v?.signature])) : null })))}; launch flags: ${r.podLaunchFlags ?? "(not recorded: set POD_LAUNCH_FLAGS)"}`);
  }
  return res;
}

// --- the child: evaluate config.ts with this process's env and print the effective settings
async function child() {
  const { collectEffective } = await import("../runsettings.ts");
  const out = await collectEffective({ env: process.env, serverSettingsDir: path.join(repo, "server/settings"), contentDir: path.join(repo, "server/contentSettings"), mapSeed: process.env.MAP_SEED ?? null });
  process.stdout.write(JSON.stringify(out) + "\n");
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "child") return child();
  if (cmd === "dump") {
    process.stdout.write(JSON.stringify(effective(args), null, 1) + "\n");
    return;
  }
  if (cmd === "runs") {
    const [a, b] = args;
    const res = diffRuns(a, b);
    console.log(`compared ${res.compared} recorded settings of ${a} and ${b}`);
    for (const x of res.allowed) console.log(`  allowed     ${x.path}: ${x.a} | ${x.b}`);
    for (const x of res.unexpected) console.log(`  DIFFERENT   ${x.path}: ${x.a} | ${x.b}`);
    for (const k of res.inconsistent) console.log(`  INCONSISTENT  ${k}`);
    for (const n of res.notes) console.log(`  note  ${n}`);
    if (res.unexpected.length || res.inconsistent.length) {
      console.log("FAIL: the runs differ outside the allow-list");
      process.exit(1);
    }
    console.log("OK: the runs differ only in the arm switch, endpoints, keys, ports, paths and run id");
    return;
  }
  if (cmd === "diff" || cmd === undefined) {
    const d = path.join(repo, "deploy/study");
    // --extra <file>[:<file>...] (repeatable): the overlays run-world.sh got as EXTRA_ENV_FILE, applied in order on top of both arms
    const extra: string[] = [];
    for (let xi = args.indexOf("--extra"); xi >= 0; xi = args.indexOf("--extra")) extra.push(...args.splice(xi, 2)[1].split(":").filter(Boolean));
    const [shared, a, b] = args.length ? args : [path.join(d, "shared.env"), path.join(d, "mixed.env"), path.join(d, "control.env")];
    const res = diffArms(shared, a, b, extra);
    console.log(`compared ${res.compared} effective settings of ${path.basename(a)} and ${path.basename(b)} (on ${path.basename(shared)}${extra.length ? `, with ${extra.map((x) => path.basename(x)).join(" + ")} on top of both` : ""})`);
    for (const x of res.allowed) console.log(`  allowed     ${x.path}: ${x.a} | ${x.b}`);
    for (const x of res.unexpected) console.log(`  DIFFERENT   ${x.path}: ${x.a} | ${x.b}`);
    for (const k of res.badArmKeys) console.log(`  NOT AN ARM SETTING  ${k} (move it to ${path.basename(shared)})`);
    for (const k of res.inconsistent) console.log(`  INCONSISTENT  ${k}`);
    if (res.unexpected.length || res.badArmKeys.length || res.inconsistent.length) {
      console.log("FAIL: the arms differ outside the allow-list, or agents and server settings disagree");
      process.exit(1);
    }
    console.log("OK: the arms differ only in the arm switch, endpoints, keys, ports, paths and run id");
    return;
  }
  if (cmd === "resume-check") {
    // the run a start of this world would resume must have been started with the same play settings (launch-checks.sh)
    const files = args.flatMap((a) => a.split(":")).filter(Boolean);
    const e = effective(files) as { config: Record<string, unknown> };
    const c = e.config;
    const logDir = String(c.logDir ?? "").replace(/^~(?=\/)/, process.env.HOME ?? "~");
    const want = Object.fromEntries(RESUME_FIELDS.map((k) => [k, c[k]]));
    const { resumedSettingsProblems } = await import("./adapter-probe.ts");
    const r = existsSync(logDir) ? resumedSettingsProblems(logDir, want, c.newRun === true) : { note: `no ${logDir}: a new run starts`, problems: [] };
    if (r.note) console.log(`RESUME CHECK ${r.note}`);
    for (const p of r.problems) console.log(`FAIL ${p}`);
    if (r.problems.length) process.exit(1);
    console.log(`RESUME CHECK OK (${RESUME_FIELDS.length} settings)`);
    return;
  }
  throw new Error("usage: study-config.ts [diff [--extra overlay.env[:overlay2.env]] [shared a b] | dump files... | resume-check shared.env:arm.env[:overlay.env]]");
}

if (process.argv[1]?.endsWith("study-config.ts")) await main();
