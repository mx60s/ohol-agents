// Serving pods and the study arm, parsed from env (config.ts). No I/O.

/** One serving pod: a vLLM endpoint and, for the mixed arm, its mixer service. */
export interface Pod {
  /** short name, logged with every life pinned to it */
  name: string;
  /** OpenAI-compatible base URL (".../v1") */
  llm: string;
  /** mixer service base URL, or null (a pod without adapters: the control arm) */
  mixer: string | null;
}

export interface PodConfig {
  pods: Pod[];
  /** false = LLM_PODS unset: the single pod is LLM_BASE_URL and calls carry no per-life endpoint */
  explicit: boolean;
}

const trimSlash = (u: string) => u.replace(/\/+$/, "");

/**
 * LLM_PODS = '[{"name":"p1","llm":"https://.../v1","mixer":"https://...:8002"}, ...]'. Unset or empty: one pod
 * named "default" at LLM_BASE_URL with MIXER_URL (or no mixer).
 */
export function parsePods(raw: string | undefined, llmBaseUrl: string, mixerUrl: string | undefined): PodConfig {
  if (!raw || !raw.trim()) {
    return { pods: [{ name: "default", llm: trimSlash(llmBaseUrl), mixer: mixerUrl?.trim() ? trimSlash(mixerUrl.trim()) : null }], explicit: false };
  }
  let arr: unknown;
  try {
    arr = JSON.parse(raw);
  } catch {
    throw new Error("LLM_PODS must be a JSON array of {name, llm, mixer}");
  }
  if (!Array.isArray(arr) || !arr.length) throw new Error("LLM_PODS must be a non-empty JSON array");
  const pods: Pod[] = [];
  for (const p of arr) {
    const name = typeof p?.name === "string" ? p.name.trim() : "";
    const llm = typeof p?.llm === "string" ? trimSlash(p.llm.trim()) : "";
    const mixer = typeof p?.mixer === "string" && p.mixer.trim() ? trimSlash(p.mixer.trim()) : null;
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new Error(`LLM_PODS: bad pod name ${JSON.stringify(p?.name)}`);
    if (!/^https?:\/\//.test(llm)) throw new Error(`LLM_PODS: pod ${name} needs an http(s) "llm" URL`);
    if (mixer && !/^https?:\/\//.test(mixer)) throw new Error(`LLM_PODS: pod ${name} has a bad "mixer" URL`);
    if (pods.some((x) => x.name === name)) throw new Error(`LLM_PODS: pod name ${name} used twice`);
    pods.push({ name, llm, mixer });
  }
  return { pods, explicit: true };
}

export type StudyArm = "mixed" | "control";

/** STUDY_ARM: "mixed" | "control"; unset or empty = no arm (traits recorded only, no per-life routing) */
export function parseStudyArm(raw: string | undefined): StudyArm | null {
  const v = raw?.trim() ?? "";
  if (!v) return null;
  if (v === "mixed" || v === "control") return v;
  throw new Error(`STUDY_ARM=${v}: expected "mixed" or "control"`);
}

/**
 * The control arm's one fixed adapter (CONTROL_ADAPTER, CONTROL_ADAPTER_SOURCE in shared.env): every control life
 * requests the served model `name` instead of LLM_MODEL. The pod serves it as a stock vLLM LoRA (`--lora-modules
 * <name>=<dir>`) built by ~/ohol-traits/serving/scripts/bake_adapter.py from the manifest entry `source` (e.g.
 * "concise/<entry>") with B times the entry's calibration_multiplier (vLLM has no per-request scale). The B hash and
 * the scale are not settings: deploy/study/launch-checks.sh reads them from what the pods serve (the adapter directory
 * is named "<entry>_x<scale>_<B sha256>"), checks them against the setting, and run-world.sh passes them to the world
 * as CONTROL_ADAPTER_B_SHA256 / CONTROL_ADAPTER_SCALE (null here until then). Unset name = none.
 */
export interface ControlAdapter {
  name: string;
  source: string;
  /** sha256 of the published B.safetensors (before scaling), as served; null = not resolved by the launch */
  bSha256: string | null;
  /** the multiplier baked into the served B; null = not resolved by the launch */
  scale: number | null;
}

/** CONTROL_ADAPTER, CONTROL_ADAPTER_SOURCE (+ CONTROL_ADAPTER_B_SHA256, CONTROL_ADAPTER_SCALE from the launch); null when CONTROL_ADAPTER is empty */
export function parseControlAdapter(env: Record<string, string | undefined>): ControlAdapter | null {
  const name = env.CONTROL_ADAPTER?.trim() ?? "";
  if (!name) return null;
  const source = env.CONTROL_ADAPTER_SOURCE?.trim() ?? "";
  const shaRaw = env.CONTROL_ADAPTER_B_SHA256?.trim().toLowerCase() ?? "";
  const scaleRaw = env.CONTROL_ADAPTER_SCALE?.trim() ?? "";
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new Error(`CONTROL_ADAPTER=${name}: expected a served model name ([A-Za-z0-9_.-])`);
  if (name === "base") throw new Error("CONTROL_ADAPTER=base is the base model's name, not an adapter");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source)) throw new Error(`CONTROL_ADAPTER needs CONTROL_ADAPTER_SOURCE, the adapter's manifest key (<kind>/<entry>); got "${source}"`);
  if (shaRaw && !/^[0-9a-f]{64}$/.test(shaRaw)) throw new Error("CONTROL_ADAPTER_B_SHA256 must be 64 hex (set by run-world.sh from the served adapter)");
  const scale = scaleRaw ? Number(scaleRaw) : null;
  if (scale != null && !(Number.isFinite(scale) && scale > 0)) throw new Error(`CONTROL_ADAPTER_SCALE must be > 0; got ${scaleRaw}`);
  return { name, source, bSha256: shaRaw || null, scale };
}
