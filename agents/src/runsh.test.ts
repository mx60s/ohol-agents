// server/run.sh refuses to start with periodic placement on but no placement overlay (the stock list
// would place Dark Nosaj and Cluestones besides the launch site). A fake build dir; no real server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoServer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server");

function run(withOverlay: boolean, env: Record<string, string> = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "runsh-"));
  try {
    const here = path.join(tmp, "server");
    mkdirSync(here);
    cpSync(path.join(repoServer, "run.sh"), path.join(here, "run.sh"));
    cpSync(path.join(repoServer, "settings"), path.join(here, "settings"), { recursive: true });
    if (withOverlay) cpSync(path.join(repoServer, "contentSettings"), path.join(here, "contentSettings"), { recursive: true });
    const src = path.join(tmp, "build", "OneLife", "server");
    mkdirSync(path.join(src, "settings"), { recursive: true });
    mkdirSync(path.join(src, "contentSettings"), { recursive: true });
    writeFileSync(path.join(src, "settings", "port.ini"), "8005");
    writeFileSync(path.join(src, "contentSettings", "periodicPlacements.ini"), "18000.0 0.0 4998 2000#STOCK\n432000.0 172800.0 2466 2000#NOSAJ\n");
    writeFileSync(path.join(src, "OneLifeServer"), "#!/bin/sh\necho FAKE SERVER; cat contentSettings/periodicPlacements.ini\n");
    chmodSync(path.join(src, "OneLifeServer"), 0o755);
    const r = spawnSync("bash", [path.join(here, "run.sh"), path.join(tmp, "build"), path.join(tmp, "run")], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
    return r;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("run.sh: with allowPeriodicPlacements=1 and no placement overlay it refuses to start", () => {
  const r = run(false);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /allowPeriodicPlacements=1 but .*contentSettings\/periodicPlacements\.ini is missing/);
  assert.doesNotMatch(r.stdout, /FAKE SERVER/);
});

test("run.sh: with the overlay it starts, and the run dir has only the launch site line; with placements off no overlay is needed", () => {
  const r = run(true);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /FAKE SERVER\n18000\.0 0\.0 4998 2000#ORBITAL ALIGNMENT/);
  assert.doesNotMatch(r.stdout, /NOSAJ/);
  const off = run(false, { OHOL_SETTING_allowPeriodicPlacements: "0" });
  assert.equal(off.status, 0, off.stderr);
});
