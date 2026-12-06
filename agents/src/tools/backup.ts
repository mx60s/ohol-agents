// The off-site backup to a private Hugging Face dataset repo (BACKUP=hf; docs/backup.md).
//
//   npx tsx src/tools/backup.ts watch            # a cycle every BACKUP_EVERY_MIN (run-world.sh starts it next to the world)
//   npx tsx src/tools/backup.ts once             # one cycle now (exit 1 if it failed)
//   npx tsx src/tools/backup.ts check            # the settings, the token file, and that the repo exists and is private
//   npx tsx src/tools/backup.ts restore --run <runId> --out <dir> [--repo owner/name] [--token-file f] [--endpoint url]
//
// Settings come from the environment (the world's, as run-world.sh builds it): BACKUP, BACKUP_HF_OWNER, BACKUP_HF_REPO,
// BACKUP_EVERY_MIN, ..., RUN_ID, LOG_DIR, WORLD_DIR. The token is read from the file HF_TOKEN_FILE and only ever sent in
// request headers; it is never printed or logged.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Backup } from "../backup/backup.ts";
import { Hub } from "../backup/hub.ts";
import { restoreRun } from "../backup/restore.ts";
import { backupPlaceholder, backupProblems, backupSettings } from "../backup/settings.ts";
import { runAlert } from "../runalert.ts";
import { PROBE_TRANSIENT_EXIT, transientProbeError } from "./probe-exit.ts";

const home = (p: string) => p.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** the token from HF_TOKEN_FILE (or --token-file); throws without printing it */
export function readToken(file: string | undefined): string {
  if (!file) throw new Error("HF_TOKEN_FILE is not set (the Hub token, as a file; on Fly the secret HF_TOKEN_B64)");
  const f = home(file);
  if (!existsSync(f)) throw new Error(`HF_TOKEN_FILE ${f} does not exist`);
  const t = readFileSync(f, "utf8").trim();
  if (!t) throw new Error(`HF_TOKEN_FILE ${f} is empty`);
  return t;
}

async function main() {
  const cmd = process.argv[2];
  const env = process.env;
  const s = backupSettings(env);
  if (arg("repo")) s.repo = arg("repo")!;
  if (arg("endpoint")) s.endpoint = arg("endpoint")!.replace(/\/+$/, "");
  const logDir = home(arg("log-dir") ?? env.LOG_DIR ?? "/data/logs");
  const base = env.RUN_ID || "study";

  if (cmd === "restore") {
    const runId = arg("run");
    const out = arg("out");
    if (!runId || !out) throw new Error("usage: backup.ts restore --run <runId> --out <dir> [--repo owner/name] [--token-file f]");
    if (!s.repo) throw new Error("no repo: set BACKUP_HF_OWNER and BACKUP_HF_REPO, or pass --repo owner/name");
    const hub = new Hub({ endpoint: s.endpoint, repo: s.repo, token: readToken(arg("token-file") ?? env.HF_TOKEN_FILE) });
    const rep = await restoreRun(hub, runId, path.resolve(home(out)));
    for (const p of rep.problems) console.log(`PROBLEM ${p}`);
    console.log(rep.problems.length ? `RESTORE INCOMPLETE: ${rep.problems.length} problem(s)` : `RESTORE OK: ${rep.downloaded} file(s), ${rep.restored} rebuilt under ${path.join(rep.outDir, "restored")}`);
    if (rep.problems.length) process.exit(1);
    return;
  }

  if (s.mode !== "hf") {
    console.log(`BACKUP=${s.mode}: nothing to do`);
    return;
  }
  const problems = backupProblems(s);
  if (backupPlaceholder(s)) problems.push(`BACKUP_HF_OWNER is still the staging placeholder: fill in the Hub account that owns the repo (deploy/README.md, staging checklist)`);
  if (problems.length) throw new Error(problems.join("; "));
  const hub = new Hub({ endpoint: s.endpoint, repo: s.repo, token: readToken(env.HF_TOKEN_FILE) });

  if (cmd === "check") {
    const info = await hub.repoInfo();
    if (!info.private) throw new Error(`the Hub repo ${s.repo} is public: make it private before the backup may write to it`);
    console.log(`BACKUP CHECK OK: ${s.repo} exists and is private; a cycle every ${s.everyMin} min, the world every ${s.worldEveryMin} min`);
    return;
  }

  const runId = () => b.status.runId ?? base;
  const b: Backup = new Backup({
    logDir, worldDir: env.WORLD_DIR ? home(env.WORLD_DIR) : null, base, settings: s, hub,
    alert: (subject, text, data) => runAlert(logDir, runId(), subject, text, data ?? null, env),
  });
  if (cmd === "once") {
    const r = await b.cycle();
    console.log(r.ok ? `backup cycle ok: ${r.uploaded} file(s) uploaded, ${b.status.unbackedBytes} bytes unbacked` : `backup cycle failed: ${r.error}`);
    if (!r.ok) process.exit(1);
    return;
  }
  if (cmd === "watch") {
    console.log(`[backup] watching ${logDir} for ${base}: a cycle every ${s.everyMin} min to ${s.repo}`);
    for (;;) {
      const t0 = Date.now();
      const r = await b.cycle();
      console.log(`[backup] ${new Date().toISOString()} ${r.ok ? `ok: ${r.uploaded} uploaded, ${(b.status.unbackedBytes / 1e6).toFixed(1)} MB unbacked` : `failed: ${r.error}`}`);
      await new Promise((res) => setTimeout(res, Math.max(10_000, s.everyMin * 60_000 - (Date.now() - t0))));
    }
  }
  throw new Error("usage: backup.ts watch | once | check | restore --run <runId> --out <dir>");
}

if (process.argv[1]?.endsWith("backup.ts")) {
  main().catch((e) => {
    console.error(`[backup] ${(e as Error)?.message ?? e}`);
    // check (launch-checks.sh): the Hub could not be reached or timed out = transient (launch-park.sh checks again in place)
    process.exit(process.argv[2] === "check" && transientProbeError(e) ? PROBE_TRANSIENT_EXIT : 1);
  });
}
