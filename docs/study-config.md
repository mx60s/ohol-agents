# Study configuration: the mixed and the control civilisation

Both civilisations run the same commit with the same settings, except the arm switch. The settings are files:

| file | what |
| --- | --- |
| `deploy/study/shared.env` | every setting that affects play, for both worlds (agents service and game server) |
| `deploy/study/mixed.env` | `STUDY_ARM=mixed`, the mixed world's pods (vLLM + mixer), key file, ports, paths, run id |
| `deploy/study/control.env` | `STUDY_ARM=control`, the control world's pod, key file, ports, paths, run id |
| `deploy/study/run-world.sh mixed\|control` | runs the arm check, loads shared + arm file literally, then `deploy/start.sh` |

`cd agents && npm run study-diff` computes both worlds' effective configuration (the agents' `config.ts` in a
clean process with only the files' variables, the observation constants, world regeneration, every game server
setting as `server/run.sh` leaves it, a hash of `server/contentSettings/`, `MAP_SEED`) and fails when:

- they differ anywhere outside the allow-list (arm, traitSource, pods, LLM base URL, run id, ports, paths, which
  key files are set): `agents/src/tools/study-config.ts` `ALLOWED`;
- an arm file sets anything but the arm switch, endpoints, keys, ports, paths and run id (`ARM_KEYS`);
- the agents and the server disagree on a shared rule: `INITIAL_EVES` = `mtsEveScatterStartCount`,
  `EARLY_MAX_BABIES`/`_GENERATIONS` = `mtsEarlyMaxBabies`/`Generations`, `FOUNDER_GRACE_YEARS` x 60 =
  `mtsEveBirthCooldownSeconds`, `TURN_CLOCK` = `mtsTurnClock`, `TIME_SCALE` = `timeScale`, and the grace needs
  `mtsNoCooldownBypass=1`.

`run-world.sh` refuses to start when the check fails, or when the checkout has uncommitted changes. It starts the
world from an empty environment: only `PATH HOME USER LOGNAME LANG LC_ALL TZ TMPDIR SHELL TERM` pass through from
the calling shell, so a stray `MAX_LIVES`, `DECISION_INTERVAL_MS`, `EXTINCT_GRACE_S` or `OHOL_SETTING_*` cannot
reach either world (`--print-env` shows what would). It adds `STUDY_COMMIT` and `STUDY_SETTINGS_SHA256`.

**What actually ran.** Every run dir gets `settings.json` (`agents/src/runsettings.ts`): the effective settings
as launched (the game server's settings read from the world's own run dir, its terrain seed file), every
environment variable (keys only as set/unset), the commit, the sha256 of the server binary, each pod's
`/v1/models`, `/version` and mixer `/health` (pole-set signatures), and `POD_LAUNCH_FLAGS` verbatim (vLLM doesn't
report its flags; set it in the arm file to what the pod was started with). Compare two worlds as they ran:
`cd agents && npx tsx src/tools/study-config.ts runs <run A>/settings.json <run B>/settings.json` (fails on any
difference outside the allow-list, including any environment variable, the commit or the server binary; the pods
are listed, not compared). Keys are never read by the check (only whether a key
variable is set). `npx tsx src/tools/study-config.ts dump deploy/study/shared.env deploy/study/mixed.env` prints
one world's effective configuration.

## What the shared file sets (and why)

- **Model**: Qwen3-32B FP8 served by vLLM as `base`; thinking on with a 400-token budget (the working value; one line in `shared.env`) inside 4,000 tokens per
  reply (`LLM_REASONING_STYLE=vllm`, `LLM_REASONING_MAX_TOKENS=400`, `LLM_DECISION_MAX_TOKENS=4000`; the out-of-tokens
  retry keeps the same budget with `LLM_MAX_TOKENS=4000`, and study-diff checks the two totals agree). With
  `PROMPT_THINKING_LIMIT=1` the system prompt ends with one line stating the budget (off; identical in both arms). The mixer
  builds its adapters against the same FP8 model.
- **Genomes**: the study preset (`TRAIT_MODEL=study`, every parameter spelled out) with one `TRAIT_SEED` for both
  worlds. The control world draws genomes too and never applies them (a placebo genome per life).
- **Run shape**: `AGENT_COUNT=36` slots (the population target, about 30-40 alive), `INITIAL_EVES=6` founders placed
  together (`mtsEveScatterStartCount=6`), `NO_NEW_EVES=1`, no world regeneration (`REGEN_ON_EXTINCTION=0`: a civ's
  run ends when it dies out), no spend halts, the early birth cap 3 in generations 1-5, a mother's birth
  cooldown 240-300 game seconds (4-5 game years; `mtsBirthCooldownMin/MaxSeconds`, the repo default is 300-480).
- **Founders' grace**: `FOUNDER_GRACE_YEARS=3` (agents: no login for 3 game years after the founders appear,
  `agents/src/logins.ts`) with `mtsEveBirthCooldownSeconds=180` (server: a new Eve starts on birth cooldown,
  `server/patches/zz-eve-cooldown.patch`). Both are needed: on the stock server an Eve has no cooldown, so the
  starting burst would interleave babies (Eve, baby, Eve, ...). `npm run eve-cooldown-probe -- <build> <scratch>`
  checks it on a real server.
- **Model call deadlines**: `LLM_CALL_DEADLINE_S=120` (hard deadline of a model call, retries included, as an
  abort signal on the request: a reply lost in the RunPod proxy can't hang a turn), `LLM_ATTEMPT_TIMEOUT_S=120`,
  `LLM_TIMEOUT_RETRIES=0`. The rule, checked at startup (with `STUDY_ARM` set a misfit stops the start) and by
  study-diff: deadline <= `TURN_DECIDE_TIMEOUT_S`, attempt x (1 + timeout retries) <= deadline. A timed-out
  request is never re-sent (its GPU work would be lost); 5xx and network errors are still retried within the
  deadline. In llm.jsonl a retried call has `retries: [{outcome: "timeout"|"error", status, ms, error}]`; a call
  that hit its deadline is `{error, deadline: true}`. When the deadline passes the decide phase ends at the same
  moment and the turn is a missed one ("too slow" in the agent's history, as for any late reply); counted in
  `/api/state` `stats.llmDeadlineAborts` and `stats.llmAttemptTimeouts`. The failure also starts the provider's
  usual 2 s backoff. The year-line call has the same deadline; mixer requests have their own abort
  (`MIXER_TIMEOUT_S`) and are retried while turns are held.
- **Clock**: the turn clock, 2.4 game seconds a turn, `TURN_DECIDE_TIMEOUT_S=120` (kept from the 2,000-token budget until the deploy agent's round times support less; replies with a 2,000-token
  thinking budget take 40-60 s at 40-50 tokens/s; a later reply is dropped). **To review** against the measured
  latency on the pods.
- **What agents see**: the human-parity prompt and observation (`PROMPT_BASELINE=new`, no prompted personalities,
  year lines, recipe hints, 4 actions per reply, the default radii).
- **Same land, same first spot**: `MAP_SEED=818632245 2460700523` (written to a fresh world's `biomeRandSeed.txt`
  by `server/run.sh`) and the founding spot (-245, 100) (`forceEveLocationX/Y`), scored 74.9/100 on that seed
  (`~/ohol-shakedown-run/sitescan/top-near.txt`). study-diff fails unless the seed and spot are a pair in
  `RECORDED_SITES` (`agents/src/tools/study-config.ts`). `mtsForceEveSpread=0`: the first founder lands exactly
  on the spot in both worlds. The other five land 3-10 tiles from a living founder in a random direction
  (`scatter-eves.patch`), so their tiles differ between the worlds.
- The endgame settings of human-parity are the shared `server/settings/` and `server/contentSettings/` files.
- **The stream** (narrator, camera director, story, field notes) is on in both worlds. Their output never reaches an
  agent: they read run events and write narration, the camera focus, the story and field notes for the site;
  nothing in `agents/src/agent/` reads them. What could touch play is the endpoint: on the agents' pod they would
  add GPU load and share the agents' outage backoff. So they call OpenRouter (`OVERHEAD_BASE_URL`, key
  `OPENROUTER_API_KEY_FILE` in the arm files), with their own client and backoff, and study-diff fails if the
  overhead endpoint is a study pod. They run in the agents' Node process (a little CPU).

To fill in before a start: the pod ids in `mixed.env` / `control.env` (`LLM_PODS`, `LLM_BASE_URL`), and the key
file on the machine (`~/.config/ohol/serving_api_key`).

## Distress monitor and the owner pause

- `STUDY_MONITOR=1`: `run-world.sh` starts `npm run monitor -- watch` (docs/monitor.md) next to the world, from the
  same clean environment, at low priority (`nice 10`), restarted 30 s after it exits and stopped when the world
  is gone; output in `<LOG_DIR>/monitor.out`. It only reads the run's logs and writes its own files under
  `LOG_DIR/research` (`interventions.jsonl`, `monitor-state.json`, `monitor-tail.json`, `monitor-outbox/`);
  nothing the agents read. It never creates the pause flag: its alerts print the command. Its judge calls go to
  OpenRouter (study-diff fails if `MONITOR_BASE_URL` is a study pod). `MONITOR_EMAIL=file`: alerts are files,
  so a run starts without mail credentials. `MONITOR_REPEAT_PHRASE_COUNT=40`.
- **Owner pause**: `LOG_DIR/research/pause.flag` (or `POST /api/pause`, `/api/resume`). Like the LLM outage
  pause: every agent is disconnected, the login scheduler holds every login, and the turn clock holds (the world's
  game clock stops, so the founders' grace and every game timer stop too). Lives are not marked invalid; the
  pause and resume go to `interventions.jsonl`. Identical in both arms (no arm-specific code; a mixed-arm life's
  adapter stays registered across the pause, as for a dropped connection).

## Alerts and what they cost

- **A pending adapter costs up to 15 s per turn, in the mixed arm only.** Each of the life's turns waits up to
  `ADAPTER_WAIT_S` (15) for the adapter before it is held; with the turn clock the world waits too, so while
  any life is pending every turn of the mixed world is up to 15 s longer. The control arm never waits.
- **A permanent adapter failure** (400/422 from the mixer, the mixer answering the base model, or a pole set that
  changed during the run) holds that life for good: it will starve. It is alerted at once (`ALERT: adapter for
  ... FAILED permanently` as a system event and on stderr) and listed in `/api/state` `study.failed`.
- **The pole set is frozen for a run.** The mixer's pole-file signature is recorded at the run's first
  registration (`LOG_DIR/research/pole-sets-<runId>.json`, `pole-set-recorded` in adapters.jsonl) and checked
  before every registration and 409 rebuild; a different signature fails the registration instead of building
  from other pole files.
- **Genomes are never drawn silently.** A child of a mother whose record has no genotype is held (no genome, so
  in the mixed arm no adapter) for `TRAIT_MOTHER_WAIT_S`, then drawn as kind `no-mother` with `fallback` saying
  why, announced (`GENOME: ...`). A check at the start, after each founder's birth and every 5 minutes announces
  any such row, any playing life still without a genome, and two founders on one simplex vertex
  (`GENOME CHECK: ...`; `/api/state` `study.genomeProblems`). Founders take the lowest vertex no founder of the
  run has, so six founders get six distinct vertices.

## Founder positions

All six founders start on the same tiles in both worlds (`server/patches/zz-founder-tiles.patch`, setting
`mtsFounderOffsets`, default empty = the stock scatter). The k-th starting Eve lands exactly on the founding spot
plus offset k: `0,0;5,0;4,-4;0,-5;-4,-4;-4,2`, i.e. (-245,100) (-240,100) (-241,96) (-245,95) (-249,96)
(-249,102), 4-10 tiles apart, south and west of the spot (a pond with a wild boar lies 4-8 tiles north-east).
A tile that is not usable (blocking, or a deadly object on it) falls back to the random scatter for that founder,
logged loudly (`MTS FOUNDER TILE FALLBACK: ...` in the server log and on stdout). The absolute tiles are
`STUDY_FOUNDER_TILES` in `shared.env`; study-diff checks spot + offsets = those tiles = the tiles checked on this
seed (`RECORDED_FOUNDER_TILES`), and one offset per founder. Each run's `settings.json` records them.
`npm run founder-tiles-probe -- <build> <scratch>` starts two fresh worlds and checks both place the six founders
on these tiles with no fallback, each tile walkable with nothing deadly within 2 tiles (`SCAN=1` prints the
area). Animals move: "nothing deadly within 2" holds at the start of a fresh world, not later.

## Fewer founders (5 or 4)

Change `INITIAL_EVES` and `OHOL_SETTING_mtsEveScatterStartCount` together in `shared.env` (study-diff checks
they agree). The genome side assumes six founders: they are the six vertices of a regular 5-simplex, which is
what makes the founders span all five traits, equally spaced, with mean exactly 0 and per-trait spread 0.3. With 5
or 4 founders the harness would give them vertices 0-4 or 0-3 of that simplex: they no longer average 0 (the
founders' mean genome is off-centre by a vector of length about 0.13 with 5 founders, 0.21 with 4), they span only 4 or 3
directions, and the per-trait spread is not 0.3. For a clean design, decide one of:

- keep the 6-vertex simplex and drop vertices at random (the current behaviour; document the offset), or
- use a regular (n-1)-simplex for n founders in a random n-1 dimensional subspace of trait space, scaled to
  per-trait spread 0.3 (mean 0 again; spans only n-1 of the five traits), which needs a change in
  `simplexFounders` / `simplexFounder` (`agents/src/traits.ts`), the reference `compbench/genome.py` and its
  fixture, and the founder group of the competence-check sample (`genomes_v2.json`), whose six founders were
  benchmarked as the founders.

Nothing else depends on six: the grace period, the early cap and the login burst take any count.
