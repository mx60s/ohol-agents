# The trace format

`TRACE_FORMAT=1` turns an agent's life into one running conversation. Today each turn the agent gets a freshly built
page of about 4,500 tokens and replies with one JSON action. In the trace format it gets a short system prompt and a
tool list once, and then alternating messages: its own tool call, then a message from the world saying what the call
did and what else happened. The switch is off by default (`shared.env`) and on in the pilot (`pilot.env`). With it off
the page format is unchanged, byte for byte.

Why: replaying 457 recorded turns showed that plain Qwen3-32B drops with empty hands and repeats itself far less when
its recent history arrives as real conversation turns instead of a summary on a page (empty-handed drops 11% to 3-4%,
exact repeats 14% to 4%). Two things carry that gain and must not be lost: the latest message always ends with a line
stating hands, food and heat, and each result says plainly what changed.

This document is the specification. Sections 1 to 4 are the owner's design of 9 December 2026 (the mock-up "Lena's
turns as a running conversation"), word for word where text is quoted. The sections after them say how this build
carries it out and where it departs.

The code: `agents/src/agent/trace.ts` (system prompt, tools, request, reply parser, the conversation and its window),
`agents/src/agent/traceview.ts` (the look, the closing line, results as sentences, names, notices, recall) and the
`trace*` methods of `agents/src/agent/agent.ts` (the decision, the tools that are not page actions). The game client
is the same: every tool runs the existing action code (`game/body.ts`), and the life log keeps its raw results.

## 1. System prompt

Sent once and identical every turn, so the model server reads it from its cache. This is the whole of it. Everything
that the page's system prompt said and this one does not arrives when it happens (section 4) or sits in a tool
description.

```
You are a person in a world. Everyone else is an independent mind like you. How you spend your life is up to you.

You hold one thing at a time. The world goes on far past what you can see; walking there reveals it. Everything else about this world is yours to discover.

Each turn you take one action by calling one tool. You may write one short thought before the call. After each action you are told what it did and anything else that happened around you, including anything new that has come into view, then what is in your hands, your food and the heat.

Call look to see everything around you again. look and recall each take your turn.

Over many years, you'll begin to forget things. If something can be useful for years to come, save it with remember. Call recall to bring to mind all of your memories.
```

## 2. Tool list

Qwen's own chat template adds the tool block to the end of the system prompt. The framing sentences belong to the
template; the tool names and descriptions are ours. An adult woman sees 14 tools. Things are named, so most calls need
no coordinates.

| tool | arguments | description |
| --- | --- | --- |
| `look` | none | See the people and things around you, and where you are. |
| `recall` | `topic` (optional) | Look up how a thing is made, and bring back what you know: give the name of a thing as the topic for how it is made and where you have seen one, or a person, or a kind of place such as "water". With no topic, bring to mind all of your memories: what you saved, what you have learned about yourself and the world, your goal and your earlier years. |
| `remember` | `text` | Save one thing you have found out, in your own words, for the rest of your life: a lesson, a location, a promise. Saving something close to a note you already have replaces that note. Plans belong in your goal. |
| `set_goal` | `text` | Set a goal in your own words. It can hold one goal or several, why they matter to you, and what success would look like. Set one when you have none, reach it, or decide it no longer fits. |
| `think` | none | Spend this turn thinking, when you need a new goal or face a complicated situation. Your body stands still for 6 turns while the world goes on, and you can think far longer than usual. Urgent things pull you out at once. End by setting a goal; you can keep your current one if it still fits. |
| `go` | `target`, or `x`, `y` | Walk to a thing or person by name, or to x,y. x,y is a place on the map, not a number of steps. You can walk to places you cannot see yet. |
| `use` | `target`, or `x`, `y` | Use what you hold, or your bare hands, on a thing: name it and the nearest one is used, or give x,y. You walk to it first. Empty hands pick up a small thing, or take the top item out of a container. |
| `drop` | `target`, or `x`, `y` (all optional) | Put down what you hold, next to you. Call it with no arguments for that. To put it somewhere else, give a target or x,y: the target is the container or place it goes to, not the thing you hold. On a tile that already holds a small thing, you swap with it. |
| `eat` | `target` (optional) | Eat the food you hold. With no food in hand, pick and eat the nearest food, or the food you name. When you are full you only pick the food, and you need empty hands for that. |
| `give` | `person` | Give what you hold to another person, by name or flower. A starving baby is fed. Anything else is set down beside them to pick up. |
| `pick_up_baby` | `person` | Pick up and carry a baby or small child, by name or flower. |
| `say` | `text` | Say these words aloud. People within 16 tiles hear you. |
| `emote` | `name` | Show a face or gesture to people near you: happy, mad, angry, sad, devious, joy, blush, hubba, ill, yoohoo, hmph, love, oreally, shock, point, wait, wave, here, upyours. |
| `wait` | `turns` | Do nothing for 1 to 4 turns. You are woken early if something important happens. After you speak to someone, waiting gives them a turn to answer. |

Two tools appear and disappear with age: `jump` ("Wriggle out of the arms of the person carrying you.") is listed
only for babies under 3, and `pick_up_baby` only from age 10. `think` is listed from age 3, because a younger child's
think is always refused (as on the page, where a child under 3 is not offered it), and only when thinking turns are
on. The number of turns in the `think` description is `THINK_TURNS`, and the distance in `say` the server's speech
radius.

## 3. The conversation

The first message opens the window: it stands in for all the turns that have faded. Then each of the agent's messages
is an optional short thought and one tool call, and each of the world's messages says what the call did, what is new
in view, what happened meanwhile, and closes with hands, food and heat. An example, adapted from one life:

```
world
    Your earlier years:
    - Ages 14 to 18: You founded the Kretzschmer family near the Canada Goose Pond, named yourself LENA, learned to make a Sharp Stone, and lived on Wild Onion and Gooseberry.
    - Ages 18 to 23: You had a daughter, LENA II, and a baby, LENA III. You set out to make a Stone Hatchet and got as far as the Sharp Stone twice.

    You are LENA KRETZSCHMER, 23, the first of the Kretzschmer family. You wear a purple lily in your hair.
    You are at (-300, 438) on grassland.
    People: LENA II (your daughter, 4, orange iris in hair) 8 tiles east, walking. LENA III (your baby, 1, blue milkweed in hair) on the ground beside you, full. A woman, 23, with a white poppy, 9 tiles west.
    Close by: Stone 1 north. Big Hard Rock 5 south-east. Wild Onion 4 north-east. Maple Tree with a branch 2 south. Tule Reeds 2 north-west.
    Water: Canada Goose Pond 2 north-west.
    You are cold. You will get hungrier a little faster until you're not anymore. You will remember this.

    Hands: empty. Food: 13 of 20. Heat: very cold.

Lena
    The Stone is right there. I will pick it up.
    use {"target": "Stone"}

world
    You walked 1 tile and picked up the Stone.

    Hands: Stone. Food: 13 of 20. Heat: very cold.

Lena
    I am getting hungry. The Wild Onion is close.
    eat {"target": "Wild Onion"}

world
    You walked 4 tiles to (-298, 435) and ate a Wild Onion. You set the Stone down to eat and picked it back up.
    Now in view: Wild Onion 3 north-east. Gooseberry 5 south-east.
    Meanwhile: the woman with the white poppy put a Basket down 6 tiles west.

    Hands: Stone. Food: 19 of 20. Heat: very cold.

Lena
    What do I still need for the hatchet, and where was that rock?
    recall {"topic": "Stone Hatchet"}

world
    Stone Hatchet. You have not made one.
    How it is made (you looked this up at 22):
    - Stone on Big Hard Rock: you get Sharp Stone
    - bare hands on Maple Tree (with branch): you get Straight Branch
    - Sharp Stone on Straight Branch: it becomes Long Straight Shaft
    - Sharp Stone on Long Straight Shaft: it becomes Short Shaft
    - bare hands on Milkweed: you get Milkweed Stalk
    - Milkweed Stalk on another Milkweed Stalk: it becomes Thread
    - Thread on another Thread: it becomes Rope
    - Rope on Short Shaft: it becomes Tied Short Shaft
    - Sharp Stone on Tied Short Shaft: it becomes Stone Hatchet
    Your notes: 2. A Sharp Stone does nothing on a Maple Tree with a branch. Bare hands get the branch.
    Where you have seen the parts: Big Hard Rock at (-297, 442). Maple Tree with a branch at (-300, 436). Milkweed at (-300, 447).

    Hands: Stone. Food: 19 of 20. Heat: very cold.

Lena
    Stone on the Big Hard Rock first.
    use {"target": "Big Hard Rock"}

world
    You walked 7 tiles to (-297, 441) and struck the Stone on the Big Hard Rock. It became a Sharp Stone.
    Now in view: Milkweed 6 north.
    Meanwhile: Your baby LENA III is crying with hunger, 4 tiles south-west. Pick her up to feed her.

    Hands: Sharp Stone. Food: 19 of 20. Heat: very cold.

Lena
    She is hungry. I will leave the Sharp Stone here and go to her.
    drop {}

world
    You put the Sharp Stone down at (-297, 440).

    Hands: empty. Food: 19 of 20. Heat: very cold.

Lena
    pick_up_baby {"person": "LENA III"}

world
    You walked 4 tiles to (-300, 438) and picked up LENA III. She was hungry and fed, and is full now. On the ground she stays full for about 6 turns. The pick-up cost you 1 food.

    Hands: LENA III (your baby). Food: 18 of 20. Heat: very cold.

Lena
    She is fed. I will set her down and go back for the Sharp Stone.
    drop {}

world
    You set LENA III down at (-300, 438).

    Hands: empty. Food: 18 of 20. Heat: very cold.

Lena
    Before I walk off, who is near her?
    look {}

world
    You are at (-300, 438) on grassland.
    People: LENA III (your baby, 1) on the ground beside you, full for about 6 turns. LENA II (your daughter, 4) 6 tiles east, standing still. A woman, 23, with a white poppy, 10 tiles west, carrying a girl, 3, with an orange tulip.
    Close by: Sharp Stone 4 north-east, where you left it. Big Hard Rock 5 north-east. Maple Tree with a branch 2 south. Tule Reeds 2 north-west. Wild Onion 6 north-east.
    Water: Canada Goose Pond 2 north-west.

    Hands: empty. Food: 18 of 20. Heat: very cold.
```

A refused action reads as a plain sentence:

```
Lena
    I need to set my daughter down to free my hands.
    drop {}

world
    Nothing happened: your hands are already empty.

    Hands: empty. Food: 18 of 20. Heat: very cold.
```

## 4. Told when it happens

None of this is in the system prompt. Each line arrives once, as part of that turn's message, and is saved to her
memories automatically, so recall brings it back. A line that is saved says so: it ends with "You will remember this."
(added after the mock-up, at the owner's request; the rule is under "The world's message"). The table shows the lines
without that sentence. The hunger lines are the exception: they come each time her food
falls to that level again, and are not saved. They are worded from her food at the moment of the message: if she has
eaten since it fell (her own eat, or the reflex's meal), the line of the band she is in now is told, or none.

| when | the line |
| --- | --- |
| At birth | You were born to LENA of the Kretzschmer family, and you take its name. You are a baby. Until you are 3 you need someone to feed you. Cry F when you are hungry. |
| A founder's start | You are the first of the Kretzschmer family. Choose your first name by saying "I AM" and one word. |
| Every birthday | You are now 7. |
| Turning 1 | You are now 1. You can wriggle out of someone's arms. |
| Turning 3 | You are now 3. You can feed yourself. You will walk slowly until you are 10. |
| Turning 10 | You are now 10. You walk at full speed, and you can carry a baby. |
| Turning 14 (women) | You are now 14, and can give birth to children. |
| Turning 40 (women) | You are now 40. You can no longer give birth or nurse a baby. (added after the mock-up, at the owner's request; the server's rule is 14 to 40) |
| First birth | You gave birth to a baby girl. Name her by saying "YOU ARE" and one word while you hold her. Her food stops draining while you hold her. Once fed she can lie beside you while you work; on the ground her food drains again, and she cries F when hungry. |
| A later birth (not saved) | You gave birth to a baby girl. Name her by saying "YOU ARE" and one word while you hold her. |
| A baby that was born and died before she could be told (not saved) | You gave birth to a baby girl. She died straight away. |
| Carrying a baby | Your arms are full while you carry her. Put her down to pick up or use anything else. |
| Capacity changes | You can now hold 20 food, up from 19. |
| Getting cold or hot | You are cold. You will get hungrier a little faster until you're not anymore. |
| Back to normal | You are no longer cold. |
| Food falling to half (added after the first run on the real model, where nobody ate) | You are getting hungry: your food is down to 10 of 20. eat picks and eats the nearest food. |
| Food falling to a quarter | You are very hungry: 5 of 20. Eat now. |
| Food at the last pips | You are starving: 2 of 20. Eat now. (Then the reflex eats for her if food is in reach, and its result says so.) |
| A baby's food dropping to 2 or lower (added after the second run, where both babies starved) | You are hungry: your food is down to 2 of 5. Cry F so someone feeds you. (At 1 or 0: You are starving: 1 of 5. Cry F so someone feeds you. A baby with more food than 2 is told nothing: a pick-up would not feed it.) |
| Speech cut at her age (added; part of the result, every time) | You said: "IT'S GETTING VERY COLD. DO YOU KNOW HOW WE CAN FIND SHELTER". You can say about 59 letters at a time at your age. |
| Saying a number | Numbers cannot be spoken. Your words came out as "MEET ME AT THE POND". Use landmarks. |
| A foreign speaker | You could not understand her words. Spending time near her will teach you both. |
| Making a weapon | see "Two notices checked against the game" |
| Something to write on | see "Two notices checked against the game" |

### Two notices checked against the game

The mock-up's writing and weapon lines were drafts to be checked. Both were partly wrong, and the notices are worded
to be true of this server (the Phex build in `.ohol-build`, with our patches; none of the patches touches either).

**Writing.** Draft: "This can be written on. What you say while holding it is written on it, and whoever picks it up
reads it aloud." What the server does (`server.cpp`, the SAY handler for a held object marked `&writable`, and
`forcePlayerToRead`): only three held things are writable, Blank Paper with Charcoal, Blank Map with Charcoal and a
camera (which takes a photo, not words). No separate writing tool is needed at the moment of writing: the paper is
writable because a Charcoal Pencil was already used on Blank Paper to make it. The first thing said while holding it
is stored on it, and the paper becomes Written Paper, which takes no more writing. Whoever later picks it up, unless
they already hold a written or writable thing, is made to say the words aloud. So "what you say is written on it" is
true once only. The notice:

> This can be written on. The next thing you say while holding it is written on it, once. Whoever picks it up later reads it aloud.

**Weapons.** Draft: "You hold a weapon. Saying "YOU'RE DEAD" attacks the nearest person." What the server does
(`settings/youKillPhrases.ini`, `tryToStartKill`, `addKillState`): the weapons a person can hold are the Knife, the Bow
and Arrow and the War Sword (objects with `deadlyDistance` above 0). Said while holding one, "YOU'RE DEAD" picks the
nearest other person within 20 tiles and starts an attack on them. It is not a blow. The blow lands only after 12
game seconds (5 turns), and only if the attacker is then within the weapon's reach with a clear line, and enough
people have joined: two thirds of the people aged 9 or more within 30 tiles of the target, or one if the target has
more enemies than allies or killed someone in the last minute. The target is warned and can walk away; the attack
ends if the attacker stops holding the weapon. Joining an attack is one of the things left out (below), so the notice
says what decides it without teaching the phrase:

> You hold a weapon. Saying "YOU'RE DEAD" starts an attack on the nearest person. The blow lands after about 5 turns, if you are still within reach of them and most of the people near them are on your side. They can run, and the attack ends if you put the weapon down.

## Left out for now

Following, orders, exile and redeeming, trust and distrust, peace and war, joining a chase, sharing a gate. Agents are
not told about any of them. The game still honours the phrases, so someone who happens to say "I FOLLOW YOU" would
still gain a leader, and nothing in the harness blocks them.

Renaming rules, and "nobody can take a thing out of someone's hands". These become the refusal an agent gets when it
tries.

"Trees, bushes, big rocks and deposits stay in place", "you walk next to a target automatically", "using one thing on
another can change either or both". The first is the refusal when she tries to pick one up. The other two are in the
use description and visible in every result.

The flower rule. look shows each stranger's flower, and the tools say "by name or flower".

## Tools removed, and where each went

- forage and eat are one tool, eat. It eats what she holds, or picks and eats food nearby.
- swap is part of drop. Dropping onto a tile that holds a small thing swaps with it.
- take_out is part of use. Empty hands on a container take the top item.
- feed is part of give. Giving food to a starving baby feeds it. This loses one thing: feeding a hungry adult
  directly. The food is set beside them instead.
- forget is gone. With more room for memories and near-repeats replaced automatically, there is little reason to
  delete one.
- search is part of recall. Recalling a thing gives how it is made, her notes on it and where she has seen the parts.
- command is gone. Where her mother is comes back through recall ("mother"). Leaving a leader would need a spoken
  phrase; that is not designed yet.
- undress and wearing clothes are left out for now. Nobody in either pilot has worn anything.

## Design choices

- Things are named, not pointed at. use, eat, drop and go take the name of a thing and act on the nearest one.
  Coordinates still work, and recall gives them for places further off.
- New things in view are reported whenever they appear, whether she walked or someone else brought them. Only what is
  new is listed; look gives the full picture again.
- Hands are on the closing line with food and heat, because acting with empty hands was the most common mistake.
- look and recall each take the turn. That keeps one model call per round.
- Memories have no stated limit. A ceiling of 100 sits behind it (`MEMORY_MAX_ENTRIES=100` in `pilot.env`); a note
  close to an existing one replaces it (`REMEMBER_DEDUP=1`).
- The goal is not shown each turn. It comes back with recall.
- "Meanwhile" is limited to speech she can hear, her own children, and anything done to her.

# How this build carries it out

## Settings

| setting | default | pilot | what it does |
| --- | --- | --- | --- |
| `TRACE_FORMAT` | 0 | 1 | the trace format instead of the page. Needs `EXCLUSIVE_ACTIONS=1` and `PERSON_NAMES=1` |
| `TRACE_TURNS_MAX` | 75 | 75 | turns (a call and its result) the conversation may hold |
| `TRACE_TURNS_KEEP` | 50 | 50 | turns left after the oldest are dropped |
| `TRACE_OTHERS_ACTIONS` | 0 | 0 | "Meanwhile" also says what each other person in view just did, one clause each |
| `TRACE_TOOL_CHOICE` | none | none | `none`: the call comes back as text and is read here; `auto`: the server's hermes parser returns `tool_calls` |
| `TRACE_TOOL_RESPONSE` | 1 | 1 | results are sent inside `<tool_response>` tags; 0 = as plain user messages |
| `TRACE_THOUGHT` | text | required | `text`: the thought is plain text before the call, and optional; `required`: the same, but the grammar requires it before every call; `arg`: a `thought` argument on every tool |
| `MEMORY_MAX_ENTRIES` | 25 | 100 | the ceiling behind "no stated limit" |
| `LLM_SIDE_MODEL` | empty | empty | a model name on the life's own pod for the year lines, the year blocks and the thinking call (see "Which model answers which call"); empty = the life's own model |

All of them are in the resume check: a run recorded with one value is not resumed with another.

## Names

use, eat, drop and go take `target`, a name, or `x`, `y`. If both are given the name wins, unless a thing of that name
is at the coordinates (in the first run on the real model the coordinates sent with a name were usually her own
tile). For go, when the name then fits nothing, the refusal says that the coordinates were not used:
`Nothing happened: you see nothing called "ARIA" here and remember none; close by: Stone 1 south; the x and y sent
with the name were not used: to walk to a place, give x and y alone.` (In the pilot on a fine-tuned model a founder
sent `go {"target": "ARIA", "x": 4, "y": -300}`.) `use` no longer takes `item`: the mock-up had it for taking a named item out of a container, and the model put
the thing it held there instead (73 of 186 uses), which made the harness look for a container. Taking a named item
out can come back under a clearer name. A name is resolved when the action runs, against what is in view then:

1. The nearest thing in view whose name it is. Case, a leading "the" or "a", a plural "s" and a bracketed part are
   ignored: "stone" is a Stone, "Maple Tree" is a Maple Tree (with branch).
2. For go only: a person in view by the name she knows them by.
3. Otherwise the nearest thing whose name contains all the words, if those things share one name: "rock" finds the
   Big Hard Rock when it is the only kind of rock in view.
4. If the words fit things of different names, nothing is chosen and the result lists them:
   `Nothing happened: "stone" could be Sharp Stone 2 north or Stone Hatchet 4 east; use the full name.`
5. For go only: the nearest place she has seen such a thing; then a person in view by any other words (a flower);
   then the place she last saw a person she knows by that name. This is how she walks to places out of view. A word
   that is both a thing and a flower ("Milkweed") is the thing; "blue milkweed" is the person wearing it.
6. For use and drop, a thing she has seen but that is not in view is refused with its place:
   `Nothing happened: no Milkweed is in view; you last saw one at (-300, 447), 9 tiles south; walk there with go.`
7. A name that fits nothing is refused, and the result says what is near instead:
   `Nothing happened: you see nothing called "Unicorn" here and remember none; close by: Stone 1 north, Big Hard Rock 5 south-east.`

For drop, a target that names what she holds is not a place: it is a plain drop next to her. (In the second run on
the real model 41 of 68 drops named the thing in hand, and the harness looked for a place called that.) The thing in
her hands by its name, or the baby in her arms by name, by flower or as "your baby". Only when a container in view has
a name the words also fit, and the words are not the full name of what she holds, is the container meant.

"ground", "floor", "here", "down", "beside you", "beside me", "next to me" as a drop's target are a plain drop too.

pick_up_baby with the name of a thing: `Nothing happened: pick_up_baby is only for a baby or a small child. The Sharp
Stone is a thing: use picks up a thing.`

After a use that does nothing on its target, one line follows the result, at most once every 5 rounds for each
person: `recall "Big Hard Rock" shows how a thing is made.` (the target's name). In the third run 347 of 487 uses
failed that way and recall was called 3 times.

Her own child can be named as the look calls her: "your baby", "my baby", "baby", "my daughter", "my son", "my child"
work in pick_up_baby, give, go and drop. Her own child in view comes first; "baby" with none of her own in view is the
one baby in view. If several fit, none is chosen and the result says which there are:
`Nothing happened: "your baby" fits more than one person: ELIRA, your baby boy with the blue iris; say which.`

The harness never guesses. A person is found as on the page (`PERSON_NAMES`), with one addition: a name given without
the family name ("LENA III" for LENA III KRETZSCHMER) is that one person even when another name begins the same way.
In the messages people of her own family are called by their own names, without the family name.

eat with a `target` looks among the food she can pick by hand, then says why not if the thing named is no food.

## The world's message

In order: what her action did; the notices due; `Now in view:`; `Meanwhile:`; a nudge if one is due; a blank line;
the closing line.

- **What the action did** is the existing result (kept as it is in the life log and the events), reworded as a
  sentence. A walk comes first: "You walked 7 tiles to (-297, 441) and ...". A result that did nothing begins
  "Nothing happened:" and gives the reason. A result this layer has no wording for is passed on as a sentence.
- **The notices due** follow, one line each. A notice that is kept for her recall (every line of section 4 except the
  hunger lines, a later birth, a baby that died at once, "You are no longer cold." and the fading of the baby years)
  ends with one more sentence, so she knows it was saved for her: "You are now 7. You will remember this." If several
  kept lines come in one message the sentence is said once, after the last of them, as "You will remember these.":
  "You are now 14, and can give birth to children." then "You can now hold 20 food, up from 19. You will remember
  these." A kept line that replaces an earlier one (her age, her food capacity, the length of her speech) is treated
  the same. The length of her speech is kept from the result of a say that was cut. That result says what was said
  and the limit every time, but carries the sentence, and counts among the kept lines of its message, only when the
  number of letters differs from the one she was last told: the first cut, and again each time the limit has grown:
  `You said: "...". You can say about 59 letters at a time at your age. You will remember this.` The sentence is not
  part of what recall gives back. The results of her own
  remember and set_goal are unchanged.
- **A birth** is told from the world, not from the game's event alone: only for a live baby of hers (under 3) that she
  has not been told of. The children she knows of are saved with the conversation. After a restart or a reconnect the
  game shows her every living child again, and in one run a mother of a six-year-old was told "You gave birth to a
  baby girl." on the first message after a restart; no baby had been born. A baby that was born and died before her
  next message is told as both ("You gave birth to a baby girl. She died straight away."), and the death follows in
  Meanwhile with its cause and its grave when she saw it.
- **Now in view** lists the people in view now who were not at her last message, and of the things newly in view the
  kinds she has not been told of in this window (by a look or an earlier Now in view), nearest first, at most five
  ("3 Wild Onion, nearest 4 north-east."), then how many more kinds there are. A thing she put down herself is said
  when she comes back in sight of it ("Sharp Stone 4 north-east, where you left it."), not when she has just put it
  down. After a look nothing is new.
- **Meanwhile** has the lines about hungry babies (below), the words she heard (with who and where), what her own
  children did, anything done to her, and the other alerts the page shows under JUST HAPPENED (a dangerous animal, a
  death nearby). A dangerous animal is told from where she stands when the message is built ("A wolf is 5 tiles away,
  to the south-east."), or "A wolf came near and is out of sight now." A death in sight reads "Your baby ELIRA died.
  She starved. A grave marks the spot, 4 tiles south-west."; the grave the game puts there is not told as something
  the dead person put down.
- **The closing line** is always `Hands: ... Food: N of M. Heat: ...`, built from the game state at that moment.

### go

- One go walks at most 20 tiles (`GO_MAX_TILES` in `agent.ts`), then reports: "You walked 20 tiles toward (0, -1).
  464 tiles to go." In the first runs a walk covered 4 to 5 tiles a round, so that is about 4 rounds, the length of
  the longest wait. (In the second run a founder sent `go {"x":0,"y":-1}`, apparently meaning one step, and walked 71
  tiles in one call.)
- Arriving at a thing that cannot be walked on is an arrival: "You walked 8 tiles to the Canada Goose Pond with Egg.
  You are next to it, at (-311, 480)."
- A walk cut short: "You walked 12 tiles toward (0, -1) and stopped. A wolf is 5 tiles away, to the south-east. 452
  tiles to go." A dangerous animal within `DANGER_ALERT_TILES` (5) of where she is on her walk stops it, and again when
  it is 2 tiles closer. Her place on a walk under way is reckoned from her walking speed; before, the distance was
  taken from the end of the leg she was walking (up to 15 tiles ahead), so the warnings came for animals near that
  point and gave its distance to them.
- A wound on the way: "You walked 26 tiles toward (0, -1) and stopped. A Wolf wounded you (Bite Wound). 438 tiles to go."
- An animal the way passed with no way around is one sentence: "Your way passed within 2 tiles of a Wolf."
- A go to a person who walked on meanwhile: "You walked 8 tiles to where LENA II was, at (8, 0). She is now 7 tiles
  north."

### A hungry baby

A baby under 3 is hungry when its food is 2 or lower: the level at which a woman of 14 to 40 feeds it by picking it up
(the server's `babyFeedingLevel`, 2). Where that comes from, best first: the baby's own food as its own client was told
it, when the baby is one of the minds in the same process (the hook `foodOf`; the game shows nobody another's food, so
this is the harness speaking for the crying a mother would hear); else, for her own baby, her estimate from her last
pick-up (`agents/src/agent/babycare.ts`); else a food cry heard from it ("F", "FE", "FEE", "FOOD").

- For its mother the start of a hungry spell is an urgent event, as her baby crying out of her arms is on the page: it
  ends her wait early and pulls her out of a thinking turn, once per spell (a spell ends when the baby is fed or
  picked up by a woman who can nurse). The repeats below are lines only and interrupt nothing.
- When the baby's food is known (its mind runs in the same process), hunger is said from that food alone. A fed baby
  that says "F" is not hungry: its mother reads `LENA III said "F", 2 tiles east. She is not hungry.`, others read it
  as speech, and it is no event (it ends no wait and stops no walk). Only when the food cannot be known does a food cry
  count, worded as a cry: "Your baby ELIRA is crying for food, 2 tiles east. Pick her up to feed her." (In the third
  run a fed baby said "F" every turn; her mother was told she was crying with hunger and picked her up three times
  for "She is full and will not feed right now".)
- A baby that has been fed is told once: "You were fed: your food is 4 of 4. You are not hungry now, and crying F will
  not get you more."
- Her own baby: told in Meanwhile when it becomes hungry, wherever she is, and again every 3 rounds while it stays
  hungry within hearing (16 tiles): "Your baby ELIRA is crying with hunger, 3 tiles north. Pick her up to feed her."
  Out of hearing the first telling reads "Your baby ELIRA is hungry, 20 tiles north. Pick her up to feed her."
- Any other adult (14 or older) within hearing, every 5 rounds: "ELIRA is crying with hunger, 5 tiles east."
- Any sound a hungry baby makes (a word, a face such as "ill") is told as that crying at once, to everyone who gets
  these lines, and is not quoted.
- When her estimate of how long her baby stays full on the ground runs out, once per time she sets it down: "ELIRA has
  been on the ground for about 20 turns and will be getting hungry." (The estimate was never counted down in trace
  mode before this: the look said "full for about 20 turns" for as long as the baby lay there.)
- The look says "crying with hunger" for a hungry baby.
- Naming: "You said "YOU ARE ELIRA". You named your baby ELIRA. She is on the ground 1 tile east, not in your arms."

### A founder's first name

A founder starts with a family name the game gave her and no first name, and is told `Choose your first name by saying
"I AM" and one word.` The game (our patch `server/patches/zzz-founder-names.patch`, `mtsSpokenFounderFirst`) names her
only when her whole line is `I AM` and one word of up to 16 letters, with nothing after it. Case and spacing are made
exact when a line is sent (`Body.say` sends upper case with single spaces), so `i am  aoi` names her. Punctuation at
the end is not: `I AM AOI.` reaches the game with its full stop and names nobody. Two things, in the trace format and
only for a founder whose family name was assigned (`OHOL_SETTING_mtsAssignFounderSurnames=1`, the pilot's setting):

- A line that is the naming form but for punctuation at its end (`I am Aoi.`, `I AM AOI!`) is sent to the game as
  `I AM AOI`, so it names her. Her result shows her words as she said them, as for the exact form:
  `You said "I AM AOI.".` The life log's result keeps both: `said "I AM AOI." (sent to the game as "I AM AOI", the form
  that names a founder)`. Nothing else is read as naming: `Hello, I am Alina.` or `My name is Sabine, daughter of the
  Kretzschmer` is a greeting, goes to the game as she said it, and names nobody.
- When her line begins with `I AM` and she still has no first name afterwards (a bare `I AM`, or `I AM ALINA OF THE
  LAGRO`), one line follows the result: `That did not name you. Say "I AM" and one word.` After a line the game could
  take for naming the harness waits for its answer first (up to 1.5 game seconds, as for the other phrases). Other
  speech by a founder without a first name gets no such line.

A mother's unnamed baby and `YOU ARE` are left as they were: that naming runs through a different path (who she
holds, who is in reach), which already answers a miss with "Nobody was named: ...".

### The same words again

A say whose words are those of her previous say, with case, spacing and the punctuation at its end ignored, reads
`You said "HELLO, ALINA." again.` (a line cut at her age: `You said: "..." again. You can say about 59 letters at a
time at your age.`). Her previous say is the last say call in her conversation, whatever she did between. A line that
named, exiled or redeemed someone, gained her a leader or was written on something is not told as "again".

Such a say also counts for the repeat nudge (`THINK_NUDGE_ON_REPEAT`) as a step that changed nothing. Before, the
nudge counted only waits, failed steps and steps that did nothing, and a say always works: in the pilot on a
fine-tuned model five adults said one sentence for about 180 turns each and no nudge was raised. When the two says
came in a row the first is counted with the second, so with the pilot's value the line `You have done the same thing
(say "...") 5 times in a row and nothing has changed. You could stop and think it over ("think").` comes with the
result of the fifth identical say. A different line, or any other action that works, ends the count.

Urgent interruptions arrive the same way: a walk cut short says so in its result, and the reason is in Meanwhile. The
starvation reflex's result reads "You were starving, so your body went for food at once. ...". The repeat and cycle
nudges and the yearly thinking nudge are one line before the closing line. The yearly nudge (`THINK_NUDGE`) is not
shown before she has taken 10 turns in this life (`TRACE_NUDGE_MIN_TURNS` in `agent.ts`): in the pilot on a fine-tuned
model a founder read it on her very first turn, beside the line on choosing her name. A nudge that falls due earlier
waits for her eleventh message, as it waits on any turn when she cannot think, and is recorded as skipped if that is
more than half a period away. A turn the world went on without her is
told as before, as a sentence.

## look and recall

look gives where she is, the people, the eight nearest kinds of thing with their distance and direction, the other
kinds in view by name ("Farther off: Bay Tree, Rabbit Hole, ..."), and the nearest water (and warmth, if any).
recall without a topic gives her notes, numbered; what she has learned (the notices of section 4); her goal; and all
her earlier years. With a topic it gives, for a person, who they are and where she last saw them; for "water", "food"
or "warmth", the nearest such places she has seen; for a thing, how it is made (the game's hint search), her notes
that mention it and where she has seen the thing and its parts. A recipe longer than 14 steps shows its last 12 and
says how many came before. "mother" also asks the game where her mother is. A topic that fits nothing says so.

For recall the harness keeps, per life, the places of things she has seen (up to 6 per name, dropped when she sees
the tile again without the thing) and where she last saw each person. They are saved with the conversation.

## Memory, goal, thinking

remember keeps one note; a note close to an existing one replaces it; the limit is not stated. There is no forget.
set_goal sets the goal, which is not shown each turn. think keeps its mechanics: the body stands still for
`THINK_TURNS` rounds while one long call with thinking on runs, and the pilot has no wait between thinks
(`THINK_COOLDOWN_TURNS=0`). One rule holds whatever the cooldown: a think called straight after a thinking turn is
refused at once, and no turns are spent: `Nothing happened: you have just thought; act on what you concluded before
you think again.` (In the pilot on a fine-tuned model one adult called think ten times in a row, each a stand-still
of six turns.) "Straight after" means that every call since a thinking turn that ran was itself a think, so a second
and a third try are refused too; any other call opens the way again. A think that was refused for another reason
(hunger, danger) is not a thought, and the scheduled nudge is not shown on the decision straight after a thinking
turn (it waits for the next). The thinking
call continues the same conversation: its last message holds everything she remembers, one look and the question, and
asks for a JSON object with a goal and a short thought, as on the page. That message is not kept. Its conclusion is:
the result of the think call reads "You thought for 6 turns. (her thought) Your goal is now: (her goal)".

## The window

The conversation is append-only, so the model server's prefix cache is reused from turn to turn. When it holds more
than `TRACE_TURNS_MAX` turns (75), the oldest are dropped in one step so that `TRACE_TURNS_KEEP` (50) remain, and the opening
message is rebuilt: her earlier years (the year blocks, the last `MEMORY_YEAR_LINES` of them), who she is, and one
look. The look and the closing line in the rebuilt opening are those of the moment the window now begins at (each
world message is saved with a snapshot for this), not of the present, so the first kept turn follows from it. The
cache is lost once per cut, at most every 25 turns (one game year) with the pilot's values, and when the tool list
changes at ages 3 and 10. In a dense world the token budget (below) cuts sooner, and a thinking turn in a nearly full
window almost always forces a cut, because it needs room for 1,900 tokens of reply: there cuts come every 12 to 24
turns. After any cut, for the turn cap or the budget, the kinds of thing she has been told of start again from the
opening's look, so "Now in view" names them again.

**The token budget is the real limit.** `TRACE_TURNS_MAX` and `TRACE_TURNS_KEEP` are upper bounds. Before every
request the harness estimates its prompt tokens (from the characters it is about to send and the tokens the server
reported for the last request) and, if the prompt plus the reply's budget would not fit `LLM_MAX_MODEL_LEN`, drops the
oldest third of the turns in one step, again if needed. The reply's budget is 400 tokens for an ordinary turn and the
whole thinking budget (`THINK_TOKENS` + `THINK_ANSWER_TOKENS`, 1,900) for a thinking turn. A pod served at a higher
limit simply holds more turns; with `LLM_MAX_MODEL_LEN=0` (unknown) only the turn bounds apply. If the server refuses a
request as too long all the same, the window is cut to half and the same message asked again, for thinking turns too,
and the gauge's margin is widened by a tenth for the rest of the life (the ratio itself is set again by every reply).
The gauge is saved with the conversation, so a restart goes on from it.

**How big it gets.** The scripted life of `agents/src/tools/trace-demo.ts` gave 88 tokens for an ordinary turn, but
its world is nearly empty. The first run on the real model (six founders, 165 turns, a forest) cost 201 tokens a
turn: three agents reached the 16,384 limit at about 50 turns. Where those tokens went, per turn on average, counted
with Qwen3's tokenizer:

| part | tokens a turn | notes |
| --- | --- | --- |
| the agent's own thought and call | 53 | about half is the call's fixed text |
| the result of her action | 74 | median 21; a look was about 430, and one turn in eight was a look |
| Now in view | 36 | present on two turns in three, up to 250 |
| the closing line | 20 | |
| Meanwhile | 9 | |
| the `<tool_response>` wrapper and turn marks | 8 | |
| notices and nudges | 3 | |

What was trimmed without losing truth: Now in view names only kinds she has not been told of in this window, five at
most, then a count; a look gives the eight nearest kinds with their place and names the rest ("Farther off: ..."),
since any of them can be walked to by name; "standing still" is no longer said; the hint after a use that did nothing
names two things that work, not three with notes. Put through the same log's messages as text (an estimate, not a
re-run), a turn costs 161 tokens on average (median 123; an ordinary turn 125, a look 388). At that size about 78
turns fit under 16,384 beside the system block (1,507), an opening (about 450) and a thinking turn's reply (1,900),
and 87 with an ordinary reply. Qwen3-32B takes 32,768 tokens natively (its model card; `max_position_embeddings` is
40,960), but our pods are started with `--max-model-len 16384`, and one H200's prefix cache holds about 15,100 tokens
a conversation with 24 agents in flight, so 16,384 is the working budget.

The whole conversation is saved with the life each turn. A cut is one array splice and one string built.

## Talking to the model

We serve Qwen3-32B with vLLM 0.34.0. What follows was read in the v0.34.0 source. The grammar below, exactly as the
agents send it with all 14 tools, was compiled with xgrammar 0.2.8 (the version vLLM 0.34.0 pins) and the Qwen3-32B
tokenizer and tried on sample replies: a call alone, a thought and a call, and every agent turn of the scripted life as
we send it back are accepted; a thought with no call, two calls, text after the call, an unknown tool, a missing
required argument, a wrong type and the page's JSON are rejected. None of it has yet been run against a live server.
A pod on the older driver route serves vLLM 0.32.0, which was not read: the launch's mode probe sends these requests
and will say whether they work there.

**What the chat template does.** With `tools` in the request, Qwen3's template appends the tool block of section 2
to the system message. An assistant tool call is written as the content, a newline, then
`<tool_call>\n{"name": "use", "arguments": {"target": "Stone"}}\n</tool_call>`. A tool result is written inside a
user turn as `<tool_response>\n...\n</tool_response>`. `enable_thinking: false` only adds an empty think block to the
generation prompt, so an append-only history renders to the same tokens each turn.

**What the server's own tool choice can and cannot do** (`vllm/parser/abstract_parser.py`,
`vllm/tool_parsers/structural_tag_registry.py`): `tool_choice: "required"` with the hermes parser forces a
`<tool_call>` block but allows no text before it, and needs `--enable-auto-tool-choice --tool-call-parser hermes`
(the parser for Qwen3; `qwen3_json` is an alias of it). `tool_choice: "auto"` allows text but does not force a call.
Neither gives "an optional thought, then exactly one call".

**What we send.** The same guarantee we have today for a JSON object, by structured output, with a grammar of our
own (`trace.ts` `traceResponseFormat`):

```json
{
  "model": "base", "max_tokens": 400, "temperature": 0.8,
  "chat_template_kwargs": {"enable_thinking": false},
  "messages": [{"role": "system", "content": "..."}, {"role": "user", "content": "..."}, {"role": "assistant", "content": "The Stone is right there.\n<tool_call>\n{\"name\": \"use\", \"arguments\": {\"target\": \"Stone\"}}\n</tool_call>"}, {"role": "user", "content": "<tool_response>\nYou walked 1 tile and picked up the Stone.\n\nHands: Stone. Food: 13 of 20. Heat: very cold.\n</tool_response>"}],
  "tools": [{"type": "function", "function": {"name": "look", "description": "...", "parameters": {"type": "object", "properties": {}}}}],
  "tool_choice": "none", "parallel_tool_calls": false,
  "response_format": {"type": "structural_tag", "format": {"type": "sequence", "elements": [
    {"type": "regex", "pattern": "([^<\\n]{1,300}\\n)?"},
    {"type": "tags_with_separator", "separator": "", "at_least_one": true, "stop_after_first": true, "tags": [
      {"type": "tag", "begin": "<tool_call>\n{\"name\": \"look\", \"arguments\": ", "content": {"type": "json_schema", "json_schema": {"type": "object", "properties": {}}}, "end": "}\n</tool_call>"}
    ]}
  ]}}
}
```

One tag per tool. The grammar allows one line of thought of up to 300 characters, then exactly one call whose name is
one of the tools and whose arguments fit that tool's schema, then the end of the turn. With thinking off the grammar
applies from the first token.

- `tool_choice: "none"` (the default, `TRACE_TOOL_CHOICE=none`): the server still renders the tools into the prompt
  (`--exclude-tools-when-tool-choice-none` is off by default) but neither constrains nor parses calls, so the reply's
  content is the thought and the call as text, and `parseTraceReply` reads it. **This needs no server flags.**
- `tool_choice: "auto"` (`TRACE_TOOL_CHOICE=auto`): the same grammar, and the hermes parser splits the reply into
  `content` and `tool_calls`. It needs the two server flags, which `serving/scripts/bringup.sh` adds with
  `TOOL_CALLS=1` (branch `trace-serving` of the serving repository). The parser reads both shapes.
- `TRACE_THOUGHT=required` (the pilot's value): the first element of the grammar is
  `[^<\n \t][^<\n]{0,299}\n` in place of `([^<\n]{1,300}\n)?`. Every reply is then one line of thought of 1 to 300
  characters, then the call. The line cannot begin with a space or a tab, so it cannot be blank (the optional form
  took a line of spaces, which was read back as no thought and kept as a bare call). Why: in the pilot on a
  fine-tuned model (`pilot-trace-sft-r1`) a life that began without a thought never wrote one again, on plain Qwen
  too, and the lives without thoughts were the ones that fell into saying one sentence every turn. If a call comes
  back without a thought all the same (a server that ignored the grammar), the reply is not used and does not join
  the conversation: the turn is lost like any unreadable reply, and her next message says
  `Nothing happened: your reply had no thought. Write one short thought, then call one tool.` The recovery probe and
  the launch's mode probe count such a reply as a failure. With this value the system prompt leaves out one sentence,
  "You may write one short thought before the call.", because the thought is no longer optional; its third paragraph
  then begins "Each turn you take one action by calling one tool. After each action you are told what it did ...".
  Nothing else in the prompt differs, and with `text` it is the prompt of section 1, unchanged
  (`TRACE_SYSTEM_THOUGHT_REQUIRED` and `traceSystem` in `trace.ts`). The thinking call, the recovery probe and the mode
  probe send the same prompt as the decisions. `TRACE_THOUGHT` is in the resume check, so a run cannot be resumed
  under the other prompt; each `llm.jsonl` line names the prompt it was sent with by its sha, as before. Not with
  `TRACE_WIRE=native`, which sends no grammar: the settings check refuses the pair.
- If a server will not take the structural tag, `TRACE_THOUGHT=arg` falls back to the server's own guarantee:
  `tool_choice: "required"`, `parallel_tool_calls: false`, `strict: true` on every tool and a `thought` string as the
  first argument of every tool, because no free text can come before a forced call. This needs the server flags.

History is sent as plain `user` and `assistant` messages whose text is exactly what the template would write (the
call rebuilt from the parsed reply, results inside `<tool_response>` tags), so it does not depend on how a server
handles `tool` messages. A 400 from the server is a failure, never a retry without the grammar.

The request must be tried once against the pod before a pilot. With `TRACE_FORMAT=1` the launch's mode probe
(`agents/src/tools/mode-probe.ts`) does it: a trace decision on an opening message, one with history, and the thinking
turn, each checked for one valid call, no reasoning and a normal finish.

### Which model answers which call

An agent makes four kinds of model call. Only the first is the conversation of this document.

| call | `llm.jsonl` | prompt | model |
| --- | --- | --- | --- |
| the ordinary decision | no `kind` | the conversation, thinking off, the grammar | the life's own (`LLM_MODEL`, or its route in a study arm) |
| the thinking turn's call | `kind: "think"` | the conversation plus one message, thinking on, a JSON object asked for | `THINK_MODEL` if it names a model; else `LLM_SIDE_MODEL` if set; else the life's own |
| a year line (once a game year) | `kind: "yearline"` | its own system prompt and the year's transcript, plain text | `LLM_SIDE_MODEL` if set; else the life's own |
| a year block (each time a year line lands) | `kind: "yearblock"` | its own system prompt and the block's year lines, plain text | `LLM_SIDE_MODEL` if set; else the life's own |

The stream's director, story and field notes and the monitor call other models on another account and nothing they
write reaches an agent; the narrator is off in the pilot.

In the pilot on a fine-tuned model (`pilot-trace-sft-r1`, `LLM_MODEL=trace-p150`, `THINK_MODEL=route`) all four went
to the adapter: 1,178 decisions, 25 thinking calls, 47 year lines and 30 year blocks. The adapter was trained on
ordinary decisions only. One thinking call's reasoning spoke of "the user" playing a game, and the year lines it wrote
are what an agent reads as her earlier years. `LLM_SIDE_MODEL=base` sends the thinking call, the year lines and the
year blocks to the model named `base` on the same pod (the life's route with only the model name changed; without a
route, the name alone), and leaves the ordinary decision where it was. The default is empty, which changes nothing.
The setting is in the resume check, and the launch's mode probe sends its thinking turn and its life summary to that
model, so a pod that does not serve the name fails the launch. A model named there must be served by every pod.

### A model with tool calling of its own (`TRACE_WIRE=native`)

For Claude through OpenRouter (or any model with native tool calls) the same system prompt, the same tool list and the
same conversation go out as native tool messages: each call an assistant message with one `tool_calls` entry and the
thought as its content, each result a `tool` message. Call ids are the turn's number in the life (`call_17`), the same
in every request and after a cut. `tool_choice` is `auto` with `parallel_tool_calls: false`: a forced choice allows no
text before the call, and Claude Sonnet 5.5 does not take one at all (Anthropic answers "tool_choice: type tool and
any are not supported for this model"). So one call per turn is asked for, not guaranteed. In the first run Sonnet
answered with words alone on 29% of decisions, mostly a short report after "Your goal is set." or on reaching what it
had walked to, as if a task were done. `TRACE_NATIVE_TOOL_CHOICE=required` (off by default) makes the first request
require a call: it goes out with `tool_choice: "required"`. A model that takes it writes no thought before the call.
If the provider refuses the request (a 4xx that is not about its length), the same request is sent again at once with
`auto`, the `llm.jsonl` line says so (`toolChoiceRefused`), and that agent asks with `auto` for the rest of the
process; if the provider ignores it and words come back alone, the second ask below follows as before. The setting is
untested against a real provider (no paid call was made for it), and the recovery probe always asks with `auto`.
A reply with words and no call is asked once more within the same decision, with its words
and one line added ("You act only by calling a tool. Call one tool now."); neither is kept in the conversation. If
the second reply has no call either, the turn is lost like any unreadable reply. The system prompt and the last
message carry a cache breakpoint (`cache_control: ephemeral`), so each request reads everything up to the previous
turn from the provider's cache; checked live, the second request read 2,231 of 2,300 prompt tokens from cache. The
reply is parsed into the same call, and what is kept, saved and logged is the canonical text of the vLLM route
(`canonical` and `canonicalReply` on the `llm.jsonl` line, beside the native `messages`). The thinking turn sends the
canonical text conversation without tools and asks for the model's extended thinking (`reasoning.max_tokens` =
`THINK_TOKENS`); Sonnet 5.5 decides for itself how much to think and often thinks nothing on this question. The
launch's mode probe does not cover this route.

| setting | default | what it does |
| --- | --- | --- |
| `TRACE_WIRE` | qwen | `native`: the route above |
| `TRACE_NATIVE_TOOL_CHOICE` | auto | `required`: with `TRACE_WIRE=native`, the first request requires a tool call; refused or ignored, the second ask is the fallback |
| `MAX_PEOPLE` | 0 (off) | at most this many lives are ever started in the run; past it no slot logs in for a new life, so no more babies are born |
| `MAX_WORLD_TURNS` | 0 (off) | the run halts once the turn clock has played this many turns |

## Records

- `llm.jsonl`: each decision line has the full message list as sent (`messages`, with the system prompt by its
  sha as before), the request (`request`, with the tools and the grammar), the raw reply (`reply`, `content`), and
  `observation`, which holds the new world message alone. `trace` gives the turns in the window, the turns dropped so
  far and the number of cuts. A thinking turn's line (`kind: "think"`) has its messages the same way.
- The life log and the events keep their shapes: `thought` events carry the thought, `action` events
  `<action> -> <raw result>` with the action in `data.action` (for a named target, `target` and the tile it resolved
  to in `x`, `y`). The stream shows the thought and the action as before.
- The year lines and blocks are written as before, from the raw results and what she heard, saw and was told.

## Where this build departs from the mock-up

- "struck the Stone on the Big Hard Rock" reads "used the Stone on the Big Hard Rock". The layer has one verb for
  using a thing on another; the game has no verb of its own per pair.
- The look does not say "where you left it" for a thing she put down, and shows a count for several things of one
  name ("2 Wild Onion, nearest 3 north-east.").
- Things are shown under the names the game data gives. A few differ from the mock-up: the plant is "Wild Onion
  (plant)" where a food of the same name exists.
- A birthday is told each year, and kept for recall as one line that the next birthday replaces. The lines for 1, 3,
  10, 14 and 40 are kept.
- "You are cold" and "You are no longer cold" are each told once in a life; after that the closing line's heat word
  carries it.
- The page's lines at ages 5 and 45 (nobody can carry you; the stomach shrinks) are not told, because section 4 has no
  row for them. The capacity notice covers 45.
- recall "mother" asks the game where her mother is, as the removed command did. Leader, order and property are not
  offered.
- A second and later birth is told as "You gave birth to a baby girl. Name her by saying "YOU ARE" and one word while
  you hold her.": how to name the baby is said at every birth, the rest of the first-birth notice once.
- The thought before a call is one line of at most 300 characters (the grammar's limit); the page kept up to 400.
- People are listed as "walking" when they are; standing still is not said. A baby's "full" is said only when the
  harness knows it (after her own pick-up).
- Every opening message has her goal as one line ("Your goal, set at 22: ...") when she has one, so it is seen once
  per window. It is still not shown each turn.
- At 3 the notes and the goal of the baby years are cleared, as on the page (`LIFE_STAGES_CLEAR_NOTES`), and she is
  told: "What you saved and the goal you set in your baby years have faded."
- A go by name says what it reached ("You walked 12 tiles to the Milkweed at (-300, 447).").
- Someone carried reads "LENA carried you 6 tiles to (...)", never "You walked".
- Results the body words for the page are reworded here, not rewritten at the source. The common ones have their own
  sentence; an unusual one is passed on as a sentence in the body's words, so a few still read like the page's.
- Ordinary turns always go out with thinking off in this format.

## Known gaps, left for later

- The distress monitor and `pilot-report.ts` read page replies and cannot read trace replies; the monitor's reply
  checks and the report's action counts are wrong or empty for a trace run. The per-life activity counts for forages
  and feeds stay 0, because `eat` and `give` do not carry the page's action names.
- `llm.jsonl` grows by about 0.7 GB an hour with 24 agents, because every decision line carries the whole conversation,
  the tools and the grammar. A compact form would store the conversation once per window (at the opening and after
  each cut) and on other lines only the two new messages and a reference to the line before, with the tools and
  grammar by sha in `prompts/` as the system prompt is; a reader would rebuild the exact messages by walking back to
  the last full line. Not built.
- The launch's mode probe does not cover `TRACE_WIRE=native`.

## Checks that were run

- `agents/src/agent/trace.test.ts`: the fixed text against this document, the request, the reply parser with malformed
  replies, name targeting, results as sentences, what is new in view, notices once, the window (also at 75 and 50),
  resume, thinking, nudges and the reflex, a founder's life from login to death on the fake game server, and the
  client on the wire against the fake model server.
- `agents/src/agent/trace-fixes.test.ts`: the fixes after the second run on the real model and its review: a hungry
  baby told to its mother and to the adults near it, her own child as "your baby", naming with empty arms, a drop
  whose target is the thing in hand, the go cap, arrivals and stops, animals told from where she stands, speech cut by
  age, a death and its grave, hunger notices worded from her food now, a go to a person who walked on, the token gauge.
- `agents/src/agent/trace-pilot-fixes.test.ts`: the fixes after the pilot on a fine-tuned model (`pilot-trace-sft-r1`):
  the required thought, repeated speech told as "again" and counted as a repeat, no think straight after a think, a
  founder's naming that did not register, the model of the side calls, and the smaller things listed with them.
- `agents/src/tools/trace-demo.ts`: a scripted life printed as the model would be sent it, with the size of each part.
- `agents/src/tools/mode-probe.ts` with the pilot's files against the fake model server (`fake-llm.ts --vllm`, which
  answers trace requests): the launch's probe in trace mode.
- A local run on the native game server (the build in `.ohol-build`, turn clock, the pilot's settings, six agents, the
  fake model): 911 decisions with no failed call, founders named by the server, real map and speech, and the window
  cut at 76 turns as designed.
- Two runs against the real model (Qwen3-32B, six founders, 165 and 212 turns); the fixes from each are above.
