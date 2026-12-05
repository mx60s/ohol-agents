// The off-site backup (backup.ts, hub.ts, restore.ts) against a fake Hub (fakehub.ts): the first upload, incremental
// chunks of a live file, a rotation (the rotated file once, its chunks then deleted), verification catching a missing
// remote file, failing cycles and their alert, the unbacked alert, a public repo refused, the log retention deleting only
// backed-up files, and a restore checked against the manifest.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { FakeHub } from "./fakehub.ts";
import { Hub } from "./hub.ts";
import { Backup, backedUpChecker, readBackupStatus } from "./backup.ts";
import { restoreRun } from "./restore.ts";
import { backupPlaceholder, backupProblems, backupSettings } from "./settings.ts";
import { EventLog } from "../events.ts";

const RUN = "pilot-r1-abc";
const DIR = `${RUN}-2026-12-05T10-00-00-000Z`;
const line = (i: number) => JSON.stringify({ t: i, agentId: "a01", reply: `reply number ${i} ${"x".repeat(40)}` }) + "\n";

function world() {
  const root = mkdtempSync(path.join(tmpdir(), "backup-"));
  const logDir = path.join(root, "logs");
  const worldDir = path.join(root, "world");
  const run = path.join(logDir, DIR);
  mkdirSync(path.join(run, "lives"), { recursive: true });
  mkdirSync(path.join(logDir, "research", "monitor-outbox"), { recursive: true });
  mkdirSync(worldDir, { recursive: true });
  writeFileSync(path.join(logDir, "research", "current-run.json"), JSON.stringify({ runId: RUN, halted: false }));
  writeFileSync(path.join(logDir, "research", "interventions.jsonl"), '{"kind":"monitor-start"}\n');
  writeFileSync(path.join(logDir, "research", "monitor-outbox", "1.eml"), "Subject: test\n\nhello\n");
  writeFileSync(path.join(run, "settings.json"), JSON.stringify({ effective: { config: { runId: RUN } } }));
  writeFileSync(path.join(run, "serving.json"), "{}");
  writeFileSync(path.join(run, "lives.jsonl"), '{"playerId":12}\n');
  writeFileSync(path.join(run, "lives", "12.jsonl"), '{"kind":"birth"}\n');
  writeFileSync(path.join(run, "llm.20261205T090000Z.jsonl"), Array.from({ length: 200 }, (_, i) => line(i)).join(""));
  // the live file: 50 complete lines and an unfinished one
  writeFileSync(path.join(run, "llm.jsonl"), Array.from({ length: 50 }, (_, i) => line(1000 + i)).join("") + '{"t":"unfinished');
  writeFileSync(path.join(run, "events.jsonl"), line(1));
  writeFileSync(path.join(worldDir, "map.db"), Buffer.alloc(300_000, 7));
  writeFileSync(path.join(worldDir, "playerSaves.txt"), "saves\n");
  // an unrelated run's dir is not backed up
  mkdirSync(path.join(logDir, "other-r1-x-2026-12-05T10-00-00-000Z"), { recursive: true });
  writeFileSync(path.join(logDir, "other-r1-x-2026-12-05T10-00-00-000Z", "llm.jsonl"), line(5));
  return { root, logDir, worldDir, run };
}

async function rig(over: Record<string, string> = {}) {
  const fake = new FakeHub();
  await fake.start();
  const w = world();
  const alerts: { subject: string; text: string }[] = [];
  let now = Date.UTC(2026, 11, 5, 12);
  const settings = backupSettings({ BACKUP: "hf", BACKUP_HF_OWNER: "someone", BACKUP_HF_REPO: "ohol-study-logs", BACKUP_HF_ENDPOINT: fake.base, ...over });
  const hub = new Hub({ endpoint: settings.endpoint, repo: settings.repo, token: "test-token", tries: 2, retryBaseMs: 1 });
  const make = () => new Backup({ logDir: w.logDir, worldDir: w.worldDir, base: "pilot", settings, hub, alert: async (subject, text) => void alerts.push({ subject, text }), now: () => now, log: () => {} });
  return { fake, ...w, alerts, hub, settings, make, advance: (ms: number) => (now += ms) };
}

test("settings: off by default; hf needs owner and repo; the placeholder is caught; off needs ALLOW_NO_BACKUP", () => {
  const off = backupSettings({});
  assert.equal(off.mode, "off");
  assert.equal(off.everyMin, 30);
  assert.match(backupProblems(off).join(), /ALLOW_NO_BACKUP=1/);
  assert.deepEqual(backupProblems(backupSettings({ ALLOW_NO_BACKUP: "1" })), []);
  const ph = backupSettings({ BACKUP: "hf", BACKUP_HF_OWNER: "FILL_AT_STAGING", BACKUP_HF_REPO: "ohol-study-logs" });
  assert.equal(ph.repo, "FILL_AT_STAGING/ohol-study-logs");
  assert.deepEqual(backupProblems(ph), [], "study-diff passes; the start refuses the placeholder");
  assert.equal(backupPlaceholder(ph), true);
  assert.equal(backupPlaceholder(backupSettings({ BACKUP: "hf", BACKUP_HF_REPO: "me/logs" })), false);
  assert.match(backupProblems(backupSettings({ BACKUP: "hf" })).join(), /BACKUP_HF_OWNER and BACKUP_HF_REPO/);
  assert.match(backupProblems(backupSettings({ BACKUP: "s3" })).join(), /"off" or "hf"/);
});

test("first upload: rotated file gzipped once, live file as chunks of complete lines, whole files, research, the world; all verified", async () => {
  const R = await rig();
  try {
    const b = R.make();
    const r = await b.cycle();
    assert.equal(r.ok, true, r.error ?? "");
    const remote = [...R.fake.files.keys()].sort();
    for (const p of [
      `${RUN}/logs/${DIR}/llm.20261205T090000Z.jsonl.gz`, `${RUN}/logs/${DIR}/llm.jsonl.chunks/g1-000001.jsonl.gz`, `${RUN}/logs/${DIR}/events.jsonl.chunks/g1-000001.jsonl.gz`,
      `${RUN}/logs/${DIR}/settings.json`, `${RUN}/logs/${DIR}/serving.json`, `${RUN}/logs/${DIR}/lives.jsonl`, `${RUN}/logs/${DIR}/lives/12.jsonl`,
      `${RUN}/logs/research/interventions.jsonl`, `${RUN}/logs/research/current-run.json`, `${RUN}/logs/research/monitor-outbox/1.eml`,
      `${RUN}/world/world-snapshot.tar.gz`, `${RUN}/backup-manifest.json`,
    ]) assert.ok(remote.includes(p), `${p} uploaded; have ${remote.join(", ")}`);
    assert.ok(!remote.some((p) => p.includes("other-r1")), "another run's dir is not backed up");
    assert.ok(!remote.some((p) => p.includes("research/backup")), "the backup's own files are not uploaded as research files");
    // the rotated file comes back exactly
    const rot = gunzipSync(R.fake.files.get(`${RUN}/logs/${DIR}/llm.20261205T090000Z.jsonl.gz`)!.content);
    assert.deepEqual(rot, readFileSync(path.join(R.run, "llm.20261205T090000Z.jsonl")));
    // the chunk: the 50 complete lines, not the unfinished one
    const chunk = gunzipSync(R.fake.files.get(`${RUN}/logs/${DIR}/llm.jsonl.chunks/g1-000001.jsonl.gz`)!.content).toString();
    assert.equal(chunk.split("\n").filter(Boolean).length, 50);
    assert.ok(chunk.endsWith("\n"));
    // everything verified; the status says what is up and what isn't (the unfinished line)
    assert.ok(Object.values(b.m.entries).every((e) => e.verifiedAt != null));
    const st = readBackupStatus(R.logDir)!;
    assert.equal(st.consecutiveFailures, 0);
    assert.ok(st.lastSuccessAt != null);
    assert.ok(st.filesBackedUp >= 11);
    assert.equal(st.unbackedBytes, Buffer.byteLength('{"t":"unfinished'));
    assert.equal(R.fake.files.get(`${RUN}/logs/${DIR}/settings.json`)!.lfs, false);
    assert.equal(R.fake.files.get(`${RUN}/world/world-snapshot.tar.gz`)!.lfs, true);
  } finally {
    await R.fake.stop();
  }
});

test("incremental: only new complete lines go up as the next chunk; unchanged files are not sent again; the world hourly", async () => {
  const R = await rig();
  try {
    const b = R.make();
    await b.cycle();
    const commitsBefore = R.fake.commits.length;
    // finish the line and add 10 more
    appendFileSync(path.join(R.run, "llm.jsonl"), '"}\n' + Array.from({ length: 10 }, (_, i) => line(2000 + i)).join(""));
    R.advance(30 * 60_000);
    const r = await b.cycle();
    assert.equal(r.ok, true);
    const adds = R.fake.commits.slice(commitsBefore).flatMap((c) => c.adds);
    assert.deepEqual(adds.filter((p) => !p.endsWith("backup-manifest.json")), [`${RUN}/logs/${DIR}/llm.jsonl.chunks/g1-000002.jsonl.gz`], "only the new chunk (the world snapshot waits an hour)");
    const c2 = gunzipSync(R.fake.files.get(`${RUN}/logs/${DIR}/llm.jsonl.chunks/g1-000002.jsonl.gz`)!.content).toString();
    assert.ok(c2.startsWith('{"t":"unfinished"}\n'));
    assert.equal(c2.split("\n").filter(Boolean).length, 11);
    const e1 = b.m.entries[`${RUN}/logs/${DIR}/llm.jsonl.chunks/g1-000001.jsonl.gz`];
    const e2 = b.m.entries[`${RUN}/logs/${DIR}/llm.jsonl.chunks/g1-000002.jsonl.gz`];
    assert.equal(e2.range![0], e1.range![1], "contiguous");
    assert.equal(readBackupStatus(R.logDir)!.unbackedBytes, 0);
    // an hour later the world snapshot is replaced
    R.advance(31 * 60_000);
    await b.cycle();
    assert.ok(R.fake.commits.at(-2)!.adds.includes(`${RUN}/world/world-snapshot.tar.gz`));
  } finally {
    await R.fake.stop();
  }
});

test("rotation: the rotated file goes up once and its chunks are deleted from the repo in the same commit; the new live file starts a new generation", async () => {
  const R = await rig();
  try {
    const b = R.make();
    await b.cycle();
    appendFileSync(path.join(R.run, "llm.jsonl"), '"}\n');
    R.advance(30 * 60_000);
    await b.cycle();
    // the world rotates llm.jsonl (a rename keeps the inode) and starts a new one
    appendFileSync(path.join(R.run, "llm.jsonl"), line(3000));
    renameSync(path.join(R.run, "llm.jsonl"), path.join(R.run, "llm.20261205T120000Z.jsonl"));
    writeFileSync(path.join(R.run, "llm.jsonl"), line(4000) + line(4001));
    R.advance(30 * 60_000);
    const r = await b.cycle();
    assert.equal(r.ok, true, r.error ?? "");
    const files = [...R.fake.files.keys()];
    assert.ok(files.includes(`${RUN}/logs/${DIR}/llm.20261205T120000Z.jsonl.gz`));
    assert.ok(!files.some((p) => p.includes("llm.jsonl.chunks/g1-")), `generation 1's chunks deleted; have ${files.filter((p) => p.includes("chunks"))}`);
    assert.ok(files.includes(`${RUN}/logs/${DIR}/llm.jsonl.chunks/g2-000001.jsonl.gz`));
    const commit = R.fake.commits.find((c) => c.adds.includes(`${RUN}/logs/${DIR}/llm.20261205T120000Z.jsonl.gz`))!;
    assert.ok(commit.deletes.length >= 2, "deleted in the same commit as the rotated file");
    // the rotated file is uploaded once
    R.advance(30 * 60_000);
    const before = R.fake.commits.length;
    await b.cycle();
    assert.ok(!R.fake.commits.slice(before).some((c) => c.adds.some((p) => p.includes("20261205T120000Z"))));
  } finally {
    await R.fake.stop();
  }
});

test("verification: a file missing on the Hub is found, alerted and uploaded again", async () => {
  const R = await rig();
  try {
    const b = R.make();
    await b.cycle();
    const lost = `${RUN}/logs/${DIR}/llm.20261205T090000Z.jsonl.gz`;
    const lostChunk = `${RUN}/logs/${DIR}/llm.jsonl.chunks/g1-000001.jsonl.gz`;
    R.fake.files.delete(lost);
    R.fake.files.delete(lostChunk);
    R.advance(30 * 60_000);
    const r = await b.cycle();
    assert.deepEqual(r.missing.sort(), [lostChunk, lost].sort());
    assert.ok(R.alerts.some((a) => /missing on the Hub/.test(a.subject)));
    assert.equal(readBackupStatus(R.logDir)!.lastVerify!.missing, 2);
    // the retention no longer counts the rotated file as backed up
    assert.equal(backedUpChecker(R.logDir)(path.join(R.run, "llm.20261205T090000Z.jsonl")), false);
    R.advance(30 * 60_000);
    const r2 = await b.cycle();
    assert.deepEqual(r2.missing, []);
    assert.ok(R.fake.files.has(lost) && R.fake.files.has(lostChunk), "both uploaded again");
    assert.equal(gunzipSync(R.fake.files.get(lostChunk)!.content).toString().split("\n").filter(Boolean).length, 50);
    assert.equal(backedUpChecker(R.logDir)(path.join(R.run, "llm.20261205T090000Z.jsonl")), true);
  } finally {
    await R.fake.stop();
  }
});

test("failures: retried, counted; an alert after 3 failed cycles in a row (once), and when too much is unbacked; recovery resets", async () => {
  const R = await rig({ BACKUP_ALERT_UNBACKED_MB: "0.01" });
  try {
    const b = R.make();
    R.fake.down = true;
    for (let i = 1; i <= 4; i++) {
      const r = await b.cycle();
      assert.equal(r.ok, false);
      assert.equal(readBackupStatus(R.logDir)!.consecutiveFailures, i);
      R.advance(30 * 60_000);
    }
    const failing = R.alerts.filter((a) => /backup failing/.test(a.subject));
    assert.equal(failing.length, 1, "one alert, at the third failure");
    assert.match(failing[0].subject, /3 cycles in a row/);
    assert.ok(R.alerts.some((a) => /not backed up/.test(a.subject)), "the unbacked alert");
    assert.ok(R.fake.requests.filter((x) => x.startsWith("GET /api/datasets")).length >= 8, "each request tried twice");
    R.fake.down = false;
    const r = await b.cycle();
    assert.equal(r.ok, true);
    const st = readBackupStatus(R.logDir)!;
    assert.equal(st.consecutiveFailures, 0);
    assert.equal(st.lastError, null);
  } finally {
    await R.fake.stop();
  }
});

test("a public repo is refused: nothing uploaded, an alert", async () => {
  const R = await rig();
  try {
    R.fake.isPrivate = false;
    const r = await R.make().cycle();
    assert.equal(r.ok, false);
    assert.match(r.error!, /not private/);
    assert.equal(R.fake.commits.length, 0);
    assert.ok(R.alerts.some((a) => /public/.test(a.subject)));
  } finally {
    await R.fake.stop();
  }
});

test("large files go up in parts (multipart LFS), and the listing is read page by page", async () => {
  const R = await rig();
  try {
    R.fake.multipartOver = 100_000;
    R.fake.partSize = 50_000;
    R.fake.pageSize = 3;
    writeFileSync(path.join(R.worldDir, "map.db"), randomBytes(400_000));
    const b = R.make();
    const r = await b.cycle();
    assert.equal(r.ok, true, r.error ?? "");
    assert.ok(R.fake.requests.some((x) => x.startsWith("PUT /lfs-part/")));
    assert.ok(Object.values(b.m.entries).every((e) => e.verifiedAt != null), "verified across pages");
  } finally {
    await R.fake.stop();
  }
});

test("retention with the backup on: only backed-up rotated files are deleted; one that isn't is kept and reported", async () => {
  const R = await rig();
  try {
    const b = R.make();
    await b.cycle();
    // a second rotated file, never backed up
    const notUp = path.join(R.run, "events.20261205T080000Z.jsonl");
    writeFileSync(notUp, "x".repeat(50_000));
    const up = path.join(R.run, "llm.20261205T090000Z.jsonl");
    const old = (Date.now() - 3 * 86400_000) / 1000;
    utimesSync(up, old, old);
    utimesSync(notUp, old - 10, old - 10);
    const log = new EventLog(R.logDir, "retention-test", 0, 0, 1000);
    log.backedUp = backedUpChecker(R.logDir);
    const blocked: string[] = [];
    const deleted: string[] = [];
    log.onPruneBlocked = (kept) => void blocked.push(...kept.map((k) => path.basename(k.path)));
    log.onPrune = (d) => void deleted.push(...d.map((k) => path.basename(k.path)));
    (log as unknown as { prune(): void }).prune();
    assert.deepEqual(deleted, ["llm.20261205T090000Z.jsonl"]);
    assert.ok(!existsSync(up));
    assert.ok(existsSync(notUp), "not backed up: kept");
    assert.deepEqual(blocked, ["events.20261205T080000Z.jsonl"]);
    // without the backup the old behaviour: oldest first, regardless
    const log2 = new EventLog(R.logDir, "retention-test2", 0, 0, 1000);
    const d2: string[] = [];
    log2.onPrune = (d) => void d2.push(...d.map((k) => path.basename(k.path)));
    (log2 as unknown as { prune(): void }).prune();
    assert.deepEqual(d2, ["events.20261205T080000Z.jsonl"]);
  } finally {
    await R.fake.stop();
  }
});

test("restore: a run's backup downloaded and checked against its manifest; rotated files, live files and whole files rebuilt", async () => {
  const R = await rig();
  try {
    const b = R.make();
    await b.cycle();
    appendFileSync(path.join(R.run, "llm.jsonl"), '"}\n' + line(5000));
    R.advance(30 * 60_000);
    await b.cycle();
    const out = path.join(R.root, "restore");
    const rep = await restoreRun(R.hub, RUN, out, () => {});
    assert.deepEqual(rep.problems, []);
    const restored = path.join(out, "restored");
    assert.deepEqual(readFileSync(path.join(restored, DIR, "llm.20261205T090000Z.jsonl")), readFileSync(path.join(R.run, "llm.20261205T090000Z.jsonl")));
    assert.deepEqual(readFileSync(path.join(restored, DIR, "llm.jsonl")), readFileSync(path.join(R.run, "llm.jsonl")), "the live file, from its chunks");
    assert.deepEqual(readFileSync(path.join(restored, DIR, "settings.json")), readFileSync(path.join(R.run, "settings.json")));
    assert.ok(statSync(path.join(restored, "world", "world-snapshot.tar.gz")).size > 0);
    // a damaged download is caught
    const victim = `${RUN}/logs/${DIR}/settings.json`;
    R.fake.files.set(victim, { content: Buffer.from("tampered"), lfs: false });
    const rep2 = await restoreRun(R.hub, RUN, path.join(R.root, "restore2"), () => {});
    assert.ok(rep2.problems.some((p) => p.includes("settings.json")), rep2.problems.join("; "));
  } finally {
    await R.fake.stop();
  }
});
