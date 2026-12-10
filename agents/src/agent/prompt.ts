// System prompt for every agent turn. Two baselines (PROMPT_BASELINE):
// "new" (default): what a first-time human player has, the controls and our
// world's rules, no recipes or strategy; "playbook": game facts a practised
// player knows (numbers checked against our server build, see
// docs/research/ohol-success.md) and a ranked early-game playbook.
// Both end with the action/output format.
//
// It is sent on every call, so keep it tight. It is fully static for a given
// config (no per-turn content), so a provider prompt cache can reuse it; all
// dynamic content goes in the observation, after it.
// Durations are given in TURNS (see turns.ts), never seconds.

import { turnClock, turnsText, type TurnClock } from "./turns.ts";
import { ISSUE_FIELD } from "./tester.ts";
import { EMOTES } from "./reply.ts";
import { requiresThinkingGoal } from "./thinkturn.ts";
import { OBS_LEGACY } from "../config.ts";

/** the prompt additions of the human-parity work; off with OBS_LEGACY=1 (config.ts) */
const PARITY = !OBS_LEGACY;

export interface PromptOptions {
  /** the `craft` macro is available (CRAFT_MACRO=1) */
  craft: boolean;
  /** PROMPT_THINKING_LIMIT=1: the thinking budget in tokens, told in one line at the end (thinkingLimitLine); absent = no line */
  thinkingLimit?: number;
  /** prompted personality (PERSONALITIES): "You are <this>." as the second sentence; empty/absent = none */
  personality?: string;
  /** max steps in an "actions" list (ACTION_LIST_MAX); 1 = single actions only */
  actionListMax?: number;
  /** Speech, goals and memory are actions too. */
  exclusiveActions?: boolean;
  /** The server assigns each new founder a different family surname at birth. */
  assignedFounderSurnames?: boolean;
  followLanguage?: boolean;
  /** the founding families understand each other from the start (mtsFounderLanguagesShared, founder-languages.patch) */
  founderLanguages?: boolean;
  /** In a long think the action has already been selected. */
  thinking?: boolean;
  /** game seconds the server adds to every food pip (FOOD_BONUS_S, see config.ts); default DEFAULT_FOOD_BONUS_S */
  foodBonusS?: number;
  /**
   * PROMPT_BASELINE: "new" (default) = what a first-time human player has: the
   * controls, how time and births work, and our own rules (names, flowers); no
   * recipes, food values, strategy or objective. "playbook" = the earlier
   * prompt: game facts a practised player knows plus a ranked early-game playbook.
   */
  baseline?: "new" | "playbook";
  /** tester mode (TESTER_GOALS set): the reply format gains the optional "issue" field (tester.ts) */
  tester?: boolean;
  /** REMEMBER_WORDING: the "remember" field's words (REMEMBER_FIELD); absent = today's */
  rememberWording?: "examples";
  /** GOAL_WORDING: the "goal" field's words (GOAL_FIELD); absent = today's */
  goalWording?: "owner";
  /** PROMPT_FACTS=1: how things and babies pass between people, after the arms-full line (PROMPT_FACT_LINES) */
  promptFacts?: boolean;
  /** PERSON_NAMES=1: no "#N" player numbers; actions name a person ("person":"NAME" or a flower) */
  personNames?: boolean;
  /** OBS_TRIMS=1: the explanation of YOUR LAST ACTIONS, said once here instead of in every view (historyNoteLine) */
  historyNote?: string;
  /** thinking turns (THINK_TURN=1, thinkturn.ts): the "think" action line; absent = no such action */
  think?: ThinkPromptOptions;
}

export interface ThinkPromptOptions {
  exclusiveActions?: boolean;
  /** rounds the body stands still (THINK_TURNS) */
  turns: number;
  /** THINK_COOLDOWN_TURNS */
  cooldownTurns: number;
  /** THINK_REMEMBER_MAX */
  rememberMax: number;
  /** dangerous-animal alerts are on (DANGER_ALERT_TILES > 0): the animal is one of the urgent things */
  danger: boolean;
}

// --- thinking turns: every piece of text the agent sees about them (owner review: docs/turn-clock.md "Thinking turns")

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/**
 * The urgent events that end a thinking turn: every urgent salient event (salience.ts) an agent aged 3 or more can get,
 * no more (keep in step with salience.ts): food crossing a quarter or starving; its own baby's hungry cry (not while it
 * holds that baby: holding nurses it); giving birth; its mother or child dying near it; a dangerous animal close by
 * (when on); its own wound or sickness appearing; someone starting an attack on it (PJ); a wounding within 5 tiles
 * (the server's notice, or someone's wound appearing).
 */
export function thinkUrgentList(t: ThinkPromptOptions): string {
  return [
    "your food falling low",
    "your baby crying (when not in your arms) or being born",
    "your mother or child dying near you",
    ...(t.danger ? ["a dangerous animal close by"] : []),
    "being wounded or falling sick",
    "someone coming to kill you",
    "someone wounded close by",
  ].join(", ");
}

/** the calm statement about food, on the action line */
export function thinkFoodLine(t: ThinkPromptOptions): string {
  return `You won't run out of food while thinking: ${plural(t.turns, "turn")} is less time than one food pip takes to drain, and low food pulls you out anyway`;
}

/** The "think" line of the action list. */
export function thinkActionLine(t: ThinkPromptOptions): string {
  const when = t.exclusiveActions ? " This is a good thing to do when you need a new goal or are facing a complicated situation." : "";
  const start = `{"type":"think"}  spend this turn thinking.${when} Your body stands still for ${plural(t.turns, "turn")} while the world goes on around you, and you can think far longer than usual. Urgent things pull you out at once (${thinkUrgentList(t)})`;
  if (requiresThinkingGoal(t.exclusiveActions, t.rememberMax)) {
    return `${start}. End your thinking turn by setting a goal. You can keep your current goal if it still fits.`;
  }
  if (t.exclusiveActions) {
    return `${start}. On your next turn you see how far you got. You can end this turn by setting a new goal${t.rememberMax > 0 ? " and/or saving a memory" : ""}.`;
  }
  return `${start}; then on your next turn you see how far you had got, if you had got anywhere. It is good to end it by setting a goal and/or remembering something for later. ${thinkFoodLine(t)}. ${t.cooldownTurns > 0 ? `At most once every ${plural(t.cooldownTurns, "turn")}, and not` : "Not"} when your food is at a quarter or less, you are wounded or sick, your baby needs you, or it is not safe`;
}

export const THINK_QUESTION = "What matters most to you now, and what do you want to accomplish?";

/** The end of the thinking call's user message (after the observation). */
export function thinkSuffix(t: ThinkPromptOptions): string {
  if (requiresThinkingGoal(t.exclusiveActions, t.rememberMax)) {
    return `${THINK_QUESTION}
End this turn by writing what you want to work toward in "goal". If your current goal still fits, repeat it exactly.
Reply with one JSON object. Include "goal". You may also include a short "thought".
{"thought":"optional short conclusion","goal":"your goal or goals and how you plan to achieve them"}`;
  }
  if (t.exclusiveActions) {
    const remember = t.rememberMax > 1 ? `,"remember":["up to ${t.rememberMax} memories"]` : ',"remember":"one memory"';
    return `${THINK_QUESTION}
If your current goal still fits, omit "goal" to keep it.
Reply with one JSON object. Include one or more of the fields below.
{"thought":"one short conclusion","goal":"your goal and how you plan to achieve it"${remember}}`;
  }
  const remember = t.rememberMax > 0 ? `,"remember":"optional: anything you want to remember for later (up to ${plural(t.rememberMax, "thing")})"` : "";
  return `You are spending this turn thinking. Your body stands still for ${plural(t.turns, "turn")} while the world goes on; take as long as you need. You won't run out of food in that time: it is less than one food pip, and anything urgent pulls you out at once. Nothing is done while you think; you act again when you come back. It is good to end by setting a goal${t.rememberMax > 0 ? " and/or remembering something for later" : ""}.
Reply with JSON only: {"thought":"one short sentence","goal":"optional: what you are working on now"${remember}}`;
}

/**
 * PROMPT_FACTS=1 (off by default): one sentence added to the instructions after the arms-full line, true in this game
 * (server.cpp: nothing can be taken from another player's hands, a carried baby included; give puts what you hold, a
 * baby too, on a tile next to the other person, who picks it up)
 */
export const PROMPT_FACT_LINES = {
  anchor: "While you carry a baby your arms are full: put the baby down to pick up or use anything else.",
  passing: "You pass something to another person by putting it down next to them (give does this, also with a baby); nobody can take anything, or a baby, out of someone else's hands.",
  /** the world goes on past the view (after the fixed-things sentence) */
  worldAnchor: "Trees, bushes, big rocks and deposits stay in place.",
  world: "The world goes on far past what you can see; walking there reveals it.",
  /** the exile line, plain that it casts out and does not instruct (in place of the usual one) */
  exile: '"I EXILE YOU" casts the nearest person out: they become an outsider to you and your followers. It punishes; it gives no instructions. "I REDEEM YOU" takes back exiles you or your followers imposed on that person.',
};

/** OBS_TRIMS=1: the explanation of YOUR LAST ACTIONS (observe.ts shortTermNote), once in the system prompt */
export function historyNoteLine(shown: number, yearLines: number, v2: boolean, thoughts = 10, blocks = false): string {
  // OBS_THOUGHTS=0: no thoughts are shown, so none are mentioned
  const and = thoughts > 0 ? ` and last ${thoughts} thoughts` : "";
  const years = yearLines <= 0 ? "" : blocks ? " Your earlier years are summed up under YOUR PAST YEARS." : ` A one-line summary of each past year of this life is kept; the last ${yearLines === 1 ? "one is" : `${yearLines} are`} shown under YOUR PAST YEARS.`;
  return `Under YOUR LAST ACTIONS you see your last ${v2 ? `${shown} or more` : shown} actions${and}; older ones fade unless you chose to remember them.${years}`;
}

/**
 * REMEMBER_WORDING (today by default): the reply format's "remember" field; "examples": the owner's preferred version,
 * which offers kinds of memory as examples, not rules.
 */
export const REMEMBER_FIELD = {
  today: "optional: anything you want to remember, for any reason; it can stay with you for the rest of your life (up to 25 things)",
  examples: "optional: something you want to keep for the rest of your life, in your own words: how to make something, where something is, what you think of someone, what you like, something that surprised you or taught you a lesson, a promise, a long-term hope (up to 25 things)",
} as const;

/** GOAL_WORDING (today by default): the reply format's "goal" field; "owner": the owner's wording (a goal takes a while) */
export const GOAL_FIELD = {
  today: "optional: what you are working on now; change it when you reach it or it no longer applies",
  owner: "optional: what you are working toward; a goal takes more than a few turns to complete. Only set it when your previous goal is out of date",
} as const;

/** REMEMBER_DEDUP=1 (off by default): result lines. A note too close to a kept one replaces it; an exact duplicate changes nothing */
export const REMEMBER_TEXT = {
  already: "already remembered",
  updated: "you already had a note like this; it was updated",
  droppedOldest: "kept; your oldest note was dropped",
};

/** Result lines in YOUR LAST ACTIONS ("think -> ...") and the "not now" lines in the observation. */
export const THINK_TEXT = {
  refusedYoung: "you are too young to think at length (from age 3)",
  refusedHurt: "you are wounded or sick; you can't settle into thought now",
  refusedUnsafe: "it is not safe here to settle into thought",
  refusedBaby: "your baby needs you; you can't settle into thought now",
  refusedHungry: "you are too hungry to settle into thought (your food is at a quarter or less); eat first",
  refusedFull: "you can't settle into thought right now; try again later",
  refusedCooldown: (n: number) => `you thought deeply not long ago; possible again in ${plural(n, "turn")}`,
  kept: (n: number) => `you thought for ${plural(n, "turn")}`,
  interrupted: (n: number, reason: string) => `interrupted after ${plural(n, "turn")}: ${reason}`,
  /** an interrupt with a partial thought: the last complete sentences of it, in the agent's own words */
  interruptedPartial: (n: number, reason: string, excerpt: string) => `interrupted after ${plural(n, "turn")}: ${reason}; you had got this far: "${excerpt}"`,
  /** the recent-thoughts entry for an interrupted thought */
  interruptedThought: (reason: string, excerpt: string) => `(my thinking was interrupted: ${reason}; see the think line) ${excerpt}`,
  /** an interrupt after the reply had come back: it is applied, and this says the turn was cut short */
  cutShort: (n: number, reason: string) => `you thought for ${plural(n, "turn")}, cut short: ${reason}`,
  noCome: "your thoughts did not come together; nothing was kept",
  unreadable: (reason: string) => `your thoughts did not come together (${reason}); nothing was kept`,
  /** one = ACTION_LIST=0 (one action per turn): "the action", never "the actions" */
  notDone: (what: ("say" | "forget" | "actions")[], one = false) => {
    const names = what.map((w) => (w === "say" ? "the words to say" : w === "forget" ? "the memories to forget" : one ? "the action" : "the actions"));
    const singular = names.length === 1 && (what[0] === "say" || (what[0] === "actions" && one));
    return `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]} in your reply ${singular ? "was" : "were"} not done (you were thinking)`;
  },
  rememberCapped: (k: number, dropped: number) => `only ${plural(k, "thing")} can be kept from one thinking turn; ${dropped} more not kept`,
  /** THINK_HINT=1: before "What do you do next?" when thinking is possible this turn */
  hint: `You could spend this turn thinking at length ("think").`,
  /** the observation's line when "think" is not possible this turn (absent when it is, and for children under 3) */
  notNowCooldown: (ago: number, left: number) => `Thinking at length ("think"): not now: you thought deeply ${plural(ago, "turn")} ago; possible again in ${plural(left, "turn")}.`,
  notNowHurt: `Thinking at length ("think"): not now: you are wounded or sick.`,
  notNowUnsafe: `Thinking at length ("think"): not now: it is not safe here.`,
  notNowBaby: `Thinking at length ("think"): not now: your baby needs you.`,
  notNowHungry: `Thinking at length ("think"): not now: you are too hungry (your food is at a quarter or less).`,
};

/** OHOL server.cpp maxSpeechRadius */
export const SPEECH_RADIUS_TILES = 16;

/**
 * The server's per-pip food bonus in game seconds: with mtsNewPlayerFoodBonus=1
 * every life gets newPlayerFoodDecrementSecondsBonus (server/settings: 18).
 */
export const DEFAULT_FOOD_BONUS_S = 18;

/** FOOD_BONUS_S from a config object, tolerating configs without it. */
export function foodBonusOf(cfg: object): number {
  const v = (cfg as { foodBonusS?: unknown }).foodBonusS;
  return typeof v === "number" && v >= 0 ? v : DEFAULT_FOOD_BONUS_S;
}

/**
 * Food drain per pip, GAME seconds (server.cpp computeFoodDecrementTimeSeconds:
 * min 4 + up to 20 by heat, + the per-life bonus). Multiply by timeScale for wall seconds.
 */
export function drainSecondsPerPip(heat: number, bonusS = 0): number {
  const v = 20 * 2 * heat;
  return 4 + (v > 20 ? 20 - (v - 20) : v) + bonusS;
}

/** Game seconds until an unheld newborn starves: it starts with 2 food and dies on the 3rd pip (cold, conservative). */
export function newbornWindowSeconds(bonusS: number): number {
  return 3 * drainSecondsPerPip(0.07, bonusS);
}

function goalGuidance(o: PromptOptions): string {
  const purpose = o.goalWording === "owner" ? "Describe why they matter to you and what success would look like. " : "";
  return `You can put one goal or several goals for the foreseeable future in this field. ${purpose}You can include a detailed plan with several steps, priorities or alternatives.`;
}

const FOLLOW_LANGUAGE_RULE = "To choose a leader from another family, wait until you understand each other’s language well enough.";
const FAMILY_LANGUAGE_RULE = "Each family has its own language. When you spend time in peace near someone from another family, you both gradually learn to understand each other, even in silence.";
/** mtsFounderLanguagesShared=1 (founder-languages.patch): the founding families understand each other from the start */
const FOUNDER_LANGUAGE_RULE = "Each family has its own language, but the founding families, and everyone born into them, have understood each other's languages from the start. When you spend time in peace near someone from another family, you both gradually learn to understand each other, even in silence.";
const familyLanguageRule = (o: PromptOptions) => (o.founderLanguages ? FOUNDER_LANGUAGE_RULE : FAMILY_LANGUAGE_RULE);
const GATE_SHARING_RULE = 'Say "THIS IS YOURS" to make the nearest other person a co-owner of your nearest owned gate. Both must be less than 20 tiles from you.';

/** Every action the model may use, exactly as the parser accepts them (see reply.ts). */
export function actionList(o: PromptOptions): string {
  const P = o.personNames ? '"NAME"' : "ID";
  return [
    PARITY
      ? `{"type":"use","x":X,"y":Y}  use what you hold (or bare hands) on the thing at x,y; empty hands pick up small things. Add "item":"NAME" to use it on that thing inside the Table or Lab Table at x,y (no other container allows this)`
      : `{"type":"use","x":X,"y":Y}  use what you hold (or bare hands) on the thing at x,y; empty hands pick up small things`,
    `{"type":"drop","x":X,"y":Y}  put down what you hold on an empty tile or into a container (omit x,y: next to you)`,
    `{"type":"swap","x":X,"y":Y}  swap what you hold with the thing at x,y`,
    PARITY ? `{"type":"take_out","x":X,"y":Y}  take an item out of a container at x,y: the top one, or add "item":"NAME"` : `{"type":"take_out","x":X,"y":Y}  take an item out of a container at x,y`,
    ...(PARITY ? [`For drop and take_out, "worn":N instead of x,y is the container you wear in clothing slot N (see undress)`] : []),
    `{"type":"eat"}  eat the food you hold, or put on the clothing you hold`,
    o.exclusiveActions
      ? `{"type":"forage","x":X,"y":Y}  eat food in hand first. Otherwise pick and eat food at x,y (omit for nearest), briefly setting down and trying to pick back up whatever you carry, even a baby. When full, you need empty hands and only pick the food to hold`
      : `{"type":"forage","x":X,"y":Y}  walk to that hand-pickable food, pick it and eat it; what you hold comes along, is set down by the food for a moment and picked back up (a baby too). Omit x,y for the nearest`,
    ...(o.craft ? [`{"type":"craft","item":"NAME"}  make an item from things in view: plans the recipe chain and does several steps; reports progress, what's missing, or why it stopped. Repeat to continue`] : []),
    `{"type":"undress","slot":N}  take off clothing: 0 hat, 1 tunic, 2 front shoe, 3 back shoe, 4 bottom, 5 backpack`,
    `{"type":"go","x":X,"y":Y}  walk somewhere${o.promptFacts ? ", including places you cannot see yet" : ""}`,
    `{"type":"pick_up_baby","person":${P}}  pick up and carry a baby or small child`,
    `{"type":"feed","person":${P}}  use what you hold on another person: feed them (a baby only when starving), clothe them`,
    `{"type":"give","person":${P}}  put what you hold${o.exclusiveActions ? " (even a baby)" : ""} down next to another person for them to pick up`,
    o.personNames
      ? `For pick_up_baby, feed and give, "person" is the person's name as you know it, or for someone whose name you don't know, their flower, as in {"type":"give","person":"red poppy"}. Coordinates also work: {"type":"give","x":X,"y":Y}.`
      : o.exclusiveActions
      ? `For pick_up_baby, feed and give, use the number after # as ID. If no ID is shown, replace "person":ID with the person's coordinates, as in {"type":"give","x":X,"y":Y}.`
      : `For pick_up_baby, feed and give, the person is "person":ID or "x":X,"y":Y of where they stand.`,
    `{"type":"jump"}  as a baby: wriggle out of someone's arms`,
    ...(PARITY
      ? [
          `{"type":"emote","name":"WORD"}  show a face or gesture to people near you: ${Object.keys(EMOTES).join(", ")}`,
          `{"type":"command","name":"WORD"}  MOTHER or LEADER: where your mother or your top leader is; PROPERTY: where your property is; ORDER: your leader's last order again; UNFOLLOW: follow no one`,
        ]
      : []),
    ...(o.exclusiveActions ? [
      `{"type":"say","text":"..."}  say these words aloud`,
      `{"type":"goal","text":"..."}  set a goal in your own words. ${goalGuidance(o)} It stays visible. Set one when you have none, reach it or decide it no longer fits.`,
      `{"type":"remember","text":"..."}  save one memory in your own words for the rest of your life (up to 25 memories).${o.rememberWording === "examples" ? " The best memories are things that could still be useful to you years from now, like a lesson, a location or a promise." : ""}`,
      `{"type":"forget","number":N}  let go of one memory by its listed number`,
    ] : []),
    `{"type":"wait","turns":N}  do nothing for 1-4 turns; you are woken early if something important happens${o.exclusiveActions ? ". After you speak to someone, waiting gives them a turn to answer" : ""}`,
    ...(o.think ? [thinkActionLine(o.think)] : []),
    `{"type":"search","what":"<thing>"}  look up how a thing is made, step by step (the game's hint search)`,
  ].map((l) => `- ${l}`).join("\n");
}

/** The reply format and the action list, shared by every baseline. */
function replyFormat(o: PromptOptions, example: boolean): string {
  // Keep capabilities in view without giving the thinker a competing JSON action format.
  if (o.exclusiveActions && o.thinking) return `This is a thinking turn. Reflect on what has happened. On later turns you can move, use or carry things, forage, care for others, speak and look up recipes. On the map, y increases northward.

Your goal stays visible on later turns. ${goalGuidance(o)}`;
  if (o.exclusiveActions) return `Choose one action for this turn from the options below and reply with a JSON object. You may include one short thought.
{"thought":"optional short sentence",${o.tester ? `${ISSUE_FIELD},` : ""}"action":{"type":"...",...}}

Actions (x,y are world coordinates from ${example ? "your observation" : "what you see"}; y grows north):
${actionList(o)}`;
  const listMax = o.actionListMax ?? 1;
  const list = listMax > 1
    ? example
      ? `Instead of "action" you may give "actions": a list of up to ${listMax} actions done back to back at once, like quick clicks, e.g. "actions":[{"type":"swap","x":3,"y":4},{"type":"use","x":5,"y":4}]. The list stops at the first step that fails or when something happens; each step's result is reported. Use it when timing matters (things that burn out or decay fast).\n`
      : `Instead of "action" you may give "actions": a list of up to ${listMax} actions done back to back at once. The list stops at the first step that fails or when something happens; each step's result is reported.\n`
    : "";
  return `Reply with ONE JSON object, nothing else:
{"thought":"one short sentence","goal":"${GOAL_FIELD[o.goalWording ?? "today"]}","say":"optional: words to say now","remember":"${REMEMBER_FIELD[o.rememberWording ?? "today"]}","forget":"optional: the number of a memory to let go (as listed)",${o.tester ? `${ISSUE_FIELD},` : ""}"action":{"type":"...",...}}
${list}
Actions (x,y are world coordinates from ${example ? "your observation" : "what you see"}; y grows north):
${actionList(o)}`;
}

/**
 * The "new player" baseline: what a first-time human has (the screen, the
 * controls, how time and births work) plus our own world's rules. No recipes,
 * food values, strategy or objective; the held-item hints in the observation
 * stand in for the game's own hover hints.
 */
function newPlayerPrompt(clock: TurnClock, o: PromptOptions): string {
  const T = (s: number) => turnsText(s, clock).replace(/^about /, "");
  // OBS_LEGACY reproduces the previously recorded prompt for historical comparisons.
  const archived = !PARITY && !o.exclusiveActions && !o.assignedFounderSurnames && !o.followLanguage;
  const naming = archived ? `"I AM <FIRST> <FAMILY>": an Eve names herself and her family, once, with a family name no family has used before.
- "YOU ARE <FIRST>": names the nameless baby you hold, or a nameless baby within 3 tiles of you, or else the nearest nameless person aged 5 or older within 20 tiles; a first name already used in the family gets a number (AURORA II).` : `${founderNamingRule(o)}
- "YOU ARE <FIRST>" gives a first name to the nameless child you hold. With empty arms it names someone without a first name within 3 tiles, preferably your own child, or else the nearest such person aged 5 or older within 20 tiles. Founders always name themselves. Babies inherit their mother's surname. The game numbers repeated first names automatically.`;
  const basics = o.exclusiveActions ? `How you spend your life is up to you.

A year lasts ${T(60)}. An Eve starts a family at age 14. Everyone else is born into their mother's family and takes its name.

- Before age 3 you need help eating. Someone can feed you when you're starving. From age 1 you can wriggle out of someone's arms.
- At 3 you can feed yourself. Children under 10 walk more slowly. From age 10 you can carry a baby.
- Women aged 14 to 40 can give birth and nurse babies. A baby's food stops draining while she holds it. A fed baby can lie beside you while you work. Its food drains again on the ground.
- Food capacity grows until age 16 and shrinks after 44. Heat and cold make food drain faster. Once you run out of food, the next drain can kill you.

You hold one thing at a time. You walk next to a target automatically. Using one thing on another can change either or both. Trees, bushes, big rocks and deposits stay in place.
${PROMPT_FACT_LINES.anchor}

People within ${SPEECH_RADIUS_TILES} tiles can hear you. Digits are removed from speech, so give directions using landmarks. ${familyLanguageRule(o)} Some phrases have special effects.` : `You will live at most 60 years. Children are born into your family and carry its name. How you spend your life is up to you.

A year passes every ${T(60)}. The first woman of a family, an Eve, appears aged 14; everyone else is born a baby to a woman. Women aged 14 to 40 give birth from time to time.

What you can do depends on your age:
- Under 3: you can't feed yourself; you are fed only while a woman holds you. You can say 1 letter per year of age. From age 1 you can wriggle out of someone's arms.
- From 3: you eat on your own, but your stomach holds only your age + 4 food. Children under 10 walk slower and can't carry a baby. Speech grows from a few letters at 8 to full sentences at 16.
- From 10: you can carry a baby.
- Women aged 14 to 40 have babies, and nurse a baby just by holding it: a held baby's food doesn't drain, and a baby takes other food only when starving. After 44 your stomach shrinks again; at 60 you die.
While you carry a baby your arms are full: put the baby down to pick up or use anything else.

Heat and cold make your food run out faster. If your food runs out, you starve.

Each turn you see your food, warmth and age, what you hold and wear, the people and things near you, and what you hear. You hold one thing at a time. With empty hands you can pick up small things, and you can put down what you hold. Using what you hold on something can change one or both: this is how things are combined and made. Food you hold can be eaten; clothing you hold can be worn. Some things (trees, bushes, big rocks, deposits, piles) are fixed in place and can't be carried. You walk next to a target automatically.

You can say whatever you want; people within ${SPEECH_RADIUS_TILES} tiles of you hear it. Numbers can't be spoken: they are removed. When giving directions to an area, name areas or describe landmarks instead.${archived ? "" : ` ${familyLanguageRule(o)}`} Some phrases also have specific consequences, whenever they are said:`;
  return `You are a person in a world.${o.personality ? ` You are ${o.personality}.` : ""} Everyone else is an independent mind like you. ${basics}
- ${naming}
- "I FOLLOW YOU": the nearest person becomes your leader. ${o.followLanguage ? FOLLOW_LANGUAGE_RULE + " " : ""}"ORDER, <words>": your followers get it as an order when they come within 10 tiles of you or of someone above them who has it.${o.promptFacts ? " Only people who follow you get orders." : ""}
- ${archived ? '"I EXILE YOU": casts the nearest person out of your group. "I REDEEM YOU": takes them back.' : o.promptFacts ? PROMPT_FACT_LINES.exile : '"I EXILE YOU" marks the nearest person as an outsider to you and your followers. "I REDEEM YOU" lifts exiles you or your followers imposed on that person.'}
- ${archived ? '"THIS IS YOURS": gives the nearest person ownership of property you own.' : GATE_SHARING_RULE}
- Holding a weapon, "YOU'RE DEAD": attacks the nearest person. "I JOIN YOU": joins the nearest person in chasing an attacker.
${PARITY ? `- "I TRUST YOU", "I DISTRUST YOU": recorded against the nearest person.` : `- "I TRUST YOU", "I DISTRUST YOU", "I FORGIVE YOU", "CURSE YOU": recorded against the nearest person.`}
- "PEACE" or "WAR", said by someone over 55 to someone over 55 of another family: sets peace or war between the two families.
${archived ? "Phrases with YOU act on the nearest person; a name instead acts on that person (I FOLLOW LUNA EMBER)." : 'To follow a particular person, say "I FOLLOW" followed by their full name.'}
${o.exclusiveActions ? "Once someone has a name, you can't rename them. A stranger whose name you don't know may already have one." : "Name yourself as soon as you appear as an Eve, and name each baby you have while you hold it or stand next to it."}
${PARITY ? "\nSome things can be written on: what you say while holding one is written on it. Picking up a thing with writing, or touching a fixed one, makes you read it aloud.\n" : ""}
${o.personNames ? "Everyone wears a different flower in their hair. Call someone whose name you don't know by their flower." : o.exclusiveActions ? "Everyone wears a flower in their hair." : "Everyone wears a unique flower in their hair that others can see."}

These are only the basics. Everything else about this world is yours to discover.

${replyFormat(o, false)}`;
}

/** The one factual line about the thinking budget (PROMPT_THINKING_LIMIT=1), built from LLM_REASONING_MAX_TOKENS. */
export function thinkingLimitLine(tokens: number): string {
  return `Your thinking before each reply is limited to ${tokens} tokens.`;
}

export function buildSystemPrompt(clock: TurnClock, o: PromptOptions): string {
  let p = buildBaseSystemPrompt(clock, o);
  // PROMPT_FACTS: one sentence after the arms-full line: how things (and babies) pass between people
  if (o.promptFacts) {
    const passing = o.exclusiveActions ? "Nobody can take an item or a baby out of someone else's hands." : PROMPT_FACT_LINES.passing;
    p = p.replace(PROMPT_FACT_LINES.anchor, `${PROMPT_FACT_LINES.anchor} ${passing}`);
    p = p.replace(PROMPT_FACT_LINES.worldAnchor, `${PROMPT_FACT_LINES.worldAnchor} ${PROMPT_FACT_LINES.world}`);
  }
  const withNote = o.historyNote ? `${p}\n\n${o.historyNote}` : p;
  return o.thinkingLimit && o.thinkingLimit > 0 ? `${withNote}\n\n${thinkingLimitLine(o.thinkingLimit)}` : withNote;
}

function buildBaseSystemPrompt(clock: TurnClock, o: PromptOptions): string {
  if ((o.baseline ?? "new") === "new") return newPlayerPrompt(clock, o);
  // "8 turns", "1 turn", "<1 turn"
  const T = (s: number) => turnsText(s, clock).replace(/^about /, "").replace(/^less than 1 turn$/, "<1 turn");
  const bonus = o.foodBonusS ?? DEFAULT_FOOD_BONUS_S;
  const cold = drainSecondsPerPip(0.07, bonus), warm = drainSecondsPerPip(0.5, bonus);
  return `You are a person in One Hour One Life, a survival and civilization game.${o.personality ? ` You are ${o.personality}.` : ""} You control one character; each turn (one of your decisions) you act. Everyone else is an independent mind like you.

One year of life passes every ${T(60)}; you live at most 60 years. Eves appear aged 14; everyone else is born a baby to a woman.

FOOD AND WARMTH
- Food drains 1 pip per ${T(warm)} at the ideal heat 0.5, but 1 pip per ${T(cold)} when naked and cold (heat ~0.07): cold makes you starve ~${(warm / cold).toFixed(1).replace(/\.0$/, "")}x faster. A full adult bar lasts ~${T(20 * cold)} cold, ~${T(20 * warm)} warm. Your observation shows your real rate.
- Food: gooseberry +5 (6 per wild bush; an empty wild bush fruits again ~${T(600)} after you water it with a Bowl of Water or Water Pouch), wild onion +6, wild carrot +7 and burdock +9 (dig with a Sharp Stone), banana +9, cooked rabbit +12, pies 10-22. Each new kind eaten adds bonus food; cravings more.
- These values are for an Eve and her children. Each bite gives less in later generations: gooseberry +4 from generation 3, +3 from 7, +2 from 9, +1 from 14; other food loses as many pips.
- Fire (stand near it), clothing and walls warm you. Jungle and desert run hot, tundra is deadly cold.

BABIES
- A newborn has almost no food: unheld it dies within ~${T(newbornWindowSeconds(bonus))}. Pick it up at once.
- A baby held by a woman aged 14-40 uses no food. A pickup refills the baby only if it is starving (it says "F"), and every pickup costs her 1 food. Men and women over 40 can't nurse.
- A fed baby can lie on a warm tile next to you while you work; pick it up when it says "F". Never stand idle holding a baby while you are hungry: go eat (forage takes the baby along).
- From age 3 children feed themselves but hold only age+4 food: they must stay near food.
- Women 14-40 get a baby about every ${T(120)} (at most 4 living). Children are how your family outlives you.

CAMP PRIORITIES (in order)
1. Stay near water (pond, spring) and berry bushes, with milkweed, reeds and trees in reach. Don't roam: babies are born where you stand.
2. Sharp Stone (Stone on Big Hard Rock): unlocks carrots, burdock, reeds, shafts.
3. Fire, the best warmth: a Fire Bow Drill on a Long Straight Shaft makes an Ember Shaft; a Leaf on the Ember Shaft gives an Ember Leaf; the Ember Leaf on Juniper Tinder makes it smolder, then burn; Kindling (Stone Hatchet on branches) on Burning Tinder makes Fire. Ember Shaft, Ember Leaf and Burning Tinder each go out in ~${T(10)}. A Fire burns down to Hot Coals in ~${T(60)} and the coals to Ashes in ~${T(120)}. Kindling on Fire or Hot Coals keeps it going; Ashes can't be relit. Cook skewered meat on Hot Coals: on open Fire it burns.
4. Clothing: Reed Skirt (Rope on Reed Bundle), later furs.
5. Basket (2 reed bundles); Home Marker (Stone on Skewer) at camp, so children born there know home.
6. Clay bowls (Stone on Clay, fired) for water; then a berry farm (a picked domestic bush needs a Bowl of Soil, then water, to fruit again).

OTHER FACTS
- Speech carries only nearby; babies can say 1-2 letters, children a word, adults a sentence.
- ${familyLanguageRule(o)}
- ${founderNamingRule(o)} Founders always name themselves. A mother can name the baby she holds by saying "YOU ARE <FIRST>". Babies inherit their mother's surname. The game numbers repeated first names automatically.
- Everyone wears a unique flower in their hair that others can see.
- "I FOLLOW YOU" makes someone your leader. ${o.followLanguage ? FOLLOW_LANGUAGE_RULE + " " : ""}${GATE_SHARING_RULE}
- A held item used on a thing transforms one or both. You hold one thing at a time; trees and bushes can't be carried. Walking next to a target is automatic.
- Knowledge dies with you unless you teach, leave tools and buildings, or write.

Shared objective: help build a thriving civilization and advance it over generations, your way. Staying alive and keeping babies alive matters, and so does building things that last.

${replyFormat(o, true)}

If an action fails, read why and try something different.`;
}

/** Last line of ordinary observations, including retries and the launch probe. */
export function decisionQuestion(exclusiveActions = false): string {
  return exclusiveActions ? "Choose one action for this turn from the options above. Reply with a JSON object only." : "What do you do next? Reply with JSON only.";
}

const cache = new Map<string, string>();

function founderNamingRule(o: PromptOptions): string {
  return o.assignedFounderSurnames
    ? 'Each founding Eve starts with a different family surname. She chooses her own first name once by saying "I AM <FIRST>". Use just one word after "I AM".'
    : 'A founding Eve chooses her first name and a new family surname once by saying "I AM <FIRST> <FAMILY>". Each family needs a different surname.';
}

/** The system prompt for this config (cached: identical on every call). */
export function systemPromptFor(cfg: object & ThinkPromptCfg & { craftMacro?: boolean; actionListMax?: number; actionList?: boolean; foodBonusS?: number; promptBaseline?: "new" | "playbook"; assignedFounderSurnames?: boolean; followLanguageFraction?: number; founderLanguagesShared?: boolean; testerGoals?: readonly string[]; promptThinkingLimit?: boolean; llmReasoningCap?: boolean; llmReasoningMaxTokens?: number; rememberWording?: string; goalWording?: string; promptFacts?: boolean; personNames?: boolean; obsTrims?: boolean; obsActions?: number; obsLayout?: string; memoryYears?: boolean; memorySummary?: boolean; memoryYearLines?: number; obsThoughts?: number; memoryYearBlocks?: boolean }, personality?: string | null, who: { child?: boolean; thinking?: boolean; assignedFounderSurnames?: boolean } = {}): string {
  const clock = turnClock(cfg);
  const baseline = cfg.promptBaseline ?? "new";
  // the craft macro is on by default only with the playbook (config.ts does the same). ACTION_LIST=0: one action per
  // turn, so the reply format offers "action" alone (as ACTION_LIST_MAX=1 does)
  const o: PromptOptions = { craft: cfg.craftMacro ?? baseline === "playbook", actionListMax: cfg.actionList === false ? 1 : cfg.actionListMax ?? 4, foodBonusS: foodBonusOf(cfg), baseline };
  if (cfg.exclusiveActions) o.exclusiveActions = true;
  o.followLanguage = (cfg.followLanguageFraction ?? 0) > 0;
  if (cfg.founderLanguagesShared) o.founderLanguages = true;
  o.assignedFounderSurnames = who.assignedFounderSurnames ?? cfg.assignedFounderSurnames;
  if (cfg.testerGoals?.length) o.tester = true;
  if (cfg.rememberWording === "examples") o.rememberWording = "examples";
  if (cfg.goalWording === "owner") o.goalWording = "owner";
  if (cfg.promptFacts) o.promptFacts = true;
  if (cfg.personNames) o.personNames = true;
  if (cfg.obsTrims) o.historyNote = historyNoteLine(cfg.obsActions ?? 30, cfg.memoryYears && !cfg.memorySummary ? Math.max(1, Math.floor(cfg.memoryYearLines ?? 2)) : 0, cfg.obsLayout === "v2", cfg.obsThoughts ?? 10, !!cfg.memoryYearBlocks);
  if (personality) o.personality = personality;
  // the thinking budget line: only when switched on and a token budget is in force
  if (cfg.promptThinkingLimit && cfg.llmReasoningCap !== false && (cfg.llmReasoningMaxTokens ?? 0) > 0) o.thinkingLimit = cfg.llmReasoningMaxTokens;
  // a child under 3 can't think at length: its action list has no think line (one prompt for all children, one for the rest)
  const think = who.child ? null : thinkPromptOptions(cfg);
  if (think) o.think = think;
  if (think && o.exclusiveActions && who.thinking) o.thinking = true;
  const key = `${clock.cycleMs}|${clock.timeScale}|${o.craft}|${o.actionListMax}|${o.foodBonusS}|${o.baseline}|${o.tester === true}|${o.exclusiveActions === true}|${o.thinking === true}|${o.personality ?? ""}|${o.thinkingLimit ?? ""}${o.rememberWording ? `|rw:${o.rememberWording}` : ""}${o.goalWording ? `|gw:${o.goalWording}` : ""}${o.promptFacts ? "|facts" : ""}${o.personNames ? "|names" : ""}${o.historyNote ? `|hn:${o.historyNote}` : ""}${think ? `|think:${think.turns},${think.cooldownTurns},${think.rememberMax},${think.danger}` : ""}`;
  const variant = key + (o.assignedFounderSurnames ? "|assigned-surnames" : "") + (o.followLanguage ? "|follow-language" : "") + (o.founderLanguages ? "|founder-languages" : "");
  let p = cache.get(variant);
  if (!p) cache.set(variant, (p = buildSystemPrompt(clock, o)));
  return p;
}

type ThinkPromptCfg = { exclusiveActions?: boolean; thinkTurn?: boolean; turnClock?: boolean; thinkTurns?: number; thinkCooldownTurns?: number; thinkRememberMax?: number; dangerAlertTiles?: number };

/** the "think" action's prompt options for this config, or null when thinking turns are off (THINK_TURN=0 or no turn clock) */
export function thinkPromptOptions(cfg: ThinkPromptCfg): ThinkPromptOptions | null {
  if (!cfg.thinkTurn || !cfg.turnClock) return null;
  return { ...(cfg.exclusiveActions ? { exclusiveActions: true } : {}), turns: cfg.thinkTurns ?? 3, cooldownTurns: cfg.thinkCooldownTurns ?? 25, rememberMax: cfg.thinkRememberMax ?? 2, danger: (cfg.dangerAlertTiles ?? 5) > 0 };
}
