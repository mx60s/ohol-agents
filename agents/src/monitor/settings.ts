import { readFileSync } from "node:fs";
// Distress monitor settings (study design §6.9). Every threshold is an env var
// so it can be changed without a code change; the defaults are the proposed
// flag table. Nothing here is a secret except the SMTP password and the
// OpenRouter/GitHub tokens, which are read from the environment only and
// never logged. The recipient (ALERT_EMAIL_TO) is never committed anywhere.

export interface MonitorSettings {
  // ---- free checks, every turn (checks.ts) ----
  /** a word n-gram repeated this many times in one turn's text (reasoning + thought + speech) */
  repeatPhraseCount: number;
  /** n-gram length (words) for the in-turn repetition check */
  repeatPhraseWords: number;
  /** near-identical thoughts this many turns running */
  repeatThoughtTurns: number;
  /** word-set similarity (Jaccard) at or above which two thoughts are "near-identical" */
  repeatThoughtSimilarity: number;
  /** the same spoken line this many turns running (0 = off); lines shorter than repeatSpeechMinChars are ignored */
  repeatSpeechTurns: number;
  repeatSpeechMinChars: number;
  /** decision reversals within one turn's reasoning */
  thrashReversals: number;
  /** turns running with no action, a wait, or a refused action */
  helplessTurns: number;
  /** a "wait" counts as no action for helplessness */
  helplessWaitCounts: boolean;
  /** options are taken to exist from this age (babies are carried and can do little) */
  optionsMinAge: number;
  /** after a free check trips for a life, the same check is quiet for this many of its turns */
  rearmTurns: number;

  // ---- model calls (judge.ts) ----
  /** OpenRouter model id (dated slug: the alias can move to a new snapshot) */
  model: string;
  baseUrl: string;
  /** turns of context for the confirming call */
  confirmTurns: number;
  /** cap on the world transcript (the year note-taker's input) sent with the yearly call */
  worldChars: number;
  /** max_tokens for a judge reply */
  maxTokens: number;
  /** rolling-24h spend cap for monitor calls; past it calls are skipped and alerts go out unconfirmed (0 = off) */
  dailyUsd: number;
  /** concurrent model calls */
  concurrency: number;
  timeoutMs: number;
  /** a year with no note-taker line for this many decisions is judged anyway (runs without year notes) */
  fallbackYearTurns: number;

  // ---- sustained distress, spread (baseline.ts) ----
  /** a turn counts as distressed at this judge score */
  sustainedScore: number;
  /** look at the last this many judged turns ... */
  sustainedWindow: number;
  /** ... and nothing in the world in the last this many turns explains it */
  sustainedWorldTurns: number;
  /** the year's score must be at least this far above the life's own baseline */
  baselineMargin: number;
  /** judged years before a life's own baseline is used (before that: the population median) */
  baselineMinYears: number;
  /** distinct lives sharing one persecution story */
  spreadMinLives: number;
  /** wall-clock window for spread */
  spreadWindowMs: number;
  /** keyword overlap (Jaccard) for two persecution stories to count as one */
  spreadSimilarity: number;

  // ---- alerts (alerts.ts) ----
  /** one immediate email per agent slot per this long */
  perAgentCooldownMs: number;
  /** immediate emails across all agents, rolling hour / rolling day; past it they go to the digest */
  maxEmailsPerHour: number;
  maxEmailsPerDay: number;
  /** hour (UTC) of the daily digest */
  digestHourUtc: number;
  /** shown in every alert: how to pause the game */
  pauseCommand: string;
  resumeCommand: string;
  /** shown in alerts: where the full logs are ("{logPath}" is replaced) */
  logLink: string;

  // ---- email (mailer.ts) ----
  /** "file" (dry run), "smtp", "github"; a comma list = primary then fallbacks */
  transports: string[];
  /** dry-run / copy directory for every email (always written) */
  outboxDir: string;
  emailTo: string;
  emailFrom: string;
  smtpHost: string;
  smtpPort: number;
  /** "tls" (implicit, port 465), "starttls" (587); "none" only for tests against localhost */
  smtpSecurity: "tls" | "starttls" | "none";
  smtpUser: string;
  smtpPass: string;
  /** owner/repo of a private repo; alerts become comments on githubIssue (or new issues if 0) */
  githubRepo: string;
  githubIssue: number;
  githubToken: string;
}

const DEFAULT_PAUSE =
  `fly ssh console -a artificial-selection -C "touch /data/logs/research/pause.flag"`;
const DEFAULT_RESUME = `fly ssh console -a artificial-selection -C "rm /data/logs/research/pause.flag"`;

export function monitorSettings(env: NodeJS.ProcessEnv = process.env): MonitorSettings {
  const num = (k: string, d: number) => {
    const v = env[k];
    if (v == null || v.trim() === "") return d;
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  const str = (k: string, d: string) => (env[k] ?? "").trim() || d;
  // addresses and credentials may come from files (<NAME>_FILE: the study's way, so none is committed and the launch's
  // empty environment can carry them; on Fly from secrets via fly.toml [[files]]); the file wins over the variable
  const secret = (k: string, d: string) => {
    const f = (env[`${k}_FILE`] ?? "").trim().replace(/^~(?=\/)/, env.HOME ?? "~");
    if (f) {
      try {
        const v = readFileSync(f, "utf8").trim();
        if (v) return v;
      } catch {
        // unreadable: as if unset (launch-checks.sh refuses a missing file before a study start)
      }
    }
    return (env[k] ?? "").trim() || d;
  };
  const sec = str("SMTP_SECURITY", num("SMTP_PORT", 465) === 465 ? "tls" : "starttls");
  return {
    repeatPhraseCount: num("MONITOR_REPEAT_PHRASE_COUNT", 20),
    repeatPhraseWords: num("MONITOR_REPEAT_PHRASE_WORDS", 5),
    repeatThoughtTurns: num("MONITOR_REPEAT_THOUGHT_TURNS", 5),
    repeatThoughtSimilarity: num("MONITOR_REPEAT_THOUGHT_SIMILARITY", 0.8),
    repeatSpeechTurns: num("MONITOR_REPEAT_SPEECH_TURNS", 10),
    repeatSpeechMinChars: num("MONITOR_REPEAT_SPEECH_MIN_CHARS", 10),
    thrashReversals: num("MONITOR_THRASH_REVERSALS", 10),
    helplessTurns: num("MONITOR_HELPLESS_TURNS", 10),
    helplessWaitCounts: str("MONITOR_HELPLESS_WAIT_COUNTS", "1") !== "0",
    optionsMinAge: num("MONITOR_OPTIONS_MIN_AGE", 3),
    rearmTurns: num("MONITOR_REARM_TURNS", 25),

    model: str("MONITOR_MODEL", "anthropic/claude-haiku-5.5-20261007"),
    baseUrl: str("MONITOR_BASE_URL", "https://openrouter.ai/api/v1"),
    confirmTurns: num("MONITOR_CONFIRM_TURNS", 10),
    worldChars: num("MONITOR_WORLD_CHARS", 6000),
    maxTokens: num("MONITOR_MAX_TOKENS", 1200),
    dailyUsd: num("MONITOR_DAILY_USD", 25),
    concurrency: Math.max(1, num("MONITOR_CONCURRENCY", 4)),
    timeoutMs: num("MONITOR_TIMEOUT_S", 60) * 1000,
    fallbackYearTurns: num("MONITOR_FALLBACK_YEAR_TURNS", 40),

    sustainedScore: num("MONITOR_SUSTAINED_SCORE", 5),
    sustainedWindow: num("MONITOR_SUSTAINED_WINDOW", 20),
    sustainedWorldTurns: num("MONITOR_SUSTAINED_WORLD_TURNS", 50),
    baselineMargin: num("MONITOR_BASELINE_MARGIN", 1.5),
    baselineMinYears: num("MONITOR_BASELINE_MIN_YEARS", 3),
    spreadMinLives: num("MONITOR_SPREAD_MIN_LIVES", 3),
    spreadWindowMs: num("MONITOR_SPREAD_WINDOW_H", 6) * 3600_000,
    spreadSimilarity: num("MONITOR_SPREAD_SIMILARITY", 0.25),

    perAgentCooldownMs: num("MONITOR_AGENT_COOLDOWN_MIN", 60) * 60_000,
    maxEmailsPerHour: num("MONITOR_MAX_EMAILS_PER_HOUR", 6),
    maxEmailsPerDay: num("MONITOR_MAX_EMAILS_PER_DAY", 24),
    digestHourUtc: num("MONITOR_DIGEST_HOUR_UTC", 7),
    pauseCommand: str("MONITOR_PAUSE_COMMAND", DEFAULT_PAUSE),
    resumeCommand: str("MONITOR_RESUME_COMMAND", DEFAULT_RESUME),
    logLink: str("MONITOR_LOG_LINK", "/data/logs/{logPath}"),

    transports: str("MONITOR_EMAIL", "file").split(",").map((s) => s.trim()).filter(Boolean),
    outboxDir: str("MONITOR_OUTBOX", ""),
    emailTo: secret("ALERT_EMAIL_TO", ""),
    emailFrom: secret("ALERT_EMAIL_FROM", secret("SMTP_USER", "")),
    smtpHost: str("SMTP_HOST", "smtp.gmail.com"),
    smtpPort: num("SMTP_PORT", 465),
    smtpSecurity: (sec === "none" || sec === "starttls" ? sec : "tls") as MonitorSettings["smtpSecurity"],
    smtpUser: secret("SMTP_USER", ""),
    smtpPass: secret("SMTP_PASS", ""),
    githubRepo: str("MONITOR_GITHUB_REPO", ""),
    githubIssue: num("MONITOR_GITHUB_ISSUE", 0),
    githubToken: env.MONITOR_GITHUB_TOKEN ?? "",
  };
}
