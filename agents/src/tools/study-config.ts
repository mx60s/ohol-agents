// The study's two arms must run the identical build and settings apart from the arm switch. This tool
// computes a world's effective configuration from settings files and compares two of them.
//
//   npm run study-diff                       # deploy/study/shared.env + mixed.env vs shared.env + control.env
//   npx tsx src/tools/study-config.ts diff <shared.env> <a.env> <b.env>
//   npx tsx src/tools/study-config.ts dump <file.env>...        # one effective configuration as JSON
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
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");

/** Variables an arm file may set: the switch, endpoints, keys, ports, paths, the run id. */
export const ARM_KEYS = new Set([
  "STUDY_ARM", "RUN_ID", "LLM_PODS", "LLM_BASE_URL", "MIXER_URL", "LLM_API_KEY", "LLM_API_KEY_FILE", "MIXER_API_KEY", "MIXER_API_KEY_FILE",
  "OPENROUTER_API_KEY", "OPENROUTER_API_KEY_FILE",
  "DATA_DIR", "WORLD_DIR", "LOG_DIR", "GAME_PORT", "PORT", "MTS_CLOCK_DIR", "RUN_LABEL", "CONTROL_TOKEN",
]);

/** Map seeds with the founding spot scored on them (forceEveLocationX/Y): ~/ohol-shakedown-run/sitescan/top-near.txt */
export const RECORDED_SITES: Record<string, [number, number]> = {
  "818632245 2460700523": [-245, 100],
};

/** Paths in the effective configuration allowed to differ between the arms (all follow from ARM_KEYS). */
export const ALLOWED: RegExp[] = [
  /^config\.studyArm$/, /^config\.traitSource$/, /^config\.runId$/, /^config\.runLabel$/, /^config\.pods\./, /^config\.llmBaseUrl$/,
  /^config\.overheadBaseUrl$/, /^config\.logDir$/, /^config\.port$/, /^config\.oholPort$/, /^config\.clockDir$/, /^secrets\./, /^deploy\./,
  /^server\.port$/,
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

const isSecretKey = (k: string) => /(_API_KEY|_TOKEN|_SECRET)(_FILE)?$/.test(k) || k === "OPENROUTER_API_KEY";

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
  // the stream's overhead calls must not go to the agents' serving pods (load, shared backoff)
  const streamOn = [c.narratorIntervalMs, c.directorIntervalMs, c.storyIntervalMs, c.fieldNotesIntervalMs].some((x: number) => x > 0);
  const podUrls = new Set([c.llmBaseUrl, ...(c.pods?.pods ?? []).map((p: { llm: string }) => p.llm)].map((u: string) => String(u).replace(/\/+$/, "")));
  if (streamOn && podUrls.has(String(c.overheadBaseUrl).replace(/\/+$/, ""))) out.push("the stream services (narrator/director/story/field notes) would call the agents' serving pod: set OVERHEAD_BASE_URL elsewhere");
  return out;
}

export function diffArms(shared: string, armA: string, armB: string): StudyDiff {
  const badArmKeys: string[] = [];
  for (const f of [armA, armB]) for (const k of Object.keys(parseEnvFile(f))) if (!ARM_KEYS.has(k)) badArmKeys.push(`${path.basename(f)}: ${k}`);
  const ea = effective([shared, armA]), eb = effective([shared, armB]);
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

// --- the child: evaluate config.ts with this process's env and print the effective settings
async function child() {
  const cfgMod = await import("../config.ts");
  const { regenSettingsFromEnv } = await import("../regen.ts");
  const { serverSetting } = await import("../agentspec.ts");
  const cfg: Record<string, unknown> = { ...cfgMod.config };
  for (const k of ["llmApiKey", "overheadApiKey", "mixerApiKey", "controlToken"]) cfg[k] = cfg[k] ? "<set>" : "<unset>";
  const constants = {
    OBS_LEGACY: cfgMod.OBS_LEGACY, VIEW_RADIUS: cfgMod.VIEW_RADIUS, PEOPLE_RADIUS: cfgMod.PEOPLE_RADIUS, MAX_KINDS: cfgMod.MAX_KINDS,
    MAX_PEOPLE: cfgMod.MAX_PEOPLE, DANGER_RADIUS: cfgMod.DANGER_RADIUS, HINT_RADIUS: cfgMod.HINT_RADIUS, GRAVE_NAMES: cfgMod.GRAVE_NAMES,
  };
  const regen = regenSettingsFromEnv(process.env, cfgMod.config.continuous);
  // game server settings as server/run.sh leaves them (our overrides over the stock files we know of)
  const dir = path.join(repo, "server/settings");
  const names = new Set(readdirSync(dir).filter((f) => f.endsWith(".ini")).map((f) => f.slice(0, -4)));
  for (const k of Object.keys(process.env)) if (k.startsWith("OHOL_SETTING_")) names.add(k.slice("OHOL_SETTING_".length));
  const server: Record<string, string | null> = {};
  for (const n of [...names].sort()) server[n] = serverSetting(n, process.env, dir).value;
  // run.sh: TIME_SCALE -> timeScale, TURN_CLOCK -> mtsTurnClock (OHOL_SETTING_* wins), PORT_OVERRIDE -> port
  if (process.env.TIME_SCALE && !process.env.OHOL_SETTING_timeScale) server.timeScale = process.env.TIME_SCALE;
  if (process.env.TURN_CLOCK && !process.env.OHOL_SETTING_mtsTurnClock) server.mtsTurnClock = process.env.TURN_CLOCK;
  server.port = process.env.GAME_PORT ?? server.port ?? null;
  const content = path.join(repo, "server/contentSettings");
  const h = createHash("sha256");
  if (existsSync(content)) for (const f of readdirSync(content).sort()) h.update(f).update(readFileSync(path.join(content, f)));
  const out = { config: cfg, constants, regen: { ...regen, pidFile: null, requestFile: null }, server, contentSettingsSha256: h.digest("hex"), mapSeed: process.env.MAP_SEED ?? null };
  process.stdout.write(JSON.stringify(out) + "\n");
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "child") return child();
  if (cmd === "dump") {
    process.stdout.write(JSON.stringify(effective(args), null, 1) + "\n");
    return;
  }
  if (cmd === "diff" || cmd === undefined) {
    const d = path.join(repo, "deploy/study");
    const [shared, a, b] = args.length ? args : [path.join(d, "shared.env"), path.join(d, "mixed.env"), path.join(d, "control.env")];
    const res = diffArms(shared, a, b);
    console.log(`compared ${res.compared} effective settings of ${path.basename(a)} and ${path.basename(b)} (on ${path.basename(shared)})`);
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
  throw new Error("usage: study-config.ts [diff [shared a b] | dump files...]");
}

if (process.argv[1]?.endsWith("study-config.ts")) await main();
