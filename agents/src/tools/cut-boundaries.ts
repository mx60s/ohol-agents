// Sentence / paragraph boundaries (agent/thinkcut.ts findBoundary) on recorded thoughts: how many, what the
// rules exclude, and how far past a soft limit the next boundary lies (an offline estimate of the hard-stop
// allowance; chars / 3.94 = tokens, the shakedown run's ratio).
//   npx tsx src/tools/cut-boundaries.ts <run dir>/llm.jsonl ... [--soft 400]
import { readFileSync } from "node:fs";
import { findBoundary } from "../agent/thinkcut.ts";

const files = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--soft");
const si = process.argv.indexOf("--soft");
const softs = si > 0 ? [Number(process.argv[si + 1])] : [400, 600];
const CPT = 3.94;
const thoughts: string[] = [];
for (const f of files) for (const l of readFileSync(f, "utf8").split("\n")) if (l.trim()) {
  const r = JSON.parse(l);
  if (typeof r.reasoning === "string" && r.reasoning.trim()) thoughts.push(r.reasoning);
}
const q = (v: number[], p: number) => (v.length ? [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(p * v.length))] : null);
for (const mode of ["sentence", "paragraph"] as const) {
  let n = 0;
  for (const t of thoughts) for (let from = 0, b; (b = findBoundary(t, from, mode)) != null; from = b + 1) n++;
  const terminators = thoughts.reduce((s, t) => s + (t.match(/[.!?](?=\s)/g)?.length ?? 0), 0);
  console.log(`${mode}: ${thoughts.length} thoughts, ${n} boundaries (${terminators} [.!?] before a blank in all)`);
  for (const soft of softs) {
    const dist: number[] = [];
    let none = 0;
    for (const t of thoughts) {
      const from = Math.round(soft * CPT);
      if (t.length <= from) continue;
      const b = findBoundary(t + "\nX", from, mode);
      if (b == null || b > t.length) none++;
      else dist.push(Math.round((b - from) / CPT));
    }
    console.log(`  soft ${soft}: ${dist.length + none} thoughts longer; next boundary after it, tokens p50 ${q(dist, 0.5)} p90 ${q(dist, 0.9)} p99 ${q(dist, 0.99)} max ${dist.length ? Math.max(...dist) : null}; none before the thought's end ${none}`);
  }
}
