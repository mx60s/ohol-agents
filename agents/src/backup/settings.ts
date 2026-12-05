// The off-site backup's settings (BACKUP=off|hf; docs/backup.md). Pure: read by config.ts (so study-diff compares them
// and settings.json records them) and by the uploader process itself (tools/backup.ts), which must not load config.ts.
// The token is never a setting: HF_TOKEN_FILE names a file, read only by the uploader.

export const BACKUP_OWNER_PLACEHOLDER = "FILL_AT_STAGING";

export interface BackupSettings {
  /** "off" (default) or "hf": a private Hugging Face dataset repo */
  mode: string;
  /** "<owner>/<name>" (BACKUP_HF_OWNER + BACKUP_HF_REPO, or BACKUP_HF_REPO when it already has a "/"); "" when unset */
  repo: string;
  /** the Hub's address (BACKUP_HF_ENDPOINT; tests point it at a fake hub) */
  endpoint: string;
  /** minutes between cycles (BACKUP_EVERY_MIN) */
  everyMin: number;
  /** minutes between snapshots of the game world (BACKUP_WORLD_EVERY_MIN) */
  worldEveryMin: number;
  /** alert when this many MB of run files are not backed up (BACKUP_ALERT_UNBACKED_MB) */
  alertUnbackedMb: number;
  /** consecutive failed cycles that send an alert (BACKUP_ALERT_FAILED_CYCLES) */
  alertFailedCycles: number;
  /** largest piece of a live file uploaded at once, before compression (BACKUP_CHUNK_MAX_MB) */
  chunkMaxMb: number;
  /** ALLOW_NO_BACKUP=1: a study start with BACKUP=off is accepted (study-diff refuses it otherwise) */
  allowNoBackup: boolean;
}

export function backupSettings(env: NodeJS.ProcessEnv): BackupSettings {
  const num = (k: string, d: number) => (env[k] && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  const owner = (env.BACKUP_HF_OWNER ?? "").trim();
  const name = (env.BACKUP_HF_REPO ?? "").trim();
  return {
    mode: (env.BACKUP ?? "").trim() || "off",
    repo: name.includes("/") ? name : owner && name ? `${owner}/${name}` : "",
    endpoint: ((env.BACKUP_HF_ENDPOINT ?? "").trim() || "https://huggingface.co").replace(/\/+$/, ""),
    everyMin: Math.max(1, num("BACKUP_EVERY_MIN", 30)),
    worldEveryMin: Math.max(1, num("BACKUP_WORLD_EVERY_MIN", 60)),
    alertUnbackedMb: Math.max(0.001, num("BACKUP_ALERT_UNBACKED_MB", 1024)),
    alertFailedCycles: Math.max(1, Math.floor(num("BACKUP_ALERT_FAILED_CYCLES", 3))),
    chunkMaxMb: Math.max(1, num("BACKUP_CHUNK_MAX_MB", 64)),
    allowNoBackup: env.ALLOW_NO_BACKUP === "1",
  };
}

/** Settings that don't fit (empty = fine): checked by study-diff (consistency) and at the uploader's start. */
export function backupProblems(b: BackupSettings | undefined | null): string[] {
  if (!b) return [];
  if (b.mode !== "off" && b.mode !== "hf") return [`BACKUP must be "off" or "hf"; got "${b.mode}"`];
  if (b.mode === "off") return b.allowNoBackup ? [] : ["BACKUP=off: the run's data would live only on the machine running the world; set BACKUP=hf (docs/backup.md), or ALLOW_NO_BACKUP=1 to accept it"];
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(b.repo)) return [`BACKUP=hf needs BACKUP_HF_OWNER and BACKUP_HF_REPO ("<owner>/<name>"); got "${b.repo}"`];
  return [];
}

/** The start's own refusal (launch-checks.sh): the owner part still the staging placeholder. */
export function backupPlaceholder(b: BackupSettings): boolean {
  return b.mode === "hf" && (b.repo.split("/")[0] === BACKUP_OWNER_PLACEHOLDER || !b.repo);
}
