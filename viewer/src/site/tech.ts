// Curated highlights in recipe order, checked against ../data/game-data.json.gz.
// All ids are base objects eligible for InventionLog. Deliberately omit stages
// it cannot report (e.g. natural growth, food, or the bloom resting on a rock).
import type { Invention } from "../api-types.ts";

export type Milestone = { id: number; label: string; recipe: string; cropIcon?: number; relatedFirst?: number };
export type Branch = {
  name: string;
  note: string;
  steps: Milestone[];
  related: string[];
  parallel?: boolean;
};

function step(id: number, label: string, recipe: string, options?: Pick<Milestone, "cropIcon" | "relatedFirst">): Milestone {
  return { id, label, recipe, ...options };
}

const steel = step(326, "Steel ingot", "Heat the sealed crucible in a firing forge using tongs. Once it cools, remove the plate and take out the steel.");
const knife = step(560, "Knife", "A short shaft makes a handle for a steel blade. This is the tool bakers need to turn leavened dough into a loaf.");
const dough = step(252, "Dough", "Pour water into a bowl of flour. Fresh dough makes pie crust. Left in the bowl, it can rise for bread.", { relatedFirst: 251 });
const kiln = step(282, "Firing kiln", "Add kindling to an adobe kiln and light it with a firebrand. Leave the kiln open to fire clay pieces, or seal it to make charcoal.", { relatedFirst: 235 });
const forge = step(304, "Firing forge", "A basket delivers charcoal to the forge. A firebrand lights it, giving the smith a short window to work.");
const row = step(213, "Tilled row", "A skewer or hoe can till fertile soil. A deep row takes seeds, pods or tubers, depending on the crop.");
const rabbit = step(180, "Dead rabbit", "Once a baited snare catches a rabbit, take the rabbit from the hole. A flint chip can separate the pelt from the meat.");
const pouch = step(209, "Water pouch", "Sew four pieces of cut rabbit fur together. A pouch can water crops. An empty one can supply the air chamber for bellows.", { relatedFirst: 192 });

export const branches: Branch[] = [
  {
    name: "Iron & steel",
    note: "A smith can turn a glowing iron bloom into wrought iron with a stone. If the bloom cools first, it needs another trip to the forge.",
    steps: [
      step(289, "Ore in tongs", "Wooden tongs hold the iron ore while it goes into the forge."),
      step(308, "Hot iron bloom", "Heat the ore in a firing forge. A cold bloom can go back into the forge in tongs for another try.", { relatedFirst: 310 }),
      step(313, "Wrought iron", "Set the hot bloom on a flat rock and hit it with a stone before it cools. The iron stays on the rock until someone lifts it off."),
      step(319, "Sealed crucible", "Pack wrought iron and charcoal into a clay bowl. A clay plate seals it for firing."),
      steel,
    ],
    related: ["Bellows & forge", "Copper", "Steel tools"],
  },
  {
    name: "Copper",
    note: "Copper and steel share the same forge and clay vessels. A copper ingot starts with malachite and skips the iron bloom entirely.",
    steps: [
      forge,
      step(2506, "Sealed crucible", "Combine malachite and charcoal in a clay bowl, then cover it with a clay plate."),
      step(2511, "Hot crucible", "Use wooden tongs to heat the sealed copper crucible in the forge."),
      step(2508, "Cooled crucible", "After firing, let the crucible cool. The plate still covers the copper inside."),
      step(2514, "Copper ingot", "Uncover the crucible, then take out the ingot. Much later, a powered roller can press it into a copper rod."),
    ],
    related: ["Iron & steel", "Bellows & forge"],
  },
  {
    name: "Steel tools",
    note: "A plain stone can shape the first hammer head. The hammer then makes other tools possible, including the blade a baker needs.",
    steps: [
      steel,
      step(441, "Smithing hammer", "Put a hot steel ingot on a flat rock and strike it with a stone. Fit the cooled hammer head to a short shaft."),
      step(459, "Blade blank", "Repeated hammer blows reshape another hot ingot. Stop at the blade blank and let it cool."),
      step(559, "Steel blade", "A steel file sharpens the blank. Making that file is a separate smithing project."),
      knife,
    ],
    related: ["Iron & steel", "Bread"],
  },
  {
    name: "Farming",
    parallel: true,
    note: "The icons show crops. Each check marks the first watered plot of that crop. The game tracks planting separately from harvesting.",
    steps: [
      step(229, "Wheat", "Plant a wheat seed head in a deep tilled row and add water. Wheat can also be gathered wild, so flour alone tells us little about farms.", { cropIcon: 225, relatedFirst: 225 }),
      step(1110, "Corn", "A teosinte seed head or a saved corn kernel starts the crop. A watered row can grow into a plant with several ears.", { cropIcon: 1113, relatedFirst: 1113 }),
      step(399, "Carrots", "Start with carrot seeds and water the planted row. Leave some carrots in the ground to produce new seed heads.", { cropIcon: 402, relatedFirst: 2742 }),
      step(1142, "Potatoes", "Water a row planted with tubers or split sprouts. The young plants need more soil mounded around them.", { cropIcon: 1147, relatedFirst: 1144 }),
      step(1162, "Beans", "Plant a dry bean pod in a deep tilled row and add water. A bowl of dry beans is a different use for the pod.", { cropIcon: 4787, relatedFirst: 1176 }),
    ],
    related: ["Corn seed", "Green beans", "Bread", "Pies"],
  },
  {
    name: "Corn seed",
    note: "Corn can supply its own seed. A kernel is evidence of preparation for another planting. A first-craft log can’t tell us if it went back into the ground.",
    steps: [
      row,
      step(1109, "Planted corn", "A teosinte seed head starts corn from the wild. Later crops can start from individual kernels."),
      step(1113, "Ear of corn", "Water the row and wait for the plant to mature. Each ear can be picked by hand."),
      step(1115, "Dried ear", "Shuck the ear, then leave it to dry. This preserves a source of seed."),
      step(1119, "Corn kernel", "Loosen a kernel on a dried ear with a flint chip, then take it by hand. Plant it in a fresh deep row to start again."),
    ],
    related: ["Farming", "Green beans"],
  },
  {
    name: "Green beans",
    note: "A dry pod can go into a bowl or into the ground. The planted crop has a short green stage before the pods dry out.",
    steps: [
      step(1101, "Fertile soil", "Gather soil in a basket and empty it on the ground to make a pile for tilling."),
      row,
      step(1161, "Planted beans", "Plant a dry bean pod directly into a deep row. Putting the pod into a bowl leads toward dried bean dishes instead.", { relatedFirst: 1176 }),
      step(1162, "Watered beans", "Add water with a bowl or full pouch. Watch the plants for the green harvest stage."),
      step(4788, "Green harvest", "Gather from green bean plants with a clay bowl. The game records this intermediate bowl before the beans become edible."),
    ],
    related: ["Farming", "Corn seed", "Bellows & forge"],
  },
  {
    name: "Bread",
    note: "An oven and a plate of risen dough still leave one big obstacle. Cutting a raw loaf requires a knife made from steel.",
    steps: [
      dough,
      step(1468, "Risen dough", "Let the dough rise in its bowl, then transfer it to a clay plate."),
      knife,
      step(1469, "Raw loaf", "Use the knife on the plated dough to shape a raw loaf."),
      step(1470, "Baked bread", "Wait for the flames in an adobe oven to die down. Bake the raw loaf in the hot oven. A knife also slices the baked loaf.", { relatedFirst: 249 }),
    ],
    related: ["Steel tools", "Pies", "Farming"],
  },
  {
    name: "Pies",
    note: "Pies offer a shortcut from wheat to a meal. A baker can fill a fresh crust with berries and bake it without a steel knife.",
    steps: [
      step(245, "Bowl of wheat", "Thresh a sheaf with a branch, then scoop up the grain in a clay bowl."),
      step(251, "Flour", "Grind the grain in the bowl with a stone."),
      dough,
      step(264, "Pie crust", "Use fresh dough on a clay plate before the dough rises."),
      step(265, "Raw berry pie", "Fill the crust with a bowl of gooseberries. A hot adobe oven cooks the pie. The edible result falls outside the invention log."),
    ],
    related: ["Bread", "Farming", "Kilns & fuel"],
  },
  {
    name: "Rabbit hunting",
    note: "A snare can supply both food and the fur that makes a forge possible. The last milestone here is still on the skewer.",
    steps: [
      step(160, "Snare", "Tie rope to stakes. A snare can go on an occupied rabbit hole."),
      step(3176, "Baited snare", "Set the snare on a rabbit family hole and add rabbit bait. There is also a separate record for an ordinary hole.", { relatedFirst: 3177 }),
      rabbit,
      step(185, "Skewered rabbit", "Skin the rabbit with a flint chip, pull off the fur and put the meat on a skewer."),
      step(186, "Cooked on skewer", "Roast the skewered rabbit over hot coals. The cook still has to put it down to release the meat from the skewer.", { relatedFirst: 190 }),
    ],
    related: ["Bellows & forge", "Archery"],
  },
  {
    name: "Archery",
    note: "Making a bow and making an arrow are separate discoveries. Loading one into the other leaves a third record.",
    steps: [
      step(140, "Tied skewer", "Bind a skewer with thread to make the shaft of the arrow."),
      step(149, "Headless arrow", "Cut a feather into fletching with a flint chip, then attach it to the tied skewer."),
      step(148, "Arrow", "A flint arrowhead completes the arrow.", { relatedFirst: 134 }),
      step(151, "Yew bow", "String a yew shaft with rope. The bow can be made independently of any arrows."),
      step(152, "Bow and arrow", "Load an arrow into the yew bow. A loaded bow alone tells us nothing about what the hunter hit."),
    ],
    related: ["Rabbit hunting"],
  },
  {
    name: "Fire",
    note: "An ember passes from wood to leaf to tinder. Kindling has to reach the burning tinder before it goes out.",
    steps: [
      step(74, "Bow drill", "Attach a short shaft to a bow drill bow. The drill can be used again after starting a fire."),
      step(75, "Ember shaft", "Use the drill on a long straight shaft."),
      step(77, "Ember leaf", "Touch a leaf to the glowing shaft to pick up the ember."),
      step(78, "Smoldering tinder", "Touch the leaf to juniper tinder, then wait for it to catch flame."),
      step(82, "Fire", "Put kindling on the burning tinder. Once a fire exists, a long straight shaft can carry its flame to a kiln.", { relatedFirst: 248 }),
    ],
    related: ["Kilns & fuel", "Rabbit hunting"],
  },
  {
    name: "Kilns & fuel",
    note: "One more piece of adobe turns an oven into a kiln. Sealing the kiln while it burns makes the charcoal used in a forge.",
    steps: [
      step(127, "Adobe", "Mix clay with a bundle of reeds to make adobe."),
      step(237, "Oven", "Shape a base with a stone and adobe. Add more adobe to finish the oven."),
      kiln,
      step(293, "Sealed kiln", "Place adobe on a firing kiln before the fire goes out."),
      step(298, "Charcoal basket", "Once the sealed kiln cools, remove the seal and take the charcoal with a basket."),
    ],
    related: ["Fire", "Bellows & forge", "Bread"],
  },
  {
    name: "Bellows & forge",
    note: "Pottery, hunting and sewing meet at the forge. A rabbit-fur pouch supplies air and a fired clay nozzle directs it into the kiln.",
    steps: [
      pouch,
      step(287, "Bellows body", "Combine an empty water pouch with wooden tongs to make bellows without a nozzle."),
      step(288, "Bellows", "Use tongs to fire a wet clay nozzle in a kiln. Fit the fired nozzle to the bellows body.", { relatedFirst: 286 }),
      step(303, "Forge", "Fit the bellows to an adobe kiln. They can also be removed again."),
      forge,
    ],
    related: ["Rabbit hunting", "Kilns & fuel", "Copper", "Iron & steel"],
  },
];

// Use object ids only. A similar name, map sighting, prerequisite, or later
// discovery is not evidence that this particular transition was recorded.
export function inventionIndex(records: readonly Invention[]) {
  const byId = new Map<number, Invention>();
  for (const record of records) {
    const id = record.objectId;
    if (id == null) continue;
    const prev = byId.get(id);
    if (!prev || record.t < prev.t) byId.set(id, record);
  }
  return byId;
}
