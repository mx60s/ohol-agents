import assert from "node:assert/strict";
import test from "node:test";
import { west89Families, west89Family } from "../src/stream/family.ts";
import { familyDots, familyGroups, minimapDots } from "../src/stream/minimap.ts";

const id = founder => "pilot-v38-89-west:" + founder;
const player = (pid, founder, x=0, y=0) => ({ id:pid, x, y, agentId:"a0"+pid, lineageId:id(founder) });
const marks = (people, agents=[], focus=null) => familyDots(minimapDots(people, agents, focus), people, agents);

test("West 89 colors are stable across naming and unique to the three founder life IDs", () => {
  assert.deepEqual([2,3,4].map(i => west89Family(id(i))?.name), ["Lagro","Noling","Yoshitake"]);
  assert.equal(new Set(west89Families.map(f=>f.color)).size, 3);
  for (const key of [null, undefined, "", "Lagro", "pilot-v38-88-west:2", id(44), ":3"])
    assert.equal(west89Family(key), null);
  const [baby] = marks([{...player(77,4),name:null}]);
  assert.equal(baby.family,west89Family(id(4)));
  const [renamed] = marks([{...player(77,4),name:"A name without a family"}]);
  assert.equal(baby.family,renamed.family);
});

test("family dots follow the current living people, deduplicate agents and include people outside the player list", () => {
  const players=[player(1,3), {...player(2,4),lineageId:null}];
  const agents=players.map(p=>({agentId:p.agentId,playerId:p.id,x:0,y:0,lineageId:p.lineageId ?? id(4),status:"alive"}));
  agents.push({...agents[0],agentId:"a03", playerId:3, lineageId:id(2)},
              {...agents[0],agentId:"a04", playerId:4, status:"dead"});
  const result=marks(players,agents,2);
  assert.equal(result.length,3);
  assert.deepEqual(result.map(d=>d.family.name).sort(),["Lagro","Noling","Yoshitake"]);
  assert.equal(result.find(d=>d.focus).family,west89Family(id(4)));
  assert.equal(marks([player(1,2)])[0].family,west89Family(id(2)), "agent slots do not own colors");
});

test("mixed groups retain membership, keep the camera target in place and separate on zoom", () => {
  const people=[player(1,2),player(2,3,1,0),player(3,3,1,0),player(4,4,2,0)];
  const dots=marks(people,[],4);
  const groups=familyGroups(dots,{scale:1,wx0:-50,wy1:50},100,100,true);
  assert.equal(groups.length,1);
  assert.deepEqual([groups[0].px,groups[0].py],[52,50]);
  assert.deepEqual(groups[0].members.map(d=>d.family.name).sort(),["Lagro","Noling","Noling","Yoshitake"]);
  const zoom=familyGroups(dots,{scale:64,wx0:-1,wy1:1},256,128,false);
  assert.equal(zoom.length,3);
  assert.deepEqual(zoom.map(g=>g.members.length).sort(),[1,1,2]);
  assert.deepEqual(familyGroups(dots,{scale:64,wx0:4,wy1:1},256,128,false),[]);
});

test("all 24 lives remain represented once at any zoom, even in a crowd", () => {
  const people=Array.from({length:24},(_,i)=>player(i+1,2+i%3,i%4,Math.floor(i/4)));
  for(const ratio of [.08,.25,1,2,5,10,20,40,64]) {
    const fit={scale:ratio,wx0:-1,wy1:6};
    const groups=familyGroups(marks(people,[],5),fit,600,600,false);
    assert.equal(groups.reduce((n,g)=>n+g.members.length,0),24);
    assert.equal(new Set(groups.flatMap(g=>g.members.map(d=>d.key))).size,24);
    assert.equal(groups.filter(g=>g.focus).length,1);
    for(const [i,g] of groups.entries()) for(const other of groups.slice(i+1)) {
      assert.ok(Math.hypot(g.px-other.px,g.py-other.py)>=g.radius+other.radius);
    }
  }
});
