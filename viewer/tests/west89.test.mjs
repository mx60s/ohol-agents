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

test("West 89 shows routine pauses only in the badge and keeps other status details", () => {
  const round = "West 89 · DeepSeek Flash 1214 · Round 60,447";
  assert.equal(statusDetail("Between sessions"), "");
  assert.equal(statusDetail(round + " · Between sessions"), round);
  assert.equal(statusDetail(round + " · Feed delayed"), round + " · Feed delayed");
  assert.equal(statusDetail("Colony ended"), "Colony ended");
  assert.equal(statusDetail(null), "");
});
