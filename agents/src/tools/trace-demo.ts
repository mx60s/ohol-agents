// A scripted life in the trace format (TRACE_FORMAT=1; docs/trace-format.md), on the in-process fake game with a
// scripted model: prints the conversation as the model would be sent it, and the size of its parts.
//
//   npx tsx src/tools/trace-demo.ts [--messages 12] [--json out.json]
//
// --messages N: print the first N messages (default: all). --json FILE: write the final request (messages, tools,
// response_format) and each turn's sizes, e.g. to count tokens with the model's own tokenizer.
import { writeFileSync } from "node:fs";
import { GameData } from "../game/gameData.ts";
import { call, traceRig } from "../agent/trace-rig.ts";

const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const gd = new GameData();
const FLOWERS: Record<number, string> = { 1: "purple lily", 2: "orange iris", 3: "blue milkweed", 4: "white poppy" };
const script = [
  call("use", { target: "Stone" }, "The Stone is right there. I will pick it up."),
  call("eat", { target: "Wild Onion" }, "I am getting hungry. The Wild Onion is close."),
  call("recall", { topic: "Stone Hatchet" }, "What do I still need for the hatchet, and where was that rock?"),
  call("use", { target: "Big Hard Rock" }, "Stone on the Big Hard Rock first."),
  call("drop", {}, "I will leave the Sharp Stone here and go to her."),
  call("pick_up_baby", { person: "LENA III" }),
  call("drop", {}, "She is fed. I will set her down and go back for the Sharp Stone."),
  call("look", {}, "Before I walk off, who is near her?"),
  call("drop", {}, "I need to set my daughter down to free my hands."),
  call("use", { target: "Sharp Stone" }, "Back to the Sharp Stone."),
  call("use", { target: "Maple Tree" }, "Now the branch."),
  call("say", { text: "LENA II COME HERE" }, "I want my daughter close."),
  call("wait", { turns: 2 }, "I will give her a moment to answer."),
  call("remember", { text: "The Big Hard Rock is south-east of the pond." }),
  call("set_goal", { text: "Make a Stone Hatchet: shaft, rope, then tie them." }),
  call("go", { target: "Milkweed" }, "Milkweed for the rope."),
  call("use", { target: "Milkweed" }),
  call("recall", {}, "What do I know?"),
  call("go", { target: "pond" }),
  call("look"),
];
const R = traceRig({
  gd,
  players: [{ id: 1, x: 0, y: 0, age: 23, held: 0, female: true }, { id: 2, x: 8, y: 0, age: 4, held: 0, female: true, motherId: 1 }, { id: 3, x: 0, y: 0, age: 1, held: 0, female: true, motherId: 1 }, { id: 4, x: -9, y: 0, age: 23, held: 0, female: true }],
  tiles: [[0, 1, "Stone"], [5, -5, "Big Hard Rock"], [4, 3, "Wild Onion"], [6, 6, "Wild Onion"], [0, -2, "Maple Tree"], [-2, 2, "Tule Reeds"], [-2, 3, "Canada Goose Pond"], [13, -5, "Milkweed"]],
  food: 13, hooks: { flowerOf: (id: number) => FLOWERS[id] ?? null }, decisions: [...script],
});
const w = R.game.world;
for (const [id, name] of [[1, "LENA KRETZSCHMER"], [2, "LENA II KRETZSCHMER"], [3, "LENA III KRETZSCHMER"]] as const) {
  w.players.get(id)!.name = name;
  w.names.set(id, name);
}
R.A.acq.sync(w);
(w as unknown as { heat: number }).heat = 0.1;
R.A.mem.blocks = [
  { from: 14, to: 18, text: "You founded the Kretzschmer family near the Canada Goose Pond, named yourself LENA, learned to make a Sharp Stone, and lived on Wild Onion and Gooseberry.", years: 4 },
  { from: 18, to: 23, text: "You had a daughter, LENA II, and a baby, LENA III. You set out to make a Stone Hatchet and got as far as the Sharp Stone twice.", years: 5 },
];
R.A.cfg.memoryYears = true;
R.A.cfg.memoryYearBlocks = true;
await R.until(() => R.calls.length > script.length, 60_000);
const last = R.calls.at(-1)!;
const n = Number(arg("messages") ?? last.messages.length);
const who = { system: "system", user: "world", assistant: "agent" } as const;
last.messages.slice(0, n).forEach((m, i) => console.log(`--- message ${i + 1} (${who[m.role]})\n${m.content}\n`));
// sizes: each turn is the agent's call and the world's message about it
const turns = script.map((_, i) => ({ call: JSON.parse(/\{[\s\S]*\}/.exec(script[i])![0]).name as string, agentChars: last.messages[2 + 2 * i].content.length, worldChars: last.messages[3 + 2 * i].content.length }));
console.log("--- sizes (characters)");
console.log(`system prompt ${last.messages[0].content.length}, tools ${JSON.stringify((last.opts.extra as { tools: unknown }).tools).length}, opening ${last.messages[1].content.length}`);
for (const t of turns) console.log(`${t.call.padEnd(13)} agent ${String(t.agentChars).padStart(4)}  world ${String(t.worldChars).padStart(5)}`);
const json = arg("json");
if (json) writeFileSync(json, JSON.stringify({ messages: last.messages, extra: last.opts.extra, turns }, null, 1));
process.exit(0);
