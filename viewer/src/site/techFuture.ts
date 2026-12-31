import type { Path } from "./techCatalog.ts";

export const future: Path[] = [
  {
    name: "Steel hand tools", group: "Industry",
    steps: [
      [326, "Steel ingot"], [441, "Smithing hammer"], [334, "Steel axe"], [462, "Adze"],
      [455, "Chisel"], [463, "Froe"], [857, "Steel hoe"],
    ],
  },
  {
    name: "Woodworking", group: "Industry",
    steps: [
      [345, "Butt log"], [468, "Wedged froe"], [470, "Boards"], [457, "File blank"],
      [464, "Oiled blank"], [460, "Saw blade"], [461, "Bow saw"],
    ],
  },
  {
    name: "Iron mining", group: "Industry",
    steps: [
      [682, "Hot pick head"], [685, "Pick head"], [666, "Stanchion kit"], [944, "Iron mine"],
      [3130, "Diesel pick body"], [3129, "Fitted pick"], [3128, "Running pick"],
    ],
  },
  {
    name: "Rubber tires", group: "Industry",
    steps: [
      [2136, "Tapped tree"], [2160, "Liquid latex"], [2162, "Sulfured latex"], [2163, "Oiled latex"],
      [2164, "Rubber dough"], [2166, "Raw tire"], [2168, "Cured tire"],
    ],
  },
  {
    name: "Glassmaking", group: "Industry",
    steps: [
      [2558, "Cut glasswort"], [2562, "Plant ash"], [2566, "Soda ash"], [2572, "Soda and lime"],
      [2573, "Glass batch"], [2574, "Molten glass"], [2578, "Cool glass"],
    ],
  },
  {
    name: "Oil drilling", group: "Industry",
    steps: [
      [2297, "Steel pipe"], [2321, "Drilling tube"], [2316, "Drilling tower"], [2314, "Complete rig"],
      [2303, "Firing rig"], [2308, "Pumpjack"], [2334, "Crude oil"],
    ],
  },
  {
    name: "Kerosene", group: "Industry",
    steps: [
      [2335, "Double cylinder"], [2336, "Distilling tower"], [2339, "Distiller"], [2337, "Firing still"],
      [2343, "Kerosene tank"], [2348, "Wick burner"],
    ],
  },
  {
    name: "Deep wells", group: "Engineering",
    steps: [
      [3963, "Ready well site"], [502, "Shovel"], [662, "Shallow well"], [659, "Bucket"],
      [666, "Stanchion kit"], [663, "Deep well"],
    ],
  },
  {
    name: "Steam pumps", group: "Engineering",
    steps: [
      [2213, "Boiler"], [2211, "Cylinder"], [2212, "Piston"], [2228, "Newcomen core"],
      [2229, "Pump tower"], [2220, "Dry pump"], [2224, "Firing pump"], [2344, "Kerosene pump"],
    ],
  },
  {
    name: "Steam engines", group: "Engineering",
    steps: [
      [2239, "Tower stakes"], [2247, "Steam tower"], [2215, "Beam kit"], [2246, "Engine tower"],
      [2243, "Newcomen engine"], [2240, "Steam hammer"],
    ],
  },
  {
    name: "Machine tools", group: "Engineering",
    steps: [
      [2256, "Large pulley"], [2257, "Small pulley"], [2266, "Rubber belt"], [2262, "Pulley drive"],
      [2268, "Bore mechanism"], [2270, "Steam bore"], [2280, "Steam roller"], [2500, "Steam drill"],
    ],
  },
  {
    name: "Precision parts", group: "Engineering",
    steps: [
      [2355, "Lathe head"], [2356, "Lathe mechanism"], [2359, "Steam lathe"], [2372, "Piston"],
      [2371, "Cylinder"], [2368, "Camshaft"], [2369, "Crankshaft"],
    ],
  },
  {
    name: "Diesel engines", group: "Engineering",
    steps: [
      [2375, "Injector"], [2379, "Cylinder head"], [2376, "Piston head"], [2382, "Piston block"],
      [2383, "Crank assembly"], [2385, "Drive assembly"], [2370, "Fuel system"], [2365, "Diesel engine"],
    ],
  },
  {
    name: "Diesel water pumps", group: "Engineering",
    steps: [
      [2296, "Steel rod"], [2297, "Steel pipe"], [2298, "Valve jacket"], [2299, "Pump valve"],
      [2387, "Pump head"], [2388, "Diesel pump"], [2389, "Pumping water"],
    ],
  },
  {
    name: "Irrigation", group: "Engineering",
    steps: [
      [2297, "Steel pipe"], [2365, "Diesel engine"], [4366, "Sprinkler pump"], [4368, "Fueled pump"],
      [4365, "Running pump"],
    ],
  },
  {
    name: "Electric cells", group: "Engineering",
    steps: [
      [2518, "Zinc ingot"], [2529, "Zinc rod"], [2552, "Sulfuric acid"], [2555, "Anode"],
      [2554, "Copper sulfate"], [2490, "Daniell cell"], [2619, "Cell pair"],
    ],
  },
  {
    name: "Electric light", group: "Engineering",
    steps: [
      [2514, "Copper ingot"], [2530, "Copper rod"], [2503, "Draw plate"], [2531, "Copper wire"],
      [2589, "Carbon filament"], [2575, "Blowpipe"], [2556, "Light bulb"],
    ],
  },
  {
    name: "Carts", group: "Transport",
    steps: [
      [434, "Wooden box"], [471, "Sledge"], [473, "Wooden disk"], [474, "Flint drill"],
      [475, "Wheel"], [483, "Wheelbarrow"], [484, "Hand cart"],
    ],
  },
  {
    name: "Horse carts", group: "Transport",
    steps: [
      [767, "Lasso"], [771, "Captured horse"], [772, "Hitched horse"], [773, "Tame horse"],
      [776, "Saddle"], [774, "Saddled horse"], [778, "Horse cart"],
    ],
  },
  {
    name: "Rail carts", group: "Transport",
    steps: [
      [459, "Steel blank"], [1530, "Track kit"], [1512, "East–west rail"], [1513, "North–south rail"],
      [1583, "Crossing"], [1541, "Steel spring"], [1548, "Rail cart kit"],
    ],
  },
  {
    name: "Motorcars", group: "Transport",
    steps: [
      [475, "Wooden wheel"], [2168, "Cured tire"], [2394, "Car frame"], [2365, "Diesel engine"],
      [2343, "Kerosene tank"], [2396, "Running car"],
    ],
  },
  {
    name: "Paved roads", group: "Transport",
    steps: [
      [4379, "Plow kit"], [4377, "Fueled plow"], [4442, "Loading paver"], [4439, "Gravel bucket"],
      [4426, "Paved road"], [4430, "Paved crossing"],
    ],
  },
  {
    name: "Delivery trucks", group: "Transport",
    steps: [
      [4639, "Steel beam"], [4647, "Truck chassis"], [4648, "Diesel chassis"], [4646, "Cab"],
      [4644, "Wooden truck"], [4649, "Painted truck"], [4654, "Delivery truck"],
    ],
  },
  {
    name: "Flight", group: "Transport",
    steps: [
      [2691, "Wing strut"], [2694, "Cloth wing"], [2695, "Sealed wing"], [2696, "Wing pair"],
      [2697, "Propeller"], [2699, "Airplane kit"], [2698, "Running plane"],
    ],
  },
  {
    name: "Signal bells", group: "Communication",
    steps: [
      [685, "Pick head"], [686, "Gold flakes"], [689, "Gold ingot"], [810, "Two ingots"],
      [809, "Tower bell"], [834, "Tower frame"], [835, "Bell tower"],
    ],
  },
  {
    name: "Photography", group: "Communication",
    steps: [
      [3027, "Black box"], [3026, "Spring box"], [3025, "Camera body"], [3028, "Tripod"],
      [2997, "Camera"], [2999, "Loaded camera"], [4798, "Photograph"],
    ],
  },
  {
    name: "Spark radio", group: "Communication",
    steps: [
      [2532, "Copper foil"], [2535, "Capacitor"], [2536, "Copper coil"], [2601, "Spark terminal"],
      [2537, "Short antenna"], [2607, "Transmitter"], [2610, "Powered set"],
    ],
  },
  {
    name: "Radio reception", group: "Communication",
    steps: [
      [2595, "Iron filings"], [2596, "Coherer"], [2600, "Electromagnet"], [2614, "Paired coils"],
      [2619, "Cell pair"], [2621, "Marconi receiver"],
    ],
  },
  {
    name: "AM voice radio", group: "Communication",
    steps: [
      [2641, "Vacuum triode"], [2642, "Microphone"], [2653, "AM transmitter"], [2660, "Powered radio"],
      [2640, "Vacuum diode"], [2645, "Loudspeaker"], [2669, "AM receiver"],
    ],
  },
  {
    name: "Spaceflight · launch site", group: "Future tech", keywords: "rockets spaceflight",
    steps: [
      [2677, "Landing strip"], [5000, "Launch pad"], [4639, "Steel beam"],
      [4987, "Two beams"], [4988, "Three beams"], [4986, "Rocket tower"],
    ],
  },
  {
    name: "Rocket body", group: "Future tech", keywords: "rockets spaceflight",
    steps: [
      [4985, "Stage one"], [4984, "Stage two"], [4983, "Stage three"], [4982, "Stage four"],
      [4981, "Stage five"], [4980, "Stage six"], [4979, "Finless rocket"],
    ],
  },
  {
    name: "Rocket fins & engines", group: "Future tech", keywords: "rockets spaceflight",
    steps: [
      [4977, "Rocket fin"], [4978, "First fin"], [4976, "Engine tube"], [4991, "Rocket fuel"],
      [4992, "Partially fueled engine"], [4993, "Fueled engine"], [4974, "First engine"],
    ],
  },
  {
    name: "Rocket windows & lights", group: "Future tech", keywords: "rockets spaceflight",
    steps: [
      [4968, "Windowless rocket"], [4969, "Rocket window"], [4967, "Plain rocket"],
      [4973, "Red light"], [4972, "Green light"], [4964, "Unpainted rocket"],
    ],
  },
  {
    name: "Rocket launch", group: "Future tech", keywords: "rockets spaceflight",
    steps: [
      [4965, "Partially wired rocket"], [4958, "Unpowered rocket"], [5002, "Orbital alignment coordinates"],
      [4961, "Countdown"], [4959, "Rocket launch"],
    ],
  },
  {
    name: "Aircraft & runways", group: "Future tech", keywords: "airplanes aviation",
    steps: [
      [2696, "Wing pair"], [2697, "Propeller"], [2699, "Airplane kit"], [2704, "Plane on runway"],
      [2705, "Kerosene"], [2703, "Running plane on runway"], [2698, "Running airplane"],
    ],
  },
  {
    name: "Long-range radio", group: "Future tech",
    steps: [
      [2538, "Medium antenna"], [2611, "Medium-frequency transmitter"], [2622, "Medium-frequency receiver"],
      [2539, "Long antenna"], [2612, "Low-frequency transmitter"], [2623, "Low-frequency receiver"],
    ],
  },
  {
    name: "AM broadcasting", group: "Future tech", keywords: "AM radio",
    steps: [
      [2639, "Triode leads"], [2646, "Two vacuum triodes"], [2659, "Medium-frequency transmitter"],
      [2670, "Medium-frequency receiver"], [2656, "Low-frequency transmitter"], [2671, "Low-frequency receiver"],
    ],
  },
];
