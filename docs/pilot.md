# Pilot: does a thinking turn change what an agent does afterwards?

Earlier replays showed a thinking hint whenever thinking was possible. Agents chose it on 3–6% of those
decisions. The current pilot measures how often plain Qwen3-32B chooses to think with the action in the menu
and no routine hint. It records whether agents choose to think after the once-per-game-year reminder or after repeated attempts.
Every eligible life can receive reminders. All lives in the pilot share this configuration.
For a long run use the dedicated Fly app below. A laptop that sleeps during play loses the connection.

The settings are `deploy/study/pilot.env`, an overlay on `shared.env` + `control.env` (docs/study-config.md "A third
file: EXTRA_ENV_FILE"). It changes only: the nudge (on, every 25 rounds, every life), the play settings below ("Play
settings"), alerts to the outbox only
(`MONITOR_EMAIL=file`, `ALLOW_FILE_ONLY_ALERTS=1`), no off-site backup (`BACKUP=off`, `ALLOW_NO_BACKUP=1`), run id
`pilot-nudge` with label "Pilot · thinking nudge · Qwen3-32B", the pod, ports 8015 (game) and 8799 (API, viewer), and
folders under `~/ohol-pilot/`. Everything else is the study's control arm.

## Play settings

On top of the study's control arm, `pilot.env` sets these for the pilot only (`shared.env` keeps the study's values; the
pilot overlay test in `agents/src/tools/study-config.test.ts` checks every one):

| setting | pilot | study | what it does |
| --- | --- | --- | --- |
| `AGENT_COUNT` | 24 | 36 | slots: at most 24 characters alive at once |
| `TIME_SCALE` | 0.33 | 1 | the act window lasts 2.4 x 0.33 = 0.8 wall seconds instead of 2.4 |
| `ACTION_LIST` | 0 | 1 | disable lists of actions |
| `EXCLUSIVE_ACTIONS` | 1 | 0 | choose one ordinary action, which may be speech, a goal or a memory edit |
| `THINK_HINT` | 0 | 1 | suppress the ordinary reminder about thinking |
| `THINK_REMEMBER_MAX` | 0 | 2 | saving a memory takes a separate ordinary turn in the pilot |
| `OHOL_SETTING_mtsAssignFounderSurnames` | 1 | 0 | each new founder starts with a distinct surname and chooses her first name by saying “I AM” followed by one name |
| `OHOL_SETTING_mtsFounderLanguagesShared` | 1 | 0 | the six founders who enter together, and everyone born into their families, understand each other's languages completely from the start; a later Eve and her family learn as anyone does; the prompt's family-language sentence says so |
| `OHOL_SETTING_mtsFollowLanguageFraction` | 0.8 | 0 | to choose a leader from another family, the pair must be able to understand 80% of the game's frequency-weighted speech sounds. Babies can inherit a leader |
| `THINK_NUDGE_EVERY_TURNS` | 25 | 50 | one scheduled reminder per game year for each eligible life |
| `GOAL_AGE_REMINDER` | 0 | 0 | available for replaying the separate ten-turn goal-age trial |
| `OBS_ACTIONS` | 10 | 30 | actions shown under YOUR LAST ACTIONS (the newest 10, repeats in a row still collapsed with a count) |
| `OBS_THOUGHTS` | 0 | 10 | thoughts shown under YOUR LAST ACTIONS (0 to 10). The pilot shows none: no "Your recent thoughts" block, and the system prompt's note speaks of actions only. From 1 up, with `OBS_COMPACT`, they are that many different thoughts out of the last 40: a repeated one is shown once, at its latest time, with its count |
| `THINK_COOLDOWN_TURNS` | 0 | 25 | no wait between thinking turns: `think` right after a `think` runs |
| `MEMORY_YEAR_BLOCKS`, `MEMORY_BLOCK_YEARS` | 1, 5 | 0, 5 | YOUR PAST YEARS shows blocks of 5 years (2 to 10), the last `MEMORY_YEAR_LINES` (2) of them, instead of single years |
| `THINK_NUDGE_ON_REPEAT` | 5 (wording b) | 0 | after five repeats without progress, or six decisions going round a cycle of 2 or 3 different steps that ends where it began (pick up, drop, pick up, ...), offer `think` as one possible choice |
| `LIFE_STAGES` | 1, notes cleared | 0 | a line at each life stage; at 3 the goal, earlier thoughts and notes are cleared |
| `REMEMBER_DEDUP` | 1 | 0 | a note too close to a kept one replaces it in place (same number, new text and time; "you already had a note like this; it was updated"); an exact duplicate changes nothing ("already remembered") |
| `GOAL_WORDING`, `REMEMBER_WORDING` | owner, examples | today | wording for the goal and memory choices |
| `OBS_TRIMS` | 1 | 0 | shorter observations, up to three nearest food sources, no stock totals or routine time-to-empty estimate |
| `OBS_YOU_COULD` | 0 | 1 | no YOU COULD section |
| `SUMMARY_AT_ACT` | 1 | 0 | year lines start in the act window |
| `RESULT_HINTS`, `PROMPT_FACTS` | 1 | 0 | what the game allows around carried babies; how things pass between people; with no hand-pickable food in range, the forage refusal and the food line end with a next step (food seen farther off earlier, or "Walk further to see new ground; different terrain has different food."); the world goes on past what you see |
| `PERSON_NAMES` | 1 | 0 | no "#N" numbers: people by name, the unnamed and strangers by their flower; actions take `"person":"<name or flower>"` |
| `OBS_COMPACT` | 1 | 0 | a shorter, plainer page: consecutive identical actions and thoughts collapsed with a count (×N), the Holding and Food lines at the very end, words for heat ("very cold" ... "very hot"), food ("Food: 20 of 20 (full)."), ages ("Age 20.", "newborn", whole years) and the goal's age ("set 7 years ago, when you were 13"), flowers as "pink milkweed in hair", no plant timers, Craving or yum lines, and no "said your name" alert when HEARD shows the words |
| `BABY_CRY_WHEN_NURSED` | 0 | 1 | a nursed baby's bare hunger cry is not uttered |
| `TRACE_FORMAT` | 1 | 0 | each life is one running conversation of tool calls and their results instead of a page built each turn ([the trace format](trace-format.md)). The page settings in this table still shape the life log and the year lines, and the page itself is one switch away |
| `TRACE_TURNS_MAX`, `TRACE_TURNS_KEEP` | 75, 50 | 75, 50 | the conversation holds 50 to 75 turns: at 76 the oldest 26 are dropped in one step and the opening message is rebuilt (every 25 turns, one game year) |
| `TRACE_OTHERS_ACTIONS` | 0 | 0 | 1: "Meanwhile" also says what each other person in view just did |
| `MEMORY_MAX_ENTRIES` | 100 | 25 | notes kept; in the trace format the limit is not stated to the agent |
| `WAIT_WAKE` | urgent | all | a wait ends early only for urgent things and speech meant for the agent |

Ordinary turns and annual memories run with model reasoning disabled. The annual writer gets the year’s transcript and up to 200 output tokens to write one line of up to 240 characters. The pilot uses `OBS_LAYOUT=current` and the study’s six founder tiles.

**One choice per turn (2026-12-08).** A normal turn allows one action and an optional short thought.
Choosing `think` starts a second call with no prefilled answer. The agent stands still for six rounds unless interrupted.
The completed reply must include a goal and may include a short thought. Repeating the current goal exactly keeps its original date.
A goal can describe a broader intention, a specific result and several steps or conditions in plain text.
Saving a memory takes its own ordinary `remember` action. An extra field invalidates the whole thinking reply.
See [the reply format](study-config.md#one-action-per-turn-exclusive_actions-and-action_list).

**What to measure.** Start with `thinkSelections.open` in the pilot report. It counts choices of `think` among
valid decisions where the action was available and no prompt line encouraged it. `blocked` counts the same
choices when a check such as the cooldown would prevent the action at decision time. `unprompted` combines
those two groups. The report lists scheduled nudges, repetition nudges and generic hints separately; repetition nudges for a short cycle are also counted on their own (`stats.thinkTurns.cycleShown`, `cycleFollowed`, beside `repeatShown`, `repeatFollowed`; `repeatCycle` on the decision and think lines in llm.jsonl).
Babies and older logs without this context are unclassified. A request can be refused or interrupted.
Check the separate thinking outcomes to see what ran and what was kept.

The pilot report also measures the length of goal proposals on ordinary and thinking turns, including repeats.
There is no separate character limit on the active goal. A saved memory is still limited to 200 characters.
The agent can keep 25, and it sees the last two blocks of its past years separately, each up to 400 characters.

**Past years in blocks.** The year lines are written as before, one per game year, and kept with the life. The page
shows blocks instead: the first runs from birth to age 8 (3 + 5; nothing is shown before 3, and the baby years are
folded into it), then 8 to 13, 13 to 18 and so on; an Eve's start at the age she starts at. Each time a year line
lands, its block is written again from that block's year lines alone by one more background call (a block of one year
is that year's line, with no call), so the open block grows a year at a time and a closed one never changes. Only the
last two blocks are shown, so the section stops growing. Block calls are `kind: "yearblock"` in `llm.jsonl`; the blocks
are saved beside the year lines (`research/year-lines/<run>/<agent>.json`, `blocks`) and come back after a restart.

**People by name (`PERSON_NAMES`).** A person-targeted action that names someone the character knows by name who is
not in view answers "NAME is not in view; last seen at (x, y), N turns ago" (the place and time they left its view;
just "NAME is not in view" if it never saw them), instead of "nobody in view is ...". A `search` for such a name, or
its own, answers that it is a person and where, and that search looks up how things are made, instead of "nothing is
called ...". In the 9 Dec run all 11 "nobody in view" refusals and most failed searches named a child who had walked
out of view.

**Walks.** A carried player sends no walk or use (the server ignores a carried player's actions): the result says who
carries them and that "jump" wriggles out. A walk the server cut off or never confirmed says which ("picked you up",
"the walk was cut short. You can walk on from here", "the walk did not go through. Try again") instead of "movement
interrupted". Behind it is a fix for the server's forced-position handshake (agents/src/game/world.ts `forceAgain`):
a child put down in the same server step as her own walk was left unable to act for the rest of her life.

**Babies (`RESULT_HINTS`).** The server's rule (server.cpp, the BABY message and the food decrement): a woman of 14 to
40 who picks up a baby under 3 fills its food only when it is at 2 or lower; above that the baby refuses; every
pick-up costs her 1 food (from her bonus food first); in her arms the baby's food does not drain, on the ground it
drains like anyone's. The page says so where it matters: the pick-up result says whether the baby fed or is full, for
about how many turns it stays full on the ground, and that the pick-up cost 1 food; the "Your babies" line says a baby
on the ground is full for about N turns more and cries "F" when hungry, or that it is hungry now; a fed baby on the
ground reads "On the ground you are fine for about N turns." on its food line. The mother is not told the baby's food:
the estimate is from her last pick-up and her own drain rate.

For a same-build comparison of reply formats, start a fresh world with `EXCLUSIVE_ACTIONS=0` and
`ACTION_LIST=0`. An earlier pilot also used `THINK_HINT=1`, `THINK_REMEMBER_MAX=2` and an earlier
observation format. Use its recorded prompts or the corresponding revision for exact historical comparisons.

**24 agents.** Nothing in the code assumed 36: the slots, the login burst (at most 13 logins, for 6 founders), the
founders and their tiles, the early birth cap and the game server's 60 player places all take any count. With fewer
people, rounds are shorter and the model pod is less loaded; the replies' alarm still needs 30 ordinary replies in 5
minutes, which 24 agents give in a few rounds.

**TIME_SCALE 0.33.** A turn is still 2.4 game seconds and a year still 25 turns: every time the agents are told is in
turns, and the times the server reports (food, walks, age) are scaled by the server with the same factor, so the prompt
and the observation read exactly as at 1 (`loops.test.ts` checks the prompt). `server/run.sh` writes the same value to
the game server's `timeScale`, and study-diff refuses a difference. The bounds on a held world (`TURN_STUCK_HOLD_S`,
`TURN_STUCK_REHOLD_S`, `TURN_AWAY_HOLD_S`, `TURN_STUCK_RETRY_S`, the outage pause, the held-share alert) are wall-clock
times and a held world moves no game time, so they behave as before. The first-time child slots request entry roughly every
90 game seconds (about 38 turns with the existing ±30% variation). Respawns have a separate
30–90 game-second delay. Both also wait for family room. A life that hits its operational
failure limit retries on a wall-clock schedule. A walk or interaction can span several action
windows. A paused world spends none of an interaction’s game-time allowance. The server saves players at
each settled round and after a birth at that boundary. A crash in an open round can lose that round’s
player changes. See the crash checks in `docs/turn-clock.md`.

**A new run.** These settings differ from the earlier pilot run's, so the resume check refuses to continue it: start on
an empty folder. On Fly, move the old data aside before the first start (`fly ssh console -a artificial-selection-pilot
-C "mv /data/pilot /data/pilot-nudge-1"`), or change the `/data/pilot` paths in `fly-pilot.env`; on the laptop, `mv
~/ohol-pilot ~/ohol-pilot.1`.

## On Fly (the pilot host)

The pilot runs on the Fly app `artificial-selection-pilot` (volume `pilot_data`, sjc, performance-2x 4 GB), from the same
image and start path as the study's worlds (deploy/README.md "Study worlds on Fly"). `fly.pilot.toml` runs
`EXTRA_ENV_FILE=pilot.env:fly-pilot.env run-world.sh control`: this file's settings, then `deploy/study/fly-pilot.env`,
which only moves things to the machine (key files in `/run/secrets/`, the image's game server, data under `/data/pilot`,
port 8787). The app, its volume and its secrets exist: `LLM_API_KEY_B64` (the serving key), `OPENROUTER_API_KEY_B64`,
`CONTROL_TOKEN_B64` (its own token, kept on the laptop in `~/.config/ohol/pilot_control_token`) and `HF_TOKEN_B64`. No
mail: alerts land in `/data/pilot/logs/research/monitor-outbox/`. The machine is stopped until a pilot starts.

**Start** (from a clean checkout of `traits`; the pod serves the base model as in "Before the first start"):

```sh
cd ~/ohol-stream-traits
POD=<pod id>
sed -i '' "s/PILOT_POD_1/$POD/g" deploy/study/pilot.env
git commit -qm "pilot: serving pod $POD" deploy/study/pilot.env
deploy/study/fly-deploy.sh pilot                    # builds, updates the machine; a stopped machine stays stopped (below)
fly machine list -a artificial-selection-pilot      # note the machine id
fly machine start <machine id> -a artificial-selection-pilot
fly logs -a artificial-selection-pilot              # study-diff, launch checks, mode probe, then start.sh
```

A stopped machine stays stopped through a deploy: the configs set `min_machines_running = 0` (at 1, the deploy of 9 Dec
started the stopped machine and the game began during the deploy; with `auto_stop_machines = "off"` the value has no
other effect), and `fly-deploy.sh` notes the stopped machines first, deploys with `--detach` and then, also when the
deploy fails (an exit trap), watches them until they have settled (at least 30 s, at most 3 min) and stops again any the
deploy started, with a warning (`deploy/study/fly-machines.sh`). Fly refuses to stop a machine while it is being
replaced, so the stop is tried again on every look while such a machine is not stopped; a failed `fly machine list` is
tried again too (six failures in a row end the check). If the machines have not settled in time, a last stop is tried and
the script fails, listing each machine's state and any that is NOT STOPPED. A machine that was running before is never
stopped.

The first start makes a fresh world in `/data/pilot` and a new run; later starts (a restart, a redeploy, `fly machine
start`) resume it after the same checks. If the checks refuse for a reason that may pass by
itself (a pod down, a probe failing), they run again in place after 30 s, doubling to 10 min, until they pass; a
configuration refusal is retried twice more (30 s, then 60 s apart) and the same one a third time parks the machine
(`deploy/study/launch-park.sh`: it exits 0, and the on-failure restart policy leaves it stopped, costing only its volume): read `fly logs`, fix, deploy, start. To use another pod later, replace the id in
`pilot.env`, commit, `deploy/study/fly-deploy.sh pilot` (the run resumes).

**Watch, pause, stop, report:**

```sh
APP=artificial-selection-pilot
curl -s https://$APP.fly.dev/api/state | jq '{status: .run.status, turn: .run.turn.n, alive: .stats.alive, think: .stats.thinkTurns}'
open https://$APP.fly.dev/                                            # the viewer
fly ssh console -a $APP -C "tail -n 40 /data/pilot/logs/monitor.out"
fly ssh console -a $APP -C "ls /data/pilot/logs/research/monitor-outbox"
auth() { printf 'Authorization: Bearer %s\n' "$(cat ~/.config/ohol/pilot_control_token)"; }
curl -s -X POST -H @<(auth) https://$APP.fly.dev/api/pause           # and /api/resume
fly machine stop <machine id> -a $APP                                 # stop, resumable (fly machine start resumes)
curl -s -X POST -H @<(auth) https://$APP.fly.dev/api/halt            # end the run, then stop the machine
fly ssh console -a $APP -C "sh -c 'cd /app/agents && npx tsx src/tools/pilot-report.ts --log-dir /data/pilot/logs --notes /tmp/think-notes.txt && cat /tmp/think-notes.txt'" | tee ~/ohol-pilot/report-fly.txt
fly ssh console -a $APP -C "tar czf /tmp/pilot.tgz -C /data pilot" && fly ssh sftp get /tmp/pilot.tgz ~/ohol-pilot/pilot-$(date +%F).tgz -a $APP
```

Stop the pod and the machine when the pilot is over. Running, the host costs about $79/month (performance-2x 4 GB in sjc)
plus the volume ($0.15/GB/month); stopped, only the volume and a few cents of root filesystem. The pilot has no off-site
backup (`BACKUP=off`): copy `/data/pilot` off as above, and note that past `LOG_MAX_TOTAL_MB` (28 GB, about 9 days at
36 agents, likely more at 24) the log cap deletes the oldest rotated logs. A second pilot: change `RUN_ID` and the `/data/pilot` paths in
`fly-pilot.env` (or move `/data/pilot` aside), commit, deploy.

**Smoke test of the host, no GPU** (`fly.smoke.toml`, on the same app and volume, data in `/data/smoke`): the machine
starts the fake vLLM pod (`agents/src/tools/fake-llm.ts --vllm`) and then the pilot's start path with
`deploy/study/fly-smoke.env` on top (run id `pilot-smoke`), so the image, the secrets as files, study-diff, every launch
check (pinned server sources, resume check, mode probe), the world, the monitor and `/api/state` are exercised; play is
random. `deploy/study/fly-deploy.sh smoke`, `fly machine start <id> -a artificial-selection-pilot`, watch, `fly machine
stop`, then redeploy the pilot (`fly-deploy.sh pilot`) before a real pilot; `fly ssh console -a artificial-selection-pilot
-C "rm -rf /data/smoke"` removes its data.

The sections below run the pilot on the laptop (`~/ohol-pilot/`, ports 8015 and 8799): for short local tries only. The
report, the data layout and the stats are the same on Fly, under `/data/pilot/` instead of `~/ohol-pilot/data/`.

## Before the first start (once)

```sh
cd ~/ohol-stream-traits                       # the checkout on branch traits; must be clean
(cd agents && npm ci)
(cd viewer && npm ci && npm run build)        # the viewer at http://localhost:8799/ (optional)
server/build.sh                               # the game server from this checkout's patches, into .ohol-build
mkdir -p ~/ohol-pilot ~/.config/ohol
```

Key files (never in the repo): `~/.config/ohol/serving_api_key` (the pod's vLLM key), `~/.config/ohol/openrouter_api_key`
(the stream's narrator, director, story and field notes and the distress monitor's judge; capped at `MONITOR_DAILY_USD`),
`~/.config/ohol/study_control_token` (any long random string: the password for `/api/pause`, `/resume`, `/halt`), e.g.
`openssl rand -hex 24 > ~/.config/ohol/study_control_token`.

A serving pod: a RunPod pod running `~/ohol-traits/serving` `launch/serve.sh MODE=control` (vLLM serving the base model as
"base"), the same as the study's control pod.

## Start

Put the pod id into `pilot.env` and commit it (the start refuses uncommitted changes and the placeholder), then start:

```sh
cd ~/ohol-stream-traits
POD=<pod id>                                  # e.g. abc123xyz from https://abc123xyz-8000.proxy.runpod.net
sed -i '' "s/PILOT_POD_1/$POD/g" deploy/study/pilot.env
git commit -qm "pilot: serving pod $POD" deploy/study/pilot.env
EXTRA_ENV_FILE=deploy/study/pilot.env deploy/study/run-world.sh control 2>&1 | tee -a ~/ohol-pilot/run.out
```

The start runs the study's checks: study-diff with the overlay on both arms, the clean tree, the game server's patches,
the resume check, and the mode probe (an ordinary decision, a thinking turn and a life summary against the pod). The
first start in an empty `~/ohol-pilot/` makes a fresh world and a new run (`pilot-nudge-r1-<id>`); a later start with the
same command resumes that run. To use another pod later, replace the old id in `pilot.env` the same way, commit, and
start again (the run resumes; the play settings are unchanged).

To start a second, separate pilot: move the folder aside (`mv ~/ohol-pilot ~/ohol-pilot.1`) or change `RUN_ID`,
`DATA_DIR`, `WORLD_DIR` and `LOG_DIR` in `pilot.env`, and commit.

## Watch

```sh
open http://localhost:8799/                                   # the viewer (when built)
curl -s localhost:8799/api/state | jq '{status: .run.status, alive: .stats.alive, births: .stats.totalBirths, deaths: .stats.totalDeaths, think: .stats.thinkTurns}'
tail -f ~/ohol-pilot/run.out                                  # the world's own output
tail -f ~/ohol-pilot/data/logs/monitor.out                    # the distress monitor
ls ~/ohol-pilot/data/logs/research/monitor-outbox/            # alerts (a pilot sends no mail)
```

`stats.thinkTurns` counts thinking turns and their outcomes, and `nudgesShown`, `nudgesFollowed`, `nudgesSkipped`. A game
year is 25 rounds; rounds took 4-10 s at 36 agents with a 2.4 s act window in earlier measurements; with 24 agents and a
0.8 s window they should be shorter (not yet measured), so a year takes a few minutes and a 60-year life a few hours. A
life aged 3 or more falls due for a nudge every 25 rounds (one game year), when thinking is available. A day of play
gives a few generations and, with up to 24 lives alive at a time, a few thousand nudges.

## Pause, resume, stop

- **Pause** (the world holds; agents keep their lives): `touch ~/ohol-pilot/data/logs/research/pause.flag`
  (resume: `rm ~/ohol-pilot/data/logs/research/pause.flag`). The same with the API:
  `curl -s -X POST -H @<(printf 'Authorization: Bearer %s\n' "$(cat ~/.config/ohol/study_control_token)") localhost:8799/api/pause`
  (and `/api/resume`).
- **A held world** (`/api/state` `pauseKind: "held"`, alert "paused: world held"): it resumes by itself as soon as every
  agent has a decision. To keep it frozen while you look into it, set the owner pause above; it holds until you remove
  it. The alert names who is failing and why; `outages.jsonl` and `llm.jsonl` have the details.
- **Stop, resumable**: Ctrl-C in the terminal running `run-world.sh` (start.sh stops the agents, then the game server,
  cleanly). Start again with the same command to resume.
- **End the run**: `curl -s -X POST -H @<(printf 'Authorization: Bearer %s\n' "$(cat ~/.config/ohol/study_control_token)") localhost:8799/api/halt`,
  then Ctrl-C. A halted run is not resumed.

Stop the pod when the pilot is over.

## Where the data lands

```
~/ohol-pilot/data/world/                         the game world (map, players)
~/ohol-pilot/data/logs/pilot-nudge-r1-<id>-<stamp>/
    settings.json                                every setting as launched, incl. EXTRA_ENV_FILE and the commit
    llm.jsonl (+ rotated llm.<stamp>.jsonl)      every model call: decisions (nudge: true|false), kind "think"
                                                 (trigger nudge|voluntary, nudgeGroup), kind "nudge" (skipped)
    events.jsonl, positions.jsonl, lives.jsonl   actions, deaths; positions; births (thinkNudge: group, offset)
~/ohol-pilot/data/logs/research/                 life records (lives.snapshot.json), monitor state and outbox
~/ohol-pilot/data/logs/inventions.jsonl          first technology items per run
~/ohol-pilot/run.out                             the start's output
```

The format is docs/data-format.md. Nothing is copied off the laptop (`BACKUP=off`); copy `~/ohol-pilot/` yourself if
it matters.

## Report

```sh
cd ~/ohol-stream-traits/agents
npx tsx src/tools/pilot-report.ts --log-dir ~/ohol-pilot/data/logs --notes ~/ohol-pilot/think-notes.txt | tee ~/ohol-pilot/report.txt
```

(`--run <runId>` for a run other than the current one, `--json <file>` for the numbers, `--boot 2000` bootstrap
resamples, `--seed 1`.) It prints:

- **Survival**: lives started (founders, born), deaths by cause, age at death (median, quartiles, bins), population
  hourly.
- **Births**: babies, mothers, children per mother, births per hour, the highest generation.
- **Food**: food at decisions (share of capacity; at a quarter or less; at zero), starvation deaths, eats and forages
  (the starving reflex separately).
- **Technology**: the run's first technology items (inventions.jsonl) cumulative by hour, distinct things held after an
  action cumulative by hour, and the life records' count of uses that changed something.
- **Exclusive actions** show how often each option was selected, how many replies were invalid and how many
  applied goal actions changed the stored goal. An identical goal retains its original date.
- **Reply quality**: per agent slot and overall, the ordinary replies that came back, how many were unreadable and how
  many were read but carried no valid action (as the run judged them at the time), and the share of turns lost.
- **Thinking turns**: voluntary and after a nudge, per life-year at ages 3 or more (and for each group), outcomes, share
  of nudges followed, skipped nudges, interrupted share, thinking tokens.
- **Effect (a)**, within each life: the 10 decisions before against the 10 after each completed thinking turn (outcome
  "kept"): share of decisions that changed the goal (and whether the turn itself set one), share of failed actions,
  repeated identical failed actions, multi-step replies (none with one action per turn), distinct action types, tiles moved, new things held; for all
  turns, voluntary, after a nudge, and a placebo (the same windows around ordinary decisions with no thinking turn
  within 15 decisions).
- **Effect (b)**, nudged against un-nudged lives over whole lives (with every life nudged it prints "no comparison"): reaching 14 (babies that reached 3 with a known
  outcome), age at death, uses that changed something, children, failed-action share, thinking turns per life-year.
- **Effect (c)** lists each thinking conclusion (older runs may also have goals and notes), with the life id, its age, the trigger
  and the outcome (in `--notes`, or printed).

Intervals are 95% percentile bootstraps over lives. The report ends by saying what a pilot of this size can and cannot
show: it can show whether agents take the nudge, how often they think on their own, what they write, and large shifts;
before/after is not causal (compare it with the placebo rows); the group comparison is randomised but lives in one world
are not independent, and it cannot tell thinking apart from the extra prompt line.
