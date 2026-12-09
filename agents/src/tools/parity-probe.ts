// Human-parity probe against a real, locally built server: writing, reading,
// maps, graves, worn and other containers, emotes and slash commands, through
// the harness's own World and Body (no LLM). Test items are placed with the
// server's VOG mode, so the server must allow it for this login:
//
//   PORT_OVERRIDE=8105 OHOL_SETTING_allowVOGMode=1 OHOL_SETTING_vogAllowAccounts='*' \
//     server/run.sh <build dir> <fresh run dir>
//   cd agents && npx tsx src/tools/parity-probe.ts 127.0.0.1 8105
//
// Prints one PASS/FAIL line per check; exits 1 if any check fails. Never run
// it against a live world: VOG mode places objects on the map.
import { Connection } from "../protocol/connection.ts";
import { parseMessage } from "../protocol/messages.ts";
import { GameData } from "../game/gameData.ts";
import { World } from "../game/world.ts";
import { Body } from "../game/body.ts";
import { buildObservation, oldGraveLabel } from "../agent/observe.ts";
import { askGraves } from "../agent/agent.ts";

const [host = "127.0.0.1", port = "8105"] = process.argv.slice(2);
const gd = new GameData();
const id = (n: string) => {
  const v = gd.idByName(n);
  if (!v) throw new Error(`no object ${n}`);
  return v;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const results: { ok: boolean; name: string; detail: string }[] = [];
function check(name: string, ok: boolean, detail = "") {
  results.push({ ok, name, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

const conn = new Connection({ host, port: Number(port), email: `parity${Date.now()}@test.local` });
const world = new World(gd);
const raw: string[] = [];
conn.on("message", (m) => {
  if (m.type !== "FM" && m.type !== "MC") raw.push(`${m.type} ${m.lines.join(" | ").slice(0, 200)}`);
  world.handle(parseMessage(m));
  askGraves(world, m.type, (c) => conn.send(c));
});
console.log("login:", await conn.connect());
await sleep(2500);
const body = new Body(conn, world, gd);
const me = world.self!;
const [sx, sy] = [me.x, me.y];
console.log(`self #${me.id} at (${sx}, ${sy}), age ${me.age}`);

// place the test items around us (VOG mode), then leave VOG mode
const place: [number, number, string][] = [
  [sx + 1, sy, "Charcoal Pencil"],
  [sx + 2, sy, "Blank Paper"],
  [sx + 3, sy, "Blank Map"],
  [sx, sy + 1, "Backpack"],
  [sx, sy + 2, "Stone"],
  [sx - 1, sy, "Basket"],
  [sx - 2, sy, "Gooseberry"],
  [sx - 3, sy, "Grave"],
  [sx + 1, sy - 2, "Rabbit Fur Hat"],
  [sx + 2, sy - 2, "Table"],
  [sx + 3, sy - 2, "Wet Clay Bowl"],
  [sx + 4, sy - 2, "Stone"],
  [sx - 1, sy - 2, "Stone"],
];
const APPROVED_GATE = 2974;
conn.send("VOGS 0 0");
await sleep(500);
for (const [x, y, n] of place) conn.send(`VOGI ${x} ${y} ${id(n)}`);
conn.send(`VOGI ${sx - 2} ${sy - 2} ${APPROVED_GATE}`);
await sleep(800);
conn.send("VOGX 0 0");
await sleep(1500);
for (const [x, y, n] of place) if (world.objAt(x, y).id !== id(n)) console.log(`warning: ${n} not seen at (${x}, ${y}): ${gd.name(world.objAt(x, y).id)}`);

/** an empty tile next to us (use-on-ground target) */
function emptyNext(): [number, number] {
  const p = body.pos!;
  for (const [dx, dy] of [[0, -1], [1, -1], [-1, -1], [0, 1], [1, 1], [-1, 1]]) if (world.objAt(p[0] + dx, p[1] + dy).id === 0) return [p[0] + dx, p[1] + dy];
  return [p[0], p[1] - 2];
}
const heardSince = (n: number) => world.heard.slice(n);

// --- writing and reading a note
console.log(await body.use(sx + 1, sy));
console.log(await body.use(sx + 2, sy));
check("writing: pencil on paper gives Blank Paper with Charcoal", world.self!.held.id === id("Blank Paper with Charcoal"), body.heldName());
const said = body.say("BERRIES BY THE POND");
check("writing: say reports what was written", /it was written on the Blank Paper with Charcoal$/.test(said), said);
await sleep(3500);
check("writing: the paper in hand became Written Paper (has writing)", gd.name(world.self!.held.id) === "Written Paper" && !!gd.get(world.self!.held.id)?.written, body.heldName());
const [gx, gy] = emptyNext();
console.log(await body.use(gx, gy));
console.log(await body.drop());
const n0 = world.heard.length;
console.log(await body.use(gx, gy));
await sleep(1500);
const read = heardSince(n0).find((h) => h.read && h.speakerId === world.selfId);
check("reading: picking up the note reads it aloud, as reading", !!read && read.text === "BERRIES BY THE POND", JSON.stringify(read ?? heardSince(n0)));
check("reading: the reading names the thing read", !!read?.readFrom, read?.readFrom ?? "none");
const obs1 = buildObservation(world, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null });
const heard = obs1.split(/^== HEARD(?: RECENTLY)? ==\n/m)[1]?.split("\n\n")[0] ?? "";
check("reading: HEARD shows 'you read aloud', never our own speech", /you read aloud from the .*: "BERRIES BY THE POND"/.test(heard) && !/you: ":/.test(heard), heard);
console.log(await body.drop());

// --- a map: written where we stand, read with its mark
console.log(await body.use(gx, gy)); // the pencil we dropped? pick up whatever is there
if (world.self!.held.id !== id("Charcoal Pencil")) {
  console.log(await body.drop());
  for (const [k, c] of world.cells) if (c.obj.id === id("Charcoal Pencil")) {
    const [x, y] = k.split(",").map(Number);
    if (Math.max(Math.abs(x - sx), Math.abs(y - sy)) <= 4) {
      console.log(await body.use(x, y));
      break;
    }
  }
}
console.log(await body.use(sx + 3, sy));
check("map: pencil on a blank map gives Blank Map with Charcoal", world.self!.held.id === id("Blank Map with Charcoal"), body.heldName());
const at = body.pos!;
const saidMap = body.say("CAMP");
check("map: say reports the marked spot", saidMap.includes(`with this spot (${at[0]}, ${at[1]}) marked`), saidMap);
await sleep(3500);
const [mx, my] = emptyNext();
console.log(await body.use(mx, my));
console.log(await body.drop());
const n1 = world.heard.length;
console.log(await body.use(mx, my));
await sleep(1500);
const readMap = heardSince(n1).find((h) => h.read && h.speakerId === world.selfId);
check("map: reading it keeps the marked place", !!readMap?.map && readMap.map.x === at[0] && readMap.map.y === at[1], JSON.stringify(readMap ?? heardSince(n1)));
const obs2 = buildObservation(world, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null });
check("map: HEARD shows where it marks", /\(a map: it marks \(/.test(obs2), (obs2.match(/.*a map: it marks.*/) ?? [""])[0]);
console.log(await body.drop());

// --- worn container: wear a backpack, put a stone in, take it out
console.log(await body.use(sx, sy + 1));
console.log(await body.self());
check("backpack: worn in slot 5", world.self!.clothing[5]?.id === id("Backpack"), JSON.stringify(world.self!.clothing[5]));
console.log(await body.use(sx, sy + 2));
const put = await body.putInWorn(5);
check("backpack: a stone goes in (SELF x y 5)", world.self!.clothing[5]?.contained.some((c) => c.id === id("Stone")) && world.self!.held.id === 0, put);
const out = await body.takeOutWorn(5, "Stone");
check("backpack: and comes out by name (SREMV x y 5 i)", world.self!.held.id === id("Stone"), out);

// --- container on the ground: take a chosen item out
console.log(await body.drop(sx - 1, sy));
console.log(await body.use(sx - 2, sy));
console.log(await body.drop(sx - 1, sy));
const basket = world.objAt(sx - 1, sy);
check("basket: holds Stone then Gooseberry", basket.contained.map((c) => gd.name(c.id)).join(",") === "Stone,Gooseberry", gd.describeStack(basket));
const tk = await body.takeOut(sx - 1, sy, "Stone");
check("basket: take_out by name takes the Stone (REMV x y 0), not the top", world.self!.held.id === id("Stone"), tk);
console.log(await body.drop());

// --- the server's fall-through when a thing doesn't fit a worn container (reviewer: server.cpp 28776-28830)
console.log(await body.drop());
console.log(await body.use(sx + 1, sy - 2));
const hat = world.self!.held.id;
const refused = await body.putInWorn(5);
check("backpack: a Rabbit Fur Hat (size 2) is refused before sending", /not done: .*doesn't fit/.test(refused) && world.self!.held.id === hat, refused);
conn.send(`SELF ${body.pos![0]} ${body.pos![1]} 5`);
await sleep(1500);
check("backpack: sent anyway, the server puts the hat on instead (why the check matters)", world.self!.clothing[0]?.id === hat, `hat slot: ${gd.name(world.self!.clothing[0]?.id ?? 0)}, holding ${body.heldName()}`);

// --- use on a thing inside a Table (+useOnContained)
if (world.self!.held.id) console.log(await body.drop());
console.log(await body.use(sx + 3, sy - 2));
console.log(await body.drop(sx + 2, sy - 2));
console.log(await body.use(sx + 4, sy - 2));
const onTable = await body.use(sx + 2, sy - 2, "Wet Clay Bowl");
check("table: USE x y id i changes the thing inside (Stone on Wet Clay Bowl)", world.objAt(sx + 2, sy - 2).contained.some((c) => gd.name(c.id) === "Wet Clay Plate"), onTable);
console.log(await body.drop());

// --- ownership: a gate we make is ours (OWNER x y -> OW), as the client's hover says
if (world.self!.held.id) console.log(await body.drop());
console.log(await body.use(sx - 1, sy - 2));
console.log(await body.use(sx - 2, sy - 2));
await sleep(1500);
const gateTile = world.objAt(sx - 2, sy - 2);
check("ownership: Stone on an Approved Property Gate makes a Shaky Property Gate", gd.isOwnable(gateTile.id), gd.name(gateTile.id));
const obsGate = buildObservation(world, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null });
check("ownership: the server's OW answer shows it as ours", /Shaky Property Gate \(owned by you\)/.test(obsGate), (obsGate.match(/.*Property Gate.*/) ?? [""])[0]);
check("war report: WR arrives at login and is parsed (no families at war)", raw.some((l) => l.startsWith("WR")) && world.wars.size === 0, raw.filter((l) => l.startsWith("WR")).join(" | "));
if (world.self!.held.id) console.log(await body.drop());

// --- grave: asked about, answered (the harness asked while we were in VOG mode, which the server ignores: ask again)
conn.send(`GRAVE ${sx - 3} ${sy}`);
await sleep(1500);
const g = world.oldGraves.get(`${sx - 3},${sy}`);
check("grave: the server answered GRAVE with GO", !!g, JSON.stringify(g ?? raw.filter((l) => l.startsWith("GO"))));
const obs3 = buildObservation(world, gd, { recipeHints: false, history: [], pastLifeNotes: [], goal: null });
check("grave: labelled in THINGS", /- Grave of (forgotten person|nameless person|[A-Z])/.test(obs3), (obs3.match(/- Grave.*/) ?? [""])[0]);

// --- emotes and commands
const em = await body.emote("wave");
check("emote: the server shows it (PE)", /you made the "wave" emote/.test(em), em);
const mo = await body.command("MOTHER");
check("command: /MOTHER answers (an Eve has none)", /NO MOTHER|Your mother/.test(mo), mo);
const le = await body.command("LEADER");
check("command: /LEADER answers", /NO LEADER|Your leader|I AM THE/.test(le), le);
const pr = await body.command("PROPERTY");
check("command: /PROPERTY answers", /NO PROPERTY|Your property/.test(pr), pr);

// --- a second player (born to us, as the only woman alive): others' reading, emotes, and a named grave
if (process.env.PARITY_SECOND !== "0") {
  const conn2 = new Connection({ host, port: Number(port), email: `parity2-${Date.now()}@test.local` });
  const world2 = new World(gd);
  conn2.on("message", (m) => world2.handle(parseMessage(m)));
  await conn2.connect();
  await sleep(2500);
  const b = world2.self;
  check("second player: born to us, in view", !!b && b.ancestors[0] === world.selfId, b ? `#${b.id} at (${b.x}, ${b.y}) mother ${b.ancestors[0]}` : "none");
  if (b) {
    // name ourselves and the baby, so the grave has a name
    body.say("I AM TESTA PARITY");
    await sleep(1200);
    body.say("YOU ARE BABA");
    await sleep(1500);
    // read the note again where B hears it
    for (const [k, c] of world.cells) if (c.obj.id === id("Paper with Charcoal Writing")) {
      const [x, y] = k.split(",").map(Number);
      if (world.self!.held.id) console.log(await body.drop());
      console.log(await body.use(x, y));
      break;
    }
    await sleep(1500);
    const hers = world2.heard.find((h) => h.read && h.speakerId === world.selfId);
    check("others' reading: the other player hears it as reading, without the map's data", !!hers && hers.text === "BERRIES BY THE POND" && !hers.map, JSON.stringify(hers ?? world2.heard.slice(-3)));
    await body.emote("happy");
    await sleep(800);
    const seenE = world2.seen.find((e) => e.kind === "emote");
    check("others' emote: seen by the other player", !!seenE && /"happy"/.test(seenE.text), JSON.stringify(seenE ?? null));
    // the unheld newborn starves; its grave carries its name
    console.log("waiting for the unheld baby to starve (up to 4 min)...");
    const wall0 = Date.now();
    while (!world2.dead && Date.now() - wall0 < 240_000) await sleep(2000);
    await sleep(3000);
    let graveAt: [number, number] | null = null;
    for (const [k, c] of world.cells) if (gd.isGrave(c.obj.id) && c.obj.id !== id("Grave")) {
      const [x, y] = k.split(",").map(Number);
      if (Math.max(Math.abs(x - b.x), Math.abs(y - b.y)) <= 3) graveAt = [x, y];
    }
    check("named grave: the baby died and left a grave or bones", world2.dead && !!graveAt, `${world2.deathReason} at ${JSON.stringify(graveAt)}`);
    if (graveAt) {
      conn.send(`GRAVE ${graveAt[0]} ${graveAt[1]}`);
      await sleep(1500);
      const go = world.oldGraves.get(`${graveAt[0]},${graveAt[1]}`);
      check("named grave: GO gives the name and lineage", !!go && go.id === b.id && /BABA/.test(go.name ?? "") && go.ancestors[0] === world.selfId, JSON.stringify(go ?? null));
      const label = go ? oldGraveLabel(world, go) : "";
      check("named grave: labelled with name and relation", /^BABA .* - your child$/.test(label), label);
    }
  }
  conn2.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) console.log("server messages seen:\n" + raw.slice(-40).join("\n"));
conn.close();
process.exit(failed.length ? 1 : 0);
