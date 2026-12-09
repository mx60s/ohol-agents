// Run the retrofit over recorded pilot turns and count what it could not convert.
//   npx tsx src/tools/retrofit-sample.ts <run dir> [n=200] [--show k]
// Reads <run dir>/llm*.jsonl (decision calls: system prompt by hash in prompts/, the user message) read-only; takes n
// turns spread evenly over the run; prints the failure rate and the commonest problems (numbers and names masked).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { retrofitTurn } from "./retrofit-turn.ts";

const [dir, nArg, ...rest] = process.argv.slice(2);
const n = Number(nArg ?? 200);
const show = rest[0] === "--show" ? Number(rest[1]) : 0;
const files = readdirSync(dir).filter((f) => /^llm.*\.jsonl$/.test(f)).sort();
const rows: Record<string, any>[] = [];
for (const f of files) for (const l of readFileSync(path.join(dir, f), "utf8").split("\n")) {
  if (!l.trim()) continue;
  const r = JSON.parse(l);
  if (typeof r.observation !== "string" || !r.systemSha || !Array.isArray(r.messages)) continue;
  rows.push(r);
}
rows.sort((a, b) => a.t - b.t);
const pick = Array.from({ length: Math.min(n, rows.length) }, (_, i) => rows[Math.floor((i * rows.length) / Math.min(n, rows.length))]);
const { effective } = await import("./study-config.ts");
const study = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../deploy/study");
const cfg = (effective([path.join(study, "shared.env"), path.join(study, "pilot.env")]) as { config: Record<string, unknown> }).config;
const causes = new Map<string, number>();
const byCategory = new Map<string, number>();
const marks: [string, RegExp][] = [["#digits", /#\d/], ["number after #", /number after #/], ["your the", /\byour the\b/], ["language tag", /their language differs from yours/]];
const inClean = new Map(marks.map(([k]) => [k, 0]));
let bad = 0, clean = 0, noted = 0;
let shown = 0;
for (const r of pick) {
  const system = readFileSync(path.join(dir, "prompts", `${r.systemSha}.txt`), "utf8");
  const user = r.messages.find((m: { role: string }) => m.role === "user")?.content ?? r.observation;
  const out = await retrofitTurn({ id: `${r.agentId}:${r.t}`, system, observation: user, reply: r.reply }, cfg);
  const p = out.problems as string[];
  if ((out.notes as string[]).length) noted++;
  if (p.length) bad++;
  else {
    clean++;
    const all = [out.observation, out.system, typeof out.reply === "string" ? out.reply : JSON.stringify(out.reply)].join("\n");
    for (const [k, re] of marks) if (re.test(all)) inClean.set(k, inClean.get(k)! + 1);
  }
  for (const c of out.problemCategories as string[]) byCategory.set(c, (byCategory.get(c) ?? 0) + 1);
  for (const x of new Set(p.map((s) => s.replace(/#\d+/g, "#N").replace(/-?\d+/g, "9").replace(/"[^"]*"/g, '"…"')))) causes.set(x, (causes.get(x) ?? 0) + 1);
  if (p.length && shown < show) {
    shown++;
    console.log(`--- ${out.id}\n${p.join("\n")}`);
  }
}
const pct = (k: number) => `${((100 * k) / pick.length).toFixed(1)}%`;
console.log(`${pick.length} turns, ${bad} with problems (${pct(bad)}), ${clean} clean, ${noted} with notes`);
console.log("turns by problem category:");
for (const [k, v] of [...byCategory].sort((a, b) => b[1] - a[1])) console.log(`${String(v).padStart(6)}  ${k} (${pct(v)})`);
console.log("clean turns still containing:");
for (const [k, v] of inClean) console.log(`${String(v).padStart(6)}  ${k}`);
console.log("commonest problems:");
for (const [k, v] of [...causes].sort((a, b) => b[1] - a[1]).slice(0, 20)) console.log(`${String(v).padStart(6)}  ${k}`);
