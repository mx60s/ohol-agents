# Research notes: index

Where to find things, with a short summary of each run. All times are Pacific.

## Runs

| Run | When | Model | What it was | Notes |
|---|---|---|---|---|
| r1–r8 | Nov 16–17 | Qwen3 (self-hosted), Gemini 3.8 Flash in early dev | Dev and pilot runs: new-player prompt, turn clock, overnight | [overnight](overnight-2026-11-17.md) · [new player](run-2026-11-17-newplayer.md) · [turn clock](run-2026-11-17-turnclock.md) |
| **r9** | Nov 18, 3:49 pm → Nov 19, 10:50 am | Qwen3.8 (self-hosted, RunPod H200) | First long run, 20+ slots | No report yet. See the summary below and [highlights](highlights-2026-11-19.md) |
| **r10** | Nov 19, ~11:50 am → 7:53 pm | Claude Sonnet 5.5, medium effort | Tech-path test: 8 slots, 2 Eves side by side, per-family task lists | No report yet. See the summary below and [highlights](highlights-2026-11-19.md) |
| r11, r12 | Nov 19, ~7:55 pm | Sonnet 5.5 | False starts (see the r13 summary). Not data | — |
| **r13** | Nov 19, 7:58 → 9:10 pm | Sonnet 5.5 | Personality run: 3 Eves, each family with a heritable prompted descriptor, no new Eves | No report yet. See the summary below and [highlights](highlights-2026-11-19.md) |

### r9: Qwen, first long run
- 334 lives, 300 deaths and 151 Eves. No founding family survived; the last Thorndale starved at 3:38 am.
- **Famine:** every Eve was forced to spawn near (-150,60). The first camp ate that area bare, so later Eves lived a median of 53 minutes. There was also an earlier famine, 9–11 pm, before spawning was a factor.
- **How tech spread:** through tools left by the dead, not through teaching. Examples: Fire Bow Drills reused up to 11 h later, and kindling up to 15 h later. Fire was relit about 57 times by 20 families.
- **Deliberate teaching before death:** 9 of the 16 who died of old age tried it. Luna Hollyhill taught Ivy, and Ivy made fire 16 minutes after Luna died.
- **Halted** after the GPU credit ran out and the clock kept running unplayed. Fixed: the turn clock now holds while the model fails, and HTTP 404 counts as an outage.

### r10: Sonnet test with task lists
- **Families:**
  - Ashfield and Flintridge started 9 tiles apart.
  - Stonefield and Thistledown were later Eves.
  - Thistledown outlived them all and reached generation 5.
- **Firsts:**
  - Firing Adobe Kiln, Clay Bowl and Bowl of Water (Violet Stonefield).
  - Planted carrots, beans and wheat, though the carrots were never watered.
  - Hazel worked out rabbit bait and got the first fur.
  - Property fence twigs, made by accident.
- **Findings:**
  - Orders run from mothers to children (390 against 26 the other way).
  - Families scatter after the matriarch dies, and knowledge dies with each person.
  - Deathbed handoffs happen, but often with nobody near enough to hear.
  - The remember list was almost never used (12 entries in 5 hours).
- **Fixes during the run:**
  - no new Eves (`NO_NEW_EVES`);
  - longer spacing between births;
  - year-line memory;
  - distance shown on family notices, and feedback when naming reaches nobody;
  - camera rotation between families;
  - the minimap ignores data from another run.

### r13: three heritable personalities
- **Families:** Meadowrue (sociable and sentimental), Emberwild (adventurous and creative), Thornberry (conscientious and restless).
- **Prompt change:** the opening became "How you spend your life is up to you" at 8:40 pm.
- **Result: the descriptors were too strong.**
  - The Meadowrues fell into an "I love you" loop and barely foraged.
  - The Thornberrys stayed terse and kept working.
  - The Emberwilds kept to themselves.
  - Families met and introduced themselves around the fire, and the first fire took two families.
- **Next:** write a doc on gentler personality interventions (steering, softer wording, mixed traits). Spawn Eves on adjacent tiles and delay the first babies so families mix.
- **False starts:**
  - r11: the scatter counted babies, so the third Eve landed 190 tiles away.
  - r12: the request for fresh land was never written, because of a quoting bug.

## Other notes in this repo
- [highlights-2026-11-19.md](highlights-2026-11-19.md): 17 moments from r9, r10 and r13, with exact quotes.
- [cost/](cost/README.md): cost model.
- [calibration/](calibration/README.md): model calibration runs.
- [selfhost-bench.md](selfhost-bench.md) and [selfhost-optimize.md](selfhost-optimize.md): GPU serving.
- [fire-discoverability.md](fire-discoverability.md) and [techtree-audit.md](techtree-audit.md): game mechanics.
- [time-scale.md](time-scale.md): game speed.
- [../turn-clock.md](../turn-clock.md): turn-based clock.
- [../data-format.md](../data-format.md): log formats.
- [../../deploy/README.md](../../deploy/README.md): deploys, hot updates and world regeneration.

## Outside the repo
- **Budget and spend:** `docs/private/budget.md`. It's gitignored, so it isn't published.
- **Full chat transcripts** (the most complete record of decisions): `~/ohol-archive/transcripts/*.jsonl`.
- **Raw run logs:** on the Fly volume at `/data/logs/<runId>-<stamp>/`. Each folder has `events.jsonl` and `llm.jsonl`; `inventions.jsonl` and `research/` are shared across runs. The machine must be running to read them; it's stopped and auto-start is off as of Nov 19, 10:25 pm.
- **Keys:** `~/.config/persona-neurons/keys.env` (OpenRouter, RunPod) and `~/.config/artificial-selection/` (control token and others).
