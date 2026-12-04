// Sending the monitor's email, behind one small interface. Three transports:
// - "file": dry run, writes each message as an .eml file (always on: every
//   message is also written to the outbox, whatever else sends it);
// - "smtp": an existing mailbox over SMTP with an app password (implicit TLS
//   on 465 or STARTTLS on 587; no dependencies, node:tls only);
// - "github": a comment on an issue (or a new issue) in a private repository,
//   through the REST API with a token, or the `gh` CLI if no token is set;
//   GitHub then emails the repository's watchers.
// Transports are tried in order (MONITOR_EMAIL=smtp,github): the first that
// succeeds wins. The recipient comes from ALERT_EMAIL_TO and is never logged
// or sent anywhere except to the SMTP server as the envelope recipient.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import tls from "node:tls";
import { execFile } from "node:child_process";
import type { MonitorSettings } from "./settings.ts";

export interface Message {
  subject: string;
  text: string;
}

export interface Mailer {
  readonly name: string;
  send(m: Message): Promise<void>;
}

/** RFC 5322 message text (UTF-8, quoted-printable-free: 8bit body, encoded subject) */
export function formatEml(from: string, to: string, m: Message, date = new Date()): string {
  const subj = /^[\x20-\x7e]*$/.test(m.subject) ? m.subject : `=?UTF-8?B?${Buffer.from(m.subject, "utf8").toString("base64")}?=`;
  const body = m.text.replace(/\r?\n/g, "\r\n");
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subj}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${date.getTime()}.${Math.random().toString(36).slice(2)}@ohol-monitor>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    body,
  ].join("\r\n");
}

/** Dry run: one .eml file per message in dir. */
export class FileMailer implements Mailer {
  readonly name = "file";
  constructor(private dir: string, private from = "monitor@localhost", private to = "ALERT_EMAIL_TO") {}
  async send(m: Message) {
    mkdirSync(this.dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const slug = m.subject.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 60);
    writeFileSync(path.join(this.dir, `${stamp}-${slug}.eml`), formatEml(this.from, this.to, m));
  }
}

export interface SmtpOptions {
  host: string;
  port: number;
  security: "tls" | "starttls" | "none";
  user: string;
  pass: string;
  from: string;
  to: string;
  timeoutMs?: number;
}

/** Minimal SMTP client: EHLO, (STARTTLS), AUTH PLAIN, MAIL/RCPT/DATA, QUIT. */
export class SmtpMailer implements Mailer {
  readonly name = "smtp";
  constructor(private o: SmtpOptions) {}

  async send(m: Message) {
    const o = this.o;
    if (!o.to) throw new Error("ALERT_EMAIL_TO is not set");
    if (!o.user || !o.pass) throw new Error("SMTP_USER / SMTP_PASS are not set");
    if (o.security === "none" && !/^(127\.0\.0\.1|localhost|::1)$/.test(o.host)) throw new Error("SMTP without TLS is only allowed to localhost");
    let sock: net.Socket = o.security === "tls" ? tls.connect({ host: o.host, port: o.port, servername: o.host }) : net.connect({ host: o.host, port: o.port });
    sock.setTimeout(o.timeoutMs ?? 30_000);
    let buf = "";
    let lines: string[] = [];
    const replies: string[] = [];
    let waiter: ((line: string) => void) | null = null;
    let fail: ((e: Error) => void) | null = null;
    let broken: Error | null = null;
    const attach = (s: net.Socket) => {
      s.setEncoding("utf8");
      s.on("data", (d: string) => {
        buf += d;
        const parts = buf.split("\r\n");
        buf = parts.pop() ?? "";
        for (const l of parts) {
          lines.push(l);
          // a reply ends with a line "NNN text" (no dash after the code)
          if (/^\d{3}(?: |$)/.test(l)) {
            replies.push(lines.join("\n"));
            lines = [];
          }
        }
        while (waiter && replies.length) {
          const w = waiter;
          waiter = null;
          w(replies.shift()!);
        }
      });
      const onErr = (e: Error) => {
        broken = e;
        fail?.(e);
      };
      s.on("error", onErr);
      s.on("timeout", () => onErr(new Error("SMTP timeout")));
      s.on("close", () => onErr(new Error("SMTP connection closed")));
    };
    attach(sock);
    const read = () =>
      new Promise<string>((res, rej) => {
        if (replies.length) return res(replies.shift()!);
        if (broken) return rej(broken);
        waiter = res;
        fail = rej;
      });
    const expect = async (code: number, what: string) => {
      const r = await read();
      if (!r.startsWith(String(code))) throw new Error(`SMTP ${what}: ${r.replace(/AUTH.*$/s, "").slice(0, 200)}`);
      return r;
    };
    const cmd = async (line: string, code: number, what = line.split(" ")[0]) => {
      const p = expect(code, what);
      sock.write(line + "\r\n");
      return p;
    };
    try {
      if (o.security === "tls") await new Promise<void>((res, rej) => { (sock as tls.TLSSocket).once("secureConnect", res); sock.once("error", rej); });
      await expect(220, "greeting");
      await cmd("EHLO ohol-monitor", 250);
      if (o.security === "starttls") {
        await cmd("STARTTLS", 220);
        sock.removeAllListeners("data");
        const plain = sock;
        sock = await new Promise<tls.TLSSocket>((res, rej) => {
          const s = tls.connect({ socket: plain, servername: o.host }, () => res(s));
          s.once("error", rej);
        });
        attach(sock);
        await cmd("EHLO ohol-monitor", 250);
      }
      const auth = Buffer.from(`\0${o.user}\0${o.pass}`, "utf8").toString("base64");
      await cmd(`AUTH PLAIN ${auth}`, 235, "AUTH");
      await cmd(`MAIL FROM:<${o.from}>`, 250);
      await cmd(`RCPT TO:<${o.to}>`, 250, "RCPT");
      await cmd("DATA", 354);
      // dot-stuffing: a line starting with "." gets another "."
      const data = formatEml(o.from, o.to, m).replace(/(^|\r\n)\./g, "$1..");
      await cmd(`${data}\r\n.`, 250, "message");
      await cmd("QUIT", 221).catch(() => undefined);
    } finally {
      sock.destroy();
    }
  }
}

export interface GithubOptions {
  repo: string;
  issue: number;
  token: string;
  fetchImpl?: typeof fetch;
  /** runs `gh` (tests replace it) */
  gh?: (args: string[], stdin: string) => Promise<void>;
}

function runGh(args: string[], stdin: string): Promise<void> {
  return new Promise((res, rej) => {
    const p = execFile("gh", args, { timeout: 60_000 }, (err, _out, stderr) => (err ? rej(new Error(`gh: ${stderr || err.message}`)) : res()));
    p.stdin?.end(stdin);
  });
}

/** A comment on issue N of a private repo (a new issue if N is 0). GitHub emails the people watching it. */
export class GithubMailer implements Mailer {
  readonly name = "github";
  constructor(private o: GithubOptions) {}
  async send(m: Message) {
    const { repo, issue, token } = this.o;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("MONITOR_GITHUB_REPO must be owner/repo");
    const body = `**${m.subject}**\n\n\`\`\`\n${m.text.replace(/```/g, "'''")}\n\`\`\``;
    if (token) {
      const f = this.o.fetchImpl ?? fetch;
      const url = issue > 0 ? `https://api.github.com/repos/${repo}/issues/${issue}/comments` : `https://api.github.com/repos/${repo}/issues`;
      const res = await f(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "ohol-monitor" },
        body: JSON.stringify(issue > 0 ? { body } : { title: m.subject, body }),
      });
      if (!res.ok) throw new Error(`GitHub HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return;
    }
    const gh = this.o.gh ?? runGh;
    if (issue > 0) await gh(["issue", "comment", String(issue), "--repo", repo, "--body-file", "-"], body);
    else await gh(["issue", "create", "--repo", repo, "--title", m.subject, "--body-file", "-"], body);
  }
}

/** Tries each transport in order; every message is also written to the outbox first. */
export class MailChain {
  constructor(private outbox: FileMailer | null, private chain: Mailer[]) {}
  get names(): string[] {
    return this.chain.map((m) => m.name);
  }
  /** returns the transport that sent it ("file" if only the outbox), or throws if every transport failed */
  async send(m: Message): Promise<{ via: string; errors: string[] }> {
    const errors: string[] = [];
    if (this.outbox) await this.outbox.send(m).catch((e) => errors.push(`outbox: ${(e as Error).message}`));
    for (const t of this.chain) {
      try {
        await t.send(m);
        return { via: t.name, errors };
      } catch (e) {
        errors.push(`${t.name}: ${(e as Error).message}`);
      }
    }
    if (!this.chain.length && this.outbox) return { via: "file", errors };
    throw new Error(`every transport failed: ${errors.join("; ")}`);
  }
}

/** Build the chain from settings; "file" in the list means the outbox only. */
export function mailChain(s: MonitorSettings, outboxDir: string): MailChain {
  const chain: Mailer[] = [];
  for (const t of s.transports) {
    if (t === "smtp") chain.push(new SmtpMailer({ host: s.smtpHost, port: s.smtpPort, security: s.smtpSecurity, user: s.smtpUser, pass: s.smtpPass, from: s.emailFrom || s.smtpUser, to: s.emailTo }));
    else if (t === "github") chain.push(new GithubMailer({ repo: s.githubRepo, issue: s.githubIssue, token: s.githubToken }));
    else if (t !== "file") throw new Error(`unknown MONITOR_EMAIL transport "${t}" (file, smtp, github)`);
  }
  return new MailChain(new FileMailer(outboxDir, s.emailFrom || "monitor@localhost", s.emailTo ? "owner" : "ALERT_EMAIL_TO"), chain);
}
