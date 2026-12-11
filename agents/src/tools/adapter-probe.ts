// Before a control launch: do the pods serve exactly the control arm's pinned adapter build, does its name change what
// the model writes, and does it still answer free text as text? Without this check a pod started without the adapter
// (or with another build) would let the control civilisation run on plain base, or on the wrong adapter, without
// anyone noticing: vLLM answers 404 for an unknown name, but a name served from the wrong directory, or an alias of
// the base model, would play.
//
//   npx tsx src/tools/adapter-probe.ts --base https://<POD>-8000.proxy.runpod.net/v1 --key-file ~/.config/ohol/serving_api_key
//        --name concise --source concise/<entry> --expect-b-sha256 <64 hex> --expect-scale <x>
//        [--manifest ~/ohol-traits/adapters/manifest.json] [--allow-candidate 1] [--log-dir <LOG_DIR> [--new-run 1]]
//        [--pods '<LLM_PODS json>'] [--model base] [--year-thinking 0|1] [--think-budget 600] [--timeout-s 180]
// deploy/study/launch-checks.sh runs it for STUDY_ARM=control with CONTROL_ADAPTER set (the CONTROL_ADAPTER* settings of
// shared.env). Refused, with the reason, when:
// 0. the local manifest (--manifest), if the file exists, disagrees with the pins (its entry's B_sha256 and
//    calibration_multiplier), or the entry's status is not "final" ("candidate" only with --allow-candidate 1;
//    "superseded" never). The status is printed. Without the file the pins alone decide, and the probe says so;
// 1. a pod's GET /v1/models does not list `name` on the base model, loaded from a directory bake_adapter.py wrote for
//    this entry ("<entry>_x<scale>_<sha256 of the published B>") with exactly the pinned B hash and scale;
// 2. the adapter does not change a short greedy completion (temperature 0, 16 tokens, logprobs) against the base model:
//    the text must differ while two base runs agree, or the log-probs must move by more than 0.05 on average and by
//    more than 3x the difference between the two base runs (FP8 batches are not bit-stable);
// 3. any of 5 year-line calls through the adapter (the harness's own year-line system prompt and a short transcript,
//    plain text, temperature 0.8) returns an empty or JSON reply, or a reasoning or truncated reply with thinking off;
// 4. --log-dir: the run that a start would resume (LOG_DIR/research/current-run.json, not halted, unless --new-run 1)
//    recorded another control adapter (or none) in its settings.json.
// Exit 0 when nothing is refused; 75 when every failure was a pod that could not be reached, was not ready or timed out
// (probe-exit.ts: launch-park.sh checks again in place); else 1 (a wrong answer: configuration). The key is read from
// the file and never printed.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { servedAdapter, type ServedModel } from "../agent/served-adapter.ts";
import { YEAR_LINE_REPLY_TOKENS, YEAR_LINE_SYSTEM, isJsonReply, yearLineInput } from "../agent/memory.ts";
import { reasoningOf, type LlmResult } from "../agent/llm.ts";
import { ProbeTally } from "./probe-exit.ts";

export { parseServedDir, servedAdapter } from "../agent/served-adapter.ts";

type Pin = { bSha256: string; scale: number };

/**
 * The local manifest's entry against the pins: problems (empty = agrees) and its status. A missing entry, missing
 * hash or multiplier, a different B or multiplier, "superseded", or any status other than "final" ("candidate" with
 * allowCandidate) is a problem.
 */
export function manifestProblems(manifest: { adapters?: Record<string, any> }, source: string, pin: Pin, allowCandidate: boolean): { status: string | null; problems: string[] } {
  const e = manifest.adapters?.[source];
  if (!e) return { status: null, problems: [`${source} is not in the manifest`] };
  const status = e.status == null ? null : String(e.status);
  const problems: string[] = [];
  if (status !== "final" && !(status === "candidate" && allowCandidate)) {
    problems.push(`${source} has status ${JSON.stringify(status)} in the manifest: only "final" is served${status === "candidate" ? " (CONTROL_ADAPTER_ALLOW_CANDIDATE=1 allows a candidate)" : ""}`);
  }
  if (typeof e.B_sha256 !== "string") problems.push(`${source} has no B_sha256 in the manifest`);
  else if (e.B_sha256 !== pin.bSha256) problems.push(`the manifest's ${source} has B ${e.B_sha256.slice(0, 12)}..., not the pinned CONTROL_ADAPTER_EXPECT_B_SHA256 ${pin.bSha256.slice(0, 12)}...`);
  const m = Number(e.calibration_multiplier);
  if (!(m > 0)) problems.push(`${source} has no calibration_multiplier in the manifest`);
  else if (Math.abs(m - pin.scale) > 1e-9) problems.push(`the manifest's ${source} has calibration_multiplier ${m}, not the pinned CONTROL_ADAPTER_EXPECT_SCALE ${pin.scale}`);
  return { status, problems };
}

/** Validate what an annual writer actually returned, including provider-reported reasoning. */
export function freeTextProblem(content: string | null | undefined, nonThinkingReply?: Pick<LlmResult, "reasoningText" | "reasoningTokens" | "finishReason">): string | null {
  const t = String(content ?? "");
  if (!t.replace(/<think>[\s\S]*?<\/think>/gi, "").trim()) return "a year-line call returned no text after the thought";
  if (isJsonReply(t)) return `a year-line reply begins with "{" (${JSON.stringify(t.trimStart().slice(0, 60))}): the adapter answers JSON where the harness asks for text`;
  if (nonThinkingReply) {
    if (nonThinkingReply.reasoningText?.trim() || (nonThinkingReply.reasoningTokens ?? 0) > 0 || /<think>/i.test(t.replace(/<think>\s*<\/think>/gi, ""))) return "annual memory returned reasoning with thinking off";
    if (nonThinkingReply.finishReason === "length" || nonThinkingReply.finishReason === "max_tokens") return `annual memory was cut short (finish reason ${nonThinkingReply.finishReason})`;
  }
  return null;
}

/**
 * The run a start would resume, and what it recorded: problems when its settings.json files (LOG_DIR/<runId>-*\/settings.json)
 * name another control adapter than `want` (or none). Nothing to compare: no current run, a halted one, a new run, or no
 * settings.json yet (`note` says which).
 */
export function resumedRunProblems(logDir: string, want: { name: string; source: string; bSha256: string; scale: number } | null, newRun: boolean): { note: string; problems: string[] } {
  const r = resumedSettingsProblems(logDir, { controlAdapter: want }, newRun);
  return { note: r.note, problems: r.problems.map((p) => p.replace(/^run (\S+) \((\S+)\) was started with (controlAdapter) (.*); the settings now say (.*)$/, "run $1 ($2) was started with control adapter $4; the settings now pin $5: resuming it would change the arm mid-run (start a new run, or restore the run's adapter)")) };
}

/** a control adapter or the mixed arm's identity as compared (their pins only), or any other value as is */
const comparable = (k: string, v: unknown) =>
  JSON.stringify(
    k === "controlAdapter" ? (v == null ? null : (({ name, source, bSha256, scale }: any) => ({ name, source, bSha256, scale }))(v))
      : k === "mixedIdentity" ? (v == null ? null : (({ set, poles, a0Sha256, scalingVersion, scalingSha256, isolationAudit }: any) => ({ set, poles, a0Sha256, scalingVersion, scalingSha256, isolationAudit: !!isolationAudit }))(v))
        : v ?? null,
  );

/**
 * The run a start would resume (LOG_DIR/research/current-run.json, not halted, unless NEW_RUN=1), and what it recorded:
 * one problem per settings.json (LOG_DIR/<runId>-*\/settings.json) whose effective config differs from `want` in any of
 * its fields (a field the run did not record counts as a difference), naming the fields.
 */
export function resumedSettingsProblems(logDir: string, want: Record<string, unknown>, newRun: boolean): { note: string; problems: string[] } {
  const cur = path.join(logDir, "research", "current-run.json");
  if (newRun) return { note: "NEW_RUN=1: a new run starts, nothing to compare", problems: [] };
  if (!existsSync(cur)) return { note: `no ${cur}: a new run starts`, problems: [] };
  let rec: { runId?: string; halted?: boolean };
  try {
    rec = JSON.parse(readFileSync(cur, "utf8"));
  } catch (e) {
    return { note: "", problems: [`${cur} is unreadable (${(e as Error).message}): can't tell which run would resume`] };
  }
  if (rec.halted || !rec.runId) return { note: `run ${rec.runId ?? "?"} is halted: a new run starts`, problems: [] };
  const dirs = readdirSync(logDir).filter((d) => d.startsWith(`${rec.runId}-`) && existsSync(path.join(logDir, d, "settings.json")));
  if (!dirs.length) return { note: `run ${rec.runId} has no settings.json yet: nothing recorded to compare`, problems: [] };
  const problems: string[] = [];
  for (const d of dirs.sort((a, b) => statSync(path.join(logDir, a)).mtimeMs - statSync(path.join(logDir, b)).mtimeMs)) {
    let got: Record<string, unknown>;
    let recordedEnv: Record<string, unknown> = {};
    try {
      const settings = JSON.parse(readFileSync(path.join(logDir, d, "settings.json"), "utf8"));
      got = settings?.effective?.config ?? {};
      recordedEnv = settings?.env ?? {};
    } catch (e) {
      problems.push(`${d}/settings.json is unreadable (${(e as Error).message})`);
      continue;
    }
    // A build predating the exclusive pilot always allowed side fields. It can resume only in that mode.
    if (!("exclusiveActions" in got)) got.exclusiveActions = false;
    if (!("goalAgeReminder" in got)) got.goalAgeReminder = false;
    // added with the year blocks and OBS_THOUGHTS: a run recorded before showed 10 thoughts and one line per year
    if (!("obsThoughts" in got)) got.obsThoughts = 10;
    if (!("memoryYearBlocks" in got)) got.memoryYearBlocks = false;
    if (!("memoryBlockYears" in got)) got.memoryBlockYears = 5;
    if (!("assignedFounderSurnames" in got)) got.assignedFounderSurnames = false;
    if (!("followLanguageFraction" in got)) got.followLanguageFraction = 0;
    // added with the founder languages and PERSON_NAMES: a run recorded before had both off
    if (!("founderLanguagesShared" in got)) got.founderLanguagesShared = false;
    if (!("personNames" in got)) got.personNames = false;
    if (!("obsCompact" in got)) got.obsCompact = false;
    // added with the trace format: a run recorded before played the page format
    if (!("traceFormat" in got)) got.traceFormat = false;
    for (const [k, v] of Object.entries({ traceTurnsMax: 75, traceTurnsKeep: 50, traceOthersActions: false, traceToolChoice: "none", traceToolResponse: true, traceThought: "text", traceWire: "qwen", traceNativeToolChoice: "auto" })) if (!(k in got)) got[k] = v;
    // added after the pilot on a fine-tuned model: a run recorded before sent every call to the life's own model
    if (!("llmSideModel" in got)) got.llmSideModel = "";
    // Older runs used the model's configured reasoning settings for annual memory lines.
    if (!("memoryYearThinking" in got)) got.memoryYearThinking = true;
    // STUDY_GAME_START_S was read only by server/run.sh: the run's recorded environment says what it was
    if (!("studyGameStartS" in got)) got.studyGameStartS = typeof recordedEnv.STUDY_GAME_START_S === "string" && recordedEnv.STUDY_GAME_START_S ? Number(recordedEnv.STUDY_GAME_START_S) : null;
    const diff = Object.keys(want).filter((k) => comparable(k, got[k]) !== comparable(k, want[k]));
    if (diff.length === 1) problems.push(`run ${rec.runId} (${d}/settings.json) was started with ${diff[0]} ${comparable(diff[0], got[diff[0]])}; the settings now say ${comparable(diff[0], want[diff[0]])}`);
    else if (diff.length) problems.push(`run ${rec.runId} (${d}/settings.json) was started with other settings: ${diff.map((k) => `${k} ${comparable(k, got[k])} -> ${comparable(k, want[k])}`).join(", ")}; resuming it would change the run mid-way (start a new run with NEW_RUN=1, or restore its settings)`);
  }
  return { note: `run ${rec.runId} would resume: ${dirs.length} settings.json compared`, problems };
}

export interface Completion {
  text: string;
  /** the sampled tokens' log-probs */
  logprobs: number[];
  /** the sampled tokens (when the server returned them) */
  tokens?: string[];
}

const meanAbsDiff = (a: number[], b: number[]) => {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) s += Math.abs(a[i] - b[i]);
  return s / n;
};

/**
 * Does the adapter change the model's output? base1 / base2: the same request twice on the base model. Different text
 * counts only when the two base runs agree on the text (else base noise alone could explain it); otherwise the
 * log-probs decide.
 */
export function adapterEffect(base1: Completion, base2: Completion, adapted: Completion): { ok: boolean; detail: string } {
  if (base1.text === base2.text && adapted.text !== base1.text) return { ok: true, detail: `text differs from base (${JSON.stringify(adapted.text.slice(0, 40))} vs ${JSON.stringify(base1.text.slice(0, 40))})` };
  const d = meanAbsDiff(adapted.logprobs, base1.logprobs), noise = meanAbsDiff(base2.logprobs, base1.logprobs);
  const ok = d > 0.05 && d > 3 * noise;
  const what = base1.text === base2.text ? "same text as base" : "the two base runs differ in text";
  return { ok, detail: `${what}; mean |d log-prob| ${d.toFixed(4)} vs base repeat ${noise.toFixed(4)}${ok ? "" : ": the name behaves like the base model"}` };
}

const PROMPT =
  "<|im_start|>user\nYou are hungry and a berry bush is two tiles away. What do you do? Think briefly, then reply with JSON.<|im_end|>\n<|im_start|>assistant\n<think>\n";

/** a short year of a life, in the transcript format the year-line writer gets (memory.ts yearLineInput) */
export const SAMPLE_YEAR = [
  "goal: find food for the baby",
  "you: walked to the Wild Gooseberry Bush at (4, -2) -> arrived",
  "you: picked a gooseberry -> holding Gooseberry",
  "you: fed the baby girl Ana -> she ate",
  "saw: Tom dropped a Sharp Stone at (1, 0)",
  'claim: Tom said "THE RABBIT HOLES ARE NORTH"',
  "game: you are 21 now",
];

async function main() {
  const arg = (k: string, d?: string) => {
    const i = process.argv.indexOf(`--${k}`);
    return i > 0 ? process.argv[i + 1] : d;
  };
  const home = (f: string) => f.replace(/^~(?=\/)/, process.env.HOME ?? "~");
  const trim = (u: string) => u.replace(/\/+$/, "");
  let pods: { llm?: string }[] = [];
  try {
    pods = JSON.parse(arg("pods") || "[]");
  } catch {
    console.log("FAIL --pods is not JSON");
    process.exit(1);
  }
  const bases = [...new Set([arg("base"), ...pods.map((p) => p.llm ?? "")].filter((b): b is string => !!b).map(trim))];
  // --none 1: no CONTROL_ADAPTER (the control arm runs on LLM_MODEL): nothing to probe on the pods; only the run a start
  // would resume must also have been started without one
  if (arg("none") === "1") {
    console.log("ADAPTER PROBE skipped: no CONTROL_ADAPTER configured; the control arm runs on the base model (LLM_MODEL)");
    const logDir = arg("log-dir");
    const r = logDir ? resumedRunProblems(home(logDir), null, arg("new-run", "0") === "1") : { note: "no --log-dir: no run to compare", problems: [] };
    if (r.note) console.log(r.note);
    for (const p of r.problems) console.log(`FAIL ${p}`);
    process.exit(r.problems.length ? 1 : 0);
  }
  const name = arg("name", "")!, source = arg("source", "")!;
  const pin: Pin = { bSha256: (arg("expect-b-sha256", "") ?? "").toLowerCase(), scale: Number(arg("expect-scale", "NaN")) };
  const model = arg("model", "base")!;
  const timeoutMs = Number(arg("timeout-s", "180")) * 1000;
  const yearThinking = arg("year-thinking", "1") !== "0";
  const thinkBudget = Number(arg("think-budget", "600"));
  const allowCandidate = arg("allow-candidate", "0") === "1";
  if (!bases.length || !name || !source || !/^[0-9a-f]{64}$/.test(pin.bSha256) || !(pin.scale > 0)) {
    console.error("usage: adapter-probe.ts --base <url>/v1 --key-file <file> --name <served name> --source <manifest key> --expect-b-sha256 <64 hex> --expect-scale <x> [--manifest file] [--allow-candidate 1] [--log-dir dir] [--pods json]");
    process.exit(2);
  }
  const tally = new ProbeTally();
  const fail = (m: string) => tally.fail(m);
  console.log(`pinned: ${name} = ${source}, B ${pin.bSha256.slice(0, 12)}..., scale ${pin.scale}${allowCandidate ? " (candidate allowed)" : ""}`);
  // 0. the local manifest, when there is one, must agree with the pins
  const manifestFile = arg("manifest");
  if (manifestFile && existsSync(home(manifestFile))) {
    try {
      const { status, problems } = manifestProblems(JSON.parse(readFileSync(home(manifestFile), "utf8")), source, pin, allowCandidate);
      console.log(`manifest ${manifestFile}: ${source} status ${JSON.stringify(status)}`);
      for (const p of problems) fail(`manifest: ${p}`);
    } catch (e) {
      fail(`manifest ${manifestFile} unreadable: ${(e as Error).message}`);
    }
  } else {
    console.log(`no manifest at ${manifestFile ?? "(none given)"}: the pins alone decide; the entry's status is not known here (the pod's bake_adapter.py refuses a status other than "final" unless CONTROL_ADAPTER_ALLOW_CANDIDATE=1)`);
  }
  // 4. the run a start would resume must have been started with the same adapter
  const logDir = arg("log-dir");
  if (logDir) {
    const r = resumedRunProblems(home(logDir), { name, source, ...pin }, arg("new-run", "0") === "1");
    if (r.note) console.log(r.note);
    for (const p of r.problems) fail(p);
  }
  const keyFile = arg("key-file");
  const key = keyFile ? readFileSync(home(keyFile), "utf8").trim() : "";
  const headers = { "content-type": "application/json", authorization: `Bearer ${key}` };
  const get = async (url: string, body?: unknown) => {
    const res = await fetch(url, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.replace(/^https?:\/\/[^/]+/, "")}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  };
  const complete = async (base: string, m: string): Promise<Completion> => {
    const j = await get(`${base}/completions`, { model: m, prompt: PROMPT, max_tokens: 16, temperature: 0, logprobs: 1, seed: 0 });
    const c = j.choices?.[0] ?? {};
    return { text: String(c.text ?? ""), logprobs: (c.logprobs?.token_logprobs ?? []).map(Number) };
  };
  const yearLine = [
    { role: "system", content: YEAR_LINE_SYSTEM },
    { role: "user", content: yearLineInput(20, 21, SAMPLE_YEAR) },
  ];
  for (const base of bases) {
    try {
      const models = ((await get(`${base}/models`)).data ?? []) as ServedModel[];
      const { problems } = servedAdapter(models, { name, source, base: model, pin });
      for (const p of problems) fail(`${base}: ${p}`);
      if (problems.length) continue;
      const b1 = await complete(base, model), b2 = await complete(base, model), a = await complete(base, name);
      const e = adapterEffect(b1, b2, a);
      if (!e.ok) fail(`${base}: ${e.detail}`);
      const yearParams = yearThinking
        ? { max_tokens: thinkBudget + 400, chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: thinkBudget }
        : { max_tokens: YEAR_LINE_REPLY_TOKENS, chat_template_kwargs: { enable_thinking: false } };
      const problemsByCall = await Promise.all(Array.from({ length: 5 }, () =>
        get(`${base}/chat/completions`, {
          model: name, messages: yearLine, temperature: 0.8, ...yearParams,
        }).then((j) => {
          const choice = j.choices?.[0];
          return freeTextProblem(choice?.message?.content, yearThinking ? undefined : {
            reasoningText: reasoningOf(choice?.message),
            reasoningTokens: j.usage?.completion_tokens_details?.reasoning_tokens,
            finishReason: choice?.finish_reason,
          });
        })));
      const ft = problemsByCall.filter((x): x is string => !!x);
      for (const p of new Set(ft)) fail(`${base}: ${p} (${ft.filter((x) => x === p).length} of 5)`);
      if (e.ok && !ft.length) console.log(`${base}: ${name} served from ${models.find((x) => x.id === name)?.root}; ${e.detail}; 5 year lines are text`);
    } catch (e) {
      tally.failOn(`${base}: ${String((e as Error)?.message ?? e).slice(0, 300)}`, e);
    }
  }
  if (tally.failed) {
    console.log(`ADAPTER PROBE FAILED (${tally.failed}${tally.transient === tally.failed ? ", every one transient" : ""})`);
    process.exit(tally.exitCode);
  }
  console.log(`ADAPTER PROBE OK: ${name} (${source}, B ${pin.bSha256.slice(0, 12)}..., scale ${pin.scale}) is served as pinned, changes the output and writes year lines as text on ${bases.length} endpoint${bases.length > 1 ? "s" : ""}`);
  process.exit(0);
}

if (process.argv[1]?.endsWith("adapter-probe.ts")) await main();
