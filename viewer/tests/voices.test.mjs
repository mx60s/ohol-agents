import test from "node:test";
import assert from "node:assert/strict";
import { gestureLabel, speakerMarks, gesture } from "../src/stream/conversation.ts";
import { chatLines, panelLines } from "../src/stream/crowd.ts";
import { recentMilestones } from "../src/stream/logic.ts";
import { appearanceFor } from "../src/ohol/appearance.ts";
import { west89Family } from "../src/stream/family.ts";
const a={playerId:2,agentId:"a03",seq:12,t:1000,name:"IVY NOLING"};
const msg={...a,kind:"say",text:"I HAVE CHARCOAL. ".repeat(11)+"CAN YOU HELP?"};
const wave={...a,kind:"action",seq:13,text:"emote wave",data:{emote:"wave"}};
test("Ordinary speech remains whole while only confirmed gestures get a badge",()=>{
  assert.equal(msg.text.length,200);
  const fake={...wave,text:"emote failed",seq:14};
  assert.equal(gesture(fake),null);
  const chat=chatLines([msg,wave,fake],{now:5000,inView:new Set([2]),who:()=>a,focusPlayerId:2});
  assert.equal(chat[0].text,msg.text);
  assert.equal(chat.length,2);
  assert.equal(chat[1].emote,"WAVE");
  assert.match(gestureLabel("WAVE"),/wave/);
  assert.equal(gesture({...msg,text:"+HOME+"}),"HOME");
  assert.equal(speakerMarks([msg,wave,fake],5000).length,2);
  assert.equal(speakerMarks([msg,wave],10000).length,1);
  assert.equal(speakerMarks([msg,wave],12000).length,0);
});
test("Recent events highlight a real kiln, skip repetitive crafting and ignore a claim",()=>{
  const kiln={...a,seq:14,kind:"action",text:"use (-3, 4) -> use: tile (-3,4) Adobe Oven -> Adobe Kiln"};
  const results=recentMilestones([msg,kiln,{...kiln,seq:15},{...kiln,seq:16,text:kiln.text.replace("Adobe Kiln","Kindling")}],{},5000);
  assert.equal(results.length,1);
  assert.match(results[0].text,/adobe kiln/i);
  assert.equal(recentMilestones([kiln],{},500000).length,0);
});
test("Renderer uses the same colour as map for all three families",()=>{
  for(const id of [2,3,4]){
    const lineageId="pilot-v38-89-west:"+id;
    assert.equal(appearanceFor({lineageId,female:true,displayId:19,traits:{},traitDims:[]}).hairColor,west89Family(lineageId).color);
  }
});

test("The chat panel keeps four local messages, in order, including the followed speaker", () => {
  const lines = [
    {...msg,seq:1,text:"Older line"}, {...msg,seq:2,text:"I have charcoal."},
    {...msg,seq:3,playerId:5,text:"Off camera"}, {...wave,seq:4},
    {...msg,seq:5,playerId:8,text:"Followed speaker"}, {...msg,seq:6},
  ];
  const chat = chatLines(lines,{now:5000,inView:new Set([2]),who:()=>a,focusPlayerId:8});
  assert.deepEqual(panelLines(chat).map(l=>l.key),["2","4","5","6"]);
  assert.equal(panelLines(chat)[3].text.length,200);
  assert.equal(panelLines(chat)[1].emote,"WAVE");
  assert.deepEqual(panelLines([]),[]);
  assert.equal(chat.length,5);
});
