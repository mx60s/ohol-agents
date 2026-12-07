// Builds the replay experiment's request packs from the pilot's call log (read-only), on the laptop, once. The pod then
// runs them with tools/replay/pod/run_all.sh and no laptop in the loop (docs/replay.md).
//
//   npx tsx src/tools/replay/prep.ts --log-dir ~/ohol-pilot/data/logs/<run dir> --out <pack dir> [--seed 1]
//        [--adult 500] [--child 300] [--loop-cap 0 (= all)] [--held 200] [--notes 300] [--think-sample 200] [--probe 100]
//
// Packs (gzipped JSON lines; every request carries its own system prompt, user message and request parameters, as the
// pilot sent them unless a variant changes them):
//   a/<variant>.jsonl.gz    round-time replay: 36 streams over 60 consecutive rounds (the busiest stretch, padded with
//                           other lives' stretches), each line {k, stream, system, user, params}; a/background.jsonl.gz
//                           the year-line and thinking calls of those streams at their real rounds
//   b/turns.jsonl.gz        the sampled turns and what the report needs (previous action, failed or not, loop length...)
//   b/requests.jsonl.gz     {id, variant, samples, system, user, params, chain?}; a chain (the repeat and scheduled
//                           nudges on loop turns) is: this decision, then if it thinks the thinking call, then the next
//                           ordinary turn with the goal the thinking set ({{GOAL}} filled in on the pod)
//   c/items.jsonl.gz        recency probe questions, current layout and v2, by the age of the event asked about
//   meta.json               counts, the window, the variants, what each variant is

import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createGzip, gzipSync } from "node:zlib";
import path from "node:path";
import { rotatedFiles } from "../../events.ts";
import { parseReply } from "../../agent/reply.ts";
import { stepFailed } from "../../agent/steps.ts";
import { nearDuplicate } from "../../agent/kept.ts";
import { thinkSuffix } from "../../agent/prompt.ts";
import { REPEAT_TEXT } from "../../agent/thinknudge.ts";
import { BABY_CRY_HELD_RESULT, describeAction } from "../../agent/agent.ts";
import {
  ageOf, dropSection, HINT_LINES, joinUser, keepActions, recordedToV2, selfOf, splitUser, StampMemory, withGoal, withHint, withLifeStage,
  withResultHints, withSystem, withTrims, withoutNursedCries, stableUp, withOneAction, type Turn,
} from "./variants.ts";

const home = (p: string) => p.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};

interface Dec {
  t: number; agentId: string; playerId: number; lifeIndex: number; round: number; system: string; user: string; reply: string; params: Record<string, unknown>;
  life: string; idx: number; action: string; result?: string; age: number | null; female: boolean | null;
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function* lines(file: string): AsyncGenerator<Record<string, any>> {
  if (!existsSync(file)) return;
  for await (const l of createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity })) {
    if (!l) continue;
    try {
      yield JSON.parse(l);
    } catch {
      // torn line
    }
  }
}

/** a decision's first action as a key: type plus target ("use 3,4", "pick_up_baby 40", "wait") */
export function actionKey(reply: string): string {
  const p = parseReply(reply);
  if (!p.ok) return "none";
  const v = p.value as Record<string, any>;
  const a = Array.isArray(v.actions) ? v.actions[0] : v.action;
  if (!a || typeof a !== "object") return "none";
  const type = String(a.type ?? Object.keys(a)[0] ?? "none").toLowerCase();
  if (type === "wait") return "wait";
  if (a.person != null) return `${type} ${a.person}`;
  if (a.x != null && a.y != null) return `${type} ${a.x},${a.y}`;
  return type;
}

/** gzipped JSON lines written as they come (the behaviour pack is too big to hold as one string) */
class Out {
  private gz = createGzip();
  private done: Promise<void>;
  n = 0;
  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    const ws = createWriteStream(file);
    this.gz.pipe(ws);
    this.done = new Promise((r) => ws.on("finish", () => r()));
  }
  private tail: Promise<void> = Promise.resolve();
  /** writes in order; waits for the stream to drain when it asks (one waiter at a time) */
  row(r: unknown): Promise<void> {
    this.n++;
    const line = JSON.stringify(r) + "\n";
    this.tail = this.tail.then(() => (this.gz.write(line) ? undefined : new Promise<void>((res) => this.gz.once("drain", () => res()))));
    return this.tail;
  }
  async close() {
    this.gz.end();
    await this.done;
  }
}

const write = (file: string, rows: unknown[]) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, gzipSync(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"));
};

const THINK_OPTS = { turns: 6, cooldownTurns: 25, rememberMax: 2, danger: true };
const THINK_PARAMS = { max_tokens: 1900, temperature: 0.8, chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: 1400 };
const THINKING_ON = { max_tokens: 4000, temperature: 0.8, response_format: { type: "json_object" }, chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: 600 };

async function main() {
  const runDir = home(arg("log-dir") ?? "");
  const out = home(arg("out") ?? "");
  if (!runDir || !out) throw new Error("usage: prep.ts --log-dir <run dir> --out <pack dir>");
  const R = rng(Number(arg("seed", "1")));
  const prompts = new Map<string, string>();
  const sys = (sha: string) => {
    if (!prompts.has(sha)) prompts.set(sha, readFileSync(path.join(runDir, "prompts", `${sha}.txt`), "utf8"));
    return prompts.get(sha)!;
  };
  const decs: Dec[] = [];
  const background: { t: number; life: string; kind: string; system: string; user: string; params: Record<string, unknown> }[] = [];
  const thinks: { t: number; life: string; goal: string | null; outcome: string; user: string; system: string }[] = [];
  for (const f of [...rotatedFiles(runDir, "llm.jsonl").map((x) => path.join(runDir, x)), path.join(runDir, "llm.jsonl")]) {
    for await (const r of lines(f)) {
      const m = r.messages;
      if (!Array.isArray(m) || m.length < 2 || !m[0]?.sha || typeof m[1]?.content !== "string") continue;
      const life = `${r.agentId}|${r.lifeIndex}|${r.playerId}`;
      const params = { ...(r.request ?? {}) } as Record<string, unknown>;
      delete params.model;
      delete params.usage;
      if (r.kind === "yearline") background.push({ t: r.t, life, kind: "yearline", system: sys(m[0].sha), user: m[1].content, params });
      else if (r.kind === "think") {
        background.push({ t: r.t - (r.callMs ?? 0), life, kind: "think", system: sys(m[0].sha), user: m[1].content, params });
        thinks.push({ t: r.t, life, goal: r.set?.goal ?? null, outcome: r.outcome, user: m[1].content, system: sys(m[0].sha) });
      } else if (r.kind == null && typeof r.reply === "string" && typeof r.observation === "string") {
        const self = selfOf(r.observation);
        decs.push({ t: r.t, agentId: r.agentId, playerId: r.playerId, lifeIndex: r.lifeIndex, round: r.round, system: sys(m[0].sha), user: m[1].content, reply: r.reply, params, life, idx: 0, action: actionKey(r.reply), age: ageOf(r.observation), female: self.female });
      }
    }
  }
  decs.sort((a, b) => a.t - b.t);
  const byLife = new Map<string, Dec[]>();
  for (const d of decs) byLife.set(d.life, [...(byLife.get(d.life) ?? []), d]);
  for (const ds of byLife.values()) ds.forEach((d, i) => (d.idx = i));
  // the previous decision's result: the last action line of this view
  const lastResult = (user: string) => {
    const ls = user.split("\n").filter((l) => /^- (\d+ turns? ago|just now): (?!")/.test(l));
    const l = ls[ls.length - 1] ?? "";
    const i = l.indexOf(" -> ");
    return i >= 0 ? l.slice(i + 4) : "";
  };
  const meta: Record<string, unknown> = { runDir: path.basename(runDir), decisions: decs.length, created: new Date().toISOString() };

  // ---------- a: round-time replay
  const byRound = new Map<number, Dec[]>();
  for (const d of decs) if (d.round != null) byRound.set(d.round, [...(byRound.get(d.round) ?? []), d]);
  const rounds = [...byRound.keys()].sort((x, y) => x - y);
  let best = rounds[0], bestN = -1;
  for (const r0 of rounds) {
    let n = 0;
    for (let k = 0; k < 60; k++) n += byRound.get(r0 + k)?.length ?? 0;
    if (n > bestN) [best, bestN] = [r0, n];
  }
  const streamsOf = (r0: number) => {
    const m = new Map<string, Dec[]>();
    for (let k = 0; k < 60; k++) for (const d of byRound.get(r0 + k) ?? []) m.set(d.life, [...(m.get(d.life) ?? []), d]);
    return m;
  };
  const streams: { life: string; r0: number; decs: Dec[] }[] = [...streamsOf(best)].map(([life, ds]) => ({ life, r0: best, decs: ds }));
  // padding: other lives' stretches from other periods (each stream keeps its own gaps)
  const used = new Set(streams.map((s) => s.life));
  for (const r0 of [...rounds].sort(() => R() - 0.5)) {
    if (streams.length >= 36) break;
    if (Math.abs(r0 - best) < 60) continue;
    for (const [life, ds] of streamsOf(r0)) {
      if (streams.length >= 36 || used.has(`${life}@${r0}`) || ds.length < 30) continue;
      used.add(`${life}@${r0}`);
      streams.push({ life, r0, decs: ds });
    }
  }
  const A_VARIANTS = (arg("a-variants") ?? "today,you_could0,trims,v2,actions20,actions15,remember_examples,goal_owner,prompt_facts,all_switches").split(",");
  for (const v of A_VARIANTS) {
    const rows = new Out(path.join(out, "a", `${v}.jsonl.gz`));
    for (const [si, s] of streams.entries()) {
      const stamps = new StampMemory();
      let prev: string[] = [];
      let seqEnd = 0;
      for (const d of s.decs) {
        const k = d.round - s.r0;
        let t: Turn = { system: d.system, user: d.user };
        const { body, hint } = splitUser(d.user);
        // the chunked v2 window, emulated: number the action lines along the stream; show those from a multiple of 10
        const acts = body.split("\n").filter((l) => /^- (\d+ turns? ago|just now): (?!")/.test(l)).map((l) => l.replace(/^- (\d+ turns? ago|just now): /, ""));
        let ov = 0;
        for (let j = 0; j <= prev.length; j++) if (prev.slice(j).every((x, i) => acts[i] === x)) { ov = prev.length - j; break; }
        seqEnd += acts.length - ov;
        prev = acts;
        const boundary = Math.ceil((seqEnd - 29) / 10) * 10;
        const windowStart = Math.max(0, acts.length - (seqEnd - Math.max(boundary, seqEnd - acts.length + 1) + 1));
        const v2 = (b: string) => recordedToV2(b, stamps, windowStart);
        if (v === "you_could0") t.user = joinUser(dropSection(body, /^== YOU COULD/), hint);
        else if (v === "trims") t = withTrims(t);
        else if (v === "v2") t.user = joinUser(v2(body), hint);
        else if (v === "actions20" || v === "actions15") t.user = joinUser(keepActions(body, v === "actions20" ? 20 : 15), hint);
        else if (v === "remember_examples" || v === "goal_owner" || v === "prompt_facts") t.system = withSystem(d.system, v);
        else if (v === "one_action") t.system = withOneAction(d.system);
        else if (v === "safe" || v === "safe_stableup") {
          // the safe observation switches: trims and no YOU COULD (year lines at the act window is the runner's flag)
          const b2 = dropSection(body, /^== YOU COULD/);
          t = withTrims({ system: d.system, user: joinUser(v === "safe_stableup" ? stableUp(b2) : b2, hint) });
        } else if (v === "all_switches") {
          const tt = withTrims({ system: d.system, user: joinUser(v2(dropSection(body, /^== YOU COULD/)), hint) }, 30, 2, true);
          t = tt;
        }
        await rows.row({ k, stream: si, system: t.system, user: t.user, params: d.params });
      }
    }
    await rows.close();
  }
  const bg: unknown[] = [];
  streams.forEach((s, si) => {
    const first = s.decs[0], last = s.decs[s.decs.length - 1];
    for (const b of background) {
      if (b.life !== s.life || b.t < first.t || b.t > last.t) continue;
      // its round: that of the stream's latest decision at or before it
      const at = [...s.decs].reverse().find((d) => d.t <= b.t) ?? first;
      bg.push({ k: at.round - s.r0, stream: si, kind: b.kind, system: b.system, user: b.user, params: b.params });
    }
  });
  write(path.join(out, "a", "background.jsonl.gz"), bg);
  meta.a = { window: [best, best + 59], decisionsInWindow: bestN, streams: streams.length, realStreams: streamsOf(best).size, background: bg.length, variants: A_VARIANTS };

  if (arg("a-only") === "1") {
    writeFileSync(path.join(out, "meta.json"), JSON.stringify(meta, null, 1));
    console.log(JSON.stringify(meta, null, 1));
    return;
  }
  // ---------- b: behaviour replay
  const turns: Record<string, unknown>[] = [];
  const reqs = new Out(path.join(out, "b", "requests.jsonl.gz"));
  let samples = 0;
  const pick = <T,>(xs: T[], n: number) => [...xs].sort(() => R() - 0.5).slice(0, n);
  const runLen = (d: Dec) => {
    const ds = byLife.get(d.life)!;
    let n = 0;
    for (let i = d.idx - 1; i >= 0 && ds[i].action === ds[d.idx - 1]?.action && ds[i].action !== "think"; i--) n++;
    return n;
  };
  const prevOf = (d: Dec) => byLife.get(d.life)![d.idx - 1] ?? null;
  const ok = decs.filter((d) => d.age != null && prevOf(d));
  const groups: [string, Dec[]][] = [];
  // order = the order the pod answers them in: loop turns first (the most valuable if the run is cut short)
  const loops = ok.filter((d) => runLen(d) >= 5 && d.age! >= 3);
  const loopCap = Number(arg("loop-cap", "0"));
  groups.push(["loop", loopCap > 0 ? pick(loops, loopCap) : loops]);
  const adultSample = pick(ok.filter((d) => d.age! >= 14), Number(arg("adult", "500")));
  const childSample = pick(ok.filter((d) => d.age! >= 3 && d.age! < 14), Number(arg("child", "300")));
  meta.loopTurns = { all: loops.length, children: loops.filter((d) => d.age! < 14).length, adults: loops.filter((d) => d.age! >= 14).length, used: loopCap > 0 ? Math.min(loopCap, loops.length) : loops.length };
  // the pilot's carried-baby loop: rounds 667-724, players 5, 14, 40
  groups.push(["scene", ok.filter((d) => d.round >= 667 && d.round <= 724 && [5, 14, 40].includes(d.playerId))]);
  const heldBabies = ok.filter((d) => d.age! < 3 && /, carried by #\d+/.test(d.user.split("\n").find((l) => l.startsWith("Age ")) ?? ""));
  const nearHeld = ok.filter((d) => d.age! >= 3 && /carried by #\d+/.test(d.user.split("== PEOPLE ==")[1]?.split("\n\n")[0] ?? ""));
  groups.push(["held_baby", pick(heldBabies, Number(arg("held", "200")))]);
  groups.push(["near_held", pick(nearHeld, Number(arg("held", "200")))]);
  groups.push(["child", childSample]);
  groups.push(["adult", adultSample]);
  groups.push(["notes", pick(ok.filter((d) => { const p = parseReply(d.reply); return p.ok && !!(p.value as Record<string, unknown>).remember; }), Number(arg("notes", "300")))]);
  groups.push(["think_sample", pick(ok.filter((d) => d.age! >= 3), Number(arg("think-sample", "200")))]);
  const base = (d: Dec): Turn => ({ system: d.system, user: d.user });
  const lastThinkGoal = (d: Dec) => {
    const ts = thinks.filter((t) => t.life === d.life && t.goal && t.outcome === "kept");
    const before = ts.filter((t) => t.t < d.t);
    return (before[before.length - 1] ?? ts[0])?.goal ?? null;
  };
  const pending: Promise<void>[] = [];
  const add = (id: string, d: Dec, variant: string, t: Turn, n = 1, params: Record<string, unknown> = d.params, chain?: unknown) => {
    samples += n;
    pending.push(reqs.row({ id, variant, samples: n, system: t.system, user: t.user, params, ...(chain ? { chain } : {}) }));
  };
  const COMMON: [string, (d: Dec) => Turn][] = [
    ["you_could0", (d) => { const { body, hint } = splitUser(d.user); return { system: d.system, user: joinUser(dropSection(body, /^== YOU COULD/), hint) }; }],
    ["trims", (d) => withTrims(base(d))],
    ["v2", (d) => { const { body, hint } = splitUser(d.user); return { system: d.system, user: joinUser(recordedToV2(body), hint) }; }],
    ["actions20", (d) => { const { body, hint } = splitUser(d.user); return { system: d.system, user: joinUser(keepActions(body, 20), hint) }; }],
    ["actions15", (d) => { const { body, hint } = splitUser(d.user); return { system: d.system, user: joinUser(keepActions(body, 15), hint) }; }],
    ["result_hints", (d) => ({ system: d.system, user: withResultHints(d.user) })],
    ["prompt_facts", (d) => ({ system: withSystem(d.system, "prompt_facts"), user: d.user })],
    ["remember_examples", (d) => ({ system: withSystem(d.system, "remember_examples"), user: d.user })],
    ["goal_owner", (d) => ({ system: withSystem(d.system, "goal_owner"), user: d.user })],
    ["all_switches", (d) => { const { body, hint } = splitUser(d.user); return withTrims({ system: d.system, user: joinUser(recordedToV2(dropSection(body, /^== YOU COULD/)), hint) }, 30, 2, true); }],
    ["hints_facts", (d) => ({ system: withSystem(d.system, "prompt_facts"), user: withResultHints(d.user) })],
    ["one_action", (d) => ({ system: withOneAction(d.system), user: d.user })],
  ];
  for (const [group, ds] of groups) {
    for (const d of ds) {
      await Promise.all(pending.splice(0));
      const id = `${group}:${d.life}:${d.idx}`;
      const prev = prevOf(d)!;
      const res = lastResult(d.user);
      const p = parseReply(d.reply);
      const { body } = splitUser(d.user);
      const goal = /^Your current goal[^:]*: (.*)$/m.exec(body)?.[1] ?? null;
      const notes = (body.split("== THINGS YOU CHOSE TO REMEMBER ==\n")[1]?.split("\n\n")[0] ?? "").split("\n").map((l) => l.replace(/^\d+\. \([^)]*\) /, "")).filter(Boolean);
      turns.push({ id, group, life: d.life, round: d.round, age: d.age, female: d.female, loopLen: runLen(d), prevAction: prev.action, prevFailed: stepFailed(res), prevResult: res.slice(0, 200), loggedAction: d.action, goal, notes, loggedReply: p.ok ? p.value : null });
      add(id, d, "today", base(d), 2);
      if (group === "think_sample") { add(id, d, "thinking_on", base(d), 1, THINKING_ON); continue; }
      if (group === "notes") {
        for (const v of ["remember_examples", "goal_owner"] as const) add(id, d, v, { system: withSystem(d.system, v), user: d.user });
        add(id, d, "remember_examples+goal_owner", { system: withSystem(withSystem(d.system, "remember_examples"), "goal_owner"), user: d.user });
        continue;
      }
      if (group === "scene" || group === "near_held") {
        add(id, d, "result_hints", { system: d.system, user: withResultHints(d.user) });
        add(id, d, "prompt_facts", { system: withSystem(d.system, "prompt_facts"), user: d.user });
        add(id, d, "cries_quiet", { system: d.system, user: withoutNursedCries(d.user) });
        add(id, d, "hints+facts+quiet", { system: withSystem(d.system, "prompt_facts"), user: withoutNursedCries(withResultHints(d.user)) });
        continue;
      }
      if (group === "held_baby") {
        // its own cries while nursed shown as not said (BABY_CRY_WHEN_NURSED=0), and heard by nobody
        add(id, d, "cries_quiet", { system: d.system, user: d.user.replace(/(say "F{1,3}") -> said "F{1,3}"/g, `$1 -> ${BABY_CRY_HELD_RESULT}`) });
        continue;
      }
      for (const [v, f] of COMMON) add(id, d, v, f(d));
      if (group === "child") {
        add(id, d, "life_stage", { system: d.system, user: withLifeStage(d.user, !!d.female, false) });
        add(id, d, "life_stage_notes", { system: d.system, user: withLifeStage(d.user, !!d.female, true) });
      }
      if (group === "loop") {
        add(id, d, "thinking_on", base(d), 1, THINKING_ON);
        const g = lastThinkGoal(d);
        if (g) add(id, d, "think_goal", { system: d.system, user: withGoal(d.user, g) });
        const n = runLen(d);
        const pa = parseReply(prev.reply);
        const pv = pa.ok ? ((pa.value as Record<string, any>).actions?.[0] ?? (pa.value as Record<string, any>).action) : null;
        const desc = prev.action === "wait" ? "waiting" : pv && typeof pv === "object" ? describeAction(pv) : prev.action;
        const plain = splitUser(d.user).body;
        const chain = (line: string | null, repeat: boolean) => ({
          think: { system: d.system, user: `${plain}\n\n${repeat ? `${REPEAT_TEXT.thinkSentence(desc, n)}\n\n` : ""}${thinkSuffix(THINK_OPTS)}`, params: THINK_PARAMS },
          next: { system: d.system, user: withGoal(joinUser(plain, null), "{{GOAL}}"), params: d.params },
          line,
        });
        add(id, d, "repeat_a", { system: d.system, user: withHint(d.user, HINT_LINES.repeatA(n, desc)) }, 1, d.params, chain(HINT_LINES.repeatA(n, desc), true));
        add(id, d, "repeat_b", { system: d.system, user: withHint(d.user, HINT_LINES.repeatB(n, desc)) }, 1, d.params, chain(HINT_LINES.repeatB(n, desc), true));
        add(id, d, "scheduled", { system: d.system, user: withHint(d.user, HINT_LINES.scheduled) }, 1, d.params, chain(HINT_LINES.scheduled, false));
        add(id, d, "plain_hint", { system: d.system, user: withHint(d.user, HINT_LINES.plain) }, 1, d.params, chain(HINT_LINES.plain, false));
        // the cheap ones together: result hints, the passing sentence, the goal and remember wordings, trims, quiet cries,
        // and the repeat nudge (with its thinking call and next turn)
        const cheapSys = withSystem(withSystem(withSystem(d.system, "prompt_facts"), "goal_owner"), "remember_examples");
        const ct = withTrims({ system: cheapSys, user: withoutNursedCries(withResultHints(d.user)) });
        add(id, d, "cheap_all", { system: ct.system, user: withHint(ct.user, HINT_LINES.repeatA(n, desc)) }, 1, d.params, {
          think: { system: ct.system, user: `${splitUser(ct.user).body}\n\n${REPEAT_TEXT.thinkSentence(desc, n)}\n\n${thinkSuffix(THINK_OPTS)}`, params: THINK_PARAMS },
          next: { system: ct.system, user: withGoal(joinUser(splitUser(ct.user).body, null), "{{GOAL}}"), params: d.params },
          line: HINT_LINES.repeatA(n, desc),
        });
      }
    }
  }
  write(path.join(out, "b", "turns.jsonl.gz"), turns);
  await Promise.all(pending.splice(0));
  await reqs.close();
  meta.b = { turns: turns.length, requests: reqs.n, samples, groups: Object.fromEntries(groups.map(([g, ds]) => [g, ds.length])) };

  // ---------- c: recency probe
  const items: unknown[] = [];
  const buckets: [string, number, number][] = [["1", 1, 1], ["2", 2, 2], ["3", 3, 3], ["4-10", 4, 10], ["11-30", 11, 30]];
  const perBucket = Number(arg("probe", "100"));
  const adults = pick(decs.filter((d) => (d.age ?? 0) >= 14), 4000);
  for (const [name, lo, hi] of buckets) {
    let n = 0;
    for (const d of adults) {
      if (n >= perBucket) break;
      const { body } = splitUser(d.user);
      const cand = body.split("\n").map((l) => /^- (\d+) turns? ago[:,] (.+)$/.exec(l)).filter((m): m is RegExpExecArray => !!m && Number(m[1]) >= lo && Number(m[1]) <= hi && !m[2].startsWith('"'));
      const unique = cand.filter((m) => body.split(m[2]).length === 2);
      if (!unique.length) continue;
      const m = unique[Math.floor(R() * unique.length)];
      const q = `\n\nQuestion about the observation above (do not act): how many turns ago did this happen: "${m[2].slice(0, 300)}"? Answer with one integer only.`;
      for (const layout of ["current", "v2"] as const) {
        const view = layout === "v2" ? recordedToV2(body) : body;
        items.push({ id: `${name}:${d.life}:${d.idx}`, bucket: name, layout, truth: Number(m[1]), system: d.system, user: view + q });
      }
      n++;
    }
  }
  write(path.join(out, "c", "items.jsonl.gz"), items);
  meta.c = { items: items.length, buckets: buckets.map((b) => b[0]) };
  writeFileSync(path.join(out, "meta.json"), JSON.stringify(meta, null, 1));
  console.log(JSON.stringify(meta, null, 1));
}

if (process.argv[1]?.endsWith("prep.ts")) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export { nearDuplicate };
