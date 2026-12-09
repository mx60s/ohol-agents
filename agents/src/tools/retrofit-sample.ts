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
let bad = 0;
let shown = 0;
for (const r of pick) {
  const system = readFileSync(path.join(dir, "prompts", `${r.systemSha}.txt`), "utf8");
  const user = r.messages.find((m: { role: string }) => m.role === "user")?.content ?? r.observation;
  const out = await retrofitTurn({ id: `${r.agentId}:${r.t}`, system, observation: user, reply: r.reply }, cfg);
  const p = out.problems as string[];
  if (p.length) bad++;
  for (const x of new Set(p.map((s) => s.replace(/#\d+/g, "#N").replace(/-?\d+/g, "9").replace(/"[^"]*"/g, '"…"')))) causes.set(x, (causes.get(x) ?? 0) + 1);
  if (p.length && shown < show) {
    shown++;
    console.log(`--- ${out.id}\n${p.join("\n")}`);
  }
}
console.log(`${pick.length} turns, ${bad} with problems (${((100 * bad) / pick.length).toFixed(1)}%)`);
for (const [k, v] of [...causes].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`${String(v).padStart(4)}  ${k}`);
