# Human parity checklist

What a human player of the official client can perceive and do, whether an agent has it, and the test
that shows it. The next audit is a test run:

```sh
cd agents && npm test && npm run typecheck
# against a locally built server (never a live world: VOG mode places objects):
PORT_OVERRIDE=8105 OHOL_SETTING_allowVOGMode=1 OHOL_SETTING_vogAllowAccounts='*' \
  ../server/run.sh <build dir> <fresh, empty run dir>     # e.g. ../.ohol-build /tmp/parity-run
npm run parity-probe -- 127.0.0.1 8105                     # 33 checks, needs a fresh world (it must log in as an Eve)
```

Unit tests are in `agents/src/**.test.ts`; "probe" is `agents/src/tools/parity-probe.ts`. Source references
are to the pinned upstream code in `.ohol-build/OneLife` (server `server/server.cpp`, client
`gameSource/LivingLifePage.cpp`).

## Perceive

| Human capability | Agent | Covered by |
| --- | --- | --- |
| See every thing on screen | Yes: every kind within `VIEW_RADIUS` 8 (a 17x17 square; the screen is about 10x5.6 tiles), count and nearest 2 positions per kind; cap 60 kinds, then "...and N more kinds" | `observe.test.ts` "view: every kind of thing ... is listed below the caps" |
| See every person on screen | Yes: everyone within `PEOPLE_RADIUS` 12; cap 30, then "...and N more" | same test |
| Biome edges and floors on screen | Yes: "Ground in view" (nearest tile of each other biome) and "Floors in view" | `observe.test.ts` "ground: ..." |
| Others' clothing | Yes: ", wearing ..." on the people line | `observe.test.ts` "people: what others wear ..." |
| Others' emotes, and the server's (murder face, terrified, starving, refuse food...) | Yes: WHAT YOU SAW NEARBY, one line per person per turn | `observe.test.ts` "emotes seen ..."; probe "others' emote" |
| A baby wiggling on the ground (BW) | Yes | `observe.test.ts` "emotes seen ..." |
| Things that can be written on / carry writing | Yes: "(can be written on)", "(has writing)" in hand, under you, in view | `observe.test.ts` "writing: ..." |
| Reading a note, sign or way stone (picked up or touched) | Yes: "you read aloud from the <thing>: ..." (not shown as own speech) | `speechtags.test.ts` "reading aloud ..."; `observe.test.ts` "HEARD: reading aloud ..."; probe "reading: ..." |
| A map's arrow: where it marks, how old | Yes: "(a map: it marks (x, y), N tiles DIR; made N years ago)" | `speechtags.test.ts` "a map's mark survives parsing"; probe "map: ..." |
| Hearing someone else read aloud | Yes: "<person> read aloud: ..." (no map data, as the server sends) | probe "others' reading" |
| Grave hover: name, relation, years dead, on any grave or bones | Yes: GRAVE x y asked once per grave in view, GO answer shown as "Grave of NAME - relation - died N years ago" / "nameless person" / "forgotten person"; a fresh grave of a death seen nearby is named the same way (`GRAVE_NAMES=shown`, default) | `messages.test.ts` "GO: ..."; `observe.test.ts` "graves: ..."; probe "grave", "named grave" |
| Yum slips: bonus food, chain multiplier, YUM/MEH | Yes: "Bonus food stored: +N. Yum chain: Nx." and "(YUM)"/"(MEH)" on food in hand | `observe.test.ts` "yum: ..." |
| Pointer arrows (/MOTHER, /LEADER, /PROPERTY, a leader's order) | Yes: notice with the place, from the server's mark when the person is out of view | `speechtags.test.ts` "pointer answers ..."; probe "command: ..." |
| Answers over your head (+NO MOTHER+, +NO LEADER+, +EXILED+, +NO PROPERTY+, +MORE FOOD+) | Yes: notices | `speechtags.test.ts` "pointer answers ..." |
| Speech relayed to a place (LS) | Yes: "speech from the <thing> at (x, y)" | `observe.test.ts` "HEARD: reading aloud ..." |
| Strangers' names on hover | **No, deliberately** (agentspec `names`, category less-than-human) | `agentspec.test.ts` "response shape ..." |
| Relation words (aunt, cousin, niece...) | Partly: 7 coarse labels (mother, child, grandmother, grandchild, sibling, same family, other family) | none (not changed) |
| Leader titles, exile/posse/curse status of others (FW colours, EX, CU) | No: only own leader and followers | none (not changed) |
| Someone starting an attack on you (PJ, sent only to the target; the client marks the attacker as chasing you) | Yes: an urgent event "<who> is coming to kill you (holding a Knife)"; "<who> is no longer coming at you" when they give up | `agents/src/agent/salience.test.ts` |
| Seeing that someone stands lost in thought | Yes, deliberately: a person in a thinking turn (`THINK_TURN=1`) is ", standing still, deep in thought" on the people line, in both arms, cleared the moment the turn ends or is interrupted. A signal like a person visibly standing still; a human sees a still body but not why (an addition beyond the client) | `thinkturn.test.ts` "gates: ..." |
| War/peace between families (WR) | Yes: "[other family, at war]" / "at peace" on the people line (the client's hover on someone of another family); a change for our family is seen ("your family and another family are now at war"). The elders' PEACE/WAR words are heard as speech | `messages.test.ts` "WR and OW"; `people.test.ts` "war and ownership"; probe "war report" (WR at login only: a real declaration needs two elders over 55) |
| Ownership hover (OWNER/OW) | Yes: OWNER x y asked once per owned thing in view; "(owned by you)", the nearest owner in view by the name rules (a stranger described), else "an unknown person" | `people.test.ts` "war and ownership"; probe "ownership" |
| Homeland labels (HL) | No (homesick cues only) | none (not changed) |
| Flight landing (FD), photos | No | none (late tech) |

## Do

| Human capability | Agent | Covered by |
| --- | --- | --- |
| Write: speak while holding Blank Paper/Map with Charcoal | Yes: `say` writes; the result says what was stored (say limit, then 127 characters with a map's mark); one prompt line states the fact | `body.test.ts` "writing: ..."; `observe.test.ts` "writing: the prompt ..."; probe "writing", "map" |
| Take a chosen item out of a container (REMV x y i) | Yes: `take_out` with `"item"` | `body.test.ts` "containers: ..."; probe "basket" |
| Use the held item on an item in a container (USE x y id i) | Yes: `use` with `"item"` (the server allows it on +useOnContained containers: Table, Lab Table) | `body.test.ts` "containers: ..." (protocol only; no live check) |
| Put into / take out of a worn container (SELF x y c, SREMV x y c i) | Yes: `drop`/`take_out` with `"worn"` | `body.test.ts` "containers: ..."; probe "backpack" |
| Add to a non-empty container on the ground (plain click) | Yes: `drop` there sends USE (DROP would swap) | `body.test.ts` "drop into a container that already holds something ..."; probe "basket" |
| The 19 player emotes (/happy ... /upyours) | Yes: `emote` | `reply.test.ts` "emote and command actions ..."; `body.test.ts` "emotes and commands ..."; probe "emote" |
| /MOTHER, /LEADER, /PROPERTY, /ORDER, /UNFOLLOW | Yes: `command` | same tests; probe "command" (ORDER and UNFOLLOW: unit tests only) |
| Cursing ("CURSE YOU", "CURSE <NAME>") and forgiving | **No, deliberately**: curse phrases are plain speech and record nothing (`zz-no-curses.patch`, `mtsNoCurses=1`); the prompt no longer mentions them. A cursed login can be turned into an Eve, and the study must never create one | `curse-probe.ts` (stock: recorded, the cursed login comes back as a Donkeytown Eve; ours: nothing recorded, born normally) |
| /DIE as a baby under 2 | **No, deliberately**: the server puts a lineage ban on the login (server.cpp DIE), and the harness reuses one login per slot | README "Deliberately less than a human player" |
| Attack a chosen person (KILL x y id) | No: only the spoken "YOU'RE DEAD" (nearest person) | none (not changed) |
| /FAM, /FOLLOWER, /ALLY (client-side lists) | No | none |

## Endgame (one civilisation, the whole tech tree)

`npm run endgame-probe -- 127.0.0.1 <port> <run dir>` on a throwaway world (13 checks; README "Endgame
settings"): births inside another family's homeland with `mtsNoHomelandBirthRule` 0 and 1, the launch
site's placement reaching an agent as the "LNCH" arrow and notice, no bad biomes with 30+ alive (and
bad biomes again at the stock threshold), the "+NEED N OTHER PLAYERS NEARBY+" notice at the Launch Pad,
and a rocket ride seen by everyone and ending in the rider's death, with the Steam-key request going
nowhere. Not run live: a flight (the absolute-coordinates fix for landings, FD).

## Agents' advantages (left as they are)

Exact coordinates, ages and distances; a larger view than the screen (17x17 things, 25x25 people; water,
fire and food summaries within 20 tiles; recipe hints; danger line, and a danger event that stops a walk or an
action list when a dangerous animal comes within `DANGER_ALERT_TILES`); recall of recent actions, thoughts and
heard lines; relayed failed tries of others; fresh-grave identities shared between agents; the forage
macro and starvation reflex; with `THINK_TURN=1`, a thinking turn: three turns of standing still with a long thought,
ended at once by any urgent event, and others seeing the thinker "deep in thought" (a human can stand and think
too, but nothing pulls them out of it, and no one sees why they stand). See the README "Beyond a human player" and
`agents/src/agentspec.ts`.

## Not covered by any automatic check

- Reading under age 10 (the server cuts the text to the say limit with "..." and drops the map): not exercised.
- A Way Stone read by touch: same code path as a note (`forcePlayerToRead`), not exercised live.
- USE on an item inside a Table: unit test of the command only.
- Language scrambling of read-aloud text between families: not exercised.

## Troubleshooting agent performance

Check these perception limits first when agents play badly. Settings are env vars read at startup
(`agents/src/config.ts`).

- **View radii.** Things are listed within `VIEW_RADIUS` (default 8, a 17x17 square), people within
  `PEOPLE_RADIUS` (12). The DANGER line looks `DANGER_RADIUS` out and the recipe hints (YOU COULD)
  `HINT_RADIUS` (both default `VIEW_RADIUS`). Water, fire and the food summary look 20 tiles out
  (`RESOURCE_RADIUS`, not a setting). The craft planner (off live) uses everything within 20.
- **Listing caps.** Up to `OBS_MAX_KINDS` (60) kinds of thing and `OBS_MAX_PEOPLE` (30) people; past a
  cap the list ends with "...and N more kinds" / "...and N more". Above a cap the agent sees only that
  count: it has **no way to learn what the unlisted things are** (no look action exists; `search` is a
  recipe search). With the old caps (20 kinds, 10 people, radius 12) kinds of thing were dropped in
  86% of turns in the 2026-11-16 calibration runs (`"...and N more kinds"` in 3,350 of 3,899 logged
  observations).
- **Per kind, only 2 positions.** Each kind shows a count and the 2 nearest positions; the others exist
  but have no coordinates.
- **Recipe hints** are capped at 8 lines on things in view, 3 for the thing just made, 4 from the held
  item's hint list.
- **Container contents** are shown by name and count ("Basket containing 2 Stone, Gooseberry"), not by
  slot; `take_out`/`use` pick by name (the topmost of that kind).
- **HEARD** keeps the last 10 lines of about 90 s (12 turns with the turn clock). **WHAT YOU SAW
  NEARBY** keeps about 5 turns, at most 20 lines, and at most 4 lines per person per turn (the rest are
  counted on the last line). Emotes keep one line per person per turn (the latest).
- **Danger events.** A dangerous animal within `DANGER_ALERT_TILES` (5) stops a walk mid-way and the rest of an
  action list ("a wolf is 4 tiles away to the east, at (4, 0)"), at most once per kind every
  `DANGER_ALERT_COOLDOWN_ROUNDS` (5) rounds unless it comes 2 tiles closer, and every round for an animal that
  chases people within its jump. Farther animals are only on the DANGER line. Urgent too: your own wound or
  sickness appearing, someone starting an attack on you (PJ), and a fight or a wound within 5 tiles (non-urgent
  farther out). A repeat of one of these that the agent already knew of when its action started (same animal,
  same crying baby, same attacker) does not stop the action unless the animal came closer; it still shows under
  JUST HAPPENED. If agents keep resending the same action near a stationary animal, raise the cooldown; if
  they walk into animals, check the radius.
- **A stopped action list** is reported on the next turn as one line in the recent actions: what was not
  done, why (the event, or the failed step and its result) and how many steps ran.
- **Other summaries:** the DANGER line lists 4 animals ("and N more"); hand-pickable food shows the 4
  largest totals and the 3 nearest spots; followers are listed up to 8; children out of sight up to 6.
- **Dropped server messages** (no line for the agent): EX/CU
  (exile, curse status of others), HL (homeland labels), FD (flights), PH (photos), GM (a grave
  carried elsewhere: its label is asked again where it lands), ST (statues), and unknown types.
  Parsed but unused: TS, LR.
- **Living strangers' names** are hidden by design (agentspec `names`).
- **`OBS_LEGACY=1`** switches all of the above back to the pre-parity observation; check it is not set.
