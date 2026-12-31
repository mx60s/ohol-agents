import test from "node:test";
import assert from "node:assert/strict";
import {familyTicker} from "../src/stream/logic.ts";
const players = ["LILY LAGRO","EMBER III NOLING","IRIS YOSHITAKE"].map((name,i)=>({name,id:i+5,lineageId:"pilot-v38-89-west:"+(i+2)}));
const ctx={playerName:id=>players.find(p=>p.id===id)?.name};
const action=(seq,i,change)=>({seq,t:seq*1000,kind:"action",agentId:"a03",playerId:i+5,name:players[i].name,text:"use (-3, 4) -> use: tile (-3,4) "+change});
test("one family cannot crowd the others out, even with a reused agent seat and a new unindexed baby",()=>{
 const first=[action(1,1,"Adobe Kiln -> Wood-filled Adobe Kiln; holding Kindling -> nothing"),
  {seq:2,playerId:99,t:2000,kind:"birth",data:{motherId:7}},
  action(3,0,"Adobe Oven -> Adobe Kiln"),action(4,0,"Small Charcoal Pile -> Charcoal"),
  action(5,0,"Basket of Charcoal -> Big Charcoal Pile"),action(6,0,"Burning Tinder -> Fire; holding Kindling -> nothing")];
 const ticker=familyTicker(first,ctx,6200,players,[]);
 assert.deepEqual(ticker.slice(0,3).map(t=>t.text),["Lily Lagro lit a fire","Iris Yoshitake has had a baby","Ember III Noling loaded the kiln with kindling"]);
 assert.deepEqual(ticker.map(t=>t.key),["6","2","1","3"]);
});
test("ordinary work, a confirmed meal, and a quiet family are represented",()=>{
 const rows=[action(1,0,"Straight Branch -> Kindling"),{...action(2,1,""),text:"eat -> ate Gooseberry; food 1 -> 5/12"},
  {...action(3,2,""),text:"use -> Nothing happened"}];
 assert.deepEqual(familyTicker(rows,ctx,3300,players,[]).map(t=>t.text),
    ["Ember III Noling ate gooseberry","Lily Lagro turned straight branch into kindling","Yoshitake · 1 alive"]);
 assert.ok(familyTicker(rows,ctx,999999,players,[]).every(it=>it.text.includes("alive")));
});
