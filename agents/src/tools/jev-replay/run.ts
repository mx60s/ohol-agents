/** Read-only offline preview by default. Paid runs require --live and a new output folder. */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SearchMode } from "../../game/search.ts";
import type { IntentMode } from "./actions.ts";
import { createLive } from "./client.ts";
import { scenes, ReplayWorld } from "./scene.ts";
import {
  menu,
  replay,
  digest,
  optionCount,
  traceIntentMode,
  traceSearchMode,
  traceUsePreviews,
  type RecordCall,
  type Variant,
} from "./harness.ts";
const argv = process.argv.slice(2);
if (argv.includes("--live") && (argv.includes("--verify") || argv.includes("--show")))
  throw Error("Choose either --live or an offline mode.");
const get = (k: string, fallback: string) => {
  const i = argv.indexOf(k);
  return i < 0 ? fallback : (argv[i + 1] ?? "");
};
const mode = argv.includes("--live") ? "live" : argv.includes("--verify") ? "verify" : "preview";
if (argv.includes("--legacy") && mode !== "preview")
  throw Error("--legacy is for offline previews only. Verification detects the saved format automatically.");
const planFirst = argv.includes("--plan-first"), planOnly = argv.includes("--plan-only");
if (planFirst && planOnly) throw Error("Choose either --plan-first or --plan-only.");
if ((planFirst || planOnly) && (mode === "verify" || argv.includes("--legacy")))
  throw Error("Omit --plan-first and --plan-only for verification or legacy menus.");
const intent: IntentMode = planOnly ? "plan-only" : planFirst ? "plan-first" : "joint";
const showEffects = !argv.includes("--no-use-previews");
if (mode === "verify" && !showEffects)
  throw Error("Verification detects use previews from the archive. Omit --no-use-previews.");
const reps = Number(get("--repeats", "3")),
  limit = Number(get("--limit", "20"));
const selected = scenes.filter((s) => !argv.includes("--case") || s.id === get("--case", ""));
if (!selected.length || ![1, 2, 3].includes(reps) || !Number.isInteger(limit) || limit < 1 || limit > 20)
  throw Error("Check case id, repeat count (1–3) and limit (1–20).");
if (mode === "preview") {
  const variant = argv.includes("--legacy")
    ? argv.includes("--repair-plan")
      ? "repair-plan"
      : "original"
    : intent === "joint"
      ? "actions"
      : intent;
  console.log("Decision instructions", variant);
  for (const scene of selected) {
    const prepared = menu(new ReplayWorld(scene), variant, showEffects);
    const { request } = prepared;
    const questionCount = Object.keys(request.questions).length;
    console.log(
      scene.id,
      scene.actor,
      optionCount(prepared),
      prepared.mode === "actions" ? "verbs" : "choices",
      questionCount,
      questionCount === 1 ? "question" : "questions",
      Buffer.byteLength(JSON.stringify(request)),
      "bytes",
      digest(request).slice(0, 12),
    );
    if (argv.includes("--show")) console.log(JSON.stringify(request, null, 2));
  }
  console.log("Offline preview. No model calls.");
  process.exit(0);
}
const path = get("--out", "");
if (!path) throw Error("Supply --out DIR");
const dir = resolve(path);
if (mode === "live") mkdirSync(dir, { recursive: false });
const send =
  mode === "live"
    ? createLive(process.env.OPENROUTER_API_KEY ?? "", join(dir, "reservations.jsonl"), 0.5)
    : undefined;
const results = [];
let archiveMode: SearchMode | undefined;
let archivePreviews: boolean | undefined;
let archiveIntent: IntentMode | undefined;
for (const scene of selected)
  for (let rep = 1; rep <= reps; rep++) {
    const ref = scene.id + "-" + rep;
    const trace = join(dir, ref + ".jsonl");
    const saved = send
      ? []
      : readFileSync(trace, "utf8")
          .trim()
          .split("\n")
          .map((s) => JSON.parse(s));
    const searchMode = send ? "agent" : traceSearchMode(saved);
    if (archiveMode !== undefined && archiveMode !== searchMode)
      throw Error("Inconsistent searchMode across traces at " + ref);
    archiveMode = searchMode;
    const usePreviews = send ? showEffects : traceUsePreviews(saved);
    if (archivePreviews !== undefined && archivePreviews !== usePreviews)
      throw Error("Inconsistent usePreviews across traces at " + ref);
    archivePreviews = usePreviews;
    const intentMode = send ? intent : traceIntentMode(saved);
    if (archiveIntent !== undefined && archiveIntent !== intentMode)
      throw Error("Inconsistent intentMode across traces at " + ref);
    archiveIntent = intentMode;
    const next = saved[0]?.request?.questions?.next;
    const variant: Variant = next
      ? next.instructions?.includes("The person may be wrong about how to get what they want.")
        ? "repair-plan"
        : "original"
      : intentMode === "joint"
        ? "actions"
        : intentMode;
    const call: RecordCall = async (phase, request) => {
      if (send) {
        const t = Date.now();
        try {
          const response = await send(request);
          appendFileSync(
            trace,
            JSON.stringify({ phase, searchMode, usePreviews, intentMode, request, response }) + "\n",
            { mode: 0o600 },
          );
          return response;
        } catch (err) {
          appendFileSync(
            trace,
            JSON.stringify({
              phase,
              searchMode,
              usePreviews,
              intentMode,
              error: String(err),
              ms: Date.now() - t,
              hash: digest(request),
            }) + "\n",
          );
          throw err;
        }
      }
      const item = saved.shift();
      if (!item?.response || item.phase !== phase || digest(item.request) !== digest(request))
        throw Error("Trace mismatch " + ref + " " + phase);
      return item.response;
    };
    const result = { ...(await replay(scene, call, limit, variant, searchMode, usePreviews)), rep };
    if (saved.length) throw Error("Unconsumed trace: " + ref);
    if (send) writeFileSync(join(dir, ref + ".json"), JSON.stringify(result, null, 2));
    else if (
      JSON.stringify(result) !== JSON.stringify(JSON.parse(readFileSync(join(dir, ref + ".json"), "utf8")))
    )
      throw Error("Result mismatch: " + ref);
    results.push(result);
    console.log(
      ref,
      variant,
      result.stop,
      result.assessment.choice,
      ...result.decisions.map((d) => d.selected),
    );
  }
if (send) writeFileSync(join(dir, "runs.json"), JSON.stringify(results, null, 2));
else {
  const saved = JSON.parse(readFileSync(join(dir, "runs.json"), "utf8"));
  if (!Array.isArray(saved)) throw Error("Invalid aggregate trace");
  for (const result of results) {
    const rows = saved.filter((r) => r.caseId === result.caseId && r.rep === result.rep);
    if (rows.length !== 1 || JSON.stringify(rows[0]) !== JSON.stringify(result))
      throw Error("Aggregate mismatch: " + result.caseId + "-" + result.rep);
  }
}
console.log(mode, results.length, "runs");
