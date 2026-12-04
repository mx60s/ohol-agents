import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AlertRouter, Interventions, alertMessage } from "./alerts.ts";
import { FileMailer, GithubMailer, MailChain, SmtpMailer, formatEml, mailChain, type Mailer, type Message } from "./mailer.ts";
import { monitorSettings } from "./settings.ts";
import type { Flag } from "./types.ts";

const S = monitorSettings({});
const H = 3600_000;

function flag(p: Partial<Flag> = {}): Flag {
  return {
    id: `f${Math.random().toString(36).slice(2, 8)}`, t: 10 * H, flag: "repetition", runId: "run1", agentId: "a01", playerId: 2, lifeId: "run1:2",
    name: "LUNA MEADOWRUE", family: "MEADOWRUE", age: 40.3, detail: "5 near-identical thoughts", evidence: ["I LOVE YOU ALL."], confirmed: true, logPath: "run1-x/lives/2.jsonl", ...p,
  };
}

class Capture implements Mailer {
  readonly name = "capture";
  sent: Message[] = [];
  fail = false;
  async send(m: Message) {
    if (this.fail) throw new Error("down");
    this.sent.push(m);
  }
}

function tmp() {
  return mkdtempSync(path.join(tmpdir(), "monitor-alerts-"));
}

test("an alert has the flag, agent, life, family, age, quotes, log path and the pause command", () => {
  const m = alertMessage(flag(), S);
  for (const s of ["Degenerate repetition", "a01", "run1:2", "MEADOWRUE", "Age: 40", "> I LOVE YOU ALL.", "/data/logs/run1-x/lives/2.jsonl", "pause.flag", "rm /data/logs/research/pause.flag"]) assert.ok(m.text.includes(s), s);
  assert.match(m.subject, /^\[ohol monitor\] Degenerate repetition: LUNA MEADOWRUE \(a01\)/);
});

test("router: immediate flags email, others go to the digest; one email per agent per hour; logged", async () => {
  const dir = tmp();
  try {
    const cap = new Capture();
    const log = new Interventions(path.join(dir, "interventions.jsonl"));
    const r = new AlertRouter(S, new MailChain(null, [cap]), log, path.join(dir, "state.json"));
    assert.equal(await r.raise(flag()), "emailed");
    assert.equal(await r.raise(flag({ t: 10 * H + 10 * 60_000, flag: "thrashing" })), "digest", "same agent within the hour");
    assert.equal(await r.raise(flag({ agentId: "a02" })), "emailed", "another agent");
    assert.equal(await r.raise(flag({ agentId: "a03", flag: "helplessness" })), "digest");
    assert.equal(await r.raise(flag({ agentId: "a04", confirmed: false })), "digest", "not confirmed by the judge");
    assert.equal(await r.raise(flag({ agentId: "a05", confirmed: null, flag: "situation" })), "emailed", "unchecked (judge down) still emails");
    assert.equal(await r.raise(flag({ t: 11 * H + 1 })), "emailed", "a01 again after an hour");
    assert.equal(cap.sent.length, 4);
    const lines = readFileSync(path.join(dir, "interventions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.filter((l) => l.kind === "alert").length, 4);
    assert.equal(lines.find((l) => l.suppressed === "agent-cooldown")?.flag, "thrashing");
    assert.ok(lines.every((l) => l.recipient === undefined || l.recipient === "owner"), "the address is never logged");
    // the digest goes out at the digest hour, once
    let now = Date.UTC(2026, 11, 5, S.digestHourUtc, 5);
    const r2 = new AlertRouter(S, new MailChain(null, [cap]), log, path.join(dir, "state.json"), () => now);
    assert.equal(r2.pendingDigest.length, 3, "digest items survive a restart (state file)");
    assert.equal(await r2.digest(), 3);
    assert.match(cap.sent.at(-1)!.subject, /daily digest: 3 item/);
    now += 30 * 60_000;
    assert.equal(await r2.digest(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("router: a flood is capped per hour and per day, with one notice; the cap survives a restart", async () => {
  const dir = tmp();
  try {
    const cap = new Capture();
    const state = path.join(dir, "state.json");
    const log = new Interventions(path.join(dir, "i.jsonl"));
    const r = new AlertRouter(S, new MailChain(null, [cap]), log, state);
    const res = [];
    for (let i = 0; i < 20; i++) res.push(await r.raise(flag({ agentId: `a${i}`, t: 10 * H + i })));
    assert.equal(res.filter((x) => x === "emailed").length, S.maxEmailsPerHour);
    assert.equal(cap.sent.filter((m) => /alert limit reached/.test(m.subject)).length, 1, "one notice");
    // a crash loop restarting the monitor cannot reset the limit
    const again = new AlertRouter(S, new MailChain(null, [cap]), log, state);
    assert.equal(await again.raise(flag({ agentId: "zz", t: 10 * H + 100 })), "digest");
    // daily cap: spread over hours
    const dir2 = tmp();
    const cap2 = new Capture();
    const r3 = new AlertRouter(S, new MailChain(null, [cap2]), new Interventions(null), path.join(dir2, "s.json"));
    let emailed = 0;
    for (let i = 0; i < 100; i++) if ((await r3.raise(flag({ agentId: `b${i}`, t: 10 * H + i * 15 * 60_000 }))) === "emailed") emailed++;
    assert.ok(emailed <= S.maxEmailsPerDay + 2 * S.maxEmailsPerHour, `${emailed}`);
    rmSync(dir2, { recursive: true, force: true });
    // faults email at most once a day
    const capF = new Capture();
    const rf = new AlertRouter(S, new MailChain(null, [capF]), new Interventions(null), null);
    await rf.fault("boom");
    await rf.fault("boom again");
    assert.equal(capF.sent.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mail chain: falls back to the next transport, writes the outbox copy, throws if all fail", async () => {
  const dir = tmp();
  try {
    const a = new Capture();
    a.fail = true;
    const b = new Capture();
    const chain = new MailChain(new FileMailer(dir), [a, b]);
    const r = await chain.send({ subject: "S", text: "body" });
    assert.equal(r.via, "capture");
    assert.equal(b.sent.length, 1);
    assert.match(r.errors[0], /down/);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(readFileSync(path.join(dir, files[0]), "utf8"), /Subject: S\r\n[\s\S]*\r\n\r\nbody/);
    b.fail = true;
    await assert.rejects(chain.send({ subject: "S", text: "x" }), /every transport failed/);
    // file only (the default, MONITOR_EMAIL=file): dry run
    const dry = mailChain(monitorSettings({}), dir);
    assert.deepEqual(dry.names, []);
    assert.equal((await dry.send({ subject: "dry", text: "t" })).via, "file");
    assert.throws(() => mailChain(monitorSettings({ MONITOR_EMAIL: "pigeon" }), dir), /unknown/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SMTP: the dialogue against a local fake server (AUTH PLAIN, envelope, dot-stuffing)", async () => {
  const got: string[] = [];
  let data = "";
  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let inData = false;
    let buf = "";
    sock.write("220 fake ESMTP\r\n");
    sock.on("data", (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            sock.write("250 queued\r\n");
          } else data += line + "\n";
          continue;
        }
        got.push(line);
        if (line.startsWith("EHLO")) sock.write("250-fake\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH")) sock.write("235 ok\r\n");
        else if (line.startsWith("MAIL") || line.startsWith("RCPT")) sock.write("250 ok\r\n");
        else if (line === "DATA") {
          inData = true;
          sock.write("354 go\r\n");
        } else if (line === "QUIT") {
          sock.write("221 bye\r\n");
          sock.end();
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const m = new SmtpMailer({ host: "127.0.0.1", port, security: "none", user: "me@example.test", pass: "app-pass", from: "me@example.test", to: "owner@example.test" });
    await m.send({ subject: "Alert", text: "line one\n.leading dot\nend" });
    assert.equal(got[0], "EHLO ohol-monitor");
    assert.equal(got[1], `AUTH PLAIN ${Buffer.from("\0me@example.test\0app-pass").toString("base64")}`);
    assert.equal(got[2], "MAIL FROM:<me@example.test>");
    assert.equal(got[3], "RCPT TO:<owner@example.test>");
    assert.match(data, /\n\.\.leading dot\n/, "dot-stuffed");
    assert.match(data, /Subject: Alert/);
    // no TLS is refused for a remote host; missing settings are refused
    await assert.rejects(new SmtpMailer({ host: "smtp.example.test", port, security: "none", user: "u", pass: "p", from: "f", to: "t" }).send({ subject: "x", text: "y" }), /only allowed to localhost/);
    await assert.rejects(new SmtpMailer({ host: "127.0.0.1", port, security: "none", user: "u", pass: "p", from: "f", to: "" }).send({ subject: "x", text: "y" }), /ALERT_EMAIL_TO/);
  } finally {
    server.close();
  }
});

test("GitHub: a comment through the REST API with a token, or through gh without one", async () => {
  const calls: { url: string; body: string; auth: string }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body), auth: (init.headers as Record<string, string>).authorization });
    return new Response("{}", { status: 201 });
  }) as unknown as typeof fetch;
  await new GithubMailer({ repo: "owner/alerts", issue: 1, token: "ghp_x", fetchImpl: fake }).send({ subject: "S", text: "has ``` fence" });
  assert.equal(calls[0].url, "https://api.github.com/repos/owner/alerts/issues/1/comments");
  assert.equal(calls[0].auth, "Bearer ghp_x");
  assert.ok(!JSON.parse(calls[0].body).body.includes("has ```"), "fences in the text are neutralised");
  await new GithubMailer({ repo: "owner/alerts", issue: 0, token: "ghp_x", fetchImpl: fake }).send({ subject: "S", text: "t" });
  assert.equal(calls[1].url, "https://api.github.com/repos/owner/alerts/issues");
  assert.equal(JSON.parse(calls[1].body).title, "S");
  const gh: string[][] = [];
  await new GithubMailer({ repo: "owner/alerts", issue: 7, token: "", gh: async (args) => void gh.push(args) }).send({ subject: "S", text: "t" });
  assert.deepEqual(gh[0].slice(0, 5), ["issue", "comment", "7", "--repo", "owner/alerts"]);
  await assert.rejects(new GithubMailer({ repo: "bad repo", issue: 1, token: "x", fetchImpl: fake }).send({ subject: "S", text: "t" }), /owner\/repo/);
});

test("formatEml encodes a non-ASCII subject", () => {
  const e = formatEml("a@b", "c@d", { subject: "Distress — Luna", text: "x" });
  assert.match(e, /Subject: =\?UTF-8\?B\?/);
});
