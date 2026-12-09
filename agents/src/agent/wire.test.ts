// The arm switch changes nothing but the model: tools/wire-capture.ts plays one scripted life and records
// every model request byte for byte. fixtures/wire-human-parity.json is that capture made by the
// human-parity branch (commit 65885a0) with the same script. Re-checked on 2026-12-04 against a baseline of 65885a0
// plus the three reply-handling fixes (08009ab person forms, 2135aa6 forget 0, f7fddb4 remember lists): that
// baseline's capture is byte-identical to this fixture (the fixes change how replies are read, not the requests):
//   git archive human-parity agents data | tar -x -C /tmp/hp && cp agents/src/tools/wire-capture.ts /tmp/hp/agents/src/tools/
//   ln -s $PWD/agents/node_modules /tmp/hp/agents/ && (cd /tmp/hp/agents && npx tsx src/tools/wire-capture.ts none) > agents/src/agent/fixtures/wire-human-parity.json
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "../tools/wire-capture.ts");
type Capture = { requests: { path: string; headers: Record<string, string>; body: string }[]; mixerCalls: { method: string; path: string; body: any; status: number }[] };

// The historical wire capture stays unchanged. Record the intentional wording edits once;
// control and mixed must send every remaining byte of the same requests, including prompt content.
const copyChanges: [string, string][] = [
  ["landmarks instead. Some phrases", "landmarks instead. Each family has its own language. When you spend time in peace near someone from another family, you both gradually learn to understand each other, even in silence. Some phrases"],
  ['"I AM <FIRST> <FAMILY>": an Eve names herself and her family, once, with a family name no family has used before.', 'A founding Eve chooses her first name and a new family surname once by saying "I AM <FIRST> <FAMILY>". Each family needs a different surname.'],
  ['"YOU ARE <FIRST>": names the nameless baby you hold, or a nameless baby within 3 tiles of you, or else the nearest nameless person aged 5 or older within 20 tiles; a first name already used in the family gets a number (AURORA II).', '"YOU ARE <FIRST>" gives a first name to the nameless child you hold. With empty arms it names someone without a first name within 3 tiles, preferably your own child, or else the nearest such person aged 5 or older within 20 tiles. Founders always name themselves. Babies inherit their mother\'s surname. The game numbers repeated first names automatically.'],
  ['"I EXILE YOU": casts the nearest person out of your group. "I REDEEM YOU": takes them back.', '"I EXILE YOU" marks the nearest person as an outsider to you and your followers. "I REDEEM YOU" lifts exiles you or your followers imposed on that person.'],
  ['"THIS IS YOURS": gives the nearest person ownership of property you own.', 'Say "THIS IS YOURS" to make the nearest other person a co-owner of your nearest owned gate. Both must be less than 20 tiles from you.'],
  ["Phrases with YOU act on the nearest person; a name instead acts on that person (I FOLLOW LUNA EMBER).", 'To follow a particular person, say "I FOLLOW" followed by their full name.'],
  ["No Home Marker known. You appeared at ", "No Home Marker known. You originally appeared at "],
];
const fixture = JSON.parse(readFileSync(path.join(here, "fixtures/wire-human-parity.json"), "utf8")) as Capture;
for (const req of fixture.requests) {
  const body = JSON.parse(req.body);
  for (const message of body.messages) {
    for (const [before, after] of copyChanges) message.content = message.content.replaceAll(before, after);
  }
  req.body = JSON.stringify(body);
}
const golden = JSON.stringify(fixture, null, 1) + "\n";

function capture(arm: string): { raw: string; c: Capture } {
  const r = spawnSync(process.execPath, ["--import", "tsx", script, arm], { encoding: "utf8", maxBuffer: 64 << 20, cwd: path.join(here, "../..") });
  assert.equal(r.status, 0, r.stderr);
  return { raw: r.stdout, c: JSON.parse(r.stdout) };
}

test("control arm: every model request matches the reference with the recorded wording updates, and the mixer is never called", () => {
  const g = JSON.parse(golden) as Capture;
  assert.equal(g.requests.length, 6, "4 decisions (one retried after a cut-off reply) and a year line");
  const control = capture("control");
  assert.equal(control.raw, golden);
  assert.deepEqual(control.c.mixerCalls, []);
  // and without any arm (the switch unset) too
  assert.equal(capture("none").raw, golden);
});

test("control arm with CONTROL_ADAPTER: the requests differ from the reference only in the model name (the served adapter); no mixer", () => {
  const g = JSON.parse(golden) as Capture;
  const { c } = capture("control-adapter");
  assert.equal(c.requests.length, g.requests.length);
  assert.deepEqual(c.mixerCalls, []);
  c.requests.forEach((req, i) => {
    const want = g.requests[i];
    assert.equal(JSON.parse(req.body).model, "concise");
    assert.deepEqual(req.headers, want.headers);
    assert.equal(req.body.replace('"concise"', JSON.stringify(JSON.parse(want.body).model)), want.body);
  });
});

test("mixed arm: the requests differ from control only in the model name; plus one registration and one release", () => {
  const g = JSON.parse(golden) as Capture;
  const { c } = capture("mixed");
  assert.equal(c.requests.length, g.requests.length);
  const model = JSON.parse(c.requests[0].body).model as string;
  assert.match(model, /^agent-wire_1-[0-9a-f]{10}$/);
  c.requests.forEach((req, i) => {
    const want = g.requests[i];
    assert.equal(req.path, want.path);
    assert.deepEqual(req.headers, want.headers);
    const body = JSON.parse(req.body), wantBody = JSON.parse(want.body);
    assert.equal(body.model, model, "every call of the life uses the adapter's model");
    assert.equal(wantBody.model, "Qwen/Qwen3-32B-FP8");
    // the same bytes once the model name is swapped back
    assert.equal(req.body.replace(JSON.stringify(model), JSON.stringify(wantBody.model)), want.body);
  });
  // (GET /health: the pole-set signature checks)
  const calls = c.mixerCalls.filter((x) => x.path !== "/health");
  assert.deepEqual(calls.map((x) => `${x.method} ${x.path} ${x.status}`), ["POST /agents 200", `DELETE /agents/${encodeURIComponent("wire:1")} 200`]);
  assert.equal(calls[0].body.id, "wire:1");
  assert.equal(calls[0].body.set, "cleaned");
  assert.equal(Object.keys(calls[0].body.coefficients).length, 5);
});

test("nothing about traits reaches the model: no trait name, value or pole in any request", () => {
  for (const arm of ["control", "mixed"]) {
    const { c } = capture(arm);
    for (const req of c.requests) {
      const text = JSON.parse(req.body).messages.map((m: { content: string }) => m.content).join("\n");
      assert.doesNotMatch(text, /openness|conscientious|extravers|agreeable|neurotic|genome|_high|_low|trait/i);
    }
  }
});
