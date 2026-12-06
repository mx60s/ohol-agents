// A refused study start (deploy/study/run-world.sh, when launch-checks.sh refuses): one alert through the owner's mail
// chain (runalert.ts, MONITOR_EMAIL with the mail files), because on Fly the machine then restarts and refuses again in a
// loop with no monitor running. Rate-limited so a loop doesn't send hundreds: at most one an hour, or one every
// LAUNCH_ALERT_MIN_GAP_MS (10 min) when the reason changed. The state is LOG_DIR/research/launch-alert.json.
//
//   npx tsx src/tools/launch-alert.ts --reason-file <launch-checks stderr>       (environment: the world's, as run-world.sh builds it)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runAlert } from "../runalert.ts";

export const LAUNCH_ALERT_SAME_GAP_MS = 3600_000;
export const LAUNCH_ALERT_MIN_GAP_MS = 600_000;

/** whether to send now, given the last alert sent; and the state to keep */
export function launchAlertDue(prev: { t?: number; reason?: string; suppressed?: number } | null, reason: string, now: number): { send: boolean; state: { t: number; reason: string; suppressed: number } } {
  const since = prev?.t ? now - prev.t : Infinity;
  const send = since >= LAUNCH_ALERT_SAME_GAP_MS || (prev?.reason !== reason && since >= LAUNCH_ALERT_MIN_GAP_MS);
  return send ? { send, state: { t: now, reason, suppressed: 0 } } : { send, state: { t: prev!.t!, reason: prev!.reason ?? "", suppressed: (prev?.suppressed ?? 0) + 1 } };
}

/** the refusal's own lines (the last few of launch-checks' stderr), keys never included: launch-checks prints none */
export function refusalReason(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.slice(-6).join("\n").slice(0, 2000) || "(launch-checks.sh gave no reason)";
}

async function main() {
  const i = process.argv.indexOf("--reason-file");
  const file = i > 0 ? process.argv[i + 1] : "";
  const reason = refusalReason(file && existsSync(file) ? readFileSync(file, "utf8") : "");
  const logDir = (process.env.LOG_DIR ?? "").replace(/^~(?=\/)/, process.env.HOME ?? "~") || "/data/logs";
  const runId = process.env.RUN_ID || "study";
  const stateFile = path.join(logDir, "research", "launch-alert.json");
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    prev = null;
  }
  const d = launchAlertDue(prev, reason, Date.now());
  mkdirSync(path.dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(d.state));
  if (!d.send) {
    console.error(`launch refused again; alert not repeated (${d.state.suppressed} suppressed since the last one)`);
    return;
  }
  const r = await runAlert(logDir, runId, "the study world refused to start",
    `deploy/study/run-world.sh ${process.env.STUDY_ARM ?? "?"}: launch-checks.sh refused the start. The world is not running${process.env.FLY_APP_NAME ? ` (Fly app ${process.env.FLY_APP_NAME}: a refusal that may pass by itself, such as a pod not answering, is checked again with a backoff up to 10 minutes, for as long as it lasts; a configuration refusal restarts the machine and parks it after 3; this alert repeats at most hourly)` : ""}.\n\n${reason}`,
    prev?.suppressed ? { repeatsSuppressedBefore: prev.suppressed } : null);
  console.error(`launch refusal alert sent via ${r.via}${r.errors.length ? ` (${r.errors.join("; ")})` : ""}`);
}

if (process.argv[1]?.endsWith("launch-alert.ts")) await main();
