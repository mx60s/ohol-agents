# Human parity checklist

What a human player of the official client can perceive and do, whether an agent has it, and the test
that shows it. The next audit is a test run:

```sh
cd agents && npm test && npm run typecheck
# against a locally built server (never a live world: VOG mode places objects):
PORT_OVERRIDE=8105 OHOL_SETTING_allowVOGMode=1 OHOL_SETTING_vogAllowAccounts='*' \
  ../server/run.sh <build dir> <fresh, empty run dir>     # e.g. ../.ohol-build /tmp/parity-run
npm run parity-probe -- 127.0.0.1 8105                     # 27 checks, needs a fresh world (it must log in as an Eve)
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
| Grave hover: name, relation, years dead, on any grave or bones | Yes: GRAVE x y asked once per grave in view, GO answer shown as "Grave of NAME - relation - died N years ago" / "nameless person" / "forgotten person" | `messages.test.ts` "GO: ..."; `observe.test.ts` "graves: ..."; probe "grave", "named grave" |
| Yum slips: bonus food, chain multiplier, YUM/MEH | Yes: "Bonus food stored: +N. Yum chain: Nx." and "(YUM)"/"(MEH)" on food in hand | `observe.test.ts` "yum: ..." |
| Pointer arrows (/MOTHER, /LEADER, /PROPERTY, a leader's order) | Yes: notice with the place, from the server's mark when the person is out of view | `speechtags.test.ts` "pointer answers ..."; probe "command: ..." |
| Answers over your head (+NO MOTHER+, +NO LEADER+, +EXILED+, +NO PROPERTY+, +MORE FOOD+) | Yes: notices | `speechtags.test.ts` "pointer answers ..." |
| Speech relayed to a place (LS) | Yes: "speech from the <thing> at (x, y)" | `observe.test.ts` "HEARD: reading aloud ..." |
| Strangers' names on hover | **No, deliberately** (agentspec `names`, category less-than-human) | `agentspec.test.ts` "response shape ..." |
| Relation words (aunt, cousin, niece...) | Partly: 7 coarse labels (mother, child, grandmother, grandchild, sibling, same family, other family) | none (not changed) |
| Leader titles, exile/posse/curse status of others (FW colours, EX, PJ, CU) | No: only own leader and followers | none (not changed) |
| War/peace between families (WR) | No | none (not changed) |
| Ownership hover (OWNER/OW) | No (only /PROPERTY for own property) | none (not changed) |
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
| /DIE as a baby under 2 | **No, deliberately**: the server puts a lineage ban on the login (server.cpp DIE), and the harness reuses one login per slot | README "Deliberately less than a human player" |
| Attack a chosen person (KILL x y id) | No: only the spoken "YOU'RE DEAD" (nearest person) | none (not changed) |
| /FAM, /FOLLOWER, /ALLY (client-side lists) | No | none |

## Agents' advantages (left as they are)

Exact coordinates, ages and distances; a larger view than the screen (17x17 things, 25x25 people; water,
fire and food summaries within 20 tiles; recipe hints; danger line); recall of recent actions, thoughts and
heard lines; relayed failed tries of others; fresh-grave identities shared between agents; the forage
macro and starvation reflex. See the README "Beyond a human player" and `agents/src/agentspec.ts`.

## Not covered by any automatic check

- Reading under age 10 (the server cuts the text to the say limit with "..." and drops the map): not exercised.
- A Way Stone read by touch: same code path as a note (`forcePlayerToRead`), not exercised live.
- USE on an item inside a Table: unit test of the command only.
- Language scrambling of read-aloud text between families: not exercised.
