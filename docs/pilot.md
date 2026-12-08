# Pilot: does a thinking turn change what an agent does afterwards?

In replays of old game turns, agents chose a thinking turn on only 3-6% of the turns where the hint offered one, and it is
not known whether thinking changes what they do next. The pilot tests both in a real game, on its own Fly app ("On Fly" below; the laptop path further down is for short
local tries only: a laptop that sleeps drops the world's network and invalidates the run): the study's
control world (plain base Qwen3-32B, ordinary turns without thinking, thinking turns with the hint) plus the thinking
nudge for every life (`THINK_NUDGE=1`, `THINK_NUDGE_SHARE=1.0`; docs/turn-clock.md "The thinking nudge"; owner's
decision 2026-12-07; the earlier pilot run nudged half the lives to compare them). There is no un-nudged group.

The settings are `deploy/study/pilot.env`, an overlay on `shared.env` + `control.env` (docs/study-config.md "A third
file: EXTRA_ENV_FILE"). It changes only: the nudge (on, every 50 rounds, every life), the play settings below ("Play
settings"), alerts to the outbox only
(`MONITOR_EMAIL=file`, `ALLOW_FILE_ONLY_ALERTS=1`), no off-site backup (`BACKUP=off`, `ALLOW_NO_BACKUP=1`), run id
`pilot-nudge` with label "Pilot · thinking nudge · Qwen3-32B", the pod, ports 8015 (game) and 8799 (API, viewer), and
folders under `~/ohol-pilot/`. Everything else is the study's control arm.

## Play settings (owner's decision, 2026-12-07)

On top of the study's control arm, `pilot.env` sets these for the pilot only (`shared.env` keeps the study's values; the
pilot overlay test in `agents/src/tools/study-config.test.ts` checks every one):

| setting | pilot | study | what it does |
| --- | --- | --- | --- |
| `AGENT_COUNT` | 24 | 36 | slots: at most 24 characters alive at once |
| `TIME_SCALE` | 0.33 | 1 | the act window lasts 2.4 x 0.33 = 0.8 wall seconds instead of 2.4 |
| `ACTION_LIST` | 0 | 1 | one action per turn (docs/study-config.md "One action per turn") |
| `OBS_ACTIONS` | 20 | 30 | actions shown under YOUR LAST ACTIONS |
| `THINK_NUDGE_ON_REPEAT` | 5 (wording a) | 0 | after the same thing done 5 times in a row with nothing changed (from age 3), the hint line suggests thinking |
| `LIFE_STAGES` | 1, notes cleared | 0 | a line at each life stage; at 3 the goal, earlier thoughts and notes are cleared |
| `REMEMBER_DEDUP` | 1 | 0 | a note much like an old one replaces it |
| `GOAL_WORDING`, `REMEMBER_WORDING` | owner, examples | today | the owner's wordings of the two reply fields |
| `OBS_TRIMS` | 1 | 0 | shorter wordings of repeated fixed text |
| `OBS_YOU_COULD` | 0 | 1 | no YOU COULD section |
| `SUMMARY_AT_ACT` | 1 | 0 | year lines start in the act window |
| `RESULT_HINTS`, `PROMPT_FACTS` | 1 | 0 | what the game allows around carried babies; how things pass between people |
| `BABY_CRY_WHEN_NURSED` | 0 | 1 | a nursed baby's bare hunger cry is not uttered |
| `WAIT_WAKE` | urgent | all | a wait ends early only for urgent things and speech meant for the agent |

Unchanged: ordinary turns without thinking, thinking turns with the hint, `OBS_LAYOUT=current`
(the v2 layout failed the recency check), six founders on the study's tiles.

**24 agents.** Nothing in the code assumed 36: the slots, the login burst (at most 13 logins, for 6 founders), the
founders and their tiles, the early birth cap and the game server's 60 player places all take any count. With fewer
people, rounds are shorter and the model pod is less loaded; the replies' alarm still needs 30 ordinary replies in 5
minutes, which 24 agents give in a few rounds.

**TIME_SCALE 0.33.** A turn is still 2.4 game seconds and a year still 25 turns: every time the agents are told is in
turns, and the times the server reports (food, walks, age) are scaled by the server with the same factor, so the prompt
and the observation read exactly as at 1 (`loops.test.ts` checks the prompt). `server/run.sh` writes the same value to
the game server's `timeScale`, and study-diff refuses a difference. The bounds on a held world (`TURN_STUCK_HOLD_S`,
`TURN_STUCK_REHOLD_S`, `TURN_AWAY_HOLD_S`, `TURN_STUCK_RETRY_S`, the outage pause, the held-share alert) are wall-clock
times and a held world moves no game time, so they behave as before. What does change in game terms: the login timers
(join stagger, respawn delays, the wait for family room) are wall time, so they cover more game time per wall second
than before, and a life the world goes on without misses more turns between its retries (every 30 wall seconds). A
step's own wait for the server's answer is shortened in proportion (`game/body.ts`), but a walk or a slow answer may
still spill into the next act window. The game server's player saves no longer depend on it: with the turn clock they
are written at the end of every round (docs/turn-clock.md, the loss table), so a `kill -9` loses at most the round in
progress at any `TIME_SCALE`.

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
deploy/study/fly-deploy.sh pilot                    # builds, updates the machine; a stopped machine stays stopped
fly machine list -a artificial-selection-pilot      # note the machine id
fly machine start <machine id> -a artificial-selection-pilot
fly logs -a artificial-selection-pilot              # study-diff, launch checks, mode probe, then start.sh
```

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
life aged 3 or more falls due for a nudge every 50 rounds (2 game years), when thinking is available. A day of play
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
- **Thinking turns**: voluntary and after a nudge, per life-year at ages 3 or more (and for each group), outcomes, share
  of nudges followed, skipped nudges, interrupted share, thinking tokens.
- **Effect (a)**, within each life: the 10 decisions before against the 10 after each completed thinking turn (outcome
  "kept"): share of decisions that changed the goal (and whether the turn itself set one), share of failed actions,
  repeated identical failed actions, multi-step replies (none with one action per turn), distinct action types, tiles moved, new things held; for all
  turns, voluntary, after a nudge, and a placebo (the same windows around ordinary decisions with no thinking turn
  within 15 decisions).
- **Effect (b)**, nudged against un-nudged lives over whole lives (with every life nudged it prints "no comparison"): reaching 14 (babies that reached 3 with a known
  outcome), age at death, uses that changed something, children, failed-action share, thinking turns per life-year.
- **Effect (c)**: every goal, remember note and thought a thinking turn produced, with the life id, its age, the trigger
  and the outcome (in `--notes`, or printed).

Intervals are 95% percentile bootstraps over lives. The report ends by saying what a pilot of this size can and cannot
show: it can show whether agents take the nudge, how often they think on their own, what they write, and large shifts;
before/after is not causal (compare it with the placebo rows); the group comparison is randomised but lives in one world
are not independent, and it cannot tell thinking apart from the extra prompt line.
