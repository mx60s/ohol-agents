import { branches } from "./tech.ts";
import { camp } from "./techCamp.ts";
import { future } from "./techFuture.ts";
import { daily } from "./techLife.ts";

export type Path = { name: string; group: string; keywords?: string; steps: [number, string][] };
const basics: Record<string, string> = {
  "Iron & steel": "Metalwork", Copper: "Metalwork", "Steel tools": "Metalwork",
  Farming: "Farming", "Corn seed": "Farming", "Green beans": "Farming",
  Bread: "Food", Pies: "Food", "Rabbit hunting": "Hunting", Archery: "Weapons",
  Fire: "Crafts", "Kilns & fuel": "Crafts", "Bellows & forge": "Metalwork",
};
const early: Path[] = branches.map(b => ({
  name: b.name === "Farming" ? "Watered field crops" : b.name,
  group: basics[b.name],
  steps: b.steps.map(s => [s.id, s.label]),
}));

export const illustrations = new Map(branches.flatMap(b => b.steps.flatMap(s =>
  s.cropIcon ? [[s.id, s.cropIcon] as const] : [])));

const all = [...early, ...daily, ...camp, ...future];
const order = ["Crafts", "Building", "Farming", "Food", "Hunting", "Weapons", "Animals", "Writing",
  "Clothing", "Health", "Culture", "Metalwork", "Industry", "Engineering", "Transport", "Communication", "Future tech"];
export const catalog = [...new Set([...order, ...all.map(p => p.group)])].map(group => {
  const paths = all.filter(p => p.group === group);
  if (group === "Metalwork") paths.unshift(...paths.splice(paths.findIndex(p => p.name === "Bellows & forge"), 1));
  const title = group === "Building" ? "Housing & building" : group;
  return { group, title, paths, slug: group.toLowerCase().replace(/ /g, "-") };
}).filter(section => section.paths.length > 0);

// Keep late-game paths last in the full tree but easy to reach in the category menu.
export const categories = [...catalog.filter(s => s.group === "Future tech"), ...catalog.filter(s => s.group !== "Future tech")];
