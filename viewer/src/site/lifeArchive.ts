// A turn log can contain both a think command and a later reflection for that command.
export interface Entry {
  seq: number;
  round: number;
  age?: number;
  t: number;
  tool: string;
  action: string;
  result?: string;
  intent?: string;
  note?: string;
  goal?: string;
  reflection?: string;
  failed?: boolean;
}
export interface Archive {
  lifeId: string;
  agent: string;
  bornAt: number;
  closed: boolean;
  through: number;
  rows: Entry[];
}

export const reader = "https://qwen-colony-logs-k7m4.mvonebers.chatgpt.site/?colony=v38-89-west";
export function matchesLife(doc: Archive, life: { lifeId: string; agentId: string; lifeIndex: number | null; bornAt: number }) {
  return doc.lifeId === life.lifeId && doc.bornAt === life.bornAt && doc.agent === life.agentId + "." + life.lifeIndex;
}

export const groups = {
  move: ["Travel", "#3c7196"],
  object: ["Using objects", "#397257"],
  carry: ["Picking up & dropping", "#b46938"],
  social: ["Speech & gestures", "#904a78"],
  watch: ["Looking around", "#7e7440"],
  care: ["People & gifts", "#377e82"],
  eat: ["Eating", "#b14d40"],
  plan: ["Memory & planning", "#655f95"],
  wait: ["Waiting", "#736962"],
  other: ["Other", "#535a61"],
} as const;

export type Group = keyof typeof groups;
export function category(row: Entry): Group {
  switch (row.tool) {
    case "go": return "move";
    case "use": return /^You picked up\b/i.test(row.result ?? "") ? "carry" : "object";
    case "drop": return "carry";
    case "say": case "emote": return "social";
    case "look": return "watch";
    case "give": case "pick_up_baby": case "use_on_person": return "care";
    case "eat": return "eat";
    case "recall": case "remember": case "set_goal": case "think": case "reflection": return "plan";
    case "wait": return "wait";
    default: return "other";
  }
}

export function allocation(rows: Entry[], unit: "rounds" | "choices") {
  const choices = rows.filter(r => r.tool !== "reflection");
  const counts = new Map<Group, number>();
  let total = 0;
  for (let i = 0; i < choices.length; ++i) {
    const row = choices[i];
    const key = category(row);
    const gap = i + 1 < choices.length ? choices[i + 1].round - row.round : 1;
    // Omit long unobserved intervals. A single recorded choice contributes one round at the end.
    const weight = unit === "choices" || gap > 10 ? 1 : Math.max(0, gap);
    counts.set(key, (counts.get(key) ?? 0) + weight);
    total += weight;
  }
  const parts = Array.from(counts, ([key, n]) => ({ key, n, share: total ? 100*n/total : 0 }))
    .filter(p => p.n > 0).sort((a, b) => b.n - a.n);
  return { total, parts };
}

export type View = "all" | "memories" | "speech" | "reflections";
export function visibleEntries(rows: Entry[], view: View, query: string, group?: Group) {
  const term = query.trim().toLowerCase();
  return rows.filter(r => {
    if (group && (r.tool === "reflection" || category(r) !== group)) return false;
    if (view === "memories" && !r.note) return false;
    if (view === "speech" && r.tool !== "say") return false;
    if (view === "reflections" && r.tool !== "reflection") return false;
    if (!term) return true;
    const fields = view === "memories" ? [r.note] : [r.action, r.tool, r.result, r.intent, r.note, r.goal, r.reflection, String(r.round)];
    return fields.some(f => f?.toLowerCase().includes(term));
  });
}
