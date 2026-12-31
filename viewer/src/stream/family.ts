// West 89 has no trait steering. The stable family key is the founder's
// life ID, available before a child is named and across agent slot reuse.
export interface West89Family {
  readonly name: string;
  readonly color: string;
}

const founders = new Map<string, West89Family>([
  ["pilot-v38-89-west:2", { name: "Lagro", color: "#ffc44d" }],
  ["pilot-v38-89-west:3", { name: "Noling", color: "#68cdfb" }],
  ["pilot-v38-89-west:4", { name: "Yoshitake", color: "#ff8986" }],
]);

export function west89Family(lineageId?: string | null): West89Family | null {
  return lineageId ? founders.get(lineageId) ?? null : null;
}

export const west89Families = Array.from(founders.values());
