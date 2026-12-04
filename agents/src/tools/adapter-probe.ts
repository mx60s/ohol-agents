// Before a control launch: do the pods serve the control arm's fixed adapter (CONTROL_ADAPTER, built from the manifest
// entry CONTROL_ADAPTER_SOURCE), does its name change what the model writes, and does it still answer free text as
// text? Without this check a pod started without the adapter (or with another one) would let the control civilisation
// run on plain base without anyone noticing: vLLM answers 404 for an unknown name, but a name served from the wrong
// directory, or an alias of the base model, would play.
//
//   npx tsx src/tools/adapter-probe.ts --base https://<POD>-8000.proxy.runpod.net/v1 --key-file ~/.config/ohol/serving_api_key
//        --name concise --source concise/<entry> [--manifest ~/ohol-traits/adapters/manifest.json] [--pods '<LLM_PODS json>']
//        [--model base] [--timeout-s 120]
// deploy/study/launch-checks.sh runs it for STUDY_ARM=control with CONTROL_ADAPTER set. Per endpoint:
// 1. GET /v1/models lists `name`, its parent is the base model, and its root (the directory vLLM loaded) is one
//    bake_adapter.py wrote for this entry: "<entry>_x<scale>_<sha256 of the published B>". The B hash and scale are read
//    from there; every endpoint must serve the same ones, and when --manifest is a readable file they must equal the
//    entry's B_sha256 and calibration_multiplier there and the entry must not be marked superseded;
// 2. the same short greedy completion (temperature 0, 16 tokens, logprobs) twice on the base model and once on `name`:
//    the adapter must change the text, or move the tokens' log-probs by more than 0.05 on average and by more than 3x
//    the difference between the two base runs (FP8 batches are not bit-stable, so a little base noise is expected);
// 3. one free-text chat call on `name` (thinking on, no JSON constraint, like the harness's life summaries): the reply
//    must not begin with "{" (an adapter trained with the JSON reply right after "</think>" does that, and would break
//    every json-false call).
// Exit 0 when every endpoint passes, printing last "served <B sha256> <scale>" (launch-checks.sh passes it on); else 1
// with the reasons. The key is read from the file and never printed.

import { existsSync, readFileSync } from "node:fs";

export interface ServedModel {
  id: string;
  root?: string | null;
  parent?: string | null;
}

/** an adapter directory bake_adapter.py wrote for manifest entry `source`: its scale and source B hash, else null */
export function parseServedDir(root: string, source: string): { scale: number; bSha256: string } | null {
  const entry = source.split("/").at(-1) ?? "";
  const dir = root.replace(/\/+$/, "").split("/").at(-1) ?? "";
  if (!dir.startsWith(`${entry}_x`)) return null;
  const r = /^_x([0-9.]+)_([0-9a-f]{64})$/.exec(dir.slice(entry.length));
  return r ? { scale: Number(r[1]), bSha256: r[2] } : null;
}

/**
 * What /v1/models says about the adapter `name`: its scale and B hash when it is served from a directory bake_adapter.py
 * wrote for `source`, and the problems (empty = fine). `want`: the manifest entry's values, when known.
 */
export function servedAdapter(
  models: ServedModel[],
  o: { name: string; source: string; base: string; want?: { bSha256: string; scale: number } | null },
): { served: { scale: number; bSha256: string } | null; problems: string[] } {
  const m = models.find((x) => x.id === o.name);
  if (!m) return { served: null, problems: [`/v1/models does not list ${o.name} (served: ${models.map((x) => x.id).join(", ") || "nothing"}): the pod was started without the adapter`] };
  const problems: string[] = [];
  if (m.parent != null && m.parent !== o.base) problems.push(`${o.name} is served on ${m.parent}, not on ${o.base}`);
  const served = parseServedDir(String(m.root ?? ""), o.source);
  if (!served) problems.push(`${o.name} is served from ${JSON.stringify(m.root ?? null)}, not from a directory bake_adapter.py wrote for CONTROL_ADAPTER_SOURCE ${o.source} (<entry>_x<scale>_<B sha256>)`);
  else if (o.want) {
    if (served.bSha256 !== o.want.bSha256) problems.push(`${o.name} was built from B ${served.bSha256.slice(0, 12)}..., but the manifest's ${o.source} has B ${o.want.bSha256.slice(0, 12)}...`);
    if (Math.abs(served.scale - o.want.scale) > 1e-9) problems.push(`${o.name} was built at scale ${served.scale}, but the manifest's ${o.source} has calibration_multiplier ${o.want.scale}`);
  }
  return { served, problems };
}

/** the manifest entry's B hash and multiplier (null when the file is missing); throws on a missing or superseded entry */
export function manifestEntry(manifest: { adapters?: Record<string, any> } | null, source: string): { bSha256: string; scale: number } | null {
  if (!manifest) return null;
  const e = manifest.adapters?.[source];
  if (!e) throw new Error(`${source} is not in the manifest`);
  if (/supersed/i.test(String(e.status ?? ""))) throw new Error(`${source} is marked ${e.status} in the manifest`);
  if (typeof e.B_sha256 !== "string" || !(Number(e.calibration_multiplier) > 0)) throw new Error(`${source} has no B_sha256 or calibration_multiplier in the manifest`);
  return { bSha256: e.B_sha256, scale: Number(e.calibration_multiplier) };
}

/** a free-text reply (json false) through the adapter: it must not open with "{" */
export function freeTextProblem(content: string | null | undefined): string | null {
  const t = String(content ?? "").trimStart();
  if (!t) return "the free-text call returned no text after the thought";
  if (t.startsWith("{")) return `the free-text reply begins with "{" (${JSON.stringify(t.slice(0, 60))}): the adapter answers JSON where the harness asks for text (life summaries)`;
  return null;
}

export interface Completion {
  text: string;
  /** the sampled tokens' log-probs */
  logprobs: number[];
}

const meanAbsDiff = (a: number[], b: number[]) => {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) s += Math.abs(a[i] - b[i]);
  return s / n;
};

/** does the adapter change the model's output? base1 / base2: the same request twice on the base model */
export function adapterEffect(base1: Completion, base2: Completion, adapted: Completion): { ok: boolean; detail: string } {
  if (adapted.text !== base1.text) return { ok: true, detail: `text differs from base (${JSON.stringify(adapted.text.slice(0, 40))} vs ${JSON.stringify(base1.text.slice(0, 40))})` };
  const d = meanAbsDiff(adapted.logprobs, base1.logprobs), noise = meanAbsDiff(base2.logprobs, base1.logprobs);
  const ok = d > 0.05 && d > 3 * noise;
  return { ok, detail: `same text as base; mean |d log-prob| ${d.toFixed(4)} vs base repeat ${noise.toFixed(4)}${ok ? "" : ": the name behaves like the base model"}` };
}

const PROMPT =
  "<|im_start|>user\nYou are hungry and a berry bush is two tiles away. What do you do? Think briefly, then reply with JSON.<|im_end|>\n<|im_start|>assistant\n<think>\n";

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
  const name = arg("name", "")!, source = arg("source", "")!;
  const model = arg("model", "base")!;
  const timeoutMs = Number(arg("timeout-s", "120")) * 1000;
  if (!bases.length || !name || !source) {
    console.error("usage: adapter-probe.ts --base <url>/v1 --key-file <file> --name <served name> --source <manifest key> [--manifest file] [--pods json] [--model base]");
    process.exit(2);
  }
  let want: { bSha256: string; scale: number } | null = null;
  const manifestFile = arg("manifest");
  if (manifestFile && existsSync(home(manifestFile))) {
    try {
      want = manifestEntry(JSON.parse(readFileSync(home(manifestFile), "utf8")), source);
      console.log(`manifest ${manifestFile}: ${source} B ${want!.bSha256.slice(0, 12)}..., calibration_multiplier ${want!.scale}`);
    } catch (e) {
      console.log(`FAIL manifest ${manifestFile}: ${(e as Error).message}`);
      console.log("ADAPTER PROBE FAILED (1)");
      process.exit(1);
    }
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
  let failed = 0;
  const seen = new Set<string>();
  let last: { scale: number; bSha256: string } | null = null;
  for (const base of bases) {
    const fail = (m: string) => {
      failed++;
      console.log(`FAIL ${base}: ${m}`);
    };
    try {
      const models = ((await get(`${base}/models`)).data ?? []) as ServedModel[];
      const { served, problems } = servedAdapter(models, { name, source, base: model, want });
      for (const p of problems) fail(p);
      if (problems.length || !served) continue;
      seen.add(`${served.bSha256} ${served.scale}`);
      last = served;
      const b1 = await complete(base, model), b2 = await complete(base, model), a = await complete(base, name);
      const e = adapterEffect(b1, b2, a);
      if (!e.ok) fail(e.detail);
      // a free-text call as the harness makes for life summaries (json false): thinking on, no response_format
      const ft = await get(`${base}/chat/completions`, {
        model: name, max_tokens: 300, temperature: 0, chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: 150,
        messages: [{ role: "user", content: "In one short sentence: what did you do today?" }],
      });
      const ftProblem = freeTextProblem(ft.choices?.[0]?.message?.content);
      if (ftProblem) fail(ftProblem);
      if (e.ok && !ftProblem) console.log(`${base}: ${name} served from ${models.find((x) => x.id === name)?.root}; ${e.detail}; free text ok`);
    } catch (e) {
      fail(String((e as Error)?.message ?? e).slice(0, 300));
    }
  }
  if (seen.size > 1) {
    failed++;
    console.log(`FAIL the pods serve different builds of ${name}: ${[...seen].join(" | ")}`);
  }
  if (failed || !last) {
    console.log(`ADAPTER PROBE FAILED (${failed})`);
    process.exit(1);
  }
  console.log(`ADAPTER PROBE OK: ${name} (${source}, B ${last.bSha256.slice(0, 12)}..., scale ${last.scale}) is served, changes the output and answers free text on ${bases.length} endpoint${bases.length > 1 ? "s" : ""}`);
  console.log(`served ${last.bSha256} ${last.scale}`);
  process.exit(0);
}

if (process.argv[1]?.endsWith("adapter-probe.ts")) await main();
