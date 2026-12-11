# Study configuration: the mixed and the control civilisation

Both civilisations run the same commit with the same settings, except the arm switch. The settings are files:

| file | what |
| --- | --- |
| `deploy/study/shared.env` | every setting that affects play, for both worlds (agents service and game server) |
| `deploy/study/mixed.env` | `STUDY_ARM=mixed`, the mixed world's pods (vLLM + mixer), key files, ports, paths, run id: it runs on its own Fly app (`fly.mixed.toml`, app `artificial-selection-mixed`, entrypoint `deploy/study/run-world.sh mixed`; the same image, launch checks and secrets as files as the control world; deploy with `deploy/study/fly-deploy.sh mixed`) |
| `deploy/study/control.env` | `STUDY_ARM=control`, the control world's pod, key files, ports, paths, run id: it runs on Fly (`fly.toml` entrypoint `deploy/study/run-world.sh control`, the same launch checks; keys as files from Fly secrets; deploy with `deploy/study/fly-deploy.sh control --allow-control`; deploy/README.md "Study worlds on Fly") |
| `deploy/study/run-world.sh mixed\|control` | runs the arm check, loads shared + arm file literally, then `deploy/start.sh` |
| `deploy/study/pilot.env` | an overlay for a pilot run, not a study arm: `EXTRA_ENV_FILE=deploy/study/pilot.env deploy/study/run-world.sh control` (docs/pilot.md) |
| `deploy/study/fly-pilot.env`, `fly-smoke.env` | host layers on top of `pilot.env` for the pilot app on Fly (`fly.pilot.toml`: key files, `/data/pilot`, ports) and for a host smoke test with the fake vLLM pod (`fly.smoke.toml`); docs/pilot.md "On Fly" |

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

`run-world.sh` refuses to start when the check fails, or when `launch-checks.sh` refuses (it also refuses a new run on a
world dir that already holds a game world, `map.db`, `playerSaves.txt` or any `.db`, unless this `RUN_ID`'s run is being
resumed, and any world whose terrain seed differs from `MAP_SEED`; and a game server not built from the sources pinned in
`server/sources.env`, which `server/build.sh` records as `source` lines in `mtsPatches.txt`; `study-config.ts runs`
compares patches and sources across the worlds and lists their binary digests, which differ when built in different
places): uncommitted changes (no bypass), a hot-update override at `$DATA_DIR/app/current`, or a game server not built from every patch in this checkout's `server/patches/` (`server/build.sh` writes the list it applied, `mtsPatches.txt`, next to the binary, only after a successful build and with the binary's sha256; the check compares it with `server/patches/` and with the binary). It points `start.sh` at this checkout (`IMAGE_APP_DIR`, `AGENTS_DIR`, `SERVER_DIR`, `VIEWER_DIST`) and at `STUDY_OHOL_BUILD` (default `<repo>/.ohol-build`) for the server, never at `/app` or `/opt/ohol`; in an image without `.git` the commit comes from a `STUDY_COMMIT` file written at build time. It starts the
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

**Current study values (2026-12-04, one commit marked STUDY VALUES in `shared.env`):** ordinary turns answer without
thinking (`LLM_ORDINARY_THINKING=off`, `LLM_THINK_CUT=hard`, `LLM_REPLY_MAX_TOKENS=400`); thinking turns on with
`THINK_TURNS=6`, `THINK_TOKENS=1400` and the hint (`THINK_HINT=1`); the control arm on plain base (`CONTROL_ADAPTER`
and its pins empty). The items below describe each setting; where they mention the sentence cut or the concision adapter
as the study's choice, that was the earlier design.

- **Model**: Qwen3-32B FP8 served by vLLM as `base`; thinking on with a 600-token limit (one line in `shared.env`), ended by
  the sentence cut below, inside 4,000 tokens per
  reply (`LLM_REASONING_STYLE=vllm`, `LLM_REASONING_MAX_TOKENS=600`, `LLM_DECISION_MAX_TOKENS=4000`; the out-of-tokens
  retry keeps the same budget with `LLM_MAX_TOKENS=4000`, and study-diff checks the two totals agree). With
  `PROMPT_THINKING_LIMIT=1` the system prompt ends with one line stating the budget (off; identical in both arms). The mixer
  builds its adapters against the same FP8 model.
- **Thinking cut** (`LLM_THINK_CUT`, `agent/thinkcut.ts`): what happens when a decision's thinking reaches
  `LLM_REASONING_MAX_TOKENS`. `hard` (default; requests byte-identical to 0ee3dbd): vLLM's `thinking_token_budget`
  ends the thought there, mid-sentence. `sentence` / `paragraph`: the decision is streamed with the server budget set
  to the limit + `LLM_THINK_CUT_ALLOWANCE_TOKENS`; after the limit the client closes the stream at the next sentence
  end (paragraph: blank line) and a second request continues the same assistant turn after the closed thought
  (`continue_final_message`) with the JSON constraint and `LLM_THINK_CUT_ANSWER_TOKENS`. The study ran `sentence` at 600 until the thinking-turn design (2026-12-04); `shared.env` now sets `hard` with
  `LLM_ORDINARY_THINKING=off` (see "Ordinary turns without thinking"). A thought that ends by
  itself, or reaches the stop, gets its answer in the first request. A reply is at most limit + allowance + answer
  tokens (no out-of-tokens retry in these modes); both steps share the decision's deadline (`LLM_CALL_DEADLINE_S`);
  a failed second step is a missed turn. The streamed first step is aborted when no data comes for
  `LLM_THINK_CUT_IDLE_S` (60) after its first chunk, and a stream that ends without a finish reason is an error; both are a
  missed turn, never re-sent. The second step's thought comes from the stream itself, whatever `LLM_CAPTURE_REASONING`
  says (the cut still requires it on, so the logs hold the thought). llm.jsonl logs `thinkCut: {mode, end:
  natural|boundary|hard, thinkTokens (the thought's own), tokensAtCut, soft, stop, step1Ms, step1PromptTokens,
  step1CachedTokens, step2Ms, step2PromptTokens, step2CachedTokens}`. Failure alarm: second steps (failed when they err or the reply
  can't be read), broken streams and one-request decisions (successes) are counted, never a passed deadline or a call
  not made while backing off (`/api/state` `stats.thinkCut`, `stats.llmStreamStalls`, `stats.llmStreamEndedEarly`); when the share of
  failures in `LLM_THINK_CUT_ALARM_WINDOW_S` reaches `LLM_THINK_CUT_ALARM_FAIL_SHARE` (at least
  `LLM_THINK_CUT_ALARM_MIN_CALLS` calls), the run pauses like an LLM outage, an alert goes to
  `LOG_DIR/research/monitor-outbox`, and a probe decision resumes it once the cut works: the latest real decision
  prompt, the run's own limit and, in the mixed arm, a registered adapter; success = the thought ended (by itself or
  at a sentence end) and the answer is a valid action. Probes back off from 15 s to 5 min; after
  `LLM_THINK_CUT_PROBE_MAX` (8) the run stays paused with an alert until `POST /api/resume`. A cut pause is its own
  record (`kind: "cut"` in outages.jsonl) and flags lives invalid only when the failing stretch before it lasted at
  least `LLM_OUTAGE_PAUSE_S` (docs/data-format.md). The start
  refuses a mistyped mode or settings that don't fit together (limit >= 100, allowance 50-1000, answer 150-1000, their
  sum within `LLM_DECISION_MAX_TOKENS`, vLLM style, cap and reasoning capture on); study-diff runs the same checks;
  with the cut on, `launch-checks.sh` runs `agents/src/tools/cut-probe.ts` against `LLM_BASE_URL` and every pod in
  `LLM_PODS` (streaming passes through, both steps return valid actions; in the mixed arm also on a probe agent's
  adapter registered through each pod's mixer) and refuses the start if it fails. Year
  summaries keep the hard cut.
- **Control adapter** (`CONTROL_ADAPTER`, `CONTROL_ADAPTER_SOURCE`, `CONTROL_ADAPTER_EXPECT_B_SHA256`,
  `CONTROL_ADAPTER_EXPECT_SCALE`, `CONTROL_ADAPTER_ALLOW_CANDIDATE`; `agent/pods.ts` parseControlAdapter): every
  control life requests the served model `CONTROL_ADAPTER` (`concise`) instead of `base`. `CONTROL_ADAPTER_SOURCE` is
  the concision adapter's key in `~/ohol-traits/adapters/manifest.json`; the two `EXPECT` values pin the build (the
  sha256 of the published B, and the multiplier baked into the served B, the entry's `calibration_multiplier`). To
  change the adapter, change those three lines together. Stock vLLM has no per-request scale, so the control pod
  serves a copy with B times the multiplier, built at pod start by `~/ohol-traits/serving/scripts/bake_adapter.py`
  after checking A0 and B against the manifest's hashes, only for an entry whose status is `final` (`candidate` with
  `CONTROL_ADAPTER_ALLOW_CANDIDATE=1`, which the current entry needs until the owner's final yes)
  (`launch/serve.sh MODE=control CONTROL_ADAPTER=<key>`; vLLM flags `--enable-lora --max-lora-rank 64 --max-loras 1
  --lora-modules concise=<dir>`), in a directory named `<entry>_x<scale>_<B sha256>`. At launch `launch-checks.sh` runs
  `agents/src/tools/adapter-probe.ts` and refuses the start when: a pod does not list `concise` on `base`, loaded from
  a directory built for this key with exactly the pinned hash and scale; the local manifest, when the launch machine
  has one, disagrees with the pins or its entry is not `final` (or `candidate` when allowed; the status is printed;
  without a manifest the probe says so and the pins alone decide); the name does not change a greedy completion
  against `base`; any of 5 year-line calls through it (the harness's year-line prompt with a short transcript,
  temperature 0.8, plain text) begins with `{`, or returns reasoning while annual thinking is off; or the run a start would resume recorded another control
  adapter in its `settings.json`. During a run, a paused run (provider outage or cut pause) resumes only once every pod
  again serves the pinned build, and its recovery probes call the adapter (docs/data-format.md, outages.jsonl). A
  year-line reply that begins with `{` is rejected and retried like a cut-off one (`yearLineJsonRejects`). The four
  values are recorded in every control life (`adapter.controlAdapter`), every control call in llm.jsonl, failed and
  held lines included (`controlAdapter`), `serving.json`, the run-start event and settings.json; the mixed world
  records none (`config.controlAdapter` is null there, and study-diff allows that difference). The cut probe then runs
  its decisions on `concise` (and, when a model's thoughts all end before its limit, up to two more rounds at half the
  limit each). The mixed arm has no concision adapter: its launch probe refuses a mixer with base adapters (see "Mixed
  arm adapter identity" below).
- **Genomes**: the study preset (`TRAIT_MODEL=study`, every parameter spelled out) with one `TRAIT_SEED` for both
  worlds. The control world draws genomes too and never applies them (a placebo genome per life). The mixed world
  asks its mixers for the `raw` pole set (`MIXER_SET`), pinned below.
- **Run shape**: `AGENT_COUNT=36` slots (the population target, about 30-40 alive), `INITIAL_EVES=6` founders placed
  together (`mtsEveScatterStartCount=6`), `NO_NEW_EVES=1`, no world regeneration (`REGEN_ON_EXTINCTION=0`: a civ's
  run ends when it dies out), no spend halts, the early birth cap 3 in generations 1-5, a mother's birth
  cooldown 240-300 game seconds (4-5 game years; `mtsBirthCooldownMin/MaxSeconds`, the repo default is 300-480).
- **Child arrivals.** In lockstep, `JOIN_STAGGER_GAME_S=90` with `JOIN_JITTER=0.3` puts successive
  first-time child requests about 38 turns apart at 2.4 game seconds per turn. A slot returning after
  a death has its own 30–90 game-second delay (`RESPAWN_DELAY_MIN_GAME_S` / `RESPAWN_DELAY_MAX_GAME_S`).
  The scheduler admits eligible slots at turn boundaries. Both kinds of request must also wait for an
  eligible mother. `FAMILY_ROOM_MAX_HOLD_GAME_S=0` lets a slot wait indefinitely. These five settings and
  `STUDY_GAME_START_S` are part of the effective configuration (`config.gameAdmissions`, `config.studyGameStartS`):
  recorded in `settings.json`, compared by study-diff and `study-config.ts runs`, and in the resume check's
  `RESUME_FIELDS`. The wall-clock `JOIN_STAGGER_S`, `RESPAWN_DELAY_MIN_S` / `_MAX_S`, `EVE_MIN_GAP_S` and
  `FAMILY_ROOM_MAX_HOLD_S` in `shared.env` are ignored with `TURN_CLOCK=1` (`JOIN_JITTER` applies in both).
- **Founders' grace**: `FOUNDER_GRACE_YEARS=3` (agents: no login for 3 game years after the founders appear,
  `agents/src/logins.ts`) with `mtsEveBirthCooldownSeconds=180` (server: a new Eve starts on birth cooldown,
  `server/patches/zz-eve-cooldown.patch`). Both are needed: on the stock server an Eve has no cooldown, so the
  starting burst would interleave babies (Eve, baby, Eve, ...). `npm run eve-cooldown-probe -- <build> <scratch>`
  checks it on a real server.
- **Model call deadlines**: `LLM_CALL_DEADLINE_S=30` (hard deadline of a model call, retries included, as an
  abort signal on the request: a reply lost in the RunPod proxy can't hang a turn), `LLM_ATTEMPT_TIMEOUT_S=30`,
  `LLM_TIMEOUT_RETRIES=0`. The rule, checked at startup (with `STUDY_ARM` set a misfit stops the start) and by
  study-diff: deadline <= `TURN_DECIDE_TIMEOUT_S`, attempt x (1 + timeout retries) <= deadline. A timed-out
  request is never re-sent (its GPU work would be lost); 5xx and network errors are still retried within the
  deadline. In llm.jsonl a retried call has `retries: [{outcome: "timeout"|"error", status, ms, error}]`; a call
  that hit its deadline is `{error, deadline: true}`. When the deadline passes the call has failed in transport: the
  turn is held with no bound and the agent asked again (docs/turn-clock.md "Failures": a transport failure is an outage
  however few agents it hits); counted in `/api/state` `stats.llmDeadlineAborts` and `stats.llmAttemptTimeouts`. The
  failure also starts the provider's usual 2 s backoff. 30 s since ordinary turns answer without thinking (measured replies 1.4-5 s, rounds 3.6-4.6 s at 36
  agents), so one stalled request no longer holds every agent for two minutes; the outage pause (`LLM_OUTAGE_PAUSE_S`
  60) then sees two failed calls before it pauses, and the cut and reply probes use the same 30 s. Thinking turns keep
  `THINK_DEADLINE_S` (120). Life summaries have a 120 s transport deadline and attempt timeout (`SUMMARY_DEADLINE_MS`
  in agent.ts). The memory writer waits 30 s for an attempt (`SUMMARY_TIMEOUT_MS` in memory.ts) and can retry the same year on a later decision.
  Mixer requests have their own abort
  (`MIXER_TIMEOUT_S`) and are retried while turns are held.
- **Clock**: the turn clock, 2.4 game seconds a turn, `TURN_DECIDE_TIMEOUT_S=30` (a later reply is dropped; ordinary
  replies without thinking take 1.4-5 s). A returning thinker's unfinished call is waited for separately, before the
  decide phase, up to `THINK_DEADLINE_S` after it began.
- **What agents see**: the human-parity prompt and observation (`PROMPT_BASELINE=new`, no prompted personalities,
  year lines, recipe hints, up to 4 actions per reply (`ACTION_LIST=1`, `ACTION_LIST_MAX=4`), the default radii).
- **Same land, same founding site**: `MAP_SEED=818632245 2460700523` (written to a fresh world's `biomeRandSeed.txt`
  by `server/run.sh`) and the founding spot (-300, 470) (`forceEveLocationX/Y`); see "Founding site" below.
  **A paired start.** The game server seeds its gameplay randomness from the terrain seed and a restart count (the
  epoch, docs/turn-clock.md), and both fresh worlds start at the same game second (`STUDY_GAME_START_S`), so two arms
  sharing `MAP_SEED` start with identical game randomness. They diverge at the first restart of either world's game
  server (its epoch moves on, the other's does not), and from then on also wherever play differs. Each run dir records
  the epochs and the game times they started at (`gameplay-random.jsonl`, docs/data-format.md).
  study-diff fails unless the seed, spot and founder tiles are the recorded triple (`RECORDED_SITES`,
  `RECORDED_FOUNDER_TILES` in `agents/src/tools/study-config.ts`).
- **No local `.env`**: `OHOL_NO_DOTENV=1` (config.ts would otherwise read `<repo>/.env` and `agents/.env`, which
  git ignores, so the clean-tree check can't see them); study-diff fails without it.
- The endgame settings of human-parity are the shared `server/settings/` and `server/contentSettings/` files.
- **The stream** (narrator, camera director, story, field notes) is on in both worlds. Their output never reaches an
  agent: they read run events and write narration, the camera focus, the story and field notes for the site;
  nothing in `agents/src/agent/` reads them. What could touch play is the endpoint: on the agents' pod they would
  add GPU load and share the agents' outage backoff. So they call OpenRouter (`OVERHEAD_BASE_URL`, key
  `OPENROUTER_API_KEY_FILE` in the arm files), with their own client and backoff, and study-diff fails if the
  overhead endpoint is a study pod. They run in the agents' Node process (a little CPU).

To fill in before a start: the pod ids in `mixed.env` / `control.env` (`LLM_PODS`, `LLM_BASE_URL`; `launch-checks.sh`
refuses the placeholders `MIXED_POD_n` / `CONTROL_POD_n`), and the keys: each world's Fly app gets the secrets
`LLM_API_KEY_B64`, `OPENROUTER_API_KEY_B64`, `CONTROL_TOKEN_B64`, `HF_TOKEN_B64` and the mail secrets (written to
`/run/secrets/` by `fly.toml` / `fly.mixed.toml`; deploy/README.md "Study worlds on Fly").

## Mixed arm adapter identity

The mixed arm plays only on a pinned adapter build, the counterpart of the control arm's `CONTROL_ADAPTER*`
(`agents/src/agent/mixed-identity.ts`). In `shared.env`, read only with `STUDY_ARM=mixed` (parsed in both arms, so a
malformed value stops either start; recorded as `config.mixedIdentity`, null in the control world, which study-diff
allows):

| setting | what |
| --- | --- |
| `MIXER_SET` | the pole set the mixer serves: `raw` |
| `MIXED_POLES_B_SHA256` | `<pole>:<sha256 of its published B.safetensors>` for all ten poles (manifest `raw/<pole>` `B_sha256`) |
| `MIXED_A0_SHA256` | sha256 of the shared `A0.safetensors` (manifest `A0_sha256_file`) |
| `MIXED_SCALING_VERSION`, `MIXED_SCALING_SHA256` | the scaling spec that turns a genome into weights (`~/ohol-traits/adapters/scaling.json`, referenced by the manifest) |
| `MIXED_ISOLATION_AUDIT` | 1 (the study): every pod must report a passed isolation audit for its running vLLM (below) |

study-diff reports a mixed arm without a pin, or with other than two poles per trait. To change the adapters or the
scaling (the final per-pole numbers replace the provisional spec), change these lines together and start a new run.

**The scaling.** The mixer turns a life's coefficients (`|p|` per trait on the high or low pole) into weights with the
spec's rule (`~/ohol-traits/serving/lora_mix/scaling.py`): per pole `min(clip, multiplier x c^exponent)`, then, when
the cost-weighted total exceeds the spec's cap, every weight scaled down by the same factor. The harness has a
line-for-line port (`agents/src/agent/scaling.ts`, tested against vectors written by the Python implementation) and
uses it only to check the mixer.

**At launch** `launch-checks.sh` runs `agents/src/tools/mixed-probe.ts` against every pod in `LLM_PODS`, before the
resume check and `mode-probe.ts`, and refuses the start when any check fails; it prints what each pod reports.
1. The run a start would resume recorded another identity (or none) in its `settings.json`. With `STUDY_ENV_FILES`
   (every run-world.sh start) this is done by `study-config.ts resume-check`, where `mixedIdentity` is one of the
   `RESUME_FIELDS`, compared by the same rule (its pinned fields only).
2. Identity, from each pod's mixer `GET /health` (open; `~/ohol-traits/serving/SERVING.md` "Identity"): vLLM up; the
   mixer's canary passing (a fixed agent differs from base, so weights reach the model); mode `dense`; no base
   adapters; the pinned set with exactly the ten pinned poles; the manifest on the pod and the vLLM worker's own record
   of the files it verified and attached both give the pinned B and A0 hashes; the worker alive and written for this
   config; `VLLM_LORA_ENABLE_DUAL_STREAM` off; none of the server's test switches on (the worker reports
   `LORA_MIX_TEST_KNOBS`, `LORA_MIX_DEBUG_DUMP` and `LORA_MIX_DENSE_ALSO_STOCK`: any of them refuses; an older plugin that
   reports no switches counts as not ready); with `MIXED_ISOLATION_AUDIT=1` a passed isolation audit for the running
   vLLM, made on the same files; the pole files unchanged since the server started; the scaling spec's
   version and sha256 (recomputed from its text) the pinned ones.
3. Behaviour through the real request path (probe agents registered with the pod's mixer, then `/v1/completions` by
   their model names; the `adapter-probe.ts` method: greedy, 64 tokens, the sampled tokens' log-probs, seed 0):
   - a. the zero rule: a zero genome gets model `base` from the mixer, and a tiny non-zero genome (`E_high` 0.01) gets
     its own adapter model with the spec's weights. No completion is compared for either (`base` is the base model by
     name; on FP8 any non-zero weight moves log-probs by about 0.1, so "within noise of base" can't be tested);
   - b. every pole alone at 1.0 (its top) differs from base: different text while the two base runs agree, or mean
     |d log-prob| above 0.05 and above 3 x the base noise;
   - c. two genomes (G1 `O_high 0.4, E_high 0.5, A_low 0.3`; G2 the opposite poles) differ from each other: different
     text while two G1 runs agree, or mean |d log-prob| above 0.05 and above 3 x the larger of the base noise and the
     G1 repeat noise;
   - d. every probe genome's weights in the mixer's reply equal the spec's rule computed locally (relative 1e-12), with
     the pinned spec version and hash and the pinned A0 and B hashes;
   - e. an over-cap genome (O, C, E, A at -1: over the cap, floors well under it) comes back scaled: `cap_bound`, scale
     below 1, the cost-weighted total equal to the cap (1e-9), every weight below its unscaled value and none below its
     floor, `floor_fallback` as the spec gives.
   Not validated here: the dense path against stock LoRA per pole (the study server runs without `DENSE_ALSO_STOCK`
   and the mixer has no call that builds a stock copy; `~/ohol-traits/serving/scripts/dense_exactness.py` and
   `tests_ad.sh` do it on a test pod), and any weight to a few percent on FP8.
   G1 is registered as `launch-probe:<pod>`, the id and genome `mode-probe.ts` then reuses (one registration, not two).
   Probe agents left on a mixer by a crashed earlier probe (ids `launch-probe:`, `mixed-probe:`, `mode-probe-`,
   `cut-probe-`) are deleted first; every probe agent is deleted at the end, and the probe fails if one is still listed.
   On FP8, any change to the weights moves log-probs by about 0.1 (the
   serving README), so these checks show that adapters act and differ, not that a weight is exact; d covers exactness
   of the numbers sent, the serving tests the arithmetic.

**Isolation audit.** The pods run `serve.sh AUDIT=1` (`~/ohol-traits/serving/SERVING.md`): before every vLLM start for
play the pod starts vLLM with `VLLM_BATCH_INVARIANT=1` on port 8003 (never the play port, not exposed by the pod proxy, so no live call reaches it and
the play port is down meanwhile) and runs `scripts/isolation_audit.py`, up to 3 attempts, each on a fresh start, the procedure the
dense path's validation used (`decode_bi.py`, `isolation_controls.py`): seven probe agents with distinct genomes (one
with O_low) and one base request, distinct prompts, greedy 64 tokens, each alone and all eight together, two rounds;
tokens, log-probs and top-5 log-probs must be identical (exactly zero difference). Only on a pass does vLLM for play
start, with the same serve iteration. The harness reads the result from each pod's `/health` (`identity.audit`): a
failed audit (after its last attempt) refuses (launch, registrations, resumes, the serving watch), and so does one
that failed to run; a missing one, one for an earlier vLLM start, or a failed attempt with another to follow counts as
not ready. The audit runs on the pod, not from `launch-checks.sh`: it needs vLLM restarted with
another environment, which only the pod's own loop can do; so it costs the launch nothing beyond a pod start that is
about 3-4 minutes longer (the validation's step took 3 min 11 s for a batch-invariant start plus the audit, then the
play server starts as usual). It also runs before every vLLM restart during the study, so a resume after a vLLM restart
waits those extra minutes (within `MIXED_RESUME_WAIT_S`, 10 min). The audit agents (`isolation-audit:*`) are deleted at
the end; leftovers are removed by the launch probe.

**During the run.** Every registration first checks the pod's `/health` against the pin, then the reply's spec, hashes
and weights. A pod-level problem found there (a pinned value that differs, or the mixer applying other weights than
the spec's) pauses the world (`pauseServing`, outages kind `serving`, an alert) and holds the life, retried once the
pod is fixed, instead of failing every later life; a pod not ready (a failing canary) is retried while the life's turns
are held. The serving watch checks every pod's `/health` every `MIXED_HEALTH_POLL_S` (60): a mismatch (including test
switches on, or a request that ran without its adapter: worker `invalid_requests` > 0) pauses the world at once. Soft
problems (vLLM down, canary failing, the dense plugin not attached after a vLLM restart, the audit's batch-invariant
server running) pause it only after `MIXED_HEALTH_FAILS` (3) consecutive failed checks, re-checked every
`MIXED_RECHECK_S`, at least one of them a real not-ok rather than `/health` merely unreachable, and after the grace
(`MIXED_HEALTH_GRACE_S`, 120, doubled for each serving pause in the last 2 hours up to `MIXED_HEALTH_GRACE_MAX_S`, 1800,
and said so in the alert), so a slow but healthy pod can't make the world flap. Lives alive in the stretch are flagged
invalid only when the problem shows they could have played wrongly (a mismatch, a failing canary or worker), not for
vLLM down or `/health` unreachable. The life record keeps the life record keeps the weights, the cap's scale factor,
the spec's version and hash and its poles' B hashes (docs/data-format.md "adapters.jsonl"). A paused run (provider
outage, cut pause, or the owner's pause) resumes only once every pod reports the pinned identity again, and after
`reverify` has registered again any open life the pod no longer lists. A mismatch keeps it paused with an alert until
`POST /api/resume`; pods that are only not ready (vLLM restarting, the canary not yet passing) are re-checked every
`MIXED_RECHECK_S` (30) and the run resumes by itself, unless they stay not ready for `MIXED_RESUME_WAIT_S` (600): then it
stays paused with an alert. The run's alerts (cut, replies, serving, identity refusals) go through the owner's mail chain
(`MONITOR_EMAIL`: the outbox always, smtp or GitHub when configured) and are recorded in interventions.jsonl
(`kind: "alert", flag: "run"`); the distress monitor also raises flag `adapter` at once for a life whose adapter failed
for good, a pod problem at a registration, or a serving pause (it tails adapters.jsonl and outages.jsonl). The pod keeps its registry on the persistent volume (`serve.sh` agent directory
`/workspace/agents/<pod id>`), so a pod stop/start keeps every registration. A call that gets 404 for a life's model
(a registry lost anyway, or kept entries the restarted server no longer serves because its pole files or spec changed)
makes the router register that life again (the mixer rebuilds a stale entry after a 409); its next calls are held until
then. The pod runs `MODE=dense SET=raw` with no `BASE_ADAPTERS` (serve.sh's defaults).

**The zero rule.** Only an exactly all-zero genome (every trait value 0) plays the base model without asking the
mixer; any non-zero value, however small, goes through the mixer. With no base adapters (checked at launch and on
every resume) the mixer would answer `base` for a zero genome too, so both routes are the same model. The life record
says which route it took (`adapter.routeKind`: `mixer` or `base-zero-genome`). Under the study's genome model an exact
zero does not occur in practice.

## A third file: EXTRA_ENV_FILE

`run-world.sh` reads one variable from the calling shell: `EXTRA_ENV_FILE`, a settings file inside the checkout loaded
after the arm file, so it may change any setting (the pilot, `deploy/study/pilot.env`), or several separated by `:`,
loaded in that order (the pilot on Fly: `pilot.env:fly-pilot.env`). study-diff applies them on top of both arms
(`study-config.ts diff --extra <file>[:<file>]`), the resume check and the mode probe read all the files, their
contents are part of `STUDY_SETTINGS_SHA256`, and the world's environment carries `EXTRA_ENV_FILE=<path>`, so
`settings.json` shows a run started with it and `study-config.ts runs` flags it against a study run. A file outside the
checkout is refused (the clean-tree check must cover it). A leading `~/` in `DATA_DIR`, `WORLD_DIR`, `LOG_DIR`,
`APP_ROOT`, `STUDY_OHOL_BUILD` and `MTS_CLOCK_DIR` is expanded to the caller's home.

## Off-site backup

`BACKUP=hf` (shared.env): the world uploads its run data to a private Hugging Face dataset repo every
`BACKUP_EVERY_MIN` (docs/backup.md); with it on, the log cap deletes only backed-up files. study-diff refuses
`BACKUP=off` unless `ALLOW_NO_BACKUP=1`; launch-checks.sh refuses the staging placeholder owner, a missing token file
(`HF_TOKEN_FILE` in each arm file) and a missing or public repo.

## Thinking turns

`THINK_TURN=1` (both arms, the same settings; `agents/src/agent/thinkturn.ts`, docs/turn-clock.md "Thinking turns").
The action list gains `think` (not for children under 3: their system prompt has no think line; all children share one
prompt and everyone else another, so an agent turning 3 moves to the other shared, already cached prompt). The agent
stands still through `THINK_TURNS` act windows while one long call runs on the life's own model (`THINK_MODEL=route`:
the same model and pod as its ordinary turns; another value sends that model name to the life's pod). The call: the
same system prompt, a fresh observation and a short suffix; thinking budget `THINK_TOKENS`, reply `THINK_ANSWER_TOKENS`,
streamed, no sentence cut; a timed-out attempt is never re-sent (the attempt timeout is the deadline), a 5xx or network
error is retried within the deadline, a 400 is a failure (never retried without the budget). The agent comes back at
the next decide phase also when the call came back early (nothing is applied before), so a thinker loses the same
rounds in both arms. Before that decide phase starts, the coordinator waits for returning thinkers' calls, each until
`THINK_DEADLINE_S` (at most 300; it may exceed `TURN_DECIDE_TIMEOUT_S`) after it began (then dropped), and applies them; slow thinking
costs every agent wall time only, recorded per think and per turn. Its reply sets only `goal`, `remember` (at most
`THINK_REMEMBER_MAX`) and a thought; nothing else is done.

The study explains unavailable thinking in the observation. The one-action pilot omits this notice and the
routine hint. Its scheduled and repetition nudges still operate. The same eligibility checks apply in both formats.
Thinking is blocked when wounded, sick or
dying; food at a quarter or less; not safe (an urgent event in the observation the decision was made from, or since,
or a dangerous animal within `DANGER_ALERT_TILES`); its own baby, not in its arms, cried in the last 3 rounds ("your
baby needs you"); or within `THINK_COOLDOWN_TURNS` rounds of its last one (counted in game time, so it survives a
restart; 0, the pilot's value, means no wait: a think right after a think runs). Once it thinks, every urgent event ends it at once (the call is aborted; the reasoning streamed so far is kept, with no extra model call: on the next turn the think line says `interrupted
after N turns: <why>; you had got this far: "<excerpt>"` and the recent thoughts get `(my thinking was interrupted:
<why>) <excerpt>`, the excerpt being the last complete sentences of the partial thought, up to about 500 characters,
starting at a sentence boundary (`thoughtExcerpt`); under about 20 tokens of thought only `interrupted after N turns:
<why>` is said; a reply that had already come back is applied (goal, remember, thought) and the line says `you thought
for N turns, cut short: <why>`), except its own baby
crying in its arms (holding nurses it); because nothing urgent may be around when it starts, there is no exemption for
repeats. `THINK_MAX_CONCURRENT` 0 = no cap: each agent either decides or thinks, so there are never more streams than
agents. Thinking calls never touch the shared provider health (no backoff, no outage clock, no hold, not in the cut
alarm). Others see a thinker in their PEOPLE list as "standing still, deep in thought". The start refuses settings that
don't fit (`thinkTurnProblems`: turn clock needed, `THINK_TURNS` x `TURN_GAME_S` must be less than the fastest food
drain per pip, the deadline within a decide phase, `THINK_HINT=1` only with `THINK_TURN=1`); study-diff reports the
same.

`THINK_HINT=1`: when thinking is possible this turn, the line `THINK_HINT_TEXT` (empty = `You could spend this turn
thinking at length ("think").`) comes just before "What do you do next?" (never for children under 3 or with a "not
now" line). The owner chooses the words; the study's are `When you have finished something and are not sure what to
do next, you can spend this turn deep in thought ("think").` (`shared.env`).

`THINK_NUDGE=1` (off in the study; on in the pilot, `deploy/study/pilot.env`): besides thinking when it wants, a nudged
life is asked to about once every `THINK_NUDGE_EVERY_TURNS` rounds (default 50, two game years). On that decision the
hint line is replaced by `THINK_NUDGE_TEXT` (default `It may be time to reflect on your goals and what you have
learned. Call "think" this round.`); the agent still decides, and nothing happens if it does something else. Each life
has a phase offset from a hash of its id, so a world's nudges are spread over the rounds. A nudge is shown only on a
decision where thinking is available by every rule above; one that falls due when it is not waits for the next such
decision, up to half the period, and is then skipped (recorded). A voluntary think resets nothing but the ordinary
cooldown; there are no nudges before age 3. `THINK_NUDGE_SHARE` (default 1.0) is the share of lives that get nudges at
all, drawn once per life from a hash of the run id and the life's id (the life record and `lives.jsonl` carry the group,
`nudged` or `control`, and the offset), so a pilot can compare nudged and un-nudged lives in one world. The settings are
in `RESUME_FIELDS`; the start refuses the nudge without `THINK_TURN=1`, a period under 2 or a share outside 0..1. Details
in docs/turn-clock.md "The thinking nudge".

## Ordinary turns without thinking

`LLM_ORDINARY_THINKING` (unset = `on`, the requests as before). With `off` every ordinary decision call sends
`chat_template_kwargs: {"enable_thinking": false}` (Qwen3's chat template on vLLM: no thought at all) and `max_tokens`
`LLM_REPLY_MAX_TOKENS` (measured replies are about 74 tokens median), one plain request with the JSON constraint: no
`thinking_token_budget`, no sentence cut, no out-of-tokens retry, no cut-alarm sampling, and a 400 is a failure (never
re-sent without the switch, which would think). Deliberate thinking turns use their own budget. The start refuses `off` with `LLM_THINK_CUT` sentence/paragraph, with
`PROMPT_THINKING_LIMIT=1`, without `LLM_REASONING_STYLE=vllm`, or with `LLM_REPLY_MAX_TOKENS` below 64
(`ordinaryThinkingProblems`; study-diff reports the same). Decision lines in llm.jsonl (replies, errors, held turns)
carry `thinking: "off"`.

With `MEMORY_SUMMARY=years`, `MEMORY_YEAR_THINKING=0` switches off reasoning for the annual writer in both study arms and the pilot.
Each call gets the same year transcript, asks for plain text and allows up to 200 output tokens. The game stores up to 240 characters.
An unset value or `1` uses the earlier annual reasoning policy. Rolling notes use the existing summary policy.

The replies' alarm (`LLM_REPLY_ALARM_WINDOW_S` 300, `LLM_REPLY_ALARM_MIN_CALLS` 30, `LLM_REPLY_ALARM_FAIL_SHARE` 0.2):
when at least 30 ordinary decisions in the last 5 minutes include 20% or more that were unreadable or cut off (finish
reason length), the run pauses like the cut's alarm: outages.jsonl kind `replies`, an alert in the monitor outbox, lives
flagged only if the failing stretch lasted `LLM_OUTAGE_PAUSE_S`, and it resumes when a probe decision (the latest real
prompt) returns a readable action that was not cut off. Counts in `/api/state` `stats.replies`. It runs with thinking on
or off.

The alarm does not count a reply that was read but carried no valid action, which loses the turn just the same (with
`EXCLUSIVE_ACTIONS=1`, a reply with an extra field, a list or a mixed choice). Those are counted beside it, per agent and
overall (`stats.replies` `invalidActions`, `invalidShare`, `recentInvalid`, `recentLostShare`, `byAgent`), and with
`EXCLUSIVE_ACTIONS=1` an alert goes out (no pause) when unreadable and invalid replies together reach the alarm's share
of at least its minimum number of replies in its window, with at least one invalid among them (outages.jsonl
`replies-lost`, at most every 30 min). How a reply is judged is unchanged. The pilot report has the rates per agent and
overall ("Reply quality").

## One action per turn (EXCLUSIVE_ACTIONS and ACTION_LIST)

The pilot sets `EXCLUSIVE_ACTIONS=1` and `ACTION_LIST=0`. One ordinary decision contains exactly one
`action` and may include a short `thought`. The game accepts the usual physical actions plus four alternatives.

| Action | Example |
| --- | --- |
| Speak | `{"action":{"type":"say","text":"I found clay"}}` |
| Set a goal | `{"action":{"type":"goal","text":"Make a bowl for gathering berries"}}` |
| Save one memory | `{"action":{"type":"remember","text":"Clay is south of the pond"}}` |
| Forget one memory | `{"action":{"type":"forget","number":2}}` |

A single option copied verbatim, such as `{"type":"think"}`, also counts as one action. Its fields pass the
same checks. A mixed reply, list or duplicate key loses the turn. The game explains the error on the next turn and applies none
of the reply. The goal remains visible without being sent again. Repeating the same goal uses a turn and preserves
its age. Goals use the available reply budget without an additional 200-character cutoff. The pilot keeps the
full goal in the next observation and omits exact copies from the action history shown alongside it. The
ordinary reply has a 400-token limit. The thinking request has a combined 1,900-token budget, including
up to 1,400 requested reasoning tokens. The model can still run out of room before finishing the JSON.

Choosing `think` starts a second call with its own instructions and no prefilled answer.
With `EXCLUSIVE_ACTIONS=1` and `THINK_REMEMBER_MAX=0`, the pilot requires a nonempty `goal`.
A short `thought` is optional. If the current goal still fits, repeat it exactly to keep its original date.
The single text field can hold one goal or several goals for the foreseeable future, with steps, priorities or alternatives.

`{"thought":"The pond is close to camp.","goal":"Keep the family fed by collecting a bowl of berries. Check the bushes near the pond first. If they are empty, try the ones south of camp."}`

The game applies a completed reply on return, including an early return if the call has finished.
An incomplete stream cannot change the goal. With `THINK_REMEMBER_MAX=0` in the pilot, including
`remember`, `action` or any other unlisted field invalidates the entire thinking reply. To save a memory,
choose `remember` on an ordinary turn. Each memory is limited to 200 characters.

For ordinary pilot decisions where the menu offers thinking, `llm.jsonl` records `thinkContext` at prompt time.
Its values are `open`, `blocked`, `scheduled`, `repeat` and `hint`. This field is for measurement only.
An agent under three has no thinking action and no such field.

Existing automatic movement, the forage action, life stages, annual summaries and emergency responses are unchanged.

`EXCLUSIVE_ACTIONS` defaults to 0. A saved run from before this flag existed can continue with 0. Changing the
rule requires a fresh run. Both settings are checked before resuming.

### Earlier reply format

With `EXCLUSIVE_ACTIONS=0`, a reply may include speech, a goal, and memory edits alongside a game action.
`ACTION_LIST=1` (the study default) allows up to `ACTION_LIST_MAX` steps. The following describes
`ACTION_LIST=0` on its own.
- The reply format offers a single `"action"`: the sentence about `"actions"` lists is gone, so the instructions read
  exactly as with `ACTION_LIST_MAX=1` (which is taken as 1, whatever the file says). The same for children's prompt
  and the playbook baseline. The request itself is unchanged: `response_format` is `json_object`, with no schema that
  lists fields, so there is nothing to change in guided decoding.
- A reply that sends several actions anyway (`"actions":[...]`, a list under `"action"`, or Qwen's
  `{"type":"actions",...}`) has only the first done, and one history line says so:
  `(other actions) -> you do one action each turn, so only the first of the 3 actions in your reply counted; the other 2
  were not done`. If that first action is not valid, the usual "no valid action" line ends with the same sentence.
- Lines that spoke of steps say "this action" instead: a dropped connection (`cut short: you lost touch with the world
  during this action; ...`, `skipped: you lost touch with the world before this action ran`) and a restart that
  interrupted it. A thinking turn's reply that also had an action says `the action in your reply was not done (you were
  thinking)`.
- `ACTION_LIST` is in `RESUME_FIELDS`; any other value than 0 or 1 stops the start. With it unset or 1, every prompt
  and result is byte-identical to before (`agents/src/agent/loops.test.ts`). The replay tooling has the variant
  `one_action` (`tools/replay/variants.ts` `withOneAction`: the recorded system prompt without the list sentence; the
  recorded observation is left as it was).

## Control without an adapter, the launch probes, resuming

Control without the concision adapter: leave `CONTROL_ADAPTER` and all its pins (`_SOURCE`, `_EXPECT_B_SHA256`,
`_EXPECT_SCALE`, `_ALLOW_CANDIDATE`) empty; the control arm runs plain `LLM_MODEL`. Leftover pins with an empty name stop
the start (they would be recorded as if they meant something). launch-checks.sh then says the adapter probe was skipped
and refuses to resume a run that was started with an adapter (`adapter-probe.ts --none`); `adapters.jsonl` ("control
arm, no control adapter: plain base"), settings.json and serving.json carry `controlAdapter: null`. When `LLM_MODEL` is
not `base` (a pilot that plays every life on an adapter the pod serves under another name), the reason reads "control
arm, no control adapter: LLM_MODEL=<name>, a served model other than "base"".

Before every start (run-world.sh passes the world's env files to launch-checks.sh as `STUDY_ENV_FILES`):
- `study-config.ts resume-check`: the run a start would resume (not halted, `NEW_RUN` unset) must have been started with
  the same `RESUME_FIELDS` (ordinary thinking, the cut, every `THINK_*` setting with the hint and its words, the
  loop-breaking switches and `ACTION_LIST`, the reply size, the danger alerts, the control adapter, the mixed arm's
  pinned identity, the game-time admission settings and `STUDY_GAME_START_S`); a difference refuses the start and names
  the fields. A run recorded before `STUDY_GAME_START_S` was a config field is compared with the value in its recorded
  environment. A run recorded
  before one of them existed counts as different: start a new run with `NEW_RUN=1`.
- `mode-probe.ts`: against every pod, on the model the agents use there (the control adapter or `LLM_MODEL`; in the mixed
  arm the launch probe agent `launch-probe:<pod>` with the mixed probe's G1 genome, released afterwards also when a step
  fails), through the agents' own client code and a short real game prompt
  (the agents' system prompt and an observation built by observe.ts): (1) an ordinary decision: with thinking off it
  must parse as a valid action, return no reasoning, finish with `stop` and use at most half of `LLM_REPLY_MAX_TOKENS`
  (with thinking on: parse as a valid action); (2) a thinking turn's request: reasoning came back, at most
  `THINK_TOKENS` + 64 reasoning tokens (or, when the server doesn't report them, at most `THINK_TOKENS` +
  `THINK_ANSWER_TOKENS` in all), and the reply reads as a thinking reply; (3) a life summary (year line) returns plain text.
  When annual thinking is off, the probe also checks for unexpected reasoning and a truncated reply. Any failure refuses the start and prints what was seen.

## Distress monitor and the owner pause

- `STUDY_MONITOR=1`: `run-world.sh` starts `npm run monitor -- watch` (docs/monitor.md) next to the world, from the
  same clean environment, at low priority (`nice 10`), restarted 30 s after it exits and stopped when the world
  is gone; output in `<LOG_DIR>/monitor.out`. It only reads the run's logs and writes its own files under
  `LOG_DIR/research` (`interventions.jsonl`, `monitor-state.json`, `monitor-tail.json`, `monitor-outbox/`);
  nothing the agents read. It never creates the pause flag: its alerts print the command. Its judge calls go to
  OpenRouter (study-diff fails if `MONITOR_BASE_URL` is a study pod). `MONITOR_EMAIL=smtp,file` (`shared.env`, with
  `SMTP_HOST`/`SMTP_PORT`): alerts go by SMTP and to the outbox; the mailbox, its app password and the address to
  alert are files named in each arm file (`SMTP_USER_FILE`, `SMTP_PASS_FILE`, `ALERT_EMAIL_TO_FILE`; on Fly from the
  secrets `SMTP_USER_B64`, `SMTP_PASS_B64`, `ALERT_EMAIL_TO_B64`), so no address or credential is committed or recorded
  (settings.json shows them as set / unset). study-diff refuses a file-only transport unless `ALLOW_FILE_ONLY_ALERTS=1`;
  `launch-checks.sh` refuses a mail file that is missing or empty. The run's own alerts (cut and reply alarms, serving
  pauses, identity refusals, log pruning) use the same chain, and a refused launch sends one too
  (`tools/launch-alert.ts`, at most one an hour for the same reason). Check the mail once on the machine:
  `npm run monitor -- test-email --env-files ../deploy/study/shared.env:../deploy/study/<arm>.env`. `MONITOR_REPEAT_PHRASE_COUNT=40`.
- **Owner pause**: `LOG_DIR/research/pause.flag` (or `POST /api/pause`, `/api/resume`, with the control token: the file
  `CONTROL_TOKEN_FILE` in the arm files, since the launch starts from an empty environment; without one these endpoints
  and `/api/start`, `/api/halt` refuse everyone, and study-diff reports it). Like the LLM outage
  pause: every agent is disconnected, the login scheduler holds every login, and the turn clock holds (the world's
  game clock stops, so the founders' grace and every game timer stop too). Lives are not marked invalid; the
  pause and resume go to `interventions.jsonl`. A mixed-arm life's adapter stays registered across the pause, as for a
  dropped connection. With a pinned adapter build (the control arm's `CONTROL_ADAPTER`, the mixed arm's `MIXED_*`)
  lifting the pause first checks the pods exactly as an outage's resume does; if they differ the run stays paused with
  an alert (`resume-refused` in interventions.jsonl) until `POST /api/resume` checks again. With the study values the
  control arm has no adapter, so its owner pause resumes at once.

## Alerts and what they cost

- **A pending adapter costs up to 15 s per turn, in the mixed arm only.** Each of the life's turns waits up to
  `ADAPTER_WAIT_S` (15) for the adapter before it is held; with the turn clock the world waits too, so while
  any life is pending every turn of the mixed world is up to 15 s longer (a newborn's registration: up to
  `TRAIT_MOTHER_WAIT_S`, 30 s, plus the mixer; a lost registration: until it is redone). The control arm never waits.
  The hold is bounded like any life's own failure (`TURN_STUCK_HOLD_S`, 120 s the first time in a life,
  `TURN_STUCK_REHOLD_S`, 10 s, every later time; then the world goes on without it), and the wall time each world spends held is counted (`/api/state` `run.turn.heldMs` / `heldMsBy.adapter`,
  positions.jsonl `heldMs`). Held time moves no game time, so **compare the arms at equal game time**, never at equal
  wall time.
- **A permanent adapter failure** (400/422 from the mixer, the mixer answering the base model, or a pole set that
  changed during the run) means that life is never played (never on another model): with the turn clock the world waits
  for it `TURN_STUCK_HOLD_S` (120 s), then goes on without it, so it misses every turn (recorded, flagged invalid) and
  will starve. It is alerted at once (`ALERT: adapter for ... FAILED permanently` as a system event and on stderr), again
  when the world goes on without it (naming the agent, the life and the error), and listed in `/api/state`
  `study.failed`.
- **The bound on a held world** (both arms, shared.env): `TURN_STUCK_HOLD_S=120`, `TURN_STUCK_REHOLD_S=10`,
  `TURN_AWAY_HOLD_S=300`, `TURN_STUCK_RETRY_S=30`, `TURN_SLOW_AFTER=3`, and the held-share alert
  `TURN_HELD_ALERT_SHARE=0.5`, `TURN_HELD_ALERT_WINDOW_S=600`. The cause decides, not how many agents are missing
  (docs/turn-clock.md "Failures"):
  - a transport failure (network, timeout, 5xx, 429, the backoff) holds with no bound, lets nobody go and counts on the
    provider's health; held `LLM_OUTAGE_PAUSE_S` (60 s), the run reports paused (`pauseKind` `held`) with an alert that
    says how many agents are failing and how many are fine, and the provider's outage pause starts as before;
  - a life's own failure (a 4xx refusal of its request, its adapter) holds the world at most `TURN_STUCK_HOLD_S` the
    first time in that life and `TURN_STUCK_REHOLD_S` every later time (a decision does not give the long hold back),
    then the world goes on without that life, each window a missed turn for it, however many lives this is (a lone
    survivor too); one whose character is out of reach while the game server answers: `TURN_AWAY_HOLD_S` per absence;
  - one life whose calls time out 3 times (`TURN_SLOW_AFTER`) in one held stretch while the model server answers the
    others (another agent's call or the outage pause's probe) is its own cause from then on in that life, bounded as
    above, alerted as timing out while the server answers others; timeouts shared by several agents stay an outage;
  - the world held more than half the wall time over 10 minutes sends an alert naming the agents that held it most
    (a slow agent that does reply holds every round it is late);
  - when two or more lives fail for their own causes and nobody else is playing, nobody is let go: the world holds and
    the run reports paused after `LLM_OUTAGE_PAUSE_S` (a bad deploy). With `LLM_OUTAGE_PAUSE_S` (60) below
    `TURN_STUCK_HOLD_S` (120) the alerts about a long hold come before any life is let go.
  - A decision whose prompt is refused as longer than the model's context (16384 tokens on the study pods,
    `LLM_MAX_MODEL_LEN=16384` in shared.env: the launch's mode-probe records each pod's `max_model_len` and refuses a pod
    that serves another, so both arms play with the same room) is sent once more on a shorter observation before any of
    this (`contextTrimmed` in llm.jsonl, on the decision's events and counted on the life record). The longest prompt in the pilot was
    about 6,600 tokens against the 12,384 a 4,000-token decision leaves.
- **The pole set is frozen for a run.** With the pinned identity (the study), every registration and 409 rebuild
  checks the pod's reported hashes and scaling spec against the pin (above); a pinned value that differs fails the
  registration instead of building from other pole files. Without a pin, the mixer's pole-file signature (file size
  and mtime) is recorded at the run's first registration (`LOG_DIR/research/pole-sets-<runId>.json`,
  `pole-set-recorded` in adapters.jsonl) and a different signature fails the registration.
- **Genomes are never drawn silently.** A child of a mother whose record has no genotype is held (no genome, so
  in the mixed arm no adapter) for `TRAIT_MOTHER_WAIT_S`, then drawn as kind `no-mother` with `fallback` saying
  why, announced (`GENOME: ...`). A check at the start, after each founder's birth and every 5 minutes announces
  any such row, any playing life still without a genome, and two founders on one simplex vertex
  (`GENOME CHECK: ...`; `/api/state` `study.genomeProblems`). Founders take the lowest vertex no founder of the
  run has, so six founders get six distinct vertices.
- **A world nobody can rejoin.** With `NO_NEW_EVES=1` a world whose last life ends can never have another: there is no
  mother and no Eve may come in, and with the turn clock the clock rests for good. The agents service alerts through
  the run's chain 30 s after the last life ended, then every 30 min while it lasts, and writes `dead-end` to
  outages.jsonl; separately, nobody alive for `EMPTY_WORLD_ALERT_S` (600 s of wall time) while a join is still
  possible alerts the same way (`empty-world`). Neither ends the run: halt it or lift the rule.

## Founding site

How far dangerous animals move, from the game data and the server (`OneLifeData7/transitions/-1_<id>.txt`,
`map.cpp` moving objects):

| animal (natural spawn) | biome it lives in | movement | deadly at |
| --- | --- | --- | --- |
| Wolf | 3 | every 3 s up to 4 tiles: away from a player within 10 tiles, else a random direction | 1 tile |
| Wild Boar (with Piglet) | 1 | the same, 4 tiles (1 with a piglet) every 3 s | 1 tile |
| Rattle Snake | 5 | the same, 4 tiles every 10 s | 1 tile |
| Mosquito Swarm | 6 | random, 1 tile every 3 s | 1 tile |
| Bear Cave -> Grizzly Bear | cave in 3; the bear: any | a cave wakes when a player is near; the bear walks 4 tiles every 3 s in any biome, and chases when hungry | 1 tile |

All four natural wanderers have their biome set, and the server keeps such an animal in its biome both when it
moves randomly and when it flees (`stayInBiome`); none of them chases. So over time each can be on any tile of the
connected patch of its biome that it spawned in, and nowhere else. A founder is in danger only next to one (deadly
distance 1). The exclusion radius is 15 tiles: the 10-tile range in which an animal reacts to a player, plus one
4-tile move, plus the 1-tile deadly distance. The site rule: no founder tile within 15 tiles of a biome patch that
holds a wolf, boar, snake or mosquito spawn, and no bear cave within 15 tiles; plus water within 30 tiles, at least
200 hand-food points, all four fire and tool materials, fertile soil and clay within the scoring radius, and six
empty, walkable founder tiles in a heat-free biome.

The site scan of this seed (`~/ohol-shakedown-run/sitescan/`, `~/ohol-stream-shakedown/tools/site-score/`)
rescored with that exclusion: 129 candidate sites pass. The chosen one is **(-300, 470), score 73.0 of 100**
(food 22.8, regrowth 14.3, water 11.2 with the nearest pond 15 tiles away, fire and tools 15.0, soil 7.5, clay 7.2,
danger -4.9, no heat biome). Nearest dangers: the patch wolves can roam is 29 tiles away (the nearest wolf spawn 38),
wild boars' patch 62 (spawn 75), the nearest bear cave 45, snakes and mosquitoes more than 400 tiles. A
higher-scoring site, (-310, 450) at 75.3, was passed over because its wolf patch is only 22 tiles away. The earlier
spot (-245, 100) failed the rule: a wild boar's swamp touched the founder tiles (the reviewer saw a boar one tile
from a founder in 2 of 4 probe runs).

## Founder positions

All six founders start on the same tiles in both worlds (`server/patches/zz-founder-tiles.patch`, setting
`mtsFounderOffsets`, default empty = the stock scatter). The k-th starting Eve lands exactly on the founding spot
plus offset k: `0,0;5,0;4,-4;0,-5;-4,-4;-4,2`, i.e. (-300,470) (-295,470) (-296,466) (-300,465) (-304,466)
(-304,472), 4-10 tiles apart. A tile that is not usable (blocking, or a deadly object on it) falls back to the random
scatter for that founder, logged loudly (`MTS FOUNDER TILE FALLBACK: ...` in the server log and on stdout); a value
that doesn't parse is logged as `MTS FOUNDER OFFSETS MALFORMED: ...`, and study-diff refuses it before a start.
The absolute tiles are `STUDY_FOUNDER_TILES` in `shared.env`; study-diff checks spot + offsets = those tiles = the
tiles checked on this seed, and one offset per founder. Each run's `settings.json` records them.
`npm run founder-tiles-probe -- <build> <scratch> [port] [--repeat N]` starts two fresh worlds per run and checks
both place the six founders on these tiles with no fallback, each tile walkable with no dangerous animal within 15
tiles of any founder tile (as far as the first founder's map shows), and that a malformed setting is logged.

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
