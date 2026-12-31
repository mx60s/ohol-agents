import { statusDetail } from "../src/shared/runStatus.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDataMode } from "../src/data/config.ts";
import { normLives, normLineages } from "../src/data/normalize.ts";
import { buildForest, treeDepth, treeSize } from "../src/site/logic.ts";

const west = "https://mmcr-paper--ohol-west89-spectator-view.us-east.modal.run";
const legacy = "https://legacy.example";

test("West 89 is opt-in and preserves the fixture and explicit API overrides", () => {
  assert.deepEqual(resolveDataMode("?west=89", legacy), {kind:"http", base:west});
  for (const q of ["", "?west=88", "?life=pilot-v38-89-west%3A1"]) {
    assert.deepEqual(resolveDataMode(q, legacy), {kind:"http", base:legacy});
  }
  assert.deepEqual(resolveDataMode("?west=89&fixture=edge", legacy), {kind:"fixture", name:"edge"});
  assert.deepEqual(resolveDataMode("?west=89&api=https://override.example/", legacy), {kind:"http", base:"https://override.example"});
});

test("the full family and life links always retain the selected source", async () => {
  const previous = globalThis.window;
  try {
    globalThis.window = {location:{search:"?west=89&life=discard"}};
    const {pageHref, west89} = await import("../src/data/config.ts?west-routing");
    assert.equal(west89, true);
    assert.equal(pageHref("agent",{life:"pilot-v38-89-west:42"}),"agent.html?west=89&life=pilot-v38-89-west%3A42");
    assert.equal(pageHref("families",{family:"pilot-v38-89-west:1"}),"families.html?west=89&family=pilot-v38-89-west%3A1");
    assert.equal(pageHref("families",{},"deaths"),"families.html?west=89#deaths");
    for (const page of ["home","people","stream"]) assert.match(pageHref(page), /\.html\?west=89$/);
    globalThis.window.location.search="?fixture=edge&west=89";
    const fixture = await import("../src/data/config.ts?west-fixture");
    assert.equal(fixture.west89, false);
    assert.equal(fixture.pageHref("home"), "index.html?fixture=edge");
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test("West 89 public records support deep maternal trees without study data", () => {
  const id = i => "pilot-v38-89-west:"+i;
  const {lives} = normLives({traitDims:[], lives:Array.from({length:84},(_, i)=>({
    lifeId:id(i+1), motherLifeId:i ? id(i) : null, lineageId:id(1), bornAt:i+1, generation:i+1,
  })).reverse()});
  const {lineages} = normLineages({traitDims:[],lineages:[{lineageId:id(1),eveLifeId:id(1),maxGeneration:84,totalLives:84}]});
  const roots = buildForest(lives.filter(l => l.lineageId===lineages[0].lineageId));
  assert.equal(roots.length,1);
  assert.equal(treeDepth(roots[0]),84);
  assert.equal(treeSize(roots[0]),84);
  assert.deepEqual(lineages[0].meanTraits,{});
});

test("Public status drops the internal colony name and routine pauses but retains warnings", () => {
  const round = "DeepSeek Flash 1214 · Round 60,447";
  const raw = "West 89 · " + round;
  assert.equal(statusDetail("West 89"), "");
  assert.equal(statusDetail(raw), round);
  assert.equal(statusDetail("Between sessions"), "");
  assert.equal(statusDetail(raw + " · Between sessions"), round);
  assert.equal(statusDetail(raw + " · Feed delayed"), round + " · Feed delayed");
  assert.equal(statusDetail("Colony ended"), "Colony ended");
  assert.equal(statusDetail(null), "");
});

test("West menu links use the deployment id, including family and prompt tabs", async () => {
  const previous = globalThis.window;
  const oldVersion = globalThis.__WEST_SITE_VERSION__;
  try {
    globalThis.window = { location: {search:"?west=89&v=old"} };
    globalThis.__WEST_SITE_VERSION__ = "b22303d6e5";
    const {pageHref} = await import("../src/data/config.ts?west-version");
    for (const page of ["home","people","families","tech","agents","about","stream","agent"]) {
      assert.match(pageHref(page), /\.html\?west=89&v=b22303d6e5$/);
    }
    assert.equal(pageHref("families",{family:"test"},"deaths"),"families.html?west=89&v=b22303d6e5&family=test#deaths");
    globalThis.window.location.search="?fixture=edge";
    const legacy = await import("../src/data/config.ts?version-fixture");
    assert.equal(legacy.pageHref("agents"), "agents.html?fixture=edge");
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
    if (oldVersion === undefined) delete globalThis.__WEST_SITE_VERSION__;
    else globalThis.__WEST_SITE_VERSION__ = oldVersion;
  }
});

test("The published prompt is confined to one system and one observation", async () => {
  const {readFileSync} = await import("node:fs");
  const turn = JSON.parse(readFileSync(new URL("../src/site/west89-prompts.json", import.meta.url),"utf8"));
  assert.deepEqual(Object.keys(turn).sort(), ["age","history","round","system","t","user"]);
  assert.equal(turn.round,15709);
  assert.ok(turn.system.startsWith("You are a person in a world."));
  assert.equal(turn.system.split("\n").filter(line => line.startsWith('{"name":')).map(line => JSON.parse(line).name).length,15);
  assert.ok(turn.user.includes("You are now 18."));
  assert.ok(turn.user.includes("Hands:"));
});
