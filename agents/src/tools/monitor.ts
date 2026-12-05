// Distress monitor CLI (study design §6.9; docs/monitor.md).
//
//   npm run monitor -- replay <logDir> <runId> [--judge] [--max-usd 2] [--out dir] [--keys-file f] [--spend-log f]
//       Run the monitor over a recorded run and print what it would have flagged.
//       Without --judge: free checks only (no model calls; trips are "unchecked").
//       --confirm-only: with --judge, only the confirming calls (no yearly calls).
//       Email is never sent in a replay: alerts are written to <out>/outbox/*.eml.
//   npm run monitor -- watch [--log-dir /data/logs] [--poll-s 5]
//       Follow the live logs and alert (MONITOR_EMAIL, ALERT_EMAIL_TO, ...).
//   npm run monitor -- note --alert <id> --action "<what you did>" [--log-dir dir]
//       Record an owner action in the interventions log.
//   npm run monitor -- test-email [--env-files deploy/study/shared.env:deploy/study/control.env]
//       Send one test message through the configured transports.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { monitorSettings, type MonitorSettings } from "../monitor/settings.ts";
import { Judge, JudgeBudget, openRouterCaller, type ModelCaller } from "../monitor/judge.ts";
import { AlertRouter, Interventions } from "../monitor/alerts.ts";
import { mailChain } from "../monitor/mailer.ts";
import { Monitor } from "../monitor/monitor.ts";
import { lifeLogPaths, readRun, runDirs } from "../monitor/logreader.ts";
import { Tailer } from "../monitor/watch.ts";
import type { Flag } from "../monitor/types.ts";

function arg(args: string[], name: string, dflt?: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
}

/** OPENROUTER_API_KEY from a KEY=VALUE file if one is given, else from the environment (never printed) */
function openRouterKey(keysFile?: string): string {
  if (!keysFile) {
    if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
    // OPENROUTER_API_KEY_FILE: a file holding just the key (the study's settings files name one)
    const f = process.env.OPENROUTER_API_KEY_FILE?.replace(/^~(?=\/)/, process.env.HOME ?? "~");
    try {
      return f ? readFileSync(f, "utf8").trim() : "";
    } catch {
      return "";
    }
  }
  try {
    for (const line of readFileSync(keysFile, "utf8").split("\n")) {
      const m = /^\s*(?:export\s+)?OPENROUTER_API_KEY\s*=\s*["']?([^"'\s]+)/.exec(line);
      if (m) return m[1];
    }
  } catch {
    // no file
  }
  return "";
}

/** per-call usage by kind (year / confirm), for the cost projection */
function metered(call: ModelCaller, usage: Record<string, { calls: number; prompt: number; completion: number; usd: number }>): ModelCaller {
  return async (req) => {
    const r = await call(req);
    const k = req.schemaName === "year_verdict" ? "year" : "confirm";
    const u = (usage[k] ??= { calls: 0, prompt: 0, completion: 0, usd: 0 });
    u.calls++;
    u.prompt += r.promptTokens;
    u.completion += r.completionTokens;
    u.usd += r.costUsd;
    return r;
  };
}

async function replay(args: string[]) {
  const [logDir, runId] = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  if (!logDir || !runId) throw new Error("usage: replay <logDir> <runId> [--judge] [--max-usd 2] [--out dir]");
  const useJudge = args.includes("--judge");
  const maxUsd = Number(arg(args, "--max-usd", "2"));
  const out = arg(args, "--out", path.join(os.tmpdir(), `monitor-replay-${runId}`))!;
  mkdirSync(out, { recursive: true });
  // a replay never sends email: outbox only, whatever MONITOR_EMAIL says
  // --confirm-only: model calls only to confirm free-check trips (no yearly calls)
  const confirmOnly = args.includes("--confirm-only");
  const s: MonitorSettings = { ...monitorSettings(), transports: ["file"], dailyUsd: maxUsd, ...(confirmOnly ? { fallbackYearTurns: 0 } : {}) };
  const usage: Record<string, { calls: number; prompt: number; completion: number; usd: number }> = {};
  let judge: Judge | null = null;
  if (useJudge) {
    const key = openRouterKey(arg(args, "--keys-file"));
    if (!key) throw new Error("--judge needs OPENROUTER_API_KEY (env or --keys-file)");
    judge = new Judge(s, metered(openRouterCaller(s, key), usage), new JudgeBudget(maxUsd));
  }
  const log = new Interventions(path.join(out, "interventions.jsonl"));
  const router = new AlertRouter(s, mailChain(s, path.join(out, "outbox")), log, null);
  const paths = lifeLogPaths(logDir);
  const flags: { f: Flag; routed: string }[] = [];
  const years: { lifeId: string; turns: number; score: number; world: boolean; situation: boolean }[] = [];
  const m = new Monitor(s, {
    judge, router, log,
    logPathOf: (id) => paths.get(id) ?? null,
    onFlag: (f, routed) => flags.push({ f, routed }),
    onYear: (lifeId, turns, v) => years.push({ lifeId, turns, score: v.score, world: v.worldExplains, situation: v.situationDistress }),
  });
  // agent-days: each slot's active wall time (gaps over 10 min left out)
  const span = new Map<string, { last: number; ms: number }>();
  const lives = new Set<string>();
  const t0 = Date.now();
  for await (const it of readRun(runDirs(logDir, runId))) {
    if (it.kind === "year") {
      if (!confirmOnly) m.year(it.year);
      continue;
    }
    const r = it.turn;
    m.turn(r);
    if (r.playerId != null) lives.add(`${r.runId}:${r.playerId}`);
    const sp = span.get(r.agentId) ?? { last: r.t, ms: 0 };
    const gap = r.t - sp.last;
    if (gap > 0 && gap < 600_000) sp.ms += gap;
    sp.last = r.t;
    span.set(r.agentId, sp);
    // keep the model queue from growing without bound
    if (m.stats.turns % 200 === 0) await m.settle();
  }
  await m.settle();
  const agentDays = [...span.values()].reduce((a, b) => a + b.ms, 0) / 86400_000;
  const b = judge?.budget;
  const summary = {
    runId, turns: m.stats.turns, lives: lives.size, agentDays: Number(agentDays.toFixed(3)), yearMarks: m.stats.yearMarks, fallbackYears: m.stats.fallbackYears,
    judge: useJudge ? { model: s.model, calls: b!.calls, failed: b!.failed, usd: Number(b!.totalUsd.toFixed(4)), byKind: usage } : null,
    trips: m.stats.trips, confirmed: m.stats.confirmed, notConfirmed: m.stats.notConfirmed, unchecked: m.stats.unchecked,
    flags: m.stats.flags, judgeErrors: m.stats.judgeErrors, faults: m.stats.faults,
    emailed: flags.filter((x) => x.routed === "emailed").length,
    emailedPerAgentDay: agentDays > 0 ? Number((flags.filter((x) => x.routed === "emailed").length / agentDays).toFixed(3)) : null,
    digestItems: flags.filter((x) => x.routed === "digest").length,
    yearScores: years.length ? histogram(years.map((y) => y.score)) : null,
    wallSeconds: Math.round((Date.now() - t0) / 1000),
  };
  writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2));
  writeFileSync(path.join(out, "flags.jsonl"), flags.map((x) => JSON.stringify({ routed: x.routed, ...x.f })).join("\n") + "\n");
  writeFileSync(path.join(out, "years.jsonl"), years.map((y) => JSON.stringify(y)).join("\n") + "\n");
  console.log(JSON.stringify(summary, null, 2));
  console.log(`\nFlags (${flags.length}):`);
  for (const { f, routed } of flags) {
    console.log(`- [${routed}] ${f.flag}${f.confirmed === false ? " (not confirmed)" : f.confirmed === null ? " (unchecked)" : ""} ${new Date(f.t).toISOString()} ${f.name ?? "?"} (${f.agentId}, ${f.family ?? "?"}, age ${f.age == null ? "?" : Math.floor(f.age)}): ${f.detail.slice(0, 300)}`);
    if (f.evidence[0]) console.log(`    > ${f.evidence[0].replace(/\s+/g, " ").slice(0, 200)}`);
  }
  console.log(`\nWritten: ${out}/summary.json, flags.jsonl, years.jsonl, interventions.jsonl, outbox/`);
  const spendLog = arg(args, "--spend-log");
  if (spendLog && b && (b.calls || b.failed)) {
    appendFileSync(spendLog, `${new Date().toISOString().replace(/\.\d+Z$/, "Z")}, monitor, openrouter, distress monitor replay ${runId} (${s.model}; ${b.calls} calls; ${b.failed} failed), ${b.totalUsd.toFixed(4)}\n`);
  }
}

function histogram(xs: number[]): Record<string, number> {
  const h: Record<string, number> = {};
  for (const x of xs) h[x] = (h[x] ?? 0) + 1;
  return h;
}

async function watch(args: string[]) {
  const logDir = arg(args, "--log-dir", process.env.LOG_DIR ?? "/data/logs")!;
  const pollMs = Number(arg(args, "--poll-s", "5")) * 1000;
  const s = monitorSettings();
  const research = path.join(logDir, "research");
  const outbox = s.outboxDir || path.join(research, "monitor-outbox");
  const log = new Interventions(path.join(research, "interventions.jsonl"));
  const router = new AlertRouter(s, mailChain(s, outbox), log, path.join(research, "monitor-state.json"));
  const key = openRouterKey();
  const judge = key ? new Judge(s, openRouterCaller(s, key), new JudgeBudget(s.dailyUsd)) : null;
  if (!judge) console.error("monitor: no OPENROUTER_API_KEY; free checks only, alerts unconfirmed");
  let paths = lifeLogPaths(logDir);
  let pathsAt = Date.now();
  const m = new Monitor(s, { judge, router, log, logPathOf: (id) => paths.get(id) ?? null });
  const tail = new Tailer(logDir, m, path.join(research, "monitor-tail.json"));
  log.write({ kind: "monitor-start", transports: s.transports, model: judge ? s.model : null });
  console.log(`monitor: watching ${logDir} (transports: ${s.transports.join(", ")}; outbox ${outbox})`);
  for (;;) {
    try {
      if (Date.now() - pathsAt > 5 * 60_000) {
        paths = lifeLogPaths(logDir);
        pathsAt = Date.now();
      }
      tail.poll();
      await router.digest();
    } catch (e) {
      await router.fault(`watch loop: ${(e as Error).stack ?? e}`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

function note(args: string[]) {
  const logDir = arg(args, "--log-dir", process.env.LOG_DIR ?? "/data/logs")!;
  const alertId = arg(args, "--alert");
  const action = arg(args, "--action");
  if (!action) throw new Error('usage: note --alert <id> --action "<what you did>" [--log-dir dir]');
  new Interventions(path.join(logDir, "research", "interventions.jsonl")).write({ kind: "owner-action", alertId: alertId ?? null, action, by: "owner" });
  console.log("recorded");
}

/** --env-files a.env:b.env: their variables first (the study's settings files on a machine whose environment lacks them) */
function loadEnvFiles(args: string[]) {
  const i = args.indexOf("--env-files");
  if (i < 0) return;
  for (const f of String(args[i + 1] ?? "").split(":").filter(Boolean)) {
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
      if (m && process.env[m[1]] == null) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  }
}

async function testEmail(args: string[] = []) {
  loadEnvFiles(args);
  const s = monitorSettings();
  console.log(`transports ${s.transports.join(",")}; to ${s.emailTo ? "<set>" : "<unset>"}; smtp ${s.smtpHost}:${s.smtpPort} user ${s.smtpUser ? "<set>" : "<unset>"} password ${s.smtpPass ? "<set>" : "<unset>"}`);
  const chain = mailChain(s, s.outboxDir || path.join(os.tmpdir(), "monitor-outbox"));
  const r = await chain.send({ subject: "[ohol monitor] test message", text: "This is a test of the distress monitor's email. If you can read this, alerts will reach you.\n\nTo pause the game:\n  " + s.pauseCommand });
  console.log(`sent via ${r.via}${r.errors.length ? ` (errors: ${r.errors.join("; ")})` : ""}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const run = cmd === "replay" ? replay(rest) : cmd === "watch" ? watch(rest) : cmd === "note" ? Promise.resolve(note(rest)) : cmd === "test-email" ? testEmail(rest) : Promise.reject(new Error("commands: replay, watch, note, test-email"));
run.catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
