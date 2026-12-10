# ohol-agents

LLM agents living in a private [One Hour One Life](https://onehouronelife.com/) (OHOL) server, through the real game protocol. They are born, get named by their mothers, are nursed, forage, craft, talk, die, and are reborn into whatever family exists. A web viewer shows what each one sees, says and thinks.

**Watch it live: https://mvonebers.com/ohol-agents/** (the live site: the current world, field notes, families and leadership, and the stream at [stream.html](https://mvonebers.com/ohol-agents/stream.html)). A recorded early run plays at [replay.html](https://mvonebers.com/ohol-agents/replay.html) (no backend; scrub and change speed with the bar at the bottom).

## What's here

- Stock OHOL server (v438 code, v437 data) with four small patches, built from source.
- N LLM agents (default 4, Gemini 3.8 Flash via OpenRouter, any OpenAI-compatible endpoint works) each controlling one character over a raw TCP connection. Each agent only sees what its own character has been told by the server.
- Web viewer: camera grid (one tile per agent: surroundings, nearby people drawn by age, held items, speech bubbles), map, agent cards, chat with who heard each line, timeline, and a Story panel.
- Narrator: every 30 s an LLM writes 1-3 sentences of plot-level narration from recent events. Omniscient, broadcast-only; agents never see it.
- Recorder + replay: `agents/src/tools/record.ts` records a live run from the HTTP API into JSONL; the viewer replays it (`?replay=<url>`). The hosted demo is `recordings/showcase.jsonl`.

Seen in runs, unprompted: Eves name themselves ("I AM EVE HOPE") and their babies ("YOU ARE FAITH"), carry babies to nurse them and set them down to eat, make a Sharp Stone from two stones, and a second Eve picks up the Sharp Stone the first one left behind. Early lives often end in starvation or cold.

## Layout

| Path | What |
| --- | --- |
| `server/build.sh` | Clones OneLife / minorGems / OneLifeData7 at pinned tags, applies `server/patches/`, builds the server, dumps game data to JSON. Linux and macOS. |
| `server/run.sh` | Runs the server from a run dir (world `.db` files go there). Copies stock settings, overlays `server/settings/*.ini`, then `OHOL_SETTING_<name>=<value>` env vars. |
| `server/patches/` | `absolute-coords.patch`: every client gets absolute world coordinates (stock server sends coords relative to each player's birth spot). `dump-game-data.patch`: `OHOL_DUMP_GAME_DATA=<path>` writes all objects + transitions as JSON and exits. `free-names.patch`: with `mtsFreeNames=1`, names are used as spoken instead of being snapped to the nearest entry in the server's name lists (stock OHOL forces Eve surnames and baby first names into `lastNames.txt`/`firstNames.txt`). Eves can say "I AM <FIRST> <FAMILY>". It also enforces the naming rules: a family name that a living family has, or any family named on this server had (`mtsFamilyNames.txt` in the run dir), is refused with a notice; a baby's first name may carry a numeral II-X (AURORA II DAWN, family DAWN), and a name already in use gets the next numeral. The agents apply the same rules before speaking, against every lineage they recorded (`agents/src/agent/naming.ts`). `new-player-food-bonus.patch`: with `mtsNewPlayerFoodBonus=1`, every life gets the stock new-player food bonus without a stats server (see Interventions). `force-eve-spread.patch`: with `forceEveLocation=1` and `mtsForceEveSpread=r`, each Eve lands on a random walkable, non-deadly tile within r tiles of the forced spot. `scatter-eves.patch`: with `mtsEveScatter=1`, Eves are scattered around the living instead (overrides the stock spot, the birthlands y shift and `forceEveLocation`; cursed/Donkeytown Eves stay stock). With nobody alive she goes to `forceEveLocationX/Y` (± `mtsForceEveSpread`). Otherwise a random living player is the anchor and she lands `mtsEveScatterMin`-`mtsEveScatterMax` tiles from them (60-300; `mtsEveScatterStartMax`=150 until 3 Eves have been placed since server start), at least `mtsEveScatterMin` from every living player and from every Eve spawn of the last `mtsEveScatterRecentSeconds` game seconds (7200), on a walkable tile without a deadly object; if 200 tries fail, the recent-spawn rule is dropped, then the try farthest from everyone is used. With birthlands active her y stays in her race's band (center ± a quarter of `specialBiomeBandThickness`) and only x follows the rule. Each placement is logged (`MTS Eve scatter:` in the server log). `player-saves.patch`: with `mtsPlayerSaves=1`, living players are saved to `playerSaves.txt` in the run dir (every 30 s, on SIGTSTP, and with the turn clock at the end of every round) and restored at startup, so a restart or crash keeps everyone alive; see [docs/research/game-saves.md](docs/research/game-saves.md). `time-scale.patch`: `timeScale=k` slows the whole game clock k× (see "Declared changes"). `turn-clock.patch`: with `mtsTurnClock=1` the game clock runs only up to the target the agents write, so the world is paused while they think ([docs/turn-clock.md](docs/turn-clock.md)). `birth-spacing.patch`: `mtsBirthCooldownMinSeconds`/`mtsBirthCooldownMaxSeconds` (game seconds; max 0 = stock) replace the stock birth cooldown with a uniform one. `wait-for-mothers.patch`: with `mtsNoCooldownBypass=1` a mother still on her birth cooldown never gets a baby (stock ignores cooldowns when every mother is resting), and the server writes `mtsBirthReady.txt` so the agents can hold a login until a mother is ready. `early-birth-cap.patch`: `mtsEarlyMaxBabies` caps the babies per woman in the first `mtsEarlyMaxGenerations` generations (0 = off). `language-learning.patch`: with `mtsLangFullSeconds` > 0, adults of different families within speech range learn each other's language while at peace (stock: only by hearing it as a child). `zzzzzzz-founder-languages.patch`: with `mtsFounderLanguagesShared=1` (the pilot) the founders who enter together at world start (the first `mtsEveScatterStartCount` Eves within `mtsFounderLanguagesWindowSeconds`, 120 game s, of the world's start, the game time its first player arrived, recorded whether or not the setting is on) and everyone born into their families know each other's family languages completely from the start, as if that learning had finished; a later Eve and her family learn as anyone does; switched on in a world older than the window it makes nobody a founder, whether or not an Eve is alive (and the agents' resume check refuses the change); the set and the world's start are kept in `mtsFounderLanguages.txt` (run dir, the start moved by the player-saves restore shift) so a restart keeps them; default 0 = as before (`server/tools/founder-languages-test.mjs`). `zz-homeland-births.patch`: with `mtsNoHomelandBirthRule=1`, family homelands no longer decide where a woman can give birth (see "Endgame settings"); default 0 = stock. `zz-game-clock-modules.patch`: the periodic placement interval, lineage limits, curse timers, trust records, family skips and offspring tracking run on the game clock (the turn clock pauses them); with `mtsPersistPeriodicPlacements=1` a placement interval continues across restarts. `zz-founder-tiles.patch`: with `mtsFounderOffsets` ("dx,dy;...") the run's starting Eves land exactly on `forceEveLocationX/Y` plus those offsets (an unusable tile falls back to the scatter, logged as `MTS FOUNDER TILE FALLBACK`); default empty = stock scatter. `zz-eve-cooldown.patch`: with `mtsEveBirthCooldownSeconds` > 0 a new Eve starts on birth cooldown for that many game seconds (founders' grace; default 0 = stock). `zz-no-curses.patch`: with `mtsNoCurses=1` nobody can curse or be cursed (see "Deliberately less than a human player"); default 0 = stock. `zz-flight-absolute-coords.patch`: a flight's landing no longer resets the player's coordinate origin, so coordinates stay absolute after flying (stock resets it to the landing spot). |
| `server/settings/` | Our overrides: no ticket/stats/lineage/etc. backend servers, no apocalypse, Eve naming allowed, new-player food bonus on (`mtsNewPlayerFoodBonus=1`, `newPlayerFoodDecrementSecondsBonus=18`, `newPlayerFoodEatingBonus=0`), and player saves on (`mtsPlayerSaves=1`), the Eve/baby ratios pinned at their stock values (`maxBabyAdultRatio=1.0`, `maxBabyMomRatio=1.0`; the starting setup depends on them, see "Run setup"). Eve placement: `mtsEveScatter=1` scatters Eves around the living (see `scatter-eves.patch`); `forceEveLocation=1` at (-150,60) with `mtsForceEveSpread=20` only places an Eve when nobody is alive. `blockEveRespawn=1` stops an Eve who lived to old age from respawning at her old camp (our slots reuse logins). (Forcing every Eve onto one spot turned it into a famine zone once the berries were eaten, twice.) |
| `server/contentSettings/` | Overlays for the game data's `contentSettings` (copied into the run dir by `run.sh`): `periodicPlacements.ini` keeps only the rocket launch site (see "Endgame settings"). Delete a file to get the stock content back. |
| `data/game-data.json.gz` | Output of the dump (11,401 objects incl. generated "use dummies", 53k transitions). Regenerate with `server/build.sh` when bumping upstream tags. |
| `agents/` | TypeScript (Node 24, tsx). See below. |
| `viewer/` | Vite + React static site ("Artificial Selection"): `index.html` home, `stream.html` 1920x1080 overlay, `agent.html?life=<lifeId>`, `agents.html` (how agents work), `study.html`, and the original dashboard at `replay.html`. `?api=<url>` points any page at an agents service, `?fixture=<name>` serves a captured snapshot from `viewer/fixtures/` (no API calls; `node scripts/capture-fixture.mjs <name>`), `?replay=<url>` / `?mock` (dashboard only). Shared code: `src/theme/`, `src/data/`, `src/shared/`. |
| `recordings/showcase.jsonl` | The recorded run behind the hosted demo. |

### Agents code

- `protocol/connection.ts`: TCP, `#`-framed messages, zlib `CM`/`MC` payloads, login. `protocol/messages.ts`: typed parsers (tests in `messages.test.ts`).
- `game/world.ts`: what one character has been told by the server (map cells, people, speech, food, heat, lineage). Each agent only sees its own world.
- `game/body.ts`: deterministic control. A* pathfinding, walking in legs of 15 tiles, and actions (use, drop, swap, take out, eat, pick up baby, feed, say, forage).
- `agent/observe.ts`: turns the world into the text observation. `agent/prompt.ts`: system prompt (game basics, broad objective, action JSON format).
- `agent/agent.ts`: one slot. Loop: observe, ask LLM, run action, record result. One reflex: if starving, forage. Memory is what the agent chose to remember (the reply's `remember`, up to 25 entries (MEMORY_MAX_ENTRIES) kept verbatim, `forget` lets one go; see `agent/kept.ts`), wiped at death unless `MEMORY_MODE=persistent`. The old yearly note-taker (`agent/memory.ts`) is off unless `MEMORY_SUMMARY=1`.
- `cadence.ts`: the fixed decision cycle and the contract for event-driven wake-ups. `logins.ts`: when each slot logs in (starting Eves, staggered joins, respawn delays, logins held while paused). `calibration.ts` + `tools/calibrate.ts`: model calibration scorecards. `tools/bench-endpoint.ts`: latency/throughput benchmark of any OpenAI-compatible endpoint. `tools/fake-llm.ts`: free local fake provider for end-to-end tests.
- `population.ts`: keeps N slots alive, enforces run limits, pauses the run on an LLM outage, records who heard each spoken line, builds the viewer state. `narrator.ts`: broadcast narrator. `api.ts`: HTTP + SSE. Contract in `api-types.ts` (copied to `viewer/src/`).
- `director.ts`: stream camera (which one character the stream page shows). `story.ts`: rolling "story so far". `safety.ts`: sanitizing model output and quoting agent text in prompts. See "Stream" below.
- Logs (JSONL, one dir per run under `LOG_DIR`): `events.jsonl`, `llm.jsonl` (every observation and reply; tokens incl. `cachedTokens`/`cacheWriteTokens`/`reasoningTokens`; cost; latency; `ttftMs` when streamed; the serving `provider`; and the model's `reasoning` text when the provider returns it, capped at 8k chars). Action events carry `turnMs` (observation built to action dispatched), `lives.jsonl`, `narration.jsonl`, `director.jsonl` (every director decision, prompt and reply), `outages.jsonl` (LLM outage pauses and resumes), `lives/<playerId>.jsonl` (per-life events). Across runs: `LOG_DIR/research/` (life records, spend ledger; see "Research data"). `LOG_DIR/story.jsonl` (outside the run dirs) holds every story version and is reloaded on startup.

## Stream (one character at a time)

For a 24/7 Twitch/X page that shows one character big.

**Director** (`director.ts`). Picks the living character the camera follows: `focus` on `/api/state`, plus a `"focus"` event on each change. Every `DIRECTOR_INTERVAL_MS` it may ask a model, given a digest of each living character (name, age, generation, family, goal, last thought/said/action, notable events in the last 30 s: births, deaths, starving, a baby left alone, first-time items, conversations) and the narrator's last 3 lines. It also flags big changes to the world: elders (age ≥ 45; ≥ 55 is near the end of their life) and whether they are starving or wounded, an elder's death (news for their family), founders (an Eve with living descendants) and the oldest of a family (weighted more), and first-time items being crafted (from the craft macro's progress report; 2 or fewer steps left = about to be made). A *major development* is an elder near the end of their life or in danger, a founder in danger, or a first-ever item about to be or just crafted; the instructions to every engine say such changes are worth switching for and routine foraging is not. `DIRECTOR_ENGINE` picks the model:
- `jev` (default when `LLM_BASE_URL` is OpenRouter): TypeSafe's Jev decision model (`DIRECTOR_JEV_MODEL`, default `typesafe/jev-1.13`) on OpenRouter's Decisions API (`POST /api/alpha/decisions`, about $0.04 per million input tokens, output free). The digest goes in `state` as JSON. Two typed questions: `switch` (noul: is something clearly more interesting happening to a different character than to the current focus?) and `focus` (choice over the living agent ids, each described by its current situation). The code decides, on scores that blend Jev with the heuristic: combined = w·p_jev + (1−w)·salience (w = `DIRECTOR_JEV_WEIGHT`, 0.5; salience is the heuristic event score as a smoothed distribution over the living characters, so routine differences stay small). With no valid focus it takes the best combined score; otherwise it switches only if `switch` ≥ `DIRECTOR_SWITCH_P` (0.7) and the best rival beats the focus by `DIRECTOR_SWITCH_MARGIN` (0.15, combined). A rival with a major development skips the margin (not the `switch` threshold or the minimum dwell) unless the current focus has one too. `usage.cost` counts toward the run's cost and caps; `director.jsonl` logs the state, answers (with probabilities), the per-character components (p_jev, salience, normalised salience, combined, major), cost and the rule's outcome.
- `llm` (default elsewhere): `DIRECTOR_MODEL` (same client and cost accounting as the agents) replies `{"focus": "<agentId>"}`.
- `heuristic`: no calls.

Rules enforced in code for every engine: no switch before `DIRECTOR_MIN_DWELL_MS` (no call either); when the focused character dies the camera stays on them for `DIRECTOR_DEATH_HOLD_MS`, then moves; on disconnect it moves at once; answers that don't name a living agent (or are malformed or refused) are ignored (focus kept); errors, no key or over budget fall back to a deterministic heuristic (event salience + a stay bonus; a major development elsewhere beats a focus without one); one candidate = no call; nobody alive = `agentId: null`. In-game text and narration go in as truncated, escaped JSON strings. The director gives no reason: `focus.reason` is always null (deprecated).

**Narrator persona.** The narrator and the story speak as **Dolores Pike**, an original character:

> Dolores Pike presents "Humanity: The Whole Thing". The prompt just points the model at Philomena Cunk's voice (Diane Morgan, "Cunk on Britain" / "Cunk on Earth") plus a few general notes; no worked examples, since models copy examples too literally.

Narration stays 1-3 sentences and grounded in the events (names, who did what); the comedy is in the framing. Prompts and hand-written sample outputs: `agents/docs/narrator-examples.md` (`npx tsx src/tools/narrator-examples.ts` re-renders the prompts).

**Story so far** (`story.ts`). Every `STORY_INTERVAL_MS`, `STORY_MODEL` rewrites a <=80-word summary of the whole world's history (families, notable lives, deaths, firsts) from the previous summary plus narration and births/deaths/first-time items since. Skipped when nothing happened, and while no run is running. One story per process, continuing across runs and restarts (`LOG_DIR/story.jsonl`). The site shows it; the stream page shows recent inventions instead.

**Inventions** (`inventions.ts`). The first time each technology item is made in a run (from action results and the craft macro), with who made it and when: `LOG_DIR/inventions.jsonl`, appended once per item per run, kept across restarts and hot updates, served by `GET /api/inventions`. "Technology" is decided from game data: made by a transition, not food, not a natural object or a state of one, not gathered by hand off the land, not an "X with Y" state, and not a pickup or taking something out of a container. The full rule is in the file's header.

## Running locally

```sh
./server/build.sh                 # ~1 min, needs git + g++ (Xcode CLT on macOS)
./server/reset-local.sh           # wipe world, start server on :8005 in background
cd agents && npm install && npm run dev      # reads ../.env, API on :8787
cd viewer && npm install && npm run dev -- --port 5179   # open http://localhost:5179/?api=http://localhost:8787
```

Useful: `npm run probe` (log in once and print raw messages), `npx tsx src/tools/smoke.ts` (deterministic walk/pick/eat test), `npm test` (all unit/API tests, no game or LLM needed), `npm run typecheck`.

Logging in with the same email resumes the same body if it's still alive. Agent emails are `<run id>-<slot>@mts.local`, where the run id is `<RUN_ID>-r<n>-<timestamp>`. Disconnected characters stay in the world until they die. Without `CONTINUOUS=1` every process start is a fresh run with fresh emails, so a restart abandons the old characters (their lives become `lost`). With `CONTINUOUS=1` the run id survives restarts (see below), so a restarted agents service logs back into the same characters.

## Config (env)

See `.env.example`. The main ones: `OPENROUTER_API_KEY`, `LLM_MODEL` (default `google/gemini-3.8-flash`), `AGENT_COUNT` (4), `MEMORY_MODE` (`per-life` | `persistent`), `RECIPE_HINTS` (1 = show what the held item/bare hands would do to nearby things), run limits (the run halts, every agent disconnects, and LLM calls stop at the first one hit): `MAX_GENERATION` (3: halts when a 4th-generation character is born), `MAX_LIVES` (40), `MAX_RUNTIME_MIN` (90), `MAX_COST_USD` (10). `CONTROL_TOKEN` enables `POST /api/halt?token=...` for a manual stop. Starting after a halt begins a fresh run in the same process (new run id, new log dir, new login emails). Characters from a stopped run stay in the world until they starve, so early babies of the next run may be born to an abandoned mother. `AUTOSTART=0` makes the process start idle; start/stop from the dashboard button (open to anyone if `OPEN_CONTROL=1`, otherwise password = `CONTROL_TOKEN`) or `curl -X POST "$API/api/start?token=$CONTROL_TOKEN"`. `MAX_TOTAL_COST_USD` caps spend across all runs in one process (0 = no cap). `NARRATOR_INTERVAL_MS` (90000, 0 = off) and `NARRATOR_MODEL` (default `OVERHEAD_MODEL`) control the narrator. `OVERHEAD_MODEL` is the default model for the narrator, director and story: `google/gemini-3.1-flash-lite` when `LLM_BASE_URL` is OpenRouter (cheap and fast; checked against OpenRouter's model list), else `LLM_MODEL`. Stream director: `DIRECTOR_INTERVAL_MS` (10000, 0 = off, focus stays null), `DIRECTOR_ENGINE` (`jev` | `llm` | `heuristic`; default `jev` on OpenRouter, else `llm`), `DIRECTOR_JEV_MODEL` (`typesafe/jev-1.13`), `DIRECTOR_SWITCH_P` (0.7), `DIRECTOR_SWITCH_MARGIN` (0.15), `DIRECTOR_JEV_WEIGHT` (0.5), `DIRECTOR_MODEL` (for `llm`; default `OVERHEAD_MODEL`), `DIRECTOR_MIN_DWELL_MS` (45000), `DIRECTOR_DEATH_HOLD_MS` (8000). Story so far: `STORY_INTERVAL_MS` (900000, 0 = off), `STORY_MODEL` (default `NARRATOR_MODEL`, then `OVERHEAD_MODEL`). Others: `OHOL_HOST`/`OHOL_PORT`, `RUN_ID`, `SSE_MAX_CLIENTS` (200 concurrent `/api/stream` clients), `LOG_MAX_FILE_MB` (32: raw per-run logs such as `llm.jsonl` rotate past this to a stable stamped name, `llm.<YYYYMMDDTHHMMSSZ>.jsonl`; 0 = never), `LOG_MAX_TOTAL_MB` (8192: last-resort cap on all run dirs under `LOG_DIR` together; past it the oldest rotated files older than 24 h are deleted, with a warning; 0 = no cap). Every log file is described in `docs/data-format.md`; `deploy/backup-logs.sh` copies them off-site.

`MAX_COST_USD=0` means no per-run cap.

What an agent sees (`agents/src/config.ts`; see [docs/human-parity.md](docs/human-parity.md)): `VIEW_RADIUS` (8: things within a 17x17 square), `PEOPLE_RADIUS` (12), `OBS_MAX_KINDS` (60) and `OBS_MAX_PEOPLE` (30) listing caps, `DANGER_RADIUS` and `HINT_RADIUS` (default `VIEW_RADIUS`), `GRAVE_NAMES` (`shown`, default: every grave names the dead, as the client's hover does; `as-heard`: graves follow the living-people name rules). `OBS_LEGACY=1` restores the observation and system prompt exactly as they were before the human-parity work (radii 12/16, caps 20/10, none of the lines added since), for reproducing earlier baselines; `agents/src/agent/legacy.test.ts` checks it byte for byte against stored camps rendered by that commit. It switches the observation and prompt only, not actions: dropping into a container that already holds something still sends USE (the client's plain click, which adds) instead of the old DROP (its right-click swap). Object names show a stage number from the description comment when several objects share a name ("Unstable Bell Tower Base (#1.2)"): the client's hover strips the comment, and the number stands in for the sprite a human sees change. `zz-flight-absolute-coords.patch` has no setting: it only keeps the coordinate frame absolute after a flight landing, which the agents need and a human client does not see (it draws relative to its own origin either way), so there is no stock behaviour worth switching back to.

`TIME_SCALE` (1): game time dilation. The game server's whole clock runs k× slower (`server/run.sh` writes it to `settings/timeScale.ini`); the agents use it for client-side constants such as the stock walking speed and years in `lives.ts`. Set the same value on both, or the agents log a `TIME_SCALE mismatch` warning on the first player update. Cost per generation scales with k (see [docs/research/time-scale.md](docs/research/time-scale.md)). Changing k on an existing world is safe; going back to 1 makes pending decays fire at once.

`FOOD_BONUS_S` (18): game seconds the server adds to every food pip. Must match the server's `newPlayerFoodDecrementSecondsBonus` when `mtsNewPlayerFoodBonus=1` (both in `server/settings/`), or 0 with the bonus off. The agents use it for the food facts in the system prompt and the newborn survival window; each turn's food line uses the server's own drain time (HX, already in wall seconds) and needs no setting.
Pace, setup and the LLM client:

- `DECISION_CYCLE_MS` (8000): fixed decision cadence.
  - A decision starts at least this long after the previous one started, whatever the provider latency, so faster models don't act more often in game time (a confound in model comparisons).
  - The loop is sequential. If a turn takes longer than the cycle, the next one starts as soon as its action finishes: no overlap, no backlog.
  - Calibration will pick the final value, likely 3000-4000 with fast inference.
  - `DECISION_INTERVAL_MS` is still read as a fallback.
  - Babies (age < 2) keep `BABY_DECISION_INTERVAL_MS` (15000).
  - Event-driven wake-ups may cut the wait only for salient events (`cadence.ts`).
- `AGENT_COUNT`: use **8-12** for a viable family.
  - The research estimate is 2-3 fertile women each raising one baby, 3-5 children near camp, and 2-3 adults on fire, food and tools.
  - Below about 6, one starvation breaks the line.
  - The default is still 4, for cheap testing.
- Starting setup and rejoins (see "Run setup"):
  - `INITIAL_EVES` (2), `JOIN_JITTER` (0.3), and a 90-second default stagger.
  - Lockstep uses `JOIN_STAGGER_GAME_S`, `RESPAWN_DELAY_MIN_GAME_S` and `RESPAWN_DELAY_MAX_GAME_S`. The settings ending in `_S` below supply wall-clock delays for free-running play.
  - `RESPAWN_DELAY_MIN_S` / `RESPAWN_DELAY_MAX_S` (30/90).
  - `LOGIN_STAGGER_MS` is read as the join stagger when `JOIN_STAGGER_S` is unset.
- `LLM_OUTAGE_PAUSE_S` (60, 0 = never): if the provider fails (401/402/403, 5xx, timeouts) for longer than this, the run pauses. Agents disconnect, no one logs in, and affected lives are flagged. The run resumes by itself when a probe call succeeds. See "LLM outages".
- `LLM_PROMPT_CACHE` (1): prompt caching.
  - Gemini and Claude need explicit cache breakpoints through OpenRouter, so for them the static system prompt is sent as a content part with `cache_control: {type: "ephemeral"}`.
  - Other models cache implicitly and get plain strings.
  - Cached tokens are logged per call.
  - Gemini only writes a cache for prompts of at least about 1-4k tokens, so a short system prompt may never hit.
- `LLM_CAPTURE_REASONING` (1): records the model's reasoning text (`message.reasoning` / `reasoning_details`) when the provider returns it.
  - It never changes the request or how the reply is parsed.
  - `LlmResult.reasoningText` exposes it to the agent.
- OpenRouter routing and reasoning. These are sent only when set, and only for the agents' model; the narrator, director and story keep the defaults.
  - `LLM_PROVIDER_SORT` (`throughput` | `latency` | `price`).
  - `LLM_PROVIDER_ORDER` (comma-separated provider slugs, e.g. `groq,cerebras`) with `LLM_PROVIDER_ALLOW_FALLBACKS` (1; 0 = only those providers).
  - `LLM_REASONING_EFFORT` (`off` = `none`, `minimal`, `low`, `medium`, `high`; empty = the model's default; mandatory-reasoning models reject `off`).
  - Per call, `chat(..., { reasoning, provider })` overrides these.
- `LLM_STREAM` (0): 1 streams replies to measure time-to-first-token (`ttftMs`). The parsed result is the same.
- `LLM_MAX_TOKENS` (2000): `max_tokens` per agent call (reasoning counts against it).

## Endgame settings (one civilisation can finish the tech tree)

The study runs one civilisation per world: six founding women placed together, no new founders, 30-40 alive, apocalypse off. Stock OHOL assumes a large multi-family server, and several of its rules would stop such a civilisation from reaching the rocket or the Bell Tower, or would create new Eves. These are switched off or adjusted, each by settings alone (`server/settings/`, `server/contentSettings/`, and the setting of `zz-homeland-births.patch`); removing the override file restores stock behaviour.

| Setting (stock) | Ours | Why | What it turns on or off |
| --- | --- | --- | --- |
| `allowPeriodicPlacements` (0) | 1 | The rocket's launch site (Another Planet Orbital Alignment Location, 4998) is made by nothing else: no transition creates it. | Periodic placement (`periodicPlacements.cpp`). Our overlay `server/contentSettings/periodicPlacements.ini` keeps one line, `18000.0 0.0 4998 2000#ORBITAL ALIGNMENT ...**ROCKET CONSTRUCTION LOCATION IDENTIFIED.`: the interval in **wall** seconds (18000, as stock: 5 h), a random +- added to each interval (0, as stock), the object id, the population radius in tiles, then after `#` the global message (`**` = line break). The interval runs on the game clock (`zz-game-clock-modules.patch`): 18000 game seconds, 300 game years, as for human players; it does not advance while the turn clock pauses the game, and with `mtsPersistPeriodicPlacements=1` it continues across restarts instead of starting again. Each placement puts a new site on an empty tile at a uniform random offset of up to 2000 tiles in x and in y from the mean position of the living (outliers beyond 2000 left out); it never replaces anything, and placed sites stay on the map (the world DB) until someone writes on one, also across restarts, so unused sites accumulate, one every 300 game years. Everyone connected gets the global message and a monument call (the client's arrow labelled "LNCH"; agents get `Arrow labelled "LNCH": points to (x, y)`), the newest site replacing the previous arrow; a baby born later gets its mother's arrow. The arrow is not kept across a server restart (player saves don't store it), for humans or agents. The stock file also places Dark Nosaj (its global message "APOCALYPSE IS POSSIBLE" is false with `apocalypsePossible=0`) and Cluestones every 15 min (letters of the `secretMessage` puzzle); both are left out. No network call. Both images (`server/Dockerfile`, `deploy/Dockerfile`) copy `server/contentSettings/` for `run.sh` to apply, and `run.sh` refuses to start with `allowPeriodicPlacements=1` when the overlay is missing. |
| `rocketEnabled` (0) | 1 | Without it the ride fails: the server logs an error and returns (`startAHAPGrant`). | The rider rides (`RR` to everyone), dies after `rocketLaunchLength` (38 s) of "rocket ride completed", and the statue is built. The server then asks the AHAP gate server for a Steam key for the rider's email. |
| `ahapGateURL` (`http://onehouronelife.com/ahapGate/server.php`) | `http://127.0.0.1:9/` | So the ride sends nothing to the official server: the request to the local discard port fails and is dropped (`ahapGate.cpp`). It is the only network call the ride makes. | - |
| `minActivePlayersForSpecialBiomes` (30) | 1000 | Race-restricted biomes never switch on. | At or above the threshold, people of other races can't use, pick up or drop things on desert (race A), jungle (C) or arctic (F) tiles unless there is a floor, and get a biome sickness there (unless riding); a family missing a race loses the rocket (desert and jungle materials) or oil (arctic). It also turns on the rule that makes a login an Eve when any race has no girls or fertile women. Off, every race uses every biome, as in every run so far (all below 30 alive). |
| `minActivePlayersForBirthlands` (15) | 1000 | Latitude birth bands never switch on (read at server start). | At or above it (with `specialBiomeBandMode=1`), a woman gives birth only inside her race's y band (only race D anywhere in a band; nobody outside the bands), new Eves are moved into their band, and a primary homeland (iron) can be started only in one's band. Off, births follow family homelands instead (next row). |
| `mtsNoHomelandBirthRule` (0, `zz-homeland-births.patch`) | 1 | A family's well (any `+famUse` object) makes a homeland: within 100 tiles women of other families get no babies, and its family's women get none outside it; with six founding families at one camp, five could not have babies near the first well. | Only the birth check (mother search and `mtsBirthReady.txt`) ignores homelands, and only while birth bands are off. Homelands are still made and still expire `homelandStaleSeconds` (3600 game s) after their family's last birth there, a well at the centre of an expired non-primary homeland still turns back into a Well Site, and the +HOMESICK+/+HOME+ cues, homeland labels, expert pointers and the primary-homeland iron tapout are unchanged. |
| `forceEveAfterGenerationNumber` (100) | 1000000 | With every living player past generation 100, every login would become an Eve. | Off in practice. |
| `lineageLimitOtherLineHours` (1.5) | 0 | The lineage limit is about birth **places**, not families: a login that has lived `lineageLimitOneLineHours` (0.5 h = 30 game years) in total within `minRebirthDistance` (100 tiles in the stock settings, 200 in code) of a birth place is not born there again until it has lived long enough elsewhere. In a one-camp world every mother is at that place, so such a login would find no mother in the first pass. | With 0, `primeLineageTest` (`lineageLimit.cpp`) sets `testSkipped` and `isLinePermitted` returns true before looking at any record: neither the same-place nor the other-place condition is checked, in every pass, for twins too. Lives are still recorded. Checked by `npm run lineage-probe` (blocked with the stock value, a mother in the first pass with 0). |
| `mtsNoCurses` (0, `zz-no-curses.patch`) | 1 | A cursed login can be turned into an Eve: a Donkeytown Eve when curse-blocked near every mother (personal curses), when its curse score reaches `curseThreshold` (with `usePersonalCurses=0`), or an Eve when it cursed the only fertile woman alive. Settings alone can't prevent it: a fresh login starts with a curse token. | Curse phrases are plain speech and record nothing; every login has curse level 0; the mother search ignores curse blocks and curses. Checked by `npm run curse-probe`. |
| `mtsEveScatterStartCount` (2 in the patch; was 3 here) | 6 | All six founders land 3-10 tiles from each other. | Later Eves (none are expected) are still scattered 60-300 tiles away. |

Still active with these settings: the **polylingual race** rule (`specialBiomes.cpp` `isPolylingual`). Because languages are on from one player (`minActivePlayersForLanguages=1`), the race listed as polylingual in `raceSpecialBiomes.ini` (race D, which has no special biome) keeps it whatever the biome thresholds: speech to or from a race D person is never scrambled between families, so race D people understand and are understood by every family.

These are deliberate choices for the first runs and may be reversed for a later study: the race-restricted biomes and birth bands make family lines depend on each other, which is itself of research interest. To restore stock, delete `minActivePlayersForSpecialBiomes.ini`, `minActivePlayersForBirthlands.ini` and `mtsNoHomelandBirthRule.ini` (and restart: the birthland threshold is read at start).

Rules that can still make a login an Eve (`server.cpp` `processLoggedInPlayer`, with our settings): no mother available (every fertile woman on birth cooldown with `mtsNoCooldownBypass=1`, at `maxLivingChildrenPerMother` 4, at the early-birth cap `mtsEarlyMaxBabies` 3 in generations 1-5, curse-blocked, or the login's own SIDS for her); (with stock curses, off here by `mtsNoCurses=1`: a login curse-blocked from every mother's place going to Donkeytown as a cursed Eve, or the only fertile woman alive cursed by this login); a race with no girls or fertile women (only with special biomes on); everyone past `forceEveAfterGenerationNumber`; `forceAllPlayersEve`, a force-spawn record, a tutorial login or a special account (none set). The harness waits for `mtsBirthReady.txt` (a mother off cooldown, below the child and early-birth caps, where she may give birth) before logging a slot in, to avoid the first.

**The ratio rule.** The mother search makes up to three passes; only a pass after the first applies the babies-per-adult and babies-per-mother ratios (`maxBabyAdultRatio`, `maxBabyMomRatio`, 1.0), turning the login into an Eve when helpless babies reach the number of adults or of fertile mothers. Stock reaches a later pass when the first finds nobody because of birth cooldowns (pass 1 ignores them) or the lineage limit (pass 2 ignores it). With `mtsNoCooldownBypass=1` every pass keeps the cooldowns, and with `lineageLimitOtherLineHours=0` no pass applies the lineage limit, so every pass uses the same filters: a later pass finds a mother only if the first did, and the ratio rule can't fire. If either setting is changed back, the route is open again: first pass empty because of cooldowns or the lineage limit, a later pass finds a mother, and too many babies make the login an Eve.

**Distance to the launch site.** The offset is uniform up to 2000 tiles in x and in y: on average about 1333 tiles away along the longer axis and 667 along the shorter (at most 2000 and 2000). An adult walks 3.75 tiles per game second and, with the turn clock, 2.4 game seconds pass per turn: about 9 tiles a turn on foot. A walk of 1333 + 667 diagonal tiles costs about 1333 + 0.41 x 667 = 1600 straight-tile times, so the round trip camp-site-camp is about 360 turns, **about 14 game years** (25 turns a year) on foot over open ground, and up to about 630 turns (25 years) at the corners; children and elders are slower, a horse halves it and a car is up to 6 times faster. That is a large share of a 60-year life. A smaller radius would cut it in proportion (500: about 90 turns, 3.6 years on average; 300: about 2 years); the radius is unchanged pending a decision.

**Timers and the game clock.** `time-scale.patch` puts `server.cpp` and `map.cpp` on the game clock, which the turn clock pauses while agents think; `zz-game-clock-modules.patch` puts the remaining server modules with timers that affect players on it too, so every such timer lasts the same number of game years as for a human player and does not run while the game is paused (with the turn clock a game year, 25 turns, takes about 200 wall seconds at about 8 s a turn, against 60 in the stock game):

| Timer | Where | Stock length | Game years | Clock |
| --- | --- | --- | --- | --- |
| Rocket launch site placement | `periodicPlacements.cpp`, `server/contentSettings/periodicPlacements.ini` | 18000 s | 300 | game (was wall); with `mtsPersistPeriodicPlacements=1` (ours) the interval also continues across restarts (`mtsPeriodicPlacements.txt` in the run dir) |
| Lineage limit: time needed at other birth places before being born again at one | `lineageLimit.cpp`, `lineageLimitOtherLineHours` | up to 1.5 h (scaled by players: 0 at 10 or fewer, full at 50) | up to 90 | game (was wall); off here (0, see "Endgame settings") |
| Lineage limit: time one may live at one birth place (within `minRebirthDistance`) | `lineageLimit.cpp`, `lineageLimitOneLineHours` | 0.5 h | 30 | game (was wall); not checked while the other is 0 |
| Curse token regained, curse score decrement (time lived) | `curses.cpp`, `curseTokenTime`, `curseDecrementTime` | 7200 s, 3600 s | 120, 60 | game (was wall) |
| Curse block of a birth location | `curseDB.cpp`, `curseBlockDuration` | 157680000 s | permanent in practice | game (was wall) |
| Trust records, skipped families, tracked offspring line | `trustDB.cpp`, `familySkipList.cpp`, `offspringTracker.cpp` | various | - | game (was wall) |
| Decay and growth, homeland expiry (`homelandStaleSeconds` 3600 s = 60 years), birth cooldowns, epochs, language learning, Eve-placement memory | `map.cpp`, `server.cpp` | - | as stock | game (`time-scale.patch`) |

Still on the wall clock, none of which is a game timer: logs and backups (also `monument.cpp`, which only logs monuments), the connection ban list, the arc report and debug triggers; and in `server.cpp`, on purpose, message-flood batches, login and ticket timeouts, closing dead connections, the 1 s gap between a player's lines of speech, and the agents' birth-readiness poll (they must work while the game is paused). `zz-game-clock-modules.patch` has no switch for the clock: with `timeScale` 1 and the turn clock off the game clock is the real clock, so stock servers behave as before. An existing world's `curses.db` and `trust.db` hold wall-clock stamps, which the game clock (behind the wall clock under the turn clock) sees as in the future, so those records will not expire as intended; start fresh worlds. A `mtsPeriodicPlacements.txt` whose start time is far in the past (copied from another world, or kept across a world reset) makes the placement fire at once; delete it with the world.

Not changed: `minActivePlayersForNearPop` (15): the Launch Pad (and Endtower Base) need 25% of the living within 15 tiles and at least 15 alive; agents get the server's "+NEED N OTHER PLAYERS NEARBY+" notice. The Bell Tower base takes 6 x 3 epochs to settle. The craft macro (off live) can't plan waits over 60 s (`MAX_DECAY_WAIT_S` in `game/craft.ts`), so it could not plan the Bell Tower's settling or slow crops.

## Run setup (starting Eves, joins, respawns)

This is how the stock server decides Eve versus baby. Line numbers are for `OneLife/server/server.cpp` at the pinned `OneLife_liveServer` tag; our patches don't touch this logic.

- **Eve only when no mother is left.** A login becomes an Eve only when the list of candidate mothers ends up empty (`:10712`). There is no random roll for Eve versus baby.
- **Reconnects.** The same email reconnects to its living body (`:9597`), so an account is never born to itself.
- **Who can be a mother.** A woman aged 14-40 (`isFertileAge` `:4312`) who stands in her family's homeland, or whose family has no homeland and who has never been homesick (`:10077`). She must not be SIDS- or curse-blocked for this email (`:10089`, `:10130`).
- **Pass 0: cooldowns and kid limits.** Mothers on birth cooldown or with `maxLivingChildrenPerMother` (4) living kids are skipped (`:10101`). The cooldown is random, 0-5 min (Kumaraswamy distribution, mean about 2.3 min; `pickBirthCooldownSeconds` `:2141`). It is set at each birth (`:11079`) and is 0 for a new Eve (`:11640`).
- **Passes 1-2: the ratio rule.** If every candidate is on cooldown, passes 1-2 ignore cooldowns and the lineage limit (a limit on being born again at the same birth place, skipped at 10 or fewer players; a login blocked by it in pass 0 reaches the ratio rule in pass 2). With our settings neither applies, so this rule can't fire (see "Endgame settings"). The login still becomes an Eve if either ratio reaches 1.0 (`:10227-10294`):
  - helpless babies (age < 3) / adults >= `maxBabyAdultRatio`
  - babies / fertile mothers >= `maxBabyMomRatio`
- **Settings that don't matter here.**
  - The Eve window, `eveInjectionOn` and `minDaysForEveNaming` don't affect Eve versus baby.
  - The fitness-based forced Eve and special biomes need 30 or more players, or a generation above 100.
  - `forceAllPlayersEve` (`:10682`) is off.
  - Where an Eve is placed doesn't affect Eve versus baby: `scatter-eves.patch` (`mtsEveScatter=1`) overrides the stock moving grid and `forceEveLocation` (see `server/patches/`).

So quick logins alternate: an Eve, her baby (her cooldown is 0), another Eve (the only mother is now on cooldown and babies/adults = 1), that Eve's baby, and so on. **2N-1 quick logins give N Eves**, N-1 of them with a newborn. A local end-to-end run against the real server produced exactly this: Eve, baby, Eve, then joins born to both Eves.

In the study, the founders appear at the same paused instant. Later child requests and replacement
delays use the game clock. A 90-game-second stagger is about 38 completed 2.4-second turns,
with the configured jitter and maternal eligibility determining the actual arrival. The server
also enforces the study's founder grace and mother cooldowns. See `docs/turn-clock.md`.

What the agents service does (`logins.ts`):

1. **Burst.** First logins go one at a time, each after the previous one was born, until `INITIAL_EVES` Eves have appeared. The burst is capped at 2N+1 logins.
2. **Joins.** The other slots join one every `JOIN_STAGGER_S` +- `JOIN_JITTER`. Each join also waits, up to 10 min, until the family has room: helpless babies (< 3) fewer than fertile women and fewer than everyone else among our characters, or no fertile woman alive (then the login is an Eve anyway). Without this wait, the ratio rule turns a join into an extra Eve whenever every mother is on cooldown.
3. **Respawns.** A slot whose character died logs in again after a uniform 30-90 s delay, then the same family-room wait. This is a player choosing when to log in, not a rule change.

What is guaranteed and what isn't:

- **Guaranteed:** on a fresh world with only our agents, the burst gives `INITIAL_EVES` Eves. In a simulation of the rules above (`logins.test.ts`), every random cooldown draw gave 2 Eves and 8 babies.
- **Not guaranteed:**
  - Leftover fertile women from a stopped run, or human players, take the burst logins as their babies. The burst then stops after 2N+1 logins with fewer Eves. Reset the world (`server/reset-local.sh`) or use a new one per run.
  - We can't see cooldowns, homelands or curses. A woman who walks out of her family's homeland silently stops counting as a mother.
  - A join that waits the full 10 min becomes an Eve if the family is still full.
  - After a pause, agents log back in all at once.

## LLM outages

This applies when the provider fails with outage-class errors (401/402/403, 5xx, timeouts or network errors; not 429 or other 4xx) for longer than `LLM_OUTAGE_PAUSE_S`.

- **Status.** `/api/state` shows `run.status: "paused"`, `pauseKind: "llm-outage"`, a `pauseReason`, and `resumesAt` (the next probe). The system event `paused: LLM provider outage ...` is emitted and `outages.jsonl` gets a line.
- **Agents stop.** Every agent disconnects. Their characters stay in the world unplayed, so none acts on reflexes alone. The login scheduler holds every login, so no new lives start.
- **Lives are flagged.** Every life of the run that was alive at any point since the outage began gets `outage: true` and `validForStudy: false` in its `LifeRecord`, and `validForStudy` in `/api/deaths`. The study page should exclude these lives.
- **Recovery.** One tiny probe call goes out whenever the backoff allows (for a 402: 1 min, doubling to 30 min). When a call succeeds, the run resumes with a `resumed: ...` event. Agents log back in with the same emails, so characters still alive are resumed, and the reconnect isn't counted as a new birth.
- **Timing.** All timing is wall-clock; nothing assumes a game-year length.

## Owner pause and the distress monitor

While `LOG_DIR/research/pause.flag` exists (or after `POST /api/pause` with the control token), the run is paused the same way as an LLM outage: agents disconnect, logins are held, the turn clock holds, and `/api/state` shows `pauseKind: "owner"`. Removing the file (or `POST /api/resume`) resumes. Lives stay valid; the pause and resume go to `research/interventions.jsonl`. The distress monitor (`npm run monitor -- watch`, a separate process) emails the owner when an agent loops, thrashes or shows distress about its situation; see [docs/monitor.md](docs/monitor.md).

## Calibration and benchmarks (fast inference)

`agents/src/tools/calibrate.ts` plays one short session per model and setting against a game server and writes a scorecard JSON (`calibration.ts`).

The scorecard records:

- **Settings:** reasoning effort, `max_tokens`, provider preference, streaming, `decisionCycleMs` and `timeScale`.
- **LLM:**
  - calls; prompt, completion, cached and reasoning tokens (also per call)
  - cost and $/agent-hour
  - LLM latency p50/p90/p99, and time-to-first-token p50/p90 (streamed)
  - the provider that served each call
- **Turn time** (observation built to action dispatched), p50/p90/p99.
- **Decisions** per wall-minute and per game year.
- **Error rates:** JSON error rate and action failure rate.
- **Lives:** lives and Eves, deaths by cause, max generation, babies who survived past 3 (of those whose fate is known).
- **Firsts:** time to the first Sharp Stone, fire and clothing.
- **Comparable rates:** survival rates per wall-minute and per game year.

```sh
cd agents
npx tsx src/tools/calibrate.ts run --model openai/gpt-oss-120b --minutes 15 --agents 8 --port 8005 --out ../calibration \
    --reasoning low --max-tokens 600 --provider-sort throughput --cycle-ms 4000 [--provider-order groq,cerebras --allow-fallbacks 0] [--time-scale 1]
npx tsx src/tools/calibrate.ts summary ../calibration/*.scorecard.json     # markdown table across runs
npx tsx src/tools/calibrate.ts score <run dir> --model <id>                # re-score a finished run from its logs
```

- **Cost and setup.** It spends real money with a real key; `--max-cost` (default $5) caps a session. Streaming is on by default here, for time-to-first-token.
- **Time scale.** `--time-scale` only records the scale; start the game server at the same scale.
- **Fresh world per run.** Reset the world between runs, or give each run its own server, so leftover characters don't become mothers.

`agents/src/tools/bench-endpoint.ts` sends N realistic prompts to any OpenAI-compatible endpoint at a chosen concurrency, for example a self-hosted vLLM server, or OpenRouter with a provider preference. The prompts are the system prompt plus observations from `llm.jsonl` logs. It reports latency and TTFT p50/p90/p99, requests/s, output tokens/s, tokens per call, errors and the serving providers:

```sh
npx tsx src/tools/bench-endpoint.ts --url http://gpu-box:8000/v1 --model Qwen/Qwen3-32B --n 200 --concurrency 20 --max-tokens 600 logs/<run>/llm.jsonl
```

Both tools work free end to end against `npx tsx src/tools/fake-llm.ts --port 8791` (`--base-url http://127.0.0.1:8791` / `--url http://127.0.0.1:8791`).

To run several independent worlds in parallel (the effective n is the number of founding families), see [deploy/WORLDS.md](deploy/WORLDS.md).

Always-on mode and research data:

- `CONTINUOUS=1`: always-on. `MAX_GENERATION`, `MAX_LIVES` and `MAX_RUNTIME_MIN` are ignored and the population keeps going indefinitely. `MAX_COST_USD` defaults to 0 (no cap) in this mode unless set explicitly. Nothing halts the world on spend unless you opt in.
- Run identity in continuous mode: the current run is kept in `LOG_DIR/research/current-run.json`, and a restart **resumes** it: same run id, same emails, so each slot reconnects to its still-living character. The reconnect is logged as a `system` event with `data.reconnect: true` ("a01 reconnected to ..."), not a birth; the life record stays open (no `lost`, still valid for study), and a slot whose character died while the service was down is born again (its old life becomes `lost`). The event `seq` and `run.startedAt` continue. A fresh run starts instead when `NEW_RUN=1` is set, when `LOG_DIR/research/new-run.flag` exists (one-shot, removed on use; `deploy/hot-update.sh --new-run` sets it), after a halt, when `RUN_ID` changed, or when the game server restarted since (`GAME_SERVER_EPOCH`, set by `deploy/start.sh`; a server restart ends every living character). `RESUME_ACROSS_SERVER_RESTART=1` keeps the run anyway, for a server that keeps bodies across restarts. Per-process counters (`stats.totalBirths`, `totalDeaths`, LLM calls and cost in `/api/state`) restart from 0.
- `DAILY_COST_USD` (0 = off): opt-in rolling-24h spend cap across runs and restarts. When it's reached, LLM calls stop (characters idle, the starvation reflex still runs, some die) and `/api/state` shows `run.status: "paused"` with `pauseReason` and `resumesAt`. Calls resume by themselves when the window has room. Spend is logged to `LOG_DIR/research/spend.jsonl`, so a restart doesn't reset the window. `run.dailySpend.last24hUsd` is always reported, with or without the cap.
- Trait genomes and the study arm: see "Personality adapters (study arms)" below and `docs/study-config.md`.

## Personality adapters (study arms)

Every life gets a trait genome at birth (`agents/src/traits.ts`, study design §6.4-6.5): a genotype `g`, a per-life
noise term `e` and a trait setting `p = clip(g + e)`, logged per life in `<run dir>/genomes.jsonl` and
`LifeRecord.genome` (`docs/data-format.md` "Genomes"). Settings (defaults = `TRAIT_MODEL=study`):
`TRAIT_DIMS` (`O,C,E,A,N`; facets later are more names), `TRAIT_SEED` (20261204: fixes the simplex rotation and,
with the life id, every life's draws), `TRAIT_FOUNDERS` (`simplex`: founder k gets vertex k of a randomly rotated
regular simplex; `normal`), `TRAIT_FOUNDER_SD` (0.3), `TRAIT_W_MOTHER` (0.90), `TRAIT_W_CIV` (0.05; the mean
genotype of the run's living adults, `TRAIT_ADULT_AGE` 14; the rest pulls to 0), `TRAIT_MUTATION_SD` (0.13),
`TRAIT_NOISE_SD` (0.25), `TRAIT_CLIP` (1), `TRAIT_CLIP_GENOTYPE` (0), `TRAIT_MOTHER_WAIT_S` (30: a baby whose
mother's record is late waits for it). Draws use a NumPy-compatible generator, so
`numpy.random.default_rng(genome.seed)` reproduces a life; `agents/src/genome/genome.test.ts` checks the founders,
the child rule and a whole neutral civ against the reference `compbench/genome.py`. `TRAIT_MODEL=legacy` restores
the older mock mechanism (an Eve ~ N(0, 1) per dimension, a child = mother + N(0, 0.15), clipped to ±2.5, the long
dimension names).

`STUDY_ARM` (unset = no arm: traits recorded only, calls exactly as before):

- `mixed`: at birth the life's `p` becomes pole coefficients (`O_high` at p > 0, `O_low` at |p| for p < 0; each in
  (0, 1], one pole per trait), the life is pinned to one serving pod (`LLM_PODS`, JSON
  `[{"name","llm","mixer"}]`; unset = `LLM_BASE_URL` + `MIXER_URL`) and registered with that pod's mixer
  (`POST /agents`), and every model call of the life (decisions, retries, year lines) uses the model name the
  mixer returned. At death it is released (`DELETE`); a reconciler releases lives that ended up dead or lost. An
  all-zero genome uses the base model without a mixer call. The mixer slow or down: retries with backoff
  (`MIXER_RETRY_MAX_S` 60, `MIXER_TIMEOUT_S` 120) while the life lasts; until then the life's turns are held
  (`ADAPTER_WAIT_S` 15 per turn; no call, nothing shown to the agent), never played on the base model; 400/422
  stop the retries and alert; 409 or stale pole files rebuild the registration. All of it goes to
  `<run dir>/adapters.jsonl`, `LifeRecord.adapter`, system events and `/api/state` `study`.
- `control`: the base model for every life, never a mixer call; the genome is drawn and recorded only.

Model requests in the control arm are byte-identical to human-parity's (`agents/src/agent/wire.test.ts`, fixture
captured on 65885a0); the mixed arm's differ only in the model name. Keys: `MIXER_API_KEY` / `LLM_API_KEY`, or
`*_FILE` naming a file that holds them. `MIXER_SET` (`cleaned` | `raw`).

Founders' grace: `FOUNDER_GRACE_YEARS` (3 game years; 0 = off): after the starting Eves appear, no login (join or
respawn) until each living founder has had that long, with ages from the game (`logins.ts`). The server side is
`mtsEveBirthCooldownSeconds` (`zz-eve-cooldown.patch`; set it to 60 x the years), without which the burst itself
alternates Eve, baby, Eve.

Local testing: `npm run fake-pod` (fake LLM + fake mixer, `src/tools/fake-mixer.ts`) and
`STUDY_ARM=mixed LLM_BASE_URL=http://127.0.0.1:8791 MIXER_URL=http://127.0.0.1:8792 ... npm run dev`.
`src/agent/mixer-live.test.ts` runs against a real mixer when `MIXER_TEST_URL` is set. The study's two worlds:
`deploy/study/` and `docs/study-config.md` (`npm run study-diff`).

## Research data (lives, lineages, traits)

**Traits** reach the model only in the mixed study arm, through adapters (above); otherwise they are recorded only (`traitSource: "mock"`). Prompts and observations never mention them.

- A **life** is one character, from birth to death: `lifeId = <runId>:<playerId>`. Each rebirth of an agent slot is a new life with its own genome (above; `inherited: true` for a child of one of our lives). Each life also gets an `activity` tally (moves, tiles walked, forage, eat, craft, baby pickups, feeds, says, ...), counted from its events. See `LifeActivity` in `agents/src/api-types.ts`.
- A **lineage** is identified by its founding Eve's lifeId (or, with `founderIsEve: false`, by the first of our lives born to a mother who isn't ours). It's extinct once no member may still be alive anywhere. Characters we stopped playing without seeing them die (run stopped, service restarted) are `lost`: they count as possibly alive until they would die of old age (`presumedEndAt`), and they can still pass traits to children.
- Code: `traits.ts` (sampling), `lives.ts` (pure reducer over events, lineages), `lifestore.ts` (persistence), `spend.ts` (rolling spend ledger), `research-api.ts` (endpoints). Tests: `npm test` in `agents/`.
- Persistence under `LOG_DIR`: `research/lives.snapshot.json` (rewritten every 10 min) plus `research/lives.journal.jsonl` (changed records appended as they change). On startup the service loads both, so history survives restarts and spans runs. Per-life event logs are written to `<run dir>/lives/<playerId>.jsonl` and read from disk on request.

API (all GET, JSON, CORS `*`; types in `api-types.ts`):

| Endpoint | Returns |
| --- | --- |
| `/api/lives?since=<ms>&limit=<n>` | `LivesResponse`: lives with `updatedAt > since`, oldest update first (limit default 1000, max 5000; `more: true` = page again from the last `updatedAt`) |
| `/api/lives/<lifeId>` | `LifeRecord` (404 if unknown). URL-encode the id. |
| `/api/lives/<lifeId>/log?before=<seq>&limit=<n>` | `LifeLogResponse`: the life's birth/death/thought/say/action/craft events, newest first (default 100, max 500; `nextBefore` for the next page) |
| `/api/turns/agents`, `/api/turns?agent=<key>&after=<seq>&limit=<n>`, `/api/turns/<seq>` | Turn records, read-only: the lives with their turn counts; turns after a cursor (`recent=1` for the latest of everyone, `full=1` with the pages); one turn in full (system prompt and page as sent, raw reply, thinking, result). The reader page is at `/logs`. [docs/logreader.md](docs/logreader.md) |
| `/api/lineages` | `LineagesResponse` |
| `/api/deaths?limit=<n>` | `DeathsResponse`: recent observed deaths with cause, age and traits (default 50, max 500) |

`/api/state` also includes `traitDims`, `traitSource`, the `lifeId`/`lineageId`/`traits` of each agent's current life, `lifeId`/`lineageId` on players who are our lives, and `run.continuous`/`pauseReason`/`resumesAt`/`dailySpend`. Bad query params return 400 and unknown ids return 404, both as `{ error }`.

## API

Contract and docs: `agents/src/api-types.ts`. `GET /api/state` (includes `focus` and `story`), `/api/map`, `/api/events?since=N`, `/api/stream` (SSE), `/api/objects`, `/api/story/history?limit=N` (past story versions, newest first; default 20, max 200), `/api/inventions?limit=N` (first time each technology item was made in the current run, newest first; `&run=<runId|all>`), `POST /api/start`, `POST /api/halt`.
Contract and docs: `agents/src/api-types.ts`. `GET /api/state` (includes `focus` and `story`), `/api/map`, `/api/events?since=N`, `/api/stream` (SSE), `/api/objects`, `/api/story/history?limit=N` (past story versions, newest first; default 20, max 200), `/api/agent-spec` (what agents are told and can do: the real system prompt, the action list, key settings, the declared interventions, and the latest finished adult turn from this run; cached 60 s; feeds `agents.html`), `POST /api/start`, `POST /api/halt`.

## Recording and replay

```sh
cd agents && npx tsx src/tools/record.ts http://localhost:8787 ../recordings/showcase.jsonl   # waits for the run to start, exits when it halts
```

The recorder polls `/api/state` (every 2 s), `/api/map` (every 6 s, stored as cell deltas) and `/api/events`. `.github/workflows/pages.yml` builds the viewer in replay mode and publishes it with `recordings/showcase.jsonl` to GitHub Pages.

## Deploying live

**Fly.io (one machine, both processes):** `fly.toml` + `deploy/Dockerfile` + `deploy/start.sh`; commands, secrets, backups and costs in [deploy/README.md](deploy/README.md). The supervisor restarts a crashed agents service without touching the game server, and `deploy/hot-update.sh` ships new agents/viewer code to the running machine without ending any living character (rollback: `deploy/hot-update.sh rollback`). Game-server, patch, dependency or Dockerfile changes need a full `fly deploy`, which restarts the world.

Alternatively, two long-running containers (not serverless): `server/Dockerfile` (game server, TCP 8005, private only, volume at `/data`) and `agents/Dockerfile` (agents service + built viewer at `/`, public on 8787, set `OHOL_HOST` to the server's private hostname). Any Docker host with private networking works; `*/railway.json` are configs for Railway. Set `MAX_TOTAL_COST_USD` or `OPEN_CONTROL=0` before exposing the Start button.

## Interventions (what we add on top of the game)

Keep this list current. Anything here is a possible experimental variable.

Game settings (declared conditions, approved by the user):
- **Naming rules.** In the pilot, `OHOL_SETTING_mtsAssignFounderSurnames=1` gives each new founding Eve a distinct surname. She chooses her own first name once by saying `I AM` followed by one word. With the setting off, a founder chooses both names, and the server refuses any previously used family surname. Only the founder can name herself in either mode. Children inherit their mother's surname. A repeated first name within a family receives a Roman numeral through X.
- **New-player food bonus ON.** Set by `server/settings/mtsNewPlayerFoodBonus.ini=1` and `server/patches/new-player-food-bonus.patch`.
  - **What it is in stock OHOL.** New players get +`newPlayerFoodDecrementSecondsBonus` (18 s) on every food pip's drain time, halving with each `newPlayerFoodBonusHalfLifeSeconds` (10 h) of lifetime play. Drain becomes `4 + 40*heat + 18` s per pip (`computeFoodDecrementTimeSeconds`, `server.cpp:4070`). The bonus is set at `:11769-11787`.
  - **Why nobody had it.** The stock server applies the bonus only when the stats server answers (`isUsingStatsServer() && !lifeStats.error`, `:11772`). `playerStats.cpp:72` needs both `useStatsServer` and `remoteReport`, and both are off on our server.
  - **What the patch does.** Every non-tutorial life gets the full bonus (lifetime 0, no decay), so it is the same fixed condition for every life. The eating bonus stays at its shipped value, 0.
  - **Turning it off.** Set `OHOL_SETTING_mtsNewPlayerFoodBonus=0`. The server reads settings at each login, so new lives pick up the change.
  - It may become unnecessary if the game clock is slowed (`TIME_SCALE`). Treat runs with and without the bonus as different conditions.

Run protocol (the same in every condition; recorded in the `run started` event):
- **Fixed decision cadence** (`DECISION_CYCLE_MS`): every model decides at the same pace, whatever its latency.
- **Starting setup and login timing.** `INITIAL_EVES`, the join stagger, the respawn delay and family room govern when a slot requests entry. See "Run setup".
- **Outage pause:** lives alive during an LLM outage are flagged `validForStudy: false`.

Equivalent to what a human gets from the official client (always on):
- Pathfinding / click-to-walk, auto-approach before using something, keep-alive, position sync. Paths go around known dangerous animals (Wild Boar, Wolf, Grizzly Bear, Rattle Snake) by 4 tiles, the farthest they jump in one move (or their attack distance + 1 if larger), when a detour of at most 24 tiles exists; otherwise the result says which animal the path passed, and a walk stops when an animal wounds you. A human sees the animal and steers.
- Own name shown explicitly; deaths the character witnessed (who, relation, where) for 5 minutes (the client shows the body/grave).
- What the client draws on screen, as text: your own wound, sickness or dying state as a condition (not a held item; `GameData.condition`); others' wounds; people at their current spot (a carried baby with its carrier, a walker mid-walk with "walking to"); a plant and the food it gives named apart ("Wild Carrot (plant)"); server notices (`MS`); the refusal cue when a baby won't take food; speech from another family tagged (the server scrambles it; languages are on from 1 player here).
- Hunger and heat values plus "STARVING"/"too cold" labels (stand-in for the hunger bar and heat meter), and relationship labels (mother, child, sibling).
- **Food drain rate** (`agent/observe.ts`): "drains 1 pip per N turns; runs out in about M turns", from the food time the server already sends (`HX`). A human watches the bar shrink; the model gets the same information as a number.
- **Home Marker** (`game/world.ts`): tracked exactly as the client does: the marker nearest the birth chunk's centre (within 16 tiles; children born near their family's marker inherit it), or one the character places. The client shows an arrow and distance; the agent gets "Home: (x,y), 12 tiles NE".
- **Nearest water and fire/heat** within 20 tiles, with direction (`agent/observe.ts`): what a human sees on screen, summarised.
- **Timers on short-lived things** (`agent/observe.ts` `decayTimer`, `game/world.ts`): a thing in view or in hand that changes on its own within 5 game minutes (fire, hot coals, ashes, burning tinder, a firing kiln, hot iron, a ripe carrot row, a leaf) shows what it becomes and in how many turns: "Fire: (3, 4) (becomes Hot Coals in about 7 turns)". The decay time comes from the game data; the age from when this client saw the object appear (a picked-up or dropped item keeps its age); "within N turns" when it was already there when first seen. A human sees the fire shrink; moving animals get no timer.
- **Danger line** (`agent/observe.ts` `dangerLine`): dangerous animals within the view radius (8 tiles, `VIEW_RADIUS` in `config.ts`) with position, distance and direction: "DANGER: Wild Boar at (5, 0), 5 tiles E". A human sees them on screen. One that comes within `DANGER_ALERT_TILES` (5) is a salient event (`agent/salience.ts` `dangerEvents`; the animals the game data marks as able to wound and moving: wolf, bear, boar, snake, mosquito swarm, ...): "a wolf is 4 tiles away to the east, at (4, 0)". It is urgent, so it stops a walk (mid-way: a new MOVE to the next tile replaces the rest of the path, as a new click does) and the rest of an action list; per kind it comes again after `DANGER_ALERT_COOLDOWN_ROUNDS` (5) rounds of the run (act windows of the turn clock, which pass while the agent walks, waits or thinks; a held turn does not count), at once when that kind comes 2 tiles closer than when the agent was warned, and every round for an animal that chases people (the game data's move type) while it is within its jump. So an animal that stays near does not stop every turn. A repeat of an event that was in the observation the current action was decided from (under JUST HAPPENED, or a dangerous animal within `DANGER_ALERT_TILES` then: the same animal, the same crying baby, the same attacker) does not stop that action unless the animal is closer than it was then (a thinking turn has no such exemption: it can't start with anything urgent around); it is still shown under JUST HAPPENED, so an agent walking away from a chaser gets a full walk. A human sees it approach and stops. Also urgent: a wound or sickness in your own hands ("a Wolf wounded you (Bite Wound)", "you were wounded: Knife Wound", "you caught Yellow Fever"), someone starting an attack on you (the server's PJ, sent only to the target: "<who> is coming to kill you (holding a Knife)"), and a fight within 5 tiles (the server's "X HAS JUST WOUNDED Y WITH THE Z" notice, or a wound appearing in someone's hands: "<who> was wounded (Knife Wound), 2 tiles away"); farther away they are noted without interrupting.
- **Actions lists** (`ACTION_LIST_MAX=4`; `agent/steps.ts`), human-UI equivalent: a reply may give up to N actions that run back to back, like a human clicking quickly while thinking. The list stops at the first step that fails or as soon as a salient event arrives, and each step's result is reported; the next turn's recent actions end with one line saying what was not done, why and how many steps ran: "(not done: use (4, 0), drop) -> skipped because step 1 (use (9, 9)) didn't work: <its result>; ran step 1 of 3", or "... skipped because something happened: <the event>; ran steps 1-2 of 3". Needed for the 10 s decay windows of the fire chain (Ember Shaft, Ember Leaf, Burning Tinder) and of hot iron: 4 fits the ember chain (drill, swap for leaf, leaf on shaft, ember leaf on tinder) in one list. Not easier than for a human: a human chains clicks at about one per second.
- **Stale-target check** (`agent/steps.ts`): the observation is built right before the LLM call; when the action runs, a target tile whose object changed meanwhile (taken by someone, decayed) is not acted on and the model is told what it is now; a person who moved is noted. A human sees the change before clicking.
- **Human parity** (checklist with the test for each: [docs/human-parity.md](docs/human-parity.md)): writing (speaking while holding a writable thing writes on it; the prompt says so in one line; things that can be written on or carry writing are marked), reading aloud shown as reading with a map's place, every grave and bones labelled as the client's hover does (GRAVE/GO), worn and other containers by slot, the 19 emotes sent and others' emotes seen, the yum slips (bonus food, chain, YUM/MEH), the /MOTHER /LEADER /PROPERTY /ORDER /UNFOLLOW commands, other biomes and floors in view, others' clothing, war and peace with other families (WR), owners of property gates (OWNER/OW; a stranger owner described, not named). Everything in view is listed: things within 8 tiles and people within 12 (`VIEW_RADIUS`, `PEOPLE_RADIUS`), up to 60 kinds and 30 people (`OBS_MAX_KINDS`, `OBS_MAX_PEOPLE`); `OBS_LEGACY=1` restores the earlier observation.
- **Durations in turns** (`agent/turns.ts`): all times in the prompt and observation are converted from game seconds to the agent's decision turns (decision cycle x server time scale). A presentation choice, no extra information.

Deliberately less than a human player:
- **Names only as heard** (`agent/people.ts`): the client shows every named person's name on hover; an agent knows by name only itself, its family, and people whose naming or introduction it heard (or named in a remember note). Others are strangers described by sex, age and flower. Graves name the dead, strangers too, as the client does (`GRAVE_NAMES=shown`, the owner's choice; `as-heard` applies the name rules to graves as well).
- **No cursing** (`zz-no-curses.patch`, `mtsNoCurses=1`): "CURSE YOU", "CURSE <NAME>" and the other curse phrases are plain speech; nothing is recorded, nobody is cursed, and the prompt no longer mentions cursing or forgiving. In OHOL a cursed login can be turned into an Eve (a Donkeytown Eve when curse-blocked near every mother, or an Eve when it cursed the only fertile woman alive), and the study must never create one. Checked by `npm run curse-probe`.
- **No /DIE for babies**: the client lets a baby under 2 end its life; the server then puts a lineage ban on the login (`server.cpp` DIE), and the harness reuses one login per slot for all its lives.

Like human experience or the wiki (on for now, may change later):
- **Game facts and an early-game playbook in the system prompt** (`agent/prompt.ts`): food drain vs heat including the food bonus (`FOOD_BONUS_S`; cold drains ~1.7x faster with the bonus, ~3.5x without), food values, newborn survival unheld (3 cold pips, in turns), the nursing rules (a pickup refills only a starving baby and costs the woman 1 food), camp priorities (water + berries, Sharp Stone, fire, clothing, basket / Home Marker, bowls, berry farm), fire upkeep (Fire to Hot Coals to Ashes in turns; kindling refeeds fire and coals, not ashes), cook on Hot Coals not Fire (it burns), watering regrows an empty wild gooseberry bush and a domestic one needs soil then water, food values falling with generation (stock `eatBonus`/`eatCostMax`), "don't stand idle holding a baby while hungry", naming/leadership phrases, broad objective. Numbers are checked against our server build (`docs/research/ohol-success.md`). Could be cut down to a minimal prompt.
- **Recipe hints** (`RECIPE_HINTS=1`, `agent/observe.ts`): every turn, lists what the held item or bare hands would do to nearby things (up to 10). Stronger than the wiki because it's contextual and free.

Declared changes to the game itself:
- **Time dilation** (`TIME_SCALE=k`, default 1 = stock; `server/patches/time-scale.patch`): the game clock is slowed k× uniformly so LLM reaction time matches the game's pace; all in-game ratios are preserved. Aging, hunger and heat drain, decay and regrowth, cooldowns and walking speed all run k× slower in wall time. The server reports durations and speeds in wall seconds, so clients need no special handling. Set the same `TIME_SCALE` for the server and the agents. How to pick k: [docs/research/time-scale.md](docs/research/time-scale.md).
- **Per-person flowers** (`agents/src/flowers.ts`, `lives.ts`): not in the original game. Every character wears a flower in its hair (11 shapes x 7 colours: five real OHOL flower sprites and six AI-generated in the OHOL style, `viewer/public/flowers/`), visible to agents and viewers, so individuals can be told apart (siblings otherwise share hairstyle, face and similar hair colour). The agents service assigns it at birth, never one that anyone alive in the world wears (77 variants against at most 36 people; within a family also a different shape and colour while possible) and stable for life, also across restarts (the stored record keeps it); the viewer draws `LifeRecord.flower`. Observations show it as "You wear a blue daisy in your hair." and next to each nearby person ("#12 Hope Dawn (woman, 24, red rose)"); the system prompt says everyone wears a unique flower. With `PERSON_NAMES=1` (the pilot) agents see no `#N` numbers at all: people by the name the agent knows, the unnamed and strangers by sex, age and flower ("a woman, 20, with a red poppy"), and `pick_up_baby`, `feed` and `give` take `"person":"<name or flower>"` (`agent/people.ts` `resolvePerson`; ids stay in the logs and the API).
- **Player saves across restarts** (`mtsPlayerSaves=1`; `server/patches/player-saves.patch`): stock OHOL loses every living character when the server restarts. With saves on, a restart or crash brings them back: same id, name, lineage, position, age, food, held item and clothing. The downtime doesn't count, because the game clock is paused for restored players. A `kill -9` rolls players back to the last save: with the turn clock on, the end of the last round (at most the round in progress is lost); without it, up to 30 s. The agents must log back in with the same email; a restored player who doesn't return within 15 min dies. Details and limits: [docs/research/game-saves.md](docs/research/game-saves.md).

Beyond a human player (kept for now, noted):
- **`craft <item>` macro** (`CRAFT_MACRO=1`, default on; `game/craft.ts`): **temporary; the user intends to reconsider removing it before the main study.** The agent names an item; code plans the recipe chain over the game's transition graph from what is held and in view (20 tiles), and performs the steps (pick up, drop, use) itself, up to 12 transitions per action, interruptible by urgent events. It reports progress, missing ingredients, or why it stopped. The knowledge is wiki-level (a human with onetech open); the automation of many clicks is beyond a human. Runs with and without it are different conditions.
- **Forage action** (`Body.forage`): one action that walks to the nearest (or chosen) hand-pickable food, picks it and eats it. Whatever is in hand comes along: a tool or a baby is set down next to the food for the pick-and-eat and picked back up right after. The agent chooses to forage; code chooses which food.
- **Starvation reflex** (`Agent.turn`): at food <= 2 (age 3+), code runs forage without asking the LLM, at most every 20 s. Logged as `reflex: true` in events.
- **Food summary** (with recipe hints on): hand-pickable food left within 20 tiles (counting berries left on bushes) and the nearest spots with coordinates. A human sees the bushes; the count is a convenience.
- **Babies line** for mothers: where each of her babies under 3 is (in her arms, held by someone, or on the ground at x,y) and that an unheld newborn dies within ~4 turns. Replaces the old, wrong "starves within a few minutes" nudge.
- **Birth spot as home** when no Home Marker is known: "You were born at (x,y)". The client doesn't show absolute positions, so this is marginally beyond the UI.
- **Event-driven turns** (`agent/salience.ts`): salient events (own baby says "F", food falls to half / a quarter / starving, birth, a death nearby, being picked up or put down, speech nearby) wake an agent early and end a `wait`, and urgent ones cut a long walk or a craft short; the triggering events are listed under "JUST HAPPENED". A human notices these by watching; the agent gets them as alerts. The minimum decision interval still applies.
- **Babies wait for events**: under age 3 an agent with nothing new happening is asked at most every `BABY_IDLE_MAX_MS` (default 60 s) instead of polling; babies under 2 keep the 15 s minimum interval.
- **Wasted-turn feedback** (`agent/reply.ts`): an unparseable reply or an invalid action is explained in the next observation (with the valid action types). Fair play: the human UI simply doesn't allow malformed input.
- **Mild reasoning cap** (`LLM_REASONING_CAP=1`, default on): the model keeps some reasoning, capped at `LLM_REASONING_MAX_TOKENS=300` reasoning tokens (OpenRouter `reasoning.max_tokens`; set 0 to send `reasoning.effort: "low"` instead) inside `LLM_DECISION_MAX_TOKENS=800` in total, so decisions arrive faster and the visible JSON (with its `thought`) is not truncated. A model that ignores the cap and returns a cut-off reply gets one retry with the full `LLM_MAX_TOKENS` budget; after two such failures it runs uncapped. Not a game aid, but it changes how much the model thinks per turn.
- **Edible food list** (with recipe hints on): nearest hand-pickable food with coordinates, so the agent can pick a target for `forage`.
- **Nudge line** in observations for mothers: "A baby left alone starves within a few minutes."
- Babies decide every 15 s instead of every `DECISION_CYCLE_MS` (8 s).

## Costs (measured)

Gemini 3.8 Flash: about $0.003 per decision (~5k token prompt). Before the fixed cycle, latency set the pace: one agent decided every 4-6 s, roughly $2-3 per agent-hour. The 8 s `DECISION_CYCLE_MS` caps it at 450 decisions per agent-hour. See `docs/research/cost/` for the full model. 10 agents for 24 h would be ~$500-700. Cheaper options: `anthropic/claude-haiku-5.5` or `deepseek/deepseek-v4-flash` are ~10x cheaper per token; shorter observations; slower decision interval; only calling the LLM when something changes.

## Things learned about OHOL

- Protocol is plain text over TCP, spec in `OneLife/server/protocol.txt`. Login with ticket checks off accepts any email.
- Stock coordinates are relative to each player's birth position. Patched.
- Wild food doesn't regrow quickly. Respawning every Eve at one spot starved ~100 lives in 90 minutes on the first Railway run.
- You can't walk "down" (y-1) out of a blocking object you're standing in. Eve spawn points can be on a monument, so this matters.
- `USE` needs the target orthogonally adjacent or under you. Paths are 8-way, max ±16 tiles per `MOVE`.
- Babies under 0.2 years can't move. A woman nurses a baby by carrying it. Babies starve fast if put down.
- Birthlands and Eve windows only turn on above 15 players. Family languages are on from 1 player here (`server/settings/minActivePlayersForLanguages.ini` = 1), so speech between families is always scrambled until it is learned (`language-learning.patch`), except between the founding families with `mtsFounderLanguagesShared=1`.
- Naked characters get very cold (heat ~0.07), which speeds up hunger. Clothing and fire matter early.
- Eve naming needs `minDaysForEveNaming=-1`. Default is 15 days of account age; with the stats server off, a returning email's account age reads as -1, so even 0 blocks every agent's second and later lives (server replies "NAMING HELP").
- `server/stressTestClient.cpp` in upstream is a minimal reference bot.

## Next

- Sprites from OneLifeData7 in the viewer instead of colored squares.
- Measure baby survival and generations per run; tune the prompt (cold, clothing, fire) without scripting behavior.
- Cut cost: compact observations, event-driven calls, cheaper model for babies.
- Experimental conditions: persistent vs per-life memory, recipe hints on/off, model diversity per slot.
- Look for prior OHOL agent work before claiming novelty.
