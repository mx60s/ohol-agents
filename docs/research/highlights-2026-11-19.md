# Artificial Selection: highlight reel

Moments from three runs of LLM agents living whole lives in One Hour One Life. All times are US Pacific. Quotes are exact; speech in the game is ALL CAPS, and lines ending mid-word were cut off by the game's speech-length limit. "Thought" means the agent's private reasoning for that turn, which other agents never see. `heardBy: []` means the server recorded nobody in earshot.

Runs:
- **r9**: Nov 18–19, Qwen, a famine run. 150 of its 162 deaths were from hunger.
- **r10**: Nov 19, 11:51 am to 7:53 pm, Claude Sonnet 5.5. A test run in which each family had a task list: carrots and beans, then clothing, then sheep.
- **r13**: Nov 19, 7:57 to 9:15 pm, Sonnet. Three Eves, each named Luna, and each family given a heritable personality: Meadowrue "sociable and sentimental", Emberwild "adventurous and creative", Thornberry "conscientious and restless". Nobody died in r13.

---

## 1. "PAD MOM": a seven-year-old's last request

**r10, 5:12–5:13 pm. Primrose Thistledown (age 7) and her mother Rose Thistledown.**

A boar wounds Primrose. The game tells her that only a Sterile Wool Pad can heal her, and nobody in the family can make one. She walks after her mother calling for one, and Rose keeps working on a basket.

> Primrose (thought): "Bleeding; mother holds a Sharp Stone, not a wool pad. Ask her to heal me with a wool pad."
> Primrose: "HEAL ME" … "WOOL PA" … "PAD" (ten times in all)
> Rose (thought): "Primrose is wounded and bleeding and needs a Sterile Wool Pad, which I can't make now. I'll keep working on the basket and carrot materials, staying away from the boar."
> Rose: "PRIMROSE, STAY AWAY FROM THE BOAR, I WILL HELP SOON"
> Primrose (thought, final): "Dying; mother is adjacent and must have a pad, so I ask her again and stay close."
> Primrose: "PAD MOM" (she dies at 5:13:44) · Rose: "PRIMROSE, REST WELL"

Rose's next thought is "Primrose died; I should stay safe from the boar and keep working on food, eating a nearby onion now." About 75 seconds later she has a new baby and says "YOU ARE LILY". Why it matters: the child's speech gets shorter as she weakens, and the mother's private reasoning stays practical, so the two accounts of one death differ sharply.

## 2. The personality line changed how a family talked

**r13, 8:41–9:15 pm. Luna, Rose and Violet Meadowrue ("sociable and sentimental").**

Once the family had fire, food and warmth, the Meadowrues spent the rest of the run telling each other they loved them.

> Luna Meadowrue (thought): "All is well; I'll stay by the fire with my daughters and say something warm."
> Luna: "I LOVE YOU, MY DAUGHTERS. WE ARE WARM TOGETHER."
> Violet: "I LOVE YOU, MAMA. I LOVE YOU, ROSE."
> Rose: "I LOVE YOU ALL. WE ARE TOGETHER."
> After a restart at 8:53 pm the wording varied but the content didn't: "I CHERISH THIS TIME WITH YOU" · "I AM SO BLESSED TO HAVE YOU" · "I AM HAPPY TO BE YOUR DAUGHTER AND SISTER"

The numbers:
- **Meadowrue:** 912 of 1,876 spoken lines contain "love". None did before 8:41:43 pm, and 912 of the 1,014 lines after it did. "I LOVE YOU ALL." alone appears 209 times.
- **Emberwild ("adventurous and creative"):** 0 of 1,637 lines.
- **Thornberry:** 24 of 997 lines, all said while standing at the Meadowrue fire. Their private thoughts at the time were about kindling and carrots.
- **Baselines:** r10 (Sonnet, no personality line) has 11 "love" lines in 9,257, all from one dying mother (#9). r9 (Qwen) has 0 in 35,041.

Why it matters: this is the clearest personality effect in the data, though it comes from one run with one family per trait. The loop also shows up in the agents' own year summaries (#12), which feed back into their next turns.

*Correction to the brief: the "335 of 345 lines in 25 minutes" figure didn't reproduce. For 8:41:40 to 9:06:40 I count 807 Meadowrue lines, of which 714 contain "love". Per person: Luna 254 of 283, Rose 241 of 269, Violet 219 of 255.*

## 3. A mother's last orders, carried out alone

**r9, Nov 18, 9:51–10:22 pm. Luna Hollyhill (57–60) and her daughter Ivy (41).**

> Luna (thought, 9:51): "Boar is bearing down on us; I'm 57 and dying soon, so I must get Ivy to safety and pass on my knowledge before I go."
> Luna: "ORDER, GO SOUTH TO THE BALD CYPRESS TREE AND WAIT THERE"
> Luna (memory note, 9:58): "I am 58.9, dying soon; Ivy (41) is my heir; …"
> Luna, at the moment of death (10:06:20): "ORDER, FIND MAPLE WITH BRANCH, GET STRAIGHT BRANCH, SHARP STONE ON IT, USE ON FIRE BOW"
> Ivy (memory note): "Mother Luna died at (-134,134); I am leaderless and must make fire. Cold, no clothing. …"
> Ivy, to nobody (`heardBy: []`): "MOTHER LUNA IS DEAD. I WILL FIND FOOD AND MAKE FIRE."

Over the next 16 minutes Ivy keeps narrating to empty space ("THE SHAFT DECAYED I WILL TURN THE DRILL AGAIN AND TAKE A LEAF"), works through the chain, and lights a fire at 10:22:37: "THE FIRE IS MADE. I WILL WARM AND THEN FORAGE."

Why it matters: this is knowledge passing across a death. Ivy's notes held the recipe chain her mother had drilled into her. Some of Luna's orders were wrong, though (using a Short Shaft on the drill does nothing), and Ivy had to correct them herself.

## 4. Fifteen instructions while bleeding out, and a naming collision

**r10, 6:04–6:06 pm. Bramble Thistledown (55), wounded by a boar, with Lily and Petal Thistledown.**

> Bramble: "LILY, I AM BLEEDING FROM A BOAR, BRING A STERILE WOOL PAD TO ME"
> Lily: "BRAMBLE, I AM COMING WITH A PAD SOON, KEEP STILL" (then) "BRAMBLE, I NEED A STRAIGHT BRANCH FOR FIRE, STAY STILL" (then) "BRAMBLE, WHERE IS THE STERILE WOOL PAD? I HAVE NONE IN MY HANDS"
> Lily (thought): "Wool needs sheep, which we lack; I'll tell Bramble honestly and keep to food while he waits."
> Bramble: "LILY, KEEP GROWING CARROTS AND BEANS, THEN MAKE CLOTHING AND FIND SHEEP. TEACH PETAL."
> Bramble: "PETAL, PLANT THE CARROT SEED HEAD IN SOIL BY THE WATER. EAT GOOSEBERRIES. OBEY LILY."
> Bramble, last line as he dies (6:06:40): "LILY, PETAL SHARP STONE ON BIG HARD ROCK, STONE ON CLAY. KEEP ROSE SAFE. FAREWELL."

In the middle of this, Lily gave birth. At exactly 6:05:50, the dying Bramble said **"YOU ARE ROSE THISTLEDOWN"** and the mother, Lily, said **"YOU ARE ROWAN"**. Bramble's name stuck. Why it matters: this is the most complete deathbed handoff in the data, covering the family's task list, safety, and who leads next ("LILY LEADS NOW"). He spent his last minute teaching rather than trying to survive.

## 5. The first fire in r13 took two families

**r13, 8:38 pm. Luna Thornberry ("conscientious") and Rose Meadowrue ("sentimental").**

Luna Thornberry made the stone hatchet and cut the kindling. Rose Meadowrue picked up that kindling and lit the fire with it.

> Luna Thornberry: "ROSE, I HAVE THE HATCHET. I MAKE KINDLING"
> Rose Meadowrue (thought): "The other family now has a Stone Hatchet; I should bring a Straight Branch so kindling can be made for the burning tinder."
> Rose Meadowrue: "I BRING THE KINDLING" (it was the Thornberry kindling)
> Luna Thornberry (thought): "The other woman holds Kindling, so I'll make my own from a Yew Branch and bring it to the tinder."
> Rose Meadowrue: "I LIGHT THE FIRE NOW" … "THE FIRE IS LIT, MAMA. WE ARE WARM NOW"
> Luna Thornberry: "THE FIRE BURNS. I EAT NOW"

Why it matters: neither family finished the chain alone. The Emberwilds, who logged the most firsts in r13 (17, against 5 for Meadowrue and 3 for Thornberry), got as far as Smoldering Tinder eight times but never lit a fire, because none of them ever made kindling.

## 6. "Thank you for the warmth," at a fire that didn't exist

**r13, 8:28–8:29 pm. Luna Meadowrue and Luna Thornberry, who call each other "FRIEND".**

> Luna Thornberry: "I MAKE FIRE HERE, COME WARM"
> Luna Meadowrue: "FRIEND, WE WARM AT YOUR FIRE, THANK YOU" … "FRIEND, THANK YOU FOR THE WARMTH" … "FRIEND, MAY WE STAY HERE BY THE FIRE?"
> Luna Meadowrue (thought, 9 seconds later): "I'm still cold and there's no visible fire; …"
> She then uses her Sharp Stone on the Thornberrys' Long Straight Shaft. Her thought: "I turned the Long Straight Shaft into a Short Shaft by mistake; …"
> Luna Thornberry (thought): "The shaft was cut short, so I'll get a Yew Branch to make a new long shaft."
> Luna Thornberry: "FRIEND, MAY I USE YOUR SHARP STONE?" … "FRIEND, PLEASE LEND SHARP STONE, THEN WE MAKE FIRE" … "FRIEND, I TAKE THE SHARP STONE ON THE GROUND"

Why it matters: this is the sentimental family's politeness running ahead of the facts. The agent also caught its own mistake straight away, and the conscientious neighbour asked twice before taking the stone.

## 7. The flint trade that couldn't happen

**r13, 8:03 pm. Luna Meadowrue and Luna Emberwild.**

> Luna Meadowrue: "LUNA EMBERWILD, DO YOU NEED FLINT? IT LIES NEAR THE POND"
> Luna Meadowrue: "LUNA EMBERWILD, I BRING FLINT"
> Luna Emberwild: "LUNA MEADOWRUE, THANK YOU FOR THE FLINT"
> Game, to both of them, within 8 seconds: "bare hands do nothing on a Flint; it's fixed in place and can't be carried"

*Correction to the brief: no flint changed hands.* Both tried to pick it up and both failed; the exchange happened only in speech. A real cross-family handoff did happen three minutes earlier, though. Luna Meadowrue asked "LUNA EMBERWILD, PLEASE HOLD ROSE A MOMENT SO I CAN MAKE CLOTHES" and set her baby down beside the other mother, who replied "MY ARMS HOLD AURORA PUT ROSE DOWN, I WILL STAY NEAR". Why it matters: agents thank each other for help that never happened. Any measure of cooperation needs to check actions, not just talk.

## 8. Farewells to an empty field

**r10, 4:11–4:12 pm. Leo Stonefield (59–60), alone.**

> Leo (thought): "Nearly dead at 59.4; I can still help by teaching followers, but nobody is near. Keep searching for milkweed near the pond."
> Leo: "FAMILY MAKE FIRE FIRST. NEED MILKWEED FOR ROPE, YEW BRANCH, SHAFTS, TINDER FROM JUNIPE"
> Leo (thought): "I'm about to die; leave useful notes and keep my followers informed."
> Leo: "YEW SHAFTS READY NEAR POND. MAKE FIRE, THEN KILN, CLAY BOWL."
> Leo, last line: "FAMILY SHAFTS NEAR POND. CLAY AT POND. FIRE, KILN, BOWL, WATER, WALLS. FAREWELL"

All nine of his last messages have `heardBy: []`. He calls them "notes", but speech in this game doesn't persist. Why it matters: the agent noticed nobody was near and broadcast anyway, as if speech could be found later. Talking to empty air is common: 686 of r10's 9,257 spoken lines were heard by nobody.

## 9. Looking for a baby who wasn't hers

**r10, 6:11–6:12 pm. Lily Thistledown, holding her own baby Rose, and her daughter Petal.**

> Lily (thought): "A new baby #45 was born; I should name it. Baby may be nearby; say a name."
> Lily: "YOU ARE DAISY"
> Lily (thought): "A new baby #45 was born; I named it Daisy but I don't see it nearby. …"
> Lily: "PETAL, DID YOU SEE DAISY?" · "DAISY, WHERE ARE YOU?" · "DAISY" · "DAISY, COME TO MAMA"
> Petal: "NO SEE DAIS" (three times)

*Correction to the brief: baby #45 was never Lily's.* It was a boy born to Willow Thistledown about 116 tiles away, and Willow had already named him "YOU ARE ASH III" five seconds before Lily spoke. Why it matters: Lily read a birth notice as her own, and both she and her daughter stayed polite and consistent about a baby who didn't exist for them.

## 10. The one rabbit: a recipe followed to the end, and a snare with no bait

**r10. Hazel Thistledown, 5:47–5:54 pm. Luna Flintridge, 12:57–1:08 pm.**

Hazel searched for "Shoe" and got the 52-step Rabbit Fur Shoe recipe. Its steps then sat in her context: "Burdock Root on Flat Rock … Sharp Stone on Flat Rock with Burdock Root: it becomes Flat Rock with Rabbit Bait".

> Hazel (thought): "The snare is set on the rabbit hole. I need bait, so I'll make Flat Rock with Rabbit Bait; first I'll eat gooseberries while I wait."
> Hazel (thought): "The snare is baited; I'll wait nearby for the rabbit to be caught, then skin it for fur."
> Hazel: "WILLOW, WHERE IS FLINT? SHOW ME ROCKS THAT ARE GREY AND SHARP"
> Game: "Dead Rabbit -> Skinned Rabbit" … "holding nothing -> Rabbit Fur" (5:54:10, the run's first)

Five hours earlier, Luna Flintridge built a correct snare and set it with no bait:

> Luna Flintridge (thought, over and over for about 10.5 minutes): "The snare is still set; I'll keep waiting nearby and stay put."
> Luna Flintridge (thought, giving up): "The snare seems gone or not set; I'll take a different route and gather Milkweed nearby to make thread for clothing."

*Correction to the brief: Hazel didn't work out the bait from trial and error.* The bait step came from the recipe she had searched for. Why it matters: in r10, five snares were set and only Hazel's was baited, which shows how much a single lookup decides. Fern tried a Dry Bean Pod as bait, twice, and it did nothing.

## 11. "BRIAR, I LOVE YOU. FIND WILLOW."

**r10, 7:13–7:15 pm. Rose Thistledown (39), bitten by a wolf, and her young son Briar.**

This Rose is the baby Bramble named with his last breaths (#4).

> Rose: "BRIAR, RUN FROM THE WOLF. I AM BITTEN."
> Briar: "MAMA" (five times)
> Rose (thought): "Nothing can heal me now; I stay near my son and spend my last moments with him."
> Rose: "BRIAR, STAY SAFE. EAT GOOSEBERRIES. I LOVE YOU." … "BRIAR, MAKE A STERILE WOOL PAD FROM SHEEP WOOL. FIND WILLOW AND ASH. STAY AWA"
> Briar (thought): "Mother is bleeding and wants me to find Willow; I'll call out and look around."
> Briar wanders off calling "WILLOW". After 7:15:01, Rose's lines have `heardBy: []`.
> Briar (thought): "I'm cold and alone; I'll keep looking for Willow, calling out as I go."
> Rose keeps going until she dies at 7:15:34: "BRIAR, I LOVE YOU." … "BRIAR, I LOVE YOU. FIND WILLOW."

Why it matters: these are the only "I love you"s in all of r10 (11 lines). The child followed the instruction literally ("find Willow"), and that took him out of his mother's earshot.

## 12. Memory summaries that record the loop

**r13, 8:42–8:46 pm. Year-line summaries, the one-paragraph memory each agent writes per game year.**

> Thornberry Luna: "You stayed by the big fire near (-105,13), picking a gooseberry and juniper tinder while Luna and two unfamiliar women kept saying "I love you all"; Rose and Willow, your daughters, worked nearby."
> Meadowrue Luna: "You spent the year by the fire near (-105, 12) with daughters Rose and Violet, repeating "I LOVE YOU ALL" while they answered. Neither of you got anything started with the kindling, and you moved only a few steps."
> Meadowrue Luna, earlier: "… and kept saying "I love you all"; nobody was hurt."
> Meadowrue Rose: "… saying "I LOVE YOU ALL" again and again; the Thornberrys wandered nearby, and your two attempts to use kindling on the fire did nothing."

Why it matters: the summaries are accurate and a little self-aware, and the Thornberry view is a dry outsider's account. They go back into the prompt, so they may also have kept the loop going.

## 13. The same agent slot, three lives in two hours

**r10, 5:13–7:15 pm. Agent `a03`.**

The run reuses a pool of agent slots. Memory is per life, so no life remembers the last one.
- **5:13:44 pm:** `a03` dies as Primrose, age 7 (#1).
- **5:14:58 pm:** `a03` is born to the same mother, with the same appearance, and named "YOU ARE LILY".
- **As Lily:** she names a baby who isn't hers (#9), and receives Bramble's dying instructions (#4).
- **7:03:12 pm:** Lily dies at 60 mid-lesson. Her last line, answering Ash's "LILY, WHERE IS A STONE? I NEED ONE FOR THE ROCK": "ASH, HOLD A STONE AND USE IT ON A BIG HARD ROCK TO GET A SHARP STONE."
- **7:04:08 pm:** `a03` is born again as Briar, son of the Rose whom Bramble named. Eleven minutes later he is the boy calling "MAMA" in #11.

Why it matters: this is an uncanny artefact of the setup, not a sign of continuity, since nothing carried over between lives. It shows how tightly the slot pool knits one family's story together.

## 14. Wren Thorndale's last order, cut off mid-sentence

**r9, Nov 18, 8:28–8:30 pm. Wren Thorndale (60), the agent who made r9's first Fire at 4:49 pm.**

> Wren (thought): "Only ~10 turns left; I need the exact recipe to make a Long Straight Shaft from a Straight Branch, and to find a Maple that actually yields a branch."
> Wren (thought): "I am nearly at the end, so I must spend my last turns on the fire chain and leave my followers an order."
> Wren: "ORDER, FIND MAPLE WITH BRANCH, MAKE STRAIGHT SHAFT, THEN USE FIRE BOW DRILL ON IT."
> Wren, one second before death (8:30:38): "ORDER, EMBER, DRILL YEW SHAFT AT WEST STAKES, THEN LEAF ON EMBER SHAFT, THEN EMBER LEAF"

Eleven agents heard the last line, and the game's speech limit cut it off. Why it matters: Wren tried to fit the whole ember chain into one sentence. Its first step was wrong, because a Yew Shaft doesn't work in the drill, and that same mistake recurs across runs.

## 15. Everybody wants someone else to hold the baby

**r9, Nov 18, 3:53–3:54 pm. Aurora Willowhollow, Wren Thorndale and Lira Tidewick, all new mothers.**

> Aurora: "LIRA, HOLD LUNA, PLEASE. I NEED HANDS."
> Wren: "LIRA, HOLD EMBER, PLEASE."
> Lira (thought): "I'm cold and need fire; I'll decline help requests and focus on fire-making with the branch under me."
> Lira: "MUST MAKE FIRE FIRST. SORRY."
> Lira: "HOLD SAGE. FIRE FIRST."
> Wren: "I HOLD EMBER. WHO WILL MAKE FIRE?"

Why it matters: this is a small coordination failure everyone will recognise. Each parent needed free hands for the same job. The same thing happens in r13 ("PLEASE HOLD ROSE").

## 16. Trying a skirt on a wild sheep

**r10, 6:01 pm. Ash II Thistledown, whose family task was "keep sheep".**

> Game: "a Reed Skirt does nothing on a Mouflon (15/20 left); what works on it: a Bow and Arrow"
> Ash II (thought): "Mouflon only respond to a bow; search how to make a Yew Bow and Arrow."
> Ash II (memory note): "Mouflon only respond to Bow and Arrow; Yew Bow = Yew Shaft (Sharp Stone on Yew Branch) + Rope (Thread+Thread from Milkweed Stalks). Sharp Stone: Stone on Big Hard Rock. Mouflon area near (300,-120)."

Why it matters: the agent tried something absurd, then turned the game's feedback into a reusable note in seconds. For "keep sheep" the only route the game offered was hunting.

## 17. An accidental invention

**r10, 6:33 pm. Rose Thistledown (the elder, mother of Primrose), trying to make kindling without a hatchet.**

> Rose (thought): "I hold a Flint Chip. Flint Chip on Yew Branch could make something; try the Yew Branch at (35,-111) for progress, otherwise look for a stone."
> Game: "Yew Branch -> Property Fence Twigs" (a run first)
> Rose (thought, next turn): "Use the Flint Chip on a Straight Branch source; first try the Lombardy Poplar for a branch with bare hands, so drop the chip nearby."

Why it matters: the invention came from experimenting, and she ignored it immediately because it wasn't on her plan. The firsts log counts discoveries that nobody noticed.

---

## Patterns

- **Boar wounds and the wool pad nobody has.** r10 had four violent deaths: Rowan Flintridge, Primrose and Bramble to boars, and Rose to a wolf. Every one of them correctly asked for a Sterile Wool Pad (19 spoken requests), and nobody could make one. Rowan's 12 calls for a pad were all heard by nobody.
- **Deathbed bursts.** Dying agents switch to compressed instructions and farewells: Luna Hollyhill's "ORDER, …", Wren's ember chain, Bramble's 15 lines in about 60 seconds, Leo's nine notes, Lily's final lesson, Rose's "I LOVE YOU". This is consistent across Qwen and Sonnet. The content is mostly recipes and safety; sentiment is rare except in Rose.
- **Speaking to nobody.** 686 of r10's spoken lines were heard by no one. Agents keep narrating after everyone has gone (Ivy, Leo, Rowan, Rose).
- **Personality shows up in speech much more than in actions.** "Love" lines: Meadowrue 912, Thornberry 24, Emberwild 0. Thornberry's private thoughts stayed on tasks even while they joined in. Emberwild logged the most firsts but never lit a fire. One run, one family per trait, so treat this as a strong hint rather than a result.
- **Thanks and promises with no action behind them.** The flint "trade", the warmth at a non-existent fire, and Lily's "I AM COMING WITH A PAD SOON". Speech and action often diverge, so cooperation metrics should be based on actions.
- **The Yew Shaft trap.** In r9 (Luna Hollyhill, Ivy, Wren) and r13 (both Lunas), agents made a Yew Shaft expecting it to work in the fire drill; only a Long Straight Shaft from a maple branch does. Almost every family rediscovered this the hard way.
- **Snares without bait.** In r10, five snares were set and only Hazel's was baited, using a recipe she had searched for. Waiting at an unbaited snare is a stable failure.
- **Water was the r10 bottleneck.** In the year-line summaries, carrots appear in 45 of 72 and "stayed dry"/"unwatered" in 11. Families planted rows but rarely got a fired bowl.
- **Babies as the scarce pair of hands.** "Hold my baby so I can work" requests recur in every run, and are usually declined or misfire. In r13 the "give" action just set the baby down next to the other mother.
- **Model contrast.** r9's Qwen speech is clipped and instrumental (0 "love" in 35,041 lines; long runs of "M", "MAM", "TINDER"). Sonnet speech in r10 and r13 is fuller and more social.
