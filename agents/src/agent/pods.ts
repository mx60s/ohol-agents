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
