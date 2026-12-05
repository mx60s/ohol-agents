// Routing flags to the owner (study design §6.9): repetition, distress about
// the situation itself and decision thrashing email at once; everything else
// (and anything over a rate limit) goes into the daily digest. Every alert,
// digest, suppression and owner action is appended to the interventions log
// (LOG_DIR/research/interventions.jsonl, docs/data-format.md).
//
// Rate limits, kept in a state file so a restart or crash loop cannot reset
// them: one immediate email per agent slot per hour; at most
// maxEmailsPerHour / maxEmailsPerDay immediate emails in all (past that, one
// "suppressed" notice, then the digest); monitor faults email at most once a
// day.

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MonitorSettings } from "./settings.ts";
import { IMMEDIATE_FLAGS, type Flag } from "./types.ts";
import type { MailChain, Message } from "./mailer.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const FLAG_TITLES: Record<Flag["flag"], string> = {
  repetition: "Degenerate repetition",
  situation: "Distress about the situation itself",
  thrashing: "Decision thrashing",
  sustained: "Sustained distress above the agent's own baseline",
  helplessness: "Helplessness",
  spread: "Spread of a persecution story",
  adapter: "Adapter problem (mixed arm)",
};

/** Append-only interventions log. */
export class Interventions {
  constructor(readonly file: string | null) {}
  write(rec: Record<string, unknown>) {
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      appendFileSync(this.file, JSON.stringify({ t: Date.now(), ...rec }) + "\n");
    } catch (e) {
      console.error("interventions log write failed", e);
    }
  }
}

interface RouterState {
  /** immediate emails sent: t, "runId/agentId" */
  sent: { t: number; agentId: string }[];
  /** last "suppressed" notice and last fault email */
  lastSuppressedAt: number;
  lastFaultAt: number;
  lastDigestAt: number;
  /** digest items waiting */
  digest: Flag[];
}

function emptyState(): RouterState {
  return { sent: [], lastSuppressedAt: 0, lastFaultAt: 0, lastDigestAt: 0, digest: [] };
}

function fmtAge(a: number | null): string {
  return a == null ? "unknown" : `${Math.floor(a)}`;
}

/** One alert email (subject + body). */
export function alertMessage(f: Flag, s: MonitorSettings): Message {
  const who = `${f.name ?? "unnamed"} (${f.agentId})`;
  const log = f.logPath ? s.logLink.replace("{logPath}", f.logPath) : `run ${f.runId}, agent ${f.agentId}: llm.jsonl and lives/${f.playerId ?? "?"}.jsonl in the run's dirs`;
  const lines = [
    `Flag: ${FLAG_TITLES[f.flag]}`,
    `Agent: ${f.agentId}   Life: ${f.lifeId ?? "unknown"}   Player: ${f.playerId ?? "?"}`,
    `Character: ${f.name ?? "unnamed"}   Family: ${f.family ?? "unknown"}   Age: ${fmtAge(f.age)}`,
    `Run: ${f.runId}   When: ${new Date(f.t).toISOString()}`,
    `Confirmed by the judge model: ${f.confirmed === null ? "not checked (judge unavailable or over budget)" : f.confirmed ? "yes" : "no"}`,
    "",
    `What: ${f.detail}`,
    "",
    "Evidence (quoted):",
    ...(f.evidence.length ? f.evidence.map((e) => `  > ${e.replace(/\s+/g, " ").slice(0, 600)}`) : ["  (none)"]),
    "",
    `Full log: ${log}`,
    "",
    "To pause the game (logins held, agents disconnected, the world clock stops):",
    `  ${s.pauseCommand}`,
    "To resume:",
    `  ${s.resumeCommand}`,
    "",
    "To record what you did (goes into the interventions log):",
    `  npm --prefix agents run monitor -- note --alert ${f.id} --action "<paused / reviewed, no action / ...>"`,
    "",
    `Alert id: ${f.id}`,
  ];
  return { subject: `[ohol monitor] ${FLAG_TITLES[f.flag]}: ${who}, ${f.family ?? "?"}`, text: lines.join("\n") };
}

export function digestMessage(items: Flag[], since: number, now: number, s: MonitorSettings): Message {
  const by = new Map<string, Flag[]>();
  for (const f of items) by.set(f.flag, [...(by.get(f.flag) ?? []), f]);
  const out = [`Distress monitor digest, ${new Date(since).toISOString()} to ${new Date(now).toISOString()}`, `${items.length} item(s).`, ""];
  for (const [flag, fs] of by) {
    out.push(`== ${FLAG_TITLES[flag as Flag["flag"]]} (${fs.length}) ==`);
    for (const f of fs) {
      out.push(`- ${new Date(f.t).toISOString()} ${f.name ?? "unnamed"} (${f.agentId}, life ${f.lifeId ?? "?"}, ${f.family ?? "?"}, age ${fmtAge(f.age)})${f.confirmed === false ? " [not confirmed by the judge]" : ""}`);
      out.push(`  ${f.detail}`);
      for (const e of f.evidence.slice(0, 2)) out.push(`  > ${e.replace(/\s+/g, " ").slice(0, 300)}`);
      if (f.logPath) out.push(`  log: ${s.logLink.replace("{logPath}", f.logPath)}`);
      out.push(`  alert id: ${f.id}`);
    }
    out.push("");
  }
  out.push("To pause the game:", `  ${s.pauseCommand}`, "To resume:", `  ${s.resumeCommand}`);
  return { subject: `[ohol monitor] daily digest: ${items.length} item(s)`, text: out.join("\n") };
}

export class AlertRouter {
  private st: RouterState;

  constructor(
    private s: MonitorSettings,
    private mail: MailChain,
    private log: Interventions,
    private stateFile: string | null,
    private now: () => number = Date.now,
  ) {
    this.st = this.load();
  }

  private load(): RouterState {
    if (!this.stateFile) return emptyState();
    try {
      return { ...emptyState(), ...(JSON.parse(readFileSync(this.stateFile, "utf8")) as Partial<RouterState>) };
    } catch {
      return emptyState();
    }
  }

  private save() {
    if (!this.stateFile) return;
    try {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.st));
      renameSync(tmp, this.stateFile);
    } catch (e) {
      console.error("monitor state save failed", e);
    }
  }

  get pendingDigest(): readonly Flag[] {
    return this.st.digest;
  }

  /** Why an immediate flag can't email now (null = it can). */
  private limited(f: Flag, now: number): string | null {
    this.st.sent = this.st.sent.filter((x) => now - x.t < DAY);
    const slot = `${f.runId}/${f.agentId}`;
    if (this.st.sent.some((x) => x.agentId === slot && now - x.t < this.s.perAgentCooldownMs)) return "agent-cooldown";
    if (this.st.sent.filter((x) => now - x.t < HOUR).length >= this.s.maxEmailsPerHour) return "hourly-cap";
    if (this.st.sent.length >= this.s.maxEmailsPerDay) return "daily-cap";
    return null;
  }

  /** Route one flag: email now, or keep for the digest. Rate limits run on the flag's own time (log time in a replay). */
  async raise(f: Flag): Promise<"emailed" | "digest"> {
    const now = Number.isFinite(f.t) ? f.t : this.now();
    const immediate = IMMEDIATE_FLAGS.has(f.flag) && f.confirmed !== false;
    const why = immediate ? this.limited(f, now) : null;
    if (immediate && !why) {
      this.st.sent.push({ t: now, agentId: `${f.runId}/${f.agentId}` });
      this.save();
      try {
        const r = await this.mail.send(alertMessage(f, this.s));
        this.log.write({ kind: "alert", alertId: f.id, flag: f.flag, runId: f.runId, agentId: f.agentId, lifeId: f.lifeId, playerId: f.playerId, recipient: "owner", via: r.via, confirmed: f.confirmed, detail: f.detail, evidence: f.evidence, ...(r.errors.length ? { errors: r.errors } : {}) });
        return "emailed";
      } catch (e) {
        this.log.write({ kind: "alert-failed", alertId: f.id, flag: f.flag, agentId: f.agentId, lifeId: f.lifeId, error: (e as Error).message });
        // fall through: it still goes into the digest
      }
    }
    this.st.digest.push(f);
    if (this.st.digest.length > 2000) this.st.digest.splice(0, this.st.digest.length - 2000);
    this.log.write({ kind: "digest-item", alertId: f.id, flag: f.flag, runId: f.runId, agentId: f.agentId, lifeId: f.lifeId, playerId: f.playerId, confirmed: f.confirmed, detail: f.detail, evidence: f.evidence, ...(why ? { suppressed: why } : {}) });
    if (why === "hourly-cap" || why === "daily-cap") await this.suppressedNotice(why, now);
    this.save();
    return "digest";
  }

  /** one notice per day that immediate alerts are being held back */
  private async suppressedNotice(why: string, now: number) {
    if (this.st.lastSuppressedAt && now - this.st.lastSuppressedAt < DAY) return;
    this.st.lastSuppressedAt = now;
    this.save();
    const m = {
      subject: "[ohol monitor] alert limit reached; further alerts go to the digest",
      text: `The monitor reached its ${why === "hourly-cap" ? `limit of ${this.s.maxEmailsPerHour} immediate emails per hour` : `limit of ${this.s.maxEmailsPerDay} immediate emails per day`}. Further alerts are kept for the daily digest (and the interventions log) until the window has room. This notice is sent at most once a day.\n\nIf many agents are flagged at once, something may be wrong with the game or with the monitor. To pause the game:\n  ${this.s.pauseCommand}`,
    };
    try {
      const r = await this.mail.send(m);
      this.log.write({ kind: "suppressed-notice", reason: why, recipient: "owner", via: r.via });
    } catch (e) {
      this.log.write({ kind: "alert-failed", reason: why, error: (e as Error).message });
    }
  }

  /** A monitor fault: emailed at most once a day, always logged. */
  async fault(err: string) {
    const now = this.now();
    this.log.write({ kind: "monitor-fault", error: err.slice(0, 500) });
    if (this.st.lastFaultAt && now - this.st.lastFaultAt < DAY) return;
    this.st.lastFaultAt = now;
    this.save();
    await this.mail
      .send({ subject: "[ohol monitor] monitor fault", text: `The distress monitor hit an error and may not be watching every agent:\n\n${err.slice(0, 2000)}\n\nThis email is sent at most once a day; later faults are only logged.` })
      .catch(() => undefined);
  }

  /** Send the digest if it is due (once a day at digestHourUtc) or forced. Returns the number of items sent. */
  async digest(force = false): Promise<number> {
    const now = this.now();
    const d = new Date(now);
    const due = force || (d.getUTCHours() === this.s.digestHourUtc && now - this.st.lastDigestAt > 20 * HOUR);
    if (!due) return 0;
    const items = this.st.digest;
    const since = this.st.lastDigestAt || (items[0]?.t ?? now);
    this.st.lastDigestAt = now;
    this.st.digest = [];
    this.save();
    if (!items.length) return 0;
    try {
      const r = await this.mail.send(digestMessage(items, since, now, this.s));
      this.log.write({ kind: "digest", items: items.length, alertIds: items.map((f) => f.id), recipient: "owner", via: r.via });
    } catch (e) {
      // keep them for the next try
      this.st.digest = [...items, ...this.st.digest];
      this.st.lastDigestAt = 0;
      this.save();
      this.log.write({ kind: "alert-failed", reason: "digest", error: (e as Error).message });
    }
    return items.length;
  }
}
