import { test } from "node:test";
import assert from "node:assert/strict";
import { allocation, matchesLife, visibleEntries } from "../src/site/lifeArchive.ts";

const turns = [
  {round:40,tool:"go",intent:"Find clay"},
  {round:43,tool:"think"},
  {round:43,tool:"reflection",reflection:"Remember where I was born."},
  {round:45,tool:"remember",note:"Clay north of the kiln"},
  {round:46,tool:"remember",failed:true,action:"Too long"},
  {round:47,tool:"say",action:"Have you seen a bowl?"}
];
test("Life shares count a completed reflection only once and weight multi-round actions", () => {
  const time = allocation(turns, "rounds");
  assert.equal(time.total, 8);
  assert.deepEqual(time.parts.map(x=>[x.key,x.share]),[["plan",50],["move",37.5],["social",12.5]]);
  assert.equal(allocation(turns,"choices").total,5);
  assert.equal(allocation([{round:1,tool:"wait"},{round:120,tool:"say"}],"rounds").total,2);
});
test("The notebook only includes accepted saves, separate from speech and reflections", () => {
  assert.deepEqual(visibleEntries(turns,"memories","CLAY"),[turns[3]]);
  assert.equal(visibleEntries(turns,"all","clay").length,2);
  assert.deepEqual(visibleEntries(turns,"speech",""),[turns[5]]);
  assert.deepEqual(visibleEntries(turns,"reflections",""),[turns[2]]);
  assert.deepEqual(visibleEntries(turns,"all","","plan"),[turns[1],turns[3],turns[4]]);
});
test("Life binding rejects a matching seat with a different birth or life number", () => {
  const log = {lifeId:"id",bornAt:321,agent:"a15.3"};
  const life = {lifeId:"id",bornAt:321,agentId:"a15",lifeIndex:3};
  assert.ok(matchesLife(log,life));
  for (const change of [{lifeId:"other"},{lifeIndex:4},{bornAt:322}]) {
    assert.ok(!matchesLife(log,{...life,...change}));
  }
});
