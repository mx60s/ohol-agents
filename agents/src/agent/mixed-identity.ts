// The mixed arm's pinned adapter identity (shared.env, read only with STUDY_ARM=mixed; docs/study-config.md "Mixed arm
// adapter identity") and the check of a serving pod against it. The pod's mixer reports what it serves in GET /health
// (open, no key; ~/ohol-traits/serving/lora_mix/mixer.py Mixer.identity): the dense config's pole set, poles and the
// manifest's hashes, the vLLM worker's own record of the B files and A0 it verified and attached, the base adapters,
// and the scaling spec's version, sha256 and full text. The launch probe (tools/mixed-probe.ts), every registration
// (agent/router.ts) and every resume from a pause (population.ts) run mixedIdentityProblems on it.
//
//   MIXER_SET               the pole set (raw)
//   MIXED_POLES_B_SHA256    <pole>:<sha256 of its published B.safetensors>, comma-separated, all ten poles
//   MIXED_A0_SHA256         sha256 of the shared A0.safetensors
//   MIXED_SCALING_VERSION   the scaling spec's version string
//   MIXED_SCALING_SHA256    sha256 of the scaling spec file (adapters/scaling.json)
//   MIXED_ISOLATION_AUDIT   1 = every pod must report a passed isolation audit for its current vLLM start (serve.sh
//                           AUDIT=1, scripts/isolation_audit.py), made on the same files

import { parseScalingSpec, sha256Text, type ScalingSpec } from "./scaling.ts";

export interface MixedIdentity {
  set: string;
  /** pole -> sha256 of its B file */
  poles: Record<string, string>;
  a0Sha256: string;
  scalingVersion: string;
  scalingSha256: string;
  /** MIXED_ISOLATION_AUDIT=1: a passed isolation audit for each pod's current vLLM start is required */
  isolationAudit: boolean;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** The pin from the environment; null when MIXED_POLES_B_SHA256 is empty (study-diff then reports a mixed arm without a pin) */
export function parseMixedIdentity(env: Record<string, string | undefined>): MixedIdentity | null {
  const raw = env.MIXED_POLES_B_SHA256?.trim() ?? "";
  if (!raw) return null;
  const poles: Record<string, string> = {};
  for (const item of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9]+_(?:high|low)):([0-9a-fA-F]{64})$/.exec(item);
    if (!m) throw new Error(`MIXED_POLES_B_SHA256: "${item.slice(0, 40)}" is not <trait>_high|low:<64 hex>`);
    if (poles[m[1]]) throw new Error(`MIXED_POLES_B_SHA256: pole ${m[1]} given twice`);
    poles[m[1]] = m[2].toLowerCase();
  }
  const traits = new Set(Object.keys(poles).map((p) => p.replace(/_(high|low)$/, "")));
  for (const t of traits) if (!poles[`${t}_high`] || !poles[`${t}_low`]) throw new Error(`MIXED_POLES_B_SHA256: trait ${t} needs both poles`);
  const a0Sha256 = env.MIXED_A0_SHA256?.trim().toLowerCase() ?? "";
  const scalingVersion = env.MIXED_SCALING_VERSION?.trim() ?? "";
  const scalingSha256 = env.MIXED_SCALING_SHA256?.trim().toLowerCase() ?? "";
  if (!HEX64.test(a0Sha256)) throw new Error("MIXED_POLES_B_SHA256 needs MIXED_A0_SHA256: the sha256 of A0.safetensors (64 hex)");
  if (!scalingVersion) throw new Error("MIXED_POLES_B_SHA256 needs MIXED_SCALING_VERSION: the scaling spec's version");
  if (!HEX64.test(scalingSha256)) throw new Error("MIXED_POLES_B_SHA256 needs MIXED_SCALING_SHA256: the sha256 of the scaling spec file (64 hex)");
  const set = env.MIXER_SET?.trim() || "cleaned";
  return { set, poles: Object.fromEntries(Object.entries(poles).sort(([a], [b]) => (a < b ? -1 : 1))), a0Sha256, scalingVersion, scalingSha256, isolationAudit: env.MIXED_ISOLATION_AUDIT?.trim() === "1" };
}

export interface IdentityCheck {
  /** what the pod reports, one line each (printed by the probe) */
  found: string[];
  /** a pinned value differs, or something is configured that the study forbids: never play on this pod */
  hard: string[];
  /** not ready or not confirmable right now (vLLM down, canary failing, worker restarting): wait and look again */
  soft: string[];
  /** the scaling spec, parsed, when the reported text matches the pin */
  spec: ScalingSpec | null;
}

const short = (h: unknown) => (typeof h === "string" ? `${h.slice(0, 12)}...` : JSON.stringify(h ?? null));

/** A mixer's GET /health body against the pin. Empty hard and soft = the pod serves exactly the pinned build. */
export function mixedIdentityProblems(health: any, pin: MixedIdentity): IdentityCheck {
  const hard: string[] = [], soft: string[] = [], found: string[] = [];
  const h = health ?? {};
  const id = h.identity ?? {};
  const want = Object.keys(pin.poles).sort();
  found.push(`vLLM ${h.vllm ?? "?"}, mode ${h.mode ?? id.mode ?? "?"}, health ok ${h.ok ?? "?"}, canary ${h.canary?.ok ? "ok" : `not ok (${h.canary?.state ?? "no canary"})`}`);
  // a vLLM that does not start: the reason from the pod's start record (serve.sh, lora_mix/start_status.py)
  const st = (h.identity ?? {}).start ?? null;
  if (st && st.ok === false) {
    const why = (Array.isArray(st.last_error) && st.last_error.length ? st.last_error.join(" | ") : `exit ${st.exit_code ?? "?"}`).slice(0, 500);
    if (st.parked) hard.push(`vLLM will not start on this pod (${st.failed_starts} failed starts with the same error; the loop stopped retrying): ${why}`);
    else soft.push(`vLLM failed to start (${st.failed_starts} in a row): ${why}`);
  }
  if (h.vllm !== "up") soft.push(`vLLM is ${h.vllm ?? "not reported"}`);
  if (h.canary?.ok !== true) soft.push(`the mixer's canary is not passing (${h.canary?.state ?? "not reported"}): weights may not reach the model`);
  else if (h.ok !== true) soft.push(`the mixer's /health is not ok${Array.isArray(h.reasons) && h.reasons.length ? `: ${h.reasons.join("; ")}` : ""}`);
  if (Array.isArray(h.reasons) && h.reasons.length) found.push(`mixer reasons: ${h.reasons.join("; ")}`);
  if ((h.mode ?? id.mode) !== "dense") hard.push(`mode is ${JSON.stringify(h.mode ?? id.mode ?? null)}, not "dense" (the study's shared-A path)`);
  const base = id.base_adapters ?? h.base_adapters;
  found.push(`base adapters ${JSON.stringify(base ?? null)}`);
  if (!base || typeof base !== "object" || Object.keys(base).length) hard.push(`base adapters must be none (the study uses no concision adapter); the mixer has ${JSON.stringify(base ?? null)}`);
  found.push(`set ${id.set ?? "?"}, ${Array.isArray(id.poles) ? id.poles.length : 0} poles ${JSON.stringify(id.poles ?? null)}`);
  if (id.set !== pin.set) hard.push(`pole set ${JSON.stringify(id.set ?? null)}, not the pinned ${pin.set}`);
  const poles = Array.isArray(id.poles) ? [...id.poles].sort() : [];
  if (JSON.stringify(poles) !== JSON.stringify(want)) hard.push(`poles ${JSON.stringify(poles)}, not the pinned ${JSON.stringify(want)}`);
  const exp = id.expected ?? {};
  if (exp.a0_sha256 !== pin.a0Sha256) hard.push(`the manifest on the pod has A0 ${short(exp.a0_sha256)}, not the pinned ${short(pin.a0Sha256)}`);
  for (const p of want) if ((exp.b_sha256 ?? {})[p] !== pin.poles[p]) hard.push(`the manifest on the pod has ${p} B ${short((exp.b_sha256 ?? {})[p])}, not the pinned ${short(pin.poles[p])}`);
  if (id.signature && id.current_signature && id.signature !== id.current_signature) hard.push("the pole files on the pod changed after the server started (signature differs): restart the server");
  const w = id.worker ?? null;
  if (!w) soft.push("the mixer reports no worker status (an older mixer, or not dense)");
  else {
    found.push(`worker pid ${w.pid ?? "?"} ${w.alive ? "alive" : "not alive"}, ${w.attached_layers ?? 0} layers attached, dual stream ${w.dual_stream ? "ON" : "off"}, state ${w.state ?? "?"}`);
    if (w.dual_stream || w.flags?.dual_stream) hard.push("VLLM_LORA_ENABLE_DUAL_STREAM is on in the vLLM worker (it bypasses the dense path)");
    const fl = w.flags ?? null;
    found.push(`worker switches ${fl ? JSON.stringify(fl) : "not reported"}, serve iteration ${w.serve_iter ?? "?"}`);
    if (!fl) soft.push("the worker reports no switches (an older plugin): test knobs and the debug dump can't be ruled out");
    else {
      if (fl.test_knobs) hard.push("the server runs with LORA_MIX_TEST_KNOBS=1 (clients could send internal weight fields)");
      if (fl.debug_dump) hard.push("the server runs with the debug dump on (LORA_MIX_DEBUG_DUMP)");
      if (fl.also_stock) hard.push("the server runs the stock LoRA path too (LORA_MIX_DENSE_ALSO_STOCK=1)");
      if (fl.batch_invariant) soft.push("the running vLLM has VLLM_BATCH_INVARIANT on (the isolation audit's server, not the play server)");
    }
    if (Number(w.invalid_requests) > 0) hard.push(`${w.invalid_requests} request(s) reached the worker with invalid weights and ran WITHOUT their adapter (last: ${w.last_invalid?.error ?? "?"})`);
    const v = w.verified ?? {};
    if (v.a0_sha256 && v.a0_sha256 !== pin.a0Sha256) hard.push(`the worker loaded A0 ${short(v.a0_sha256)}, not the pinned ${short(pin.a0Sha256)}`);
    for (const p of want) {
      const got = (v.b_sha256 ?? {})[p];
      if (got && got !== pin.poles[p]) hard.push(`the worker loaded ${p} B ${short(got)}, not the pinned ${short(pin.poles[p])}`);
    }
    if (w.ok !== true) soft.push(`the worker status is not ok: ${w.state ?? "?"}`);
  }
  if (pin.isolationAudit) {
    const a = id.audit ?? null;
    found.push(`isolation audit ${a ? `${a.ok ? "passed" : "FAILED"} for serve iteration ${a.iter ?? "?"}${a.summary ? ` (${a.summary.requests} requests, ${a.summary.tokens} tokens, max |d log-prob| ${a.summary.max_logprob_diff})` : ""}` : "none"}`);
    if (!a) soft.push("no isolation audit on the pod (start it with serve.sh AUDIT=1; while the audit runs, vLLM for play is not up yet)");
    else if (a.ok !== true) {
      const why = a.error ?? (a.summary ? `${a.summary.token_mismatch} token and ${a.summary.logprob_mismatch} log-prob mismatches between requests alone and together` : a.state ?? "?");
      const what = a.failed_to_run ? "the isolation audit failed to run" : "the isolation audit failed";
      // another attempt follows on the pod (serve.sh: up to 3, each on a fresh start): not ready yet; the last one refuses
      if (a.final === false) soft.push(`${what} (attempt ${a.attempt ?? "?"} of ${a.attempts ?? "?"}): ${why}; another attempt is running`);
      else hard.push(`${what}${a.attempt ? ` (attempt ${a.attempt} of ${a.attempts})` : ""}: ${why}`);
    }
    else {
      if (id.signature && a.signature !== id.signature) hard.push("the isolation audit was made on other pole files (signature differs)");
      if (w && String(a.iter ?? "") !== String(w.serve_iter ?? "")) soft.push(`the isolation audit is for serve iteration ${a.iter}, the running vLLM is iteration ${w.serve_iter ?? "?"} (a new audit pending)`);
    }
  }
  let spec: ScalingSpec | null = null;
  const sc = h.scaling;
  found.push(`scaling ${sc?.version ?? "none"} (${short(sc?.sha256)})`);
  if (!sc || typeof sc.text !== "string") hard.push(`the mixer reports no scaling spec${sc?.error ? ` (${sc.error})` : ""}: weights would be coefficient x calibration_multiplier`);
  else {
    const textSha = sha256Text(sc.text);
    if (sc.version !== pin.scalingVersion) hard.push(`scaling spec version ${JSON.stringify(sc.version)}, not the pinned ${pin.scalingVersion}`);
    if (sc.sha256 !== pin.scalingSha256 || textSha !== pin.scalingSha256) hard.push(`scaling spec sha256 ${short(sc.sha256)} (text ${short(textSha)}), not the pinned ${short(pin.scalingSha256)}`);
    if (id.scaling && (id.scaling.sha256 !== pin.scalingSha256 || id.scaling.version !== pin.scalingVersion)) hard.push(`the dense config was made with scaling spec ${id.scaling.version} (${short(id.scaling.sha256)}), not the pinned one: restart the server`);
    if (textSha === pin.scalingSha256) {
      try {
        spec = parseScalingSpec(sc.text);
        if (spec.set && spec.set !== pin.set) hard.push(`the scaling spec is for set ${spec.set}, not ${pin.set}`);
        const missing = want.filter((p) => !spec!.poles[p]);
        if (missing.length) hard.push(`the scaling spec has no entry for ${missing.join(", ")}`);
      } catch (e) {
        hard.push(`the scaling spec does not parse: ${(e as Error).message}`);
        spec = null;
      }
    }
  }
  return { found, hard, soft, spec };
}

/** GET <mixer>/health; the body is read on 503 too (the mixer answers 503 with its state when it is not ok) */
export async function fetchMixerHealth(mixer: string, fetchFn: typeof fetch = fetch, timeoutMs = 30_000): Promise<any> {
  const res = await fetchFn(`${mixer.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`GET /health answered HTTP ${res.status} without JSON: ${text.slice(0, 120)}`);
  }
}

/**
 * Every mixed pod against the pin: hard problems (a pinned value differs, or something the study forbids) and soft ones
 * (not ready or not confirmable now: vLLM down, canary not passing, worker restarting, /health unreachable), each
 * prefixed with the pod's name; `unreachable` repeats the soft ones that are only "/health could not be read". Both empty = every pod serves exactly the pinned build.
 */
export async function mixedServedCheck(pods: { name: string; mixer: string | null }[], pin: MixedIdentity, fetchFn: typeof fetch = fetch, timeoutMs = 30_000): Promise<{ hard: string[]; soft: string[]; unreachable: string[] }> {
  const hard: string[] = [], soft: string[] = [], unreachable: string[] = [];
  const mixers = pods.filter((p) => p.mixer);
  if (!mixers.length) hard.push("no pod with a mixer is configured");
  for (const pod of mixers) {
    try {
      const c = mixedIdentityProblems(await fetchMixerHealth(pod.mixer!, fetchFn, timeoutMs), pin);
      hard.push(...c.hard.map((x) => `${pod.name}: ${x}`));
      soft.push(...c.soft.map((x) => `${pod.name}: ${x}`));
    } catch (e) {
      const m = `${pod.name}: GET /health failed (${String((e as Error)?.message ?? e).slice(0, 120)}): the served adapters can't be confirmed`;
      soft.push(m);
      unreachable.push(m);
    }
  }
  return { hard, soft, unreachable };
}

/**
 * Does every mixed pod still serve the pinned build? null = yes; else what differs or could not be confirmed. Used before
 * a paused run resumes (population.ts), so a pod restarted with other files, another spec or a base adapter can't take
 * over a run.
 */
export async function mixedServedProblem(pods: { name: string; mixer: string | null }[], pin: MixedIdentity, fetchFn: typeof fetch = fetch, timeoutMs = 30_000): Promise<string | null> {
  const mixers = pods.filter((p) => p.mixer);
  if (!mixers.length) return "no pod with a mixer is configured";
  for (const pod of mixers) {
    try {
      const c = mixedIdentityProblems(await fetchMixerHealth(pod.mixer!, fetchFn, timeoutMs), pin);
      const all = [...c.hard, ...c.soft];
      if (all.length) return `${pod.name}: ${all.join("; ")}`;
    } catch (e) {
      return `${pod.name}: GET /health failed (${String((e as Error)?.message ?? e).slice(0, 120)}): the served adapters can't be confirmed`;
    }
  }
  return null;
}
