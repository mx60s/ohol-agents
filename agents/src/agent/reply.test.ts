// Reply parsing and action checking, including real replies from past runs
// (fixtures/llm-replies.json: every 40th reply from agents/logs*/, plus every
// reply the old parser failed on).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseReply, checkAction, validActionTypes } from "./reply.ts";
import { parseJsonReply } from "./llm.ts";
import { actionList } from "./prompt.ts";

const fixtures: { raw: string; kind: "ok" | "failed" }[] = JSON.parse(readFileSync(new URL("./fixtures/llm-replies.json", import.meta.url), "utf8"));

test("real replies: everything the old parser read still parses, to the same object", () => {
  const ok = fixtures.filter((f) => f.kind === "ok");
  assert.ok(ok.length > 30);
  for (const f of ok) {
    let old: unknown;
    try {
      old = parseJsonReply(f.raw);
    } catch {
      continue; // logged as a reply but unreadable before too
    }
    const r = parseReply(f.raw);
    assert.ok(r.ok, `should parse: ${f.raw.slice(0, 120)}`);
    assert.deepEqual(r.value, old);
  }
});

test("real replies the old parser failed on: each gets a recovery or a clear reason, never a throw", () => {
  const failed = fixtures.filter((f) => f.kind === "failed");
  assert.ok(failed.length > 20);
  let recovered = 0;
  for (const f of failed) {
    const r = parseReply(f.raw);
    if (r.ok) {
      recovered++;
      // a recovered reply must still pass the action check or say why not
      const c = checkAction(r.value, true);
      assert.ok("action" in c || /did nothing/.test(c.error));
    } else assert.match(r.reason, /cut off|no JSON|malformed|empty/);
  }
  assert.ok(recovered >= 1, "at least the reply missing only its final brace is recovered");
});

test("a reply cut off right before its closing brace is closed; a cut-off number is not completed", () => {
  const r = parseReply('{\n  "thought": "go",\n  "action": { "type": "use", "x": 36, "y": 130 }\n');
  assert.ok(r.ok);
  assert.deepEqual(r.value.action, { type: "use", x: 36, y: 130 });
  assert.equal(parseReply('{"thought":"x","action":{"type":"use","x":13,"y":-15').ok, false);
  const nl = parseReply('{"thought":"x","action":{"type":"use","x":13,"y":-154\n');
  assert.ok(nl.ok, "a number followed by a line break is complete");
});

test("last complete object wins; trailing commas and fences are tolerated", () => {
  const two = parseReply('{"action":{"type":"go","x":1,"y":1}} oops, correction: {"action":{"type":"go","x":2,"y":3}}');
  assert.ok(two.ok);
  assert.deepEqual(two.value.action, { type: "go", x: 2, y: 3 });
  const comma = parseReply('```json\n{"thought":"a, b",\n "action":{"type":"eat",},}\n```');
  assert.ok(comma.ok);
  assert.deepEqual(comma.value, { thought: "a, b", action: { type: "eat" } });
  assert.deepEqual(parseReply('{"t":"} not a brace {"}').ok ? "ok" : "no", "ok", "braces inside strings don't confuse it");
  assert.match((parseReply("") as { reason: string }).reason, /empty/);
  assert.match((parseReply("I will go north.") as { reason: string }).reason, /no JSON/);
});

test("every way an action can be wasted gets an explanation", () => {
  const err = (reply: unknown, craft = true) => {
    const c = checkAction(reply as Record<string, unknown>, craft);
    assert.ok("error" in c, JSON.stringify(reply));
    return c.error;
  };
  assert.match(err({ thought: "hm" }), /no "action"/);
  assert.match(err({ action: "go" }), /must be an object/);
  assert.match(err({ action: { x: 1 } }), /needs a "type"/);
  assert.match(err({ action: { type: "fly" } }), /unknown action type "fly"; valid types: use, drop/);
  assert.match(err({ action: { type: "go'; DROP" } }), /unknown action type/);
  assert.match(err({ action: { type: "use", x: 3 } }), /"use" needs numeric "x" and "y"/);
  assert.match(err({ action: { type: "pick_up_baby" } }), /needs "person"/);
  assert.match(err({ action: { type: "craft" } }), /"craft" needs "item"/);
  assert.match(err({ action: { type: "undress", slot: 9 } }), /slot/);
  assert.match(err({ action: { type: "craft", item: "Sharp Stone" } }, false), /unknown action type "craft"/, "craft off: not a valid type");
  const ok = checkAction({ action: { type: "craft", item: "  Sharp   Stone!! " } }, true);
  assert.ok("action" in ok);
  assert.deepEqual(ok.action, { type: "craft", item: "Sharp Stone" });
});

test("the prompt's action list names exactly the types the checker accepts", () => {
  for (const craft of [true, false]) {
    const listed = [...actionList({ craft }).matchAll(/"type":"([a-z_]+)"/g)].map((m) => m[1]);
    assert.deepEqual(listed.sort(), validActionTypes(craft).sort());
  }
});
