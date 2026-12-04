// The control token (POST /api/start, /api/halt, /api/pause, /api/resume) from CONTROL_TOKEN or the file named by
// CONTROL_TOKEN_FILE: the study launch starts from an empty environment, so it can only use the file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tokenMatches } from "./api.ts";

const agents = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** config.controlToken in a clean child process with only these variables */
function tokenWith(vars: Record<string, string>) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "-e", "const m = await import('./src/config.ts'); console.log(JSON.stringify(m.config.controlToken))"], {
    cwd: agents, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: vars.HOME ?? process.env.HOME ?? "", OHOL_NO_DOTENV: "1", ...vars },
  });
  assert.equal(r.status, 0, r.stderr);
  return { token: JSON.parse(r.stdout.trim().split("\n").at(-1)!), stderr: r.stderr };
}

test("CONTROL_TOKEN_FILE: the token is read from the file (~ is the home dir); CONTROL_TOKEN still works; a missing file leaves none, said loudly", () => {
  const home = mkdtempSync(path.join(tmpdir(), "tok-"));
  try {
    writeFileSync(path.join(home, "tok"), "s3cret\n");
    assert.equal(tokenWith({ HOME: home, CONTROL_TOKEN_FILE: "~/tok" }).token, "s3cret");
    assert.equal(tokenWith({ CONTROL_TOKEN_FILE: path.join(home, "tok") }).token, "s3cret");
    assert.equal(tokenWith({ CONTROL_TOKEN: "direct" }).token, "direct");
    const missing = tokenWith({ CONTROL_TOKEN_FILE: path.join(home, "nope") });
    assert.equal(missing.token, "");
    assert.match(missing.stderr, /CONTROL_TOKEN_FILE=.* is missing or empty: .* refuse everyone/);
    assert.equal(tokenWith({}).token, "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("no token configured: every token is refused, the empty one included", () => {
  assert.equal(tokenMatches("", ""), false);
  assert.equal(tokenMatches("anything", ""), false);
  assert.equal(tokenMatches("s3cret", "s3cret"), true);
});
