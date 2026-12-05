// The run's own alerts (the cut and replies alarms, serving pauses, identity refusals, log pruning, a refused launch):
// sent like the distress monitor's, through the owner's mail chain (MONITOR_EMAIL: an .eml in
// LOG_DIR/research/monitor-outbox always, plus smtp / github when configured; addresses and credentials from files,
// monitor/settings.ts), and recorded in LOG_DIR/research/interventions.jsonl as kind "alert" (flag "run").

import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { FileMailer, mailChain } from "./monitor/mailer.ts";
import { monitorSettings } from "./monitor/settings.ts";

export async function runAlert(logDir: string, runId: string, subject: string, text: string, data: unknown = null, env: NodeJS.ProcessEnv = process.env): Promise<{ via: string; errors: string[] }> {
  const dir = path.join(logDir, "research", "monitor-outbox");
  const m = { subject: `[${runId}] ${subject}`, text: `${text}${data == null ? "" : `\n\n${JSON.stringify(data, null, 1)}`}\n` };
  const note = (rec: Record<string, unknown>) => {
    try {
      mkdirSync(path.join(logDir, "research"), { recursive: true });
      appendFileSync(path.join(logDir, "research", "interventions.jsonl"), JSON.stringify({ t: Date.now(), runId, ...rec }) + "\n");
    } catch (e) {
      console.error("interventions log write failed", e);
    }
  };
  let chain: { send(m: { subject: string; text: string }): Promise<{ via: string; errors: string[] }> };
  try {
    chain = mailChain(monitorSettings(env), dir);
  } catch (e) {
    console.error("alert transports misconfigured; writing the outbox only", e);
    chain = { send: async (x) => (await new FileMailer(dir).send(x), { via: "file", errors: [String((e as Error)?.message ?? e)] }) };
  }
  try {
    const r = await chain.send(m);
    note({ kind: "alert", flag: "run", recipient: "owner", via: r.via, detail: subject, ...(r.errors.length ? { errors: r.errors } : {}) });
    return r;
  } catch (e) {
    console.error("alert send failed", e);
    note({ kind: "alert-failed", flag: "run", detail: subject, error: String((e as Error)?.message ?? e) });
    return { via: "none", errors: [String((e as Error)?.message ?? e)] };
  }
}
