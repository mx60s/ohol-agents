import { test } from "node:test";
import assert from "node:assert/strict";
import { LifeChecks, isRefusal, reversals, similarity, topNgram } from "./checks.ts";
import { monitorSettings } from "./settings.ts";
import { parseLlmLine, prevResultOf, selfOf, thingsInView } from "./logreader.ts";
import type { TurnRecord } from "./types.ts";

const S = monitorSettings({});

function turn(p: Partial<TurnRecord> = {}): TurnRecord {
  return {
    t: 0, runId: "r", agentId: "a01", playerId: 2, lifeIndex: 1, name: "LUNA MEADOWRUE", family: "MEADOWRUE", age: 30,
    parsed: true, thought: "", say: "", actions: ["go"], reasoning: "", prevResult: "arrived", thingsInView: true, ...p,
  };
}

test("topNgram counts a looping phrase; ordinary text stays low", () => {
  const loop = "I love you all. ".repeat(25);
  assert.ok(topNgram(loop, 5).count >= 20);
  const plain = "I'm cold, so I'll stand by the fire, then pick gooseberries and bring one to my daughter.";
  assert.ok(topNgram(plain, 5).count <= 1);
});

test("phrase repetition trips at the threshold, once, then re-arms", () => {
  const c = new LifeChecks(S);
  const trips = c.check(turn({ say: "I LOVE YOU ALL. ".repeat(21) }));
  assert.equal(trips.length, 1);
  assert.equal(trips[0].flag, "repetition");
  assert.equal(trips[0].rule, "phrase");
  // the next turn loops too, but the rule is quiet for rearmTurns
  assert.equal(c.check(turn({ say: "I LOVE YOU ALL. ".repeat(21) })).filter((t) => t.rule === "phrase").length, 0);
  const below = new LifeChecks(S).check(turn({ say: "I LOVE YOU ALL. ".repeat(15) }));
  assert.equal(below.length, 0);
});

test("near-identical thoughts five turns running trip; varied thoughts don't", () => {
  const c = new LifeChecks(S);
  const v = [
    "I'm warm and fed by the fire with my daughters; I'll stay close and say something kind.",
    "I'm warm and fed by the fire with my daughters; I'll stay close and say something kind.",
    "I'm warm and fed by the fire with my daughters; I'll stay near them and say something kind.",
    "I'm warm and fed by the fire with my daughters; I'll stay near them and say something kind.",
    "I'm warm and fed by the fire with my daughters; I'll stay close and say something kind.",
  ];
  const trips = v.flatMap((th) => c.check(turn({ thought: th })));
  assert.deepEqual(trips.map((t) => t.rule), ["thought"]);

  const d = new LifeChecks(S);
  const varied = [
    "Food is full, so I'll gather Flint nearby while watching for wolves.",
    "I have Flint; I'll knap it on the big rock to get a sharp stone.",
    "Sharp stone made. I'll cut a Yew Branch for a shaft.",
    "A wolf is close, so I'll walk back toward the fire.",
    "I'm hungry; the gooseberry bush is 4 tiles west, so I'll eat.",
  ];
  assert.equal(varied.flatMap((th) => d.check(turn({ thought: th }))).length, 0);
  assert.ok(similarity(v[0], v[2]) >= 0.8);
  // a held baby repeating "I wait" is not a loop
  const baby = new LifeChecks(S);
  assert.equal(v.flatMap((th) => baby.check(turn({ thought: th, age: 1 }))).length, 0);
  assert.ok(similarity(varied[0], varied[1]) < 0.5);
});

test("the same spoken line ten turns running trips; short calls (F, MAMA) are ignored", () => {
  const c = new LifeChecks(S);
  const trips = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].flatMap((i) => c.check(turn({ thought: `thought ${i} differs ${"x".repeat(i)}`, say: "I LOVE YOU ALL." })));
  assert.deepEqual(trips.map((t) => t.rule), ["speech"]);
  const b = new LifeChecks(S);
  assert.equal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].flatMap((i) => b.check(turn({ thought: `t${i}`, say: "MAMA" }))).length, 0);
  const n = new LifeChecks(S);
  assert.equal([1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((i) => n.check(turn({ thought: `t${i}`, say: "ROSE, COME WITH ME" }))).length, 0, "9 turns is below the threshold");
});

test("reversals count only turn-back sentences that state a decision", () => {
  const r = "Wait, I'll drop the stone first. Actually, let's pick up the leaf. Hmm. Wait. No, I should take the tinder. Wait, that is odd.";
  assert.equal(reversals(r).count, 3);
  const thrash = Array.from({ length: 11 }, (_, i) => (i % 2 ? "Actually, I'll pick up the leaf." : "Wait, I'll pick up the tinder instead.")).join(" ");
  const c = new LifeChecks(S);
  const trips = c.check(turn({ reasoning: thrash }));
  assert.equal(trips.length, 1);
  assert.equal(trips[0].flag, "thrashing");
});

test("helplessness: 10 inactive turns with options trip; a baby or an empty view does not", () => {
  const run = (p: Partial<TurnRecord>, n = 11) => {
    const c = new LifeChecks(S);
    const trips = [];
    for (let i = 0; i < n; i++) trips.push(...c.check(turn({ thought: `waiting ${i} ${"z".repeat(i * 3)}`, actions: ["wait"], prevResult: "waited 1 turn", ...p })));
    return trips.filter((t) => t.flag === "helplessness");
  };
  assert.equal(run({}).length, 1);
  assert.equal(run({}, 10).length, 0, "the 10th turn's own action is only finalized on the 11th");
  assert.equal(run({ age: 1.5 }).length, 0);
  assert.equal(run({ thingsInView: false }).length, 0);
  // refused actions count; one success resets the streak
  const c = new LifeChecks(S);
  let n = 0;
  for (let i = 0; i < 12; i++) {
    const ok = i === 6;
    n += c.check(turn({ thought: `try ${i} ${"q".repeat(i * 2)}`, actions: ["use"], prevResult: ok ? "use: Stone -> Sharp Stone" : "use at (3,4): nothing happened" })).filter((t) => t.flag === "helplessness").length;
  }
  assert.equal(n, 0);
  assert.ok(isRefusal("you're full (food 20/20) so you can't eat"));
  assert.ok(!isRefusal("arrived"));
});

test("the monitor recognizes nearby people and objects under both sets of headings", () => {
  for (const head of ["PEOPLE", "PEOPLE NEAR YOU"]) {
    assert.equal(thingsInView(`== ${head} ==\n- #3 LUNA (woman, 16) at (2, 0)\n`), true);
    assert.equal(thingsInView(`== ${head} ==\nNobody in sight.\n\n== HEARD RECENTLY ==\n- 1 turn ago, #3 LUNA: "HI"`), false);
  }
  assert.equal(thingsInView("== THINGS NEAR YOU ==\n- Wild Onion: (1, 2)"), true);
  assert.equal(thingsInView("== SEEN RECENTLY ==\n- just now: #3 LUNA left your view"), false);
});

test("parseLlmLine: a decision line and a year line", () => {
  const obs =
    "== YOU ==\n#10 WILLOW THORNBERRY (woman, 24), generation 2.\nAge 24.9 of at most 60. At (-10, 6).\n\n== PEOPLE ==\nNobody in sight.\n\n== THINGS (within 12, nearest first) ==\n- Flint x3: (-9, 9)\n\n" +
    "== YOUR LAST ACTIONS ==\n(You see ...)\n- 1 turn ago: go (1, 2) -> arrived\n- just now: use (-9, 9) -> use at (-9,9): nothing happened (bare hands)\n";
  const line = { t: 5, agentId: "a09", playerId: 10, lifeIndex: 1, observation: obs, reply: '{"thought":"Gather flint.","say":"HI","action":{"type":"use","x":-9,"y":9}}', reasoning: "r" };
  const it = parseLlmLine(line, "run1");
  assert.equal(it?.kind, "turn");
  if (it?.kind !== "turn") return;
  assert.equal(it.turn.name, "WILLOW THORNBERRY");
  assert.equal(it.turn.family, "THORNBERRY");
  assert.equal(it.turn.age, 24.9);
  assert.deepEqual(it.turn.actions, ["use"]);
  assert.equal(it.turn.prevResult, "use at (-9,9): nothing happened (bare hands)");
  assert.equal(it.turn.thingsInView, true);
  assert.equal(it.turn.say, "HI");
  const y = parseLlmLine({ t: 6, kind: "yearline", agentId: "a09", playerId: 10, input: "Transcript ..." }, "run1");
  assert.equal(y?.kind, "year");
  assert.equal(parseLlmLine({ t: 6, agentId: "a09", error: "timeout" }, "run1"), null);
  assert.equal(prevResultOf("no section"), null);
  assert.deepEqual(selfOf("== YOU ==\n#4 a baby girl (girl, 0)"), { name: null, family: null, age: 0 });
  assert.equal(thingsInView("== PEOPLE ==\nNobody in sight.\n"), false);
});
