// A run's effective settings, recorded when the run's log dir is created (<run dir>/settings.json), so two
// launched worlds can be compared as they actually ran (npx tsx src/tools/study-config.ts runs a.json b.json),
// not only as their settings files say. Also what the comparison does not cover but a reviewer needs: the
// commit, the game server binary's digest, and the serving pods' state and launch flags.
//
// settings.json: {
//   writtenAt, runId, pid,
//   commit: git HEAD of this checkout (or STUDY_COMMIT / APP_VERSION),  appVersion,
//   effective: collectEffective() with the game server's settings read from the world's own run dir
//              (what server/run.sh actually wrote) and its own terrain seed file,
//   env: every environment variable of the agents service (key-like variables only as "set" / "file"),
//   serverBinarySha256: sha256 of <world dir>/OneLifeServer (the binary run.sh linked in),
//   pods: per pod: GET /v1/models and /version of vLLM, GET /health of the mixer (pole-set signatures),
//   podLaunchFlags: POD_LAUNCH_FLAGS verbatim (what the pods were started with; vLLM doesn't report its flags)
// }

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** variables whose values are never recorded */
// keys, and the owner's mail address and account (private details): recorded only as set / unset / file
export const isSecretKey = (k: string) => /(_API_KEY|_TOKEN|_SECRET|PASSWORD|_PASS)(_FILE)?$/i.test(k) || /^(ALERT_EMAIL_TO|ALERT_EMAIL_FROM|SMTP_USER)(_FILE)?$/.test(k) || k === "OPENROUTER_API_KEY";

/**
 * The effective settings of this process: config.ts (keys masked), the observation constants, world
 * regeneration, the game server's settings (serverSettingsDir *.ini, then OHOL_SETTING_* and TIME_SCALE /
 * TURN_CLOCK as server/run.sh applies them, unless `serverIsRunDir`: then the dir is what the server read),
 * a hash of the content overlay, and the map seed.
 */
export async function collectEffective(o: { env: NodeJS.ProcessEnv; serverSettingsDir: string; contentDir: string; mapSeed: string | null; serverIsRunDir?: boolean }) {
  const cfgMod = await import("./config.ts");
  const { regenSettingsFromEnv } = await import("./regen.ts");
  const { serverSetting } = await import("./agentspec.ts");
  const cfg: Record<string, unknown> = { ...cfgMod.config };
  for (const k of ["llmApiKey", "overheadApiKey", "mixerApiKey", "controlToken"]) cfg[k] = cfg[k] ? "<set>" : "<unset>";
  const constants = {
    OBS_LEGACY: cfgMod.OBS_LEGACY, VIEW_RADIUS: cfgMod.VIEW_RADIUS, PEOPLE_RADIUS: cfgMod.PEOPLE_RADIUS, MAX_KINDS: cfgMod.MAX_KINDS,
    MAX_PEOPLE: cfgMod.MAX_PEOPLE, DANGER_RADIUS: cfgMod.DANGER_RADIUS, HINT_RADIUS: cfgMod.HINT_RADIUS, GRAVE_NAMES: cfgMod.GRAVE_NAMES,
  };
  const regen = regenSettingsFromEnv(o.env, cfgMod.config.continuous);
  const dir = o.serverSettingsDir;
  const names = new Set(existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".ini")).map((f) => f.slice(0, -4)) : []);
  const env = o.serverIsRunDir ? {} : o.env;
  if (!o.serverIsRunDir) for (const k of Object.keys(o.env)) if (k.startsWith("OHOL_SETTING_")) names.add(k.slice("OHOL_SETTING_".length));
  const server: Record<string, string | null> = {};
  for (const n of [...names].sort()) server[n] = serverSetting(n, env, dir).value;
  if (!o.serverIsRunDir) {
    // run.sh: TIME_SCALE -> timeScale, TURN_CLOCK -> mtsTurnClock (OHOL_SETTING_* wins), PORT_OVERRIDE -> port
    if (o.env.TIME_SCALE && !o.env.OHOL_SETTING_timeScale) server.timeScale = o.env.TIME_SCALE;
    if (o.env.TURN_CLOCK && !o.env.OHOL_SETTING_mtsTurnClock) server.mtsTurnClock = o.env.TURN_CLOCK;
    server.port = o.env.GAME_PORT ?? server.port ?? null;
  }
  const h = createHash("sha256");
  if (existsSync(o.contentDir)) for (const f of readdirSync(o.contentDir).sort()) {
    const p = path.join(o.contentDir, f);
    try {
      h.update(f).update(readFileSync(p));
    } catch {
      h.update(f);
    }
  }
  return {
    config: cfg, constants, regen: { ...regen, pidFile: null, requestFile: null }, server, contentSettingsSha256: h.digest("hex"), mapSeed: o.mapSeed,
    // the founders' tiles as recorded in the study settings (deploy/study/shared.env), checked against the server's offsets
    founderTiles: o.env.STUDY_FOUNDER_TILES ?? null,
    // the distress monitor (a separate process, deploy/study/run-world.sh; it only reads logs): its settings, keys masked
    monitor: await monitorEffective(o.env),
    studyMonitor: o.env.STUDY_MONITOR ?? null,
    noDotenv: o.env.OHOL_NO_DOTENV ?? null,
  };
}

async function monitorEffective(env: NodeJS.ProcessEnv) {
  const { monitorSettings } = await import("./monitor/settings.ts");
  const m: Record<string, unknown> = { ...monitorSettings(env) };
  for (const k of ["smtpPass", "githubToken", "emailTo", "emailFrom", "smtpUser"]) m[k] = m[k] ? "<set>" : "<unset>";
  return m;
}

function sha256File(f: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(realpathSync(f))).digest("hex");
  } catch {
    return null;
  }
}

function patchList(f: string): { patches: string[]; sources: Record<string, string>; digest: string | null; binary: string | null } | null {
  try {
    const lines = readFileSync(f, "utf8").trim().split("\n");
    const digest = lines.find((l) => l.startsWith("digest "))?.slice(7).trim() ?? null;
    const binary = lines.find((l) => l.startsWith("binary "))?.slice(7).trim() ?? null;
    // the source commits the server was built from (server/build.sh "source <repo> <commit>", pinned in server/sources.env)
    const sources = Object.fromEntries(lines.filter((l) => l.startsWith("source ")).map((l) => l.split(/\s+/).slice(1, 3)));
    return { patches: lines.filter((l) => !l.startsWith("digest ") && !l.startsWith("binary ") && !l.startsWith("source ")), sources, digest, binary };
  } catch {
    return null;
  }
}

function gitHead(): string | null {
  try {
    return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

async function getJson(url: string, key: string, timeoutMs = 10_000): Promise<unknown> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: ctl.signal });
    const text = await r.text();
    try {
      return { status: r.status, body: JSON.parse(text) };
    } catch {
      return { status: r.status, body: text.slice(0, 500) };
    }
  } catch (e) {
    return { error: (e as Error).message };
  } finally {
    clearTimeout(t);
  }
}

const written = new Set<string>();

/** Write <run dir>/settings.json (once per run dir). Never throws. */
export async function writeRunSettings(runDir: string, cfg: Config, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (written.has(runDir)) return;
  written.add(runDir);
  try {
    const worldDir = env.WORLD_DIR || cfg.clockDir;
    const runSettings = path.join(worldDir, "settings");
    const fromRunDir = existsSync(runSettings);
    const seedFile = path.join(worldDir, "biomeRandSeed.txt");
    const mapSeed = existsSync(seedFile) ? readFileSync(seedFile, "utf8").trim().replace(/\s+/g, " ") : env.MAP_SEED ?? null;
    const effective = await collectEffective({
      env, serverSettingsDir: fromRunDir ? runSettings : path.join(repo, "server/settings"), serverIsRunDir: fromRunDir,
      contentDir: fromRunDir && existsSync(path.join(worldDir, "contentSettings")) ? path.join(worldDir, "contentSettings") : path.join(repo, "server/contentSettings"), mapSeed,
    });
    const envOut: Record<string, string> = {};
    for (const k of Object.keys(env).sort()) {
      const v = env[k] ?? "";
      envOut[k] = isSecretKey(k) ? (v ? (k.endsWith("_FILE") ? "file" : "set") : "unset") : v;
    }
    const pods = cfg.pods?.pods ?? [];
    const key = cfg.llmApiKey;
    const podState = [];
    for (const p of pods) {
      const root = p.llm.replace(/\/v1\/?$/, "");
      podState.push({
        name: p.name, llm: p.llm, mixer: p.mixer,
        models: await getJson(`${p.llm}/models`, key), version: await getJson(`${root}/version`, key),
        mixerHealth: p.mixer ? await getJson(`${p.mixer}/health`, cfg.mixerApiKey) : null,
      });
    }
    const rec = {
      writtenAt: new Date().toISOString(), runId: cfg.runId, pid: process.pid,
      commit: env.STUDY_COMMIT || gitHead() || null, appVersion: env.APP_VERSION ?? null,
      effective, env: envOut,
      serverBinary: fromRunDir ? path.join(worldDir, "OneLifeServer") : null,
      serverBinarySha256: fromRunDir ? sha256File(path.join(worldDir, "OneLifeServer")) : null,
      // the patches the binary was built with (server/build.sh mtsPatches.txt, linked into the run dir), and whether
      // they are this checkout's (STUDY_PATCHES_SHA256, set by deploy/study/run-world.sh)
      serverPatches: fromRunDir ? patchList(path.join(worldDir, "mtsPatches.txt")) : null,
      serverPatchesMatch: fromRunDir && env.STUDY_PATCHES_SHA256 ? patchList(path.join(worldDir, "mtsPatches.txt"))?.digest === env.STUDY_PATCHES_SHA256 : null,
      pods: podState, podLaunchFlags: env.POD_LAUNCH_FLAGS ?? null,
    };
    const file = path.join(runDir, "settings.json");
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec, null, 1) + "\n");
    renameSync(tmp, file);
  } catch (e) {
    console.error("settings.json write failed", (e as Error).message);
  }
}
