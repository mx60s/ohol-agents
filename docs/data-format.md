# Data format: what the always-on run writes, for later analysis

Everything lives on the Fly volume (`/data`, app `artificial-selection`). With
`BACKUP=hf` (the study) the world uploads it to a private Hugging Face dataset repo
every 30 minutes by itself ([backup.md](backup.md)); the laptop job
`deploy/backup-logs.sh` (`deploy/README.md`, "Log backups") is a second copy. Nothing is deleted on purpose: rotated files keep their names
forever, and the size cap (`LOG_MAX_TOTAL_MB`, 8192) is a last-resort safety.

All `.jsonl` files are one JSON object per line, UTF-8, appended. `t` is always
milliseconds since the Unix epoch (wall clock of the agents service). Game
coordinates are tiles, relative to the world's origin (same as `/api/state`).
A torn last line is possible after a crash; skip lines that don't parse.

## Layout

```
/data/logs/                              LOG_DIR
  <runId>-<startStamp>/                  one dir per agents-service start of a run
    events.jsonl                         run events (also served by /api/events)
    llm.jsonl                            every agent model call
    prompts/<sha256>.txt                 each distinct system prompt sent, once (see llm.jsonl)
    serving.json                         what served the agents' model (host, model ids, /v1/models)
    positions.jsonl                      where everyone is, once per turn; walk targets
    director.jsonl                       stream camera decisions
    lives.jsonl                          each slot's login into a body
    genomes.jsonl                        each life's trait genome, as drawn (g, e, p, seed, mother, civ mean)
    adapters.jsonl                       each life's adapter routing: registration, failures, held turns, release
    narration.jsonl                      narrator outputs
    outages.jsonl                        LLM-outage pauses
    gameplay-random.jsonl                the game server's gameplay randomness per boot: seed, epoch, game time (turn clock)
    fieldnotes.jsonl                     the 20-minute field notes
    lives/<playerId>[-n].jsonl           per-life event log
    <stem>.<YYYYMMDDTHHMMSSZ>[-k].jsonl  rotated generations (see below)
  research/                              spans runs and restarts
  inventions.jsonl, story.jsonl          span runs and restarts
/data/worlds/archive/<UTC stamp>/world.tar.gz   archived game worlds
```

A run (`runId`, e.g. `pilot1-r9-mwmrwf9l`) gets a new `<runId>-<startStamp>` dir
every time the agents service starts (deploys, hot updates, crashes). To get a
whole run, read every `<runId>-*` dir in stamp order.

### Rotation

A raw file past `LOG_MAX_FILE_MB` (32 MB) is renamed to
`<stem>.<UTC stamp of the rotation>.jsonl`, e.g. `llm.20261118T194512Z.jsonl`
(`-2`, `-3`, ... if two rotations fall in the same second), and a new live file
starts. Rotated names never change. To read one file's whole history in a run
dir: every rotated generation sorted by stamp (then `-k`), then the live file.
`rotatedFiles()` in `agents/src/events.ts` does exactly that. Dirs written
before 2026-11-18 may have legacy names `<file>.1` (newest), `.2`, ... (highest
oldest); those come before the stamped ones.

## Per-run files

### positions.jsonl (movement)

Two kinds of line.

**Snapshot** (no `kind`), after each turn's act window under the turn clock
(`TURN_CLOCK=1`), or every 10 s without it. Only when someone is visible.

```json
{"t":1763495112345,"turn":1234,"gameTime":1763490000.123,"players":[[4012,-35,118,23.4,0,1],[4015,-36,118,1.2,-4012,0]]}
```

- `heldMs` (turn clock only): the wall ms the world has spent held (no act window) in this run so far, continued
  across restarts (per cause: `/api/state` `run.turn.heldMsBy`). The mixed arm holds while newborns' adapters register,
  the control arm does not: compare the arms per game time (docs/turn-clock.md, "Held time per arm").
- `turn`: turn number of this agents-service process (restarts at 1 after a
  restart; `null` without the turn clock). `gameTime`: the game server's clock
  (seconds) reached at the end of the act window (`null` without the turn clock).
- `players`: every living player any of our living agents can see, merged across
  their views (the freshest sighting per player, the same view as `/api/state`),
  sorted by id. Each entry is `[id, x, y, age, heldId, moving]`:
  - `id`: game player id (`playerId` everywhere else; join with lives.jsonl,
    events.jsonl and `research/lives.*` for names, families and agents).
  - `x, y`: tile now (a carried baby has its carrier's tile; someone walking is
    interpolated along the path).
  - `age`: years, 1 decimal.
  - `heldId`: object id in hand (OneLifeData7 `objects/<id>.txt`), 0 empty,
    negative = carrying the baby with player id `-heldId`.
  - `moving`: 1 while walking.
- `states` (turn clock only): what each of our characters did in the round just played, by player id:
  `"deciding"` (made a decision this round), `"walking"`, `"waiting"` (a `wait`), `"thinking"` (in a thinking turn,
  `THINK_TURN=1`), `"acting"` (another step still running at the end of the act window), `"idle"` (none of these:
  a baby not asked this round, an agent the world is going on without). Tells a thinker from a stuck agent. A thinker is
  `"thinking"` until its reply is applied at the decide phase it returns at.
- `returnWaitMs` (thinking turns; only when > 0): how long this turn's decide phase waited for returning thinkers' calls
  before it started (wall ms).

**Walk** (`kind: "walk"`): one of our agents starts a walk (a `go`, an
`approach`, or a walk inside another action such as forage or a craft).

```json
{"t":1763495112400,"kind":"walk","id":4012,"from":[-35,118],"to":[-20,130]}
```

`to` is the tile the agent asked for (for `approach`, the target object's
tile; the walk ends next to it). It may not be reached (blocked, interrupted,
too long: see the matching `action` event's result).

Size: a snapshot of 28 players is about 0.85 KB. At the live turn rate
(about 3 turns/min) that is ~0.15 MB/h, ~0.25 MB/h at 5 turns/min; walk lines
(~80 bytes) add at most ~0.4-0.7 MB/h even if every agent walked every turn.
Without the turn clock: ~0.3 MB/h. Well under 5 MB/h.

### events.jsonl

The run's event stream (`RunEvent` in `agents/src/api-types.ts`):
`{seq, t, kind, agentId, playerId, name, text, data?}`. `seq` increases across
restarts of the same run. Kinds: `birth`, `death`, `say`, `action`, `thought`,
`craft`, `narration`, `focus` (stream camera), `system` (run start/stop,
pauses, errors, reconnects), `phrase` (below). `data` holds the details (positions, who heard a
line, craft actors/targets, cause of death, ...).

A `phrase` event follows every special phrase an agent says (`agents/src/agent/phrases.ts`): `I FOLLOW ...`,
`I EXILE ...`, `I REDEEM ...`, `ORDER, ...` and the naming phrases (`YOU ARE ...`, `I AM ...`). Its `agentId`,
`playerId` and `name` are the speaker's; `text` is `"<words>" -> <names>` (or `-> nobody`); `data.phrase` is
`{kind: "follow" | "exile" | "redeem" | "order" | "naming" | "self-naming", said, targets: [{playerId, agentId, name}],
none, followers?, unresolved?}`. The targets are what the game server sent every client after the line: with `RESULT_HINTS=1` the agent waits for
it (up to 1.5 game seconds) and writes the record at once; without it (the study arms) the agent does not wait, except
after `I FOLLOW` as it always has, and writes the record at its next decision, or when the life ends (death, a dropped
connection) if that comes first, from what its life's world has received by then (always with that life's `playerId` and
`name`; a record that could not be read before a new login is written then with no targets and `unresolved: true`): the new leader (FW), the people the speaker newly exiled or who lost an exile (EX; a redemption also clears
exiles the speaker's followers imposed), the person the naming mark names; for `ORDER` the speaker's direct followers
when the server confirmed the order, and `followers` the count it reported (null when it sent no confirmation, e.g.
nobody follows the speaker). `none: true` means nobody was affected. `agentId` is null for a target no agent plays,
`name` the true name (null if none yet). With `RESULT_HINTS=1` the speaker's own result line also says whom
(`; this exiled <name>`, `; nobody was exiled (no one it applies to was in reach)`, `; the order went to your 2
followers`, `; this named <name>`), by the names it knows (`I FOLLOW` already did).

### llm.jsonl

One line per agent model call. Decisions:
`{t, agentId, playerId, lifeIndex, round?, observation, reply, latencyMs, promptTokens, completionTokens, cachedTokens, cacheWriteTokens, reasoningTokens, costUsd, model, provider, ttftMs, reasoning?, finishReason}`
(`round`: the turn clock's round number in this process, as `positions.jsonl` `turn`; absent without the turn clock;
also on failed calls; `thinking: "off"` when the call was made with `LLM_ORDINARY_THINKING=off`: no thought, so no
`reasoning` and `reasoningTokens` 0; `request.chat_template_kwargs` shows `{"enable_thinking": false}`).
With the thinking nudge on (`THINK_NUDGE=1`, docs/turn-clock.md "The thinking nudge"), every decision line, failed
calls included, has `nudge: true|false`: whether this decision's observation ended with the nudge line instead of the
hint. A nudge given up on (no decision with thinking available within half the period) writes one line
`{t, kind: "nudge", outcome: "skipped", agentId, playerId, lifeIndex, round?, nudgeRound, dueRound, nudgeGroup}`
(`nudgeRound`/`dueRound`: act-window counts from game time, not the process's `round`).
`contextTrimmed: "<the provider's error>"` on a decision line (a reply or a failed call): the first request was refused
as longer than the model's context, and this observation is the shorter one the context guard sent once more at once (the
last 8 history lines, 5 memories, the last thought; docs/turn-clock.md "Failures"). The decision's events carry it too:
`contextTrimmed: true` in the `data` of its `thought` event and of each of its `action` events (a decision without a
thought: one `system` event with it), and the life record counts such decisions (`contextTrimmed`, absent = none).

Thinking turns (`THINK_TURN=1`, `agents/src/agent/thinkturn.ts`) have `kind: "think"`, one line when the turn ends:
`{t, kind: "think", agentId, playerId, lifeIndex, round, startRound, endRound, roundsOut, heldRounds, outcome, returnWaitMs, callMs, observation, reply?, set?, notDone?, interruptedBy?, error?, ...}`.
`round`/`startRound`: the turn the think action ran in; `endRound`: the turn it ended in (the decide phase it came
back at, or the turn of the interrupt); `roundsOut`: act windows it stood still through (`THINK_TURNS`, fewer when
interrupted, null when dropped); `heldRounds`: turns meanwhile whose act window was held (no game time; they don't
count). `outcome`: `kept` (goal / remember / thought applied; `set: {thought, goal (null if unchanged), remember: [...]}`;
`notDone`: `say`, `forget` or `actions` in the reply, reported to the agent as not done),
`interrupted` (an urgent event, in `interruptedBy`; the call was aborted and almost nothing had been thought: nothing
kept), `interrupted-kept` (an urgent event; what it had thought is kept: `partialThought` (the reasoning received so far,
in full), `partialTokens`, `excerpt` (what the agent is shown); or, when the reply had already come back, `replyBack: true`
and `set` as for `kept`), `deadline` (no reply by
`THINK_DEADLINE_S` after the call began: dropped at the return), `unreadable` (no JSON), `error` (the call failed),
`dropped` (death, a dropped connection or a new life; no history line). With `THINK_NUDGE=1` the line also has `trigger`
(`"nudge"` when the think was chosen on a decision that showed the nudge, else `"voluntary"`) and `nudgeGroup`
(`"nudged"` or `"control"`). `returnWaitMs`: how long the coordinator waited
for this unfinished call before the decide phase of the return turn (0 when it was back in time). `observation` is the thinking call's observation
(its user message ends with the thinking suffix, see `messages`).
When the call came back the line has the usual call fields (`llmLogFields`: tokens, `reasoning`, replay fields, ...),
else the route tags as on a failed call. These calls are not in the decisions' statistics: not in `/api/state`
`stats.llmCalls` or `llmDeadlineAborts`, not in calibration scorecards (their action events neither); `stats.thinkTurns` counts them. The distress
monitor reads them like a decision (their thought and reasoning are checked; they count as the action "think").
(`observation` is the observation body, `reply` the raw answer; fields from
`llmLogFields` in `agents/src/agent/llm.ts`). With a study arm (`STUDY_ARM`), a
call made on a life's route also has `requestedModel` (the model name sent:
the life's adapter in the mixed arm, the base model otherwise) and `pod` (the
`LLM_PODS` name, null with a single pod); `request.model` is the same name
and `servedModel` what vLLM answered (in the mixed arm the life's agent model name: the dense middleware restores it
in every response; before that fix vLLM echoed "base"). Every call on a route also says which route served it:
`routeKind` (`mixer`, `base-zero-genome`, `control`) and, for mixer routes, `servedVia` (`dense` = the pinned dense
shared-A path with the life's weights applied per request; `mixer` = a mixer route without a pin). A control-arm call with `CONTROL_ADAPTER` also has
`controlAdapter: {name, source, bSha256, scale}` (the served adapter's name, its
manifest key, the sha256 of its published B before scaling, and the multiplier
baked into the served B). A turn held because the life's adapter
was not ready: `{t, agentId, playerId, lifeIndex, held: "adapter not ready"}`
(no call was made). Memory summaries have
`kind: "summary"` with `input`, `reply`, `memory`; year lines
(MEMORY_SUMMARY=years) have `kind: "yearline"` with `input`, `reply`,
`memory: ["Age 30-31: <line>"]` and `yearLineJsonRejects` (the agent's year-line
replies so far that began with `{` and were rejected and retried, like a cut-off
reply). With MEMORY_YEAR_BLOCKS=1 a block written again from its year lines has
`kind: "yearblock"` with `input` (the block's year lines), `reply` and
`memory: ["Age 8-13: <line>"]`. Failed calls:
`{t, agentId, playerId, lifeIndex, error}`. With a study arm, failed calls and
held turns also carry `requestedModel` (the route's model name; null when there is
none yet) and `pod`, and in the control arm `controlAdapter`. The biggest file (~150 MB/day before the replay
fields; they add about one user message per line, see below).

Since 2026-11-18 every successful call (decisions, turn-clock decisions and
memory summaries) also carries replay fields (`agents/src/agent/replaylog.ts`):

- `systemSha`: sha256 (hex, of the UTF-8 text) of the exact system prompt sent.
  The text is in `prompts/<systemSha>.txt` in the same run dir, written once
  per distinct prompt (atomically; never rewritten).
- `messages`: the message list exactly as sent, except the system message is
  `{"role": "system", "sha": "<systemSha>"}` (`"parts": true` if it was sent as
  a content-part array with a cache breakpoint, only for OpenRouter
  Gemini/Claude). User messages are verbatim, including the suffix
  (`"\n\nWhat do you do next? Reply with JSON only."` for decisions).
- `content`: the assistant content string exactly as returned (before any
  parsing, trimming or cleaning; same as `reply`).
- `reasoning`: the raw reasoning string as returned (vLLM `reasoning_content`,
  OpenRouter `reasoning`), untrimmed and uncapped (it was capped at 8000 chars
  before). Omitted when the call returned none or `LLM_CAPTURE_REASONING=0`.
- `request`: the request body as finally sent, minus `messages`: `model` (the
  id as sent, e.g. `m`), `max_tokens`, `temperature`, `response_format`,
  `chat_template_kwargs`, `thinking_token_budget`, `reasoning`, `provider`,
  `stream`, `usage`, ... (whatever was sent; a field the code doesn't send, like
  `top_p` or `seed`, means the server default). If the provider rejected the
  first try with a 400 and it was retried without `response_format`/extras,
  this is the retry's body. Credentials are never in the body (the key goes
  only in the Authorization header, which is not logged).
- `servedModel`: the response's `model` field (what the server says it ran);
  `model` stays the display name (`LLM_MODEL_NAME`).

When a decision was retried after running out of tokens (`cappedDecision`), the
line describes the second (used) call; cost and latency are the sum.

Size: per call the replay fields add the user message (about the observation,
~3-10 KB), the reply again (`content`, ~0.2-1 KB), the request (~0.3 KB) and a
64-char sha. The system prompt (~6 KB) is not repeated: one file per distinct
prompt per run dir.

**Trace format (`TRACE_FORMAT=1`, [trace-format.md](trace-format.md)).** A decision line has the same fields, with
these differences: `messages` is the whole conversation as sent (the system prompt by its sha, then the opening and
every call and result in the window), so the request can be rebuilt exactly from the line and `prompts/`;
`observation` is the new world message alone (the last of `messages` without its `<tool_response>` tags); `reply` is
the raw reply, a short thought and one `<tool_call>` block (`toolCalls` too when the server parsed it); `request` has
the `tools` and the `response_format` grammar; `trace` is `{turns, dropped, cuts}`: turns in the window when the
request was made, turns dropped from it so far in this life, and how many times it was cut. A `kind: "think"` line's
`observation` is the thinking call's last message. Events are unchanged; an action event's `data.action` may have
`target` (the name the agent gave) beside the `x`, `y` it resolved to, and its types include `look` and `recall`.
The conversation itself is saved with the life in `research/agent-state/<run>-<agent>.json` (`trace`).

### prompts/<sha256>.txt

The exact system prompt text for `systemSha` in `llm.jsonl` (no trailing
newline added). A new file appears whenever the prompt changes (a code update,
a config change such as recipe hints).

### serving.json

Written once per run dir when it starts: `{writtenAt, pid, baseUrlHost (host
only), model (LLM_MODEL as sent), llmModelName (the LLM_MODEL_NAME env, or
null), modelName, reasoningStyle, controlAdapter, mixedIdentity, quantization, models}`.
`controlAdapter` is the control arm's fixed adapter `{name, source, bSha256,
scale}` (null otherwise); `mixedIdentity` is the mixed arm's pinned adapter
identity `{set, poles: {pole: B sha256}, a0Sha256, scalingVersion, scalingSha256, isolationAudit}`
(null otherwise); `mixedPods` lists what each mixed pod's mixer reported at the run start `{name, mode, ok,
baseAdapters, scaling: {version, sha256}, flags: {test_knobs, debug_dump, dual_stream, also_stock,
batch_invariant}, serveIter, invalidRequests, audit: {ok, iter, seconds, summary}}` (null in the control arm); `models[]` then lists it with `root` = the served
directory (`.../<entry>_x<scale>_<bSha256>`). `quantization` is
`LLM_QUANTIZATION` if set, else `"fp8"` when a model name/root says FP8, else
null. `models` is the self-hosted endpoint's `/v1/models` as
`[{id, root, max_model_len}]` (null on OpenRouter; `{error}` if the fetch failed).
No keys or headers.

### Replaying a call

To rebuild exactly what the model saw and said (e.g. teacher-forced activation
analysis):

1. Read the line; replace the `{"role": "system", "sha": ...}` entry of
   `messages` with `{"role": "system", "content": <prompts/<sha>.txt>}`.
2. Apply the served model's chat template (the tokenizer of
   `serving.json` `models[].root`, e.g. `Qwen/Qwen3.8-27B-FP8`) with
   `add_generation_prompt=True` and the request's `chat_template_kwargs`
   (e.g. `enable_thinking: true`).
3. Append the assistant turn as generated: the thinking block with `reasoning`
   (for Qwen: `<think>\n` + reasoning + `\n</think>\n\n`, as the template
   renders it) followed by `content`. Tokenize; the prompt token count should
   match `promptTokens`.
4. Run one forward pass over prompt + completion and read activations or
   logprobs at the completion positions.

Caveats: the live model is served in FP8 (with MTP speculative decoding), so a
bf16 forward pass will give slightly different logits and activations than
the ones that produced the reply; sampling was at the logged `temperature`, so
the reply is a sample, not the argmax. vLLM's reasoning parser splits the
thinking text from the content; whitespace around the `<think>` tags is
re-created by the template, not logged.

### director.jsonl

Stream camera decisions: `kind: "decision"` (who to follow, `via`
single/heuristic/llm/jev, `cause`, prompt and reply for model decisions),
`"cutaway-decision"` (take or not, score, reason), `"death-hold"`.

### lives.jsonl

Each slot's arrival in a body: `{t, agentId, lifeIndex, playerId, eve, motherId, eveId, x, y}`,
or `{..., reconnect: true}` when an agent logs back into a still-living body.
With `THINK_NUDGE=1` a birth line has `thinkNudge: {group: "nudged"|"control", offset, every, share}` (the same object
is in the birth event's `data` and in the life record).
With `TURN_CLOCK=1` the birth event's `data` and the life record have `bornGame`: the server's game time (s) at which the
body was age 0 (how a recycled player id is told apart from the same body; docs/turn-clock.md "Reconnects after a
restart"). lives.jsonl does not.

### genomes.jsonl (trait genomes)

One line per life, written when its genome is drawn (at birth; for a baby
whose mother's record arrived a moment later, when it arrives; for one whose
mother never arrives, after `TRAIT_MOTHER_WAIT_S`). The same object is
`LifeRecord.genome` (`LifeGenome` in `agents/src/api-types.ts`), plus the
life's ids:

`{t, lifeId, runId, agentId, playerId, generation, traitSource, model, traits, kind, g, e, p, seed, founderIndex, founderVertex, founderBlock, motherLifeId, motherG, civ, params, drawnAt}`

- `traits`: trait names in order (`["O","C","E","A","N"]`); `g`, `e`, `p`,
  `motherG` and `civ.mean` are arrays in that order, at full double
  precision (JSON round-trips them exactly).
- `kind`: `founder` (an Eve of the run), `child` (born to one of our lives),
  `no-mother` (born to someone we don't know; should not happen in the study).
- `g` genotype, `e` per-life noise, `p = clip(g + e, ±params.clip)` the trait
  setting (`LifeRecord.traits` is `p` by name).
- `seed`: the life's draws are `numpy.random.default_rng(seed)`: first
  `len(traits)` standard normals `z1`, then `len(traits)` more `z2`.
  `e = params.noiseSd * z2` exactly. A child's
  `g = params.wMother * motherG + params.wCiv * civ.mean + params.mutationSd * z1`
  (the remaining `1 - wMother - wCiv` pulls toward 0). A founder's `g` is
  vertex `founderVertex` of
  `compbench.genome.simplex_founders(np.random.default_rng(runSeed), 5, founderSd)`
  (`founderBlock` > 0, a seventh founder or later: `default_rng([runSeed, block])`);
  `z1` is drawn and unused. `seed = [runSeed, h0, h1]` with `h0, h1` the first
  8 bytes of sha256(lifeId) as little-endian uint32 words.
- `civ`: `{n, mean, lifeIds, source}`: the run's living lives aged
  `params.adultAge` or more at the birth (the mother included, ages from the
  game: `source: "game"`; `"records"` = estimated from birth times), and the
  mean of their `g`. null for founders.
- `params`: `{founders, founderSd, wMother, wCiv, mutationSd, noiseSd, clip, clipGenotype, adultAge, runSeed}`.
- `fallback` (kind `no-mother` only): `mother-unknown` (no record of her) or `mother-without-genotype` (her
  record has none). Such a row is drawn only after `TRAIT_MOTHER_WAIT_S` of holding and is announced.

To recompute a life in Python:

```python
rng = np.random.default_rng(L["seed"]); d = len(L["traits"])
z1, z2 = rng.standard_normal(d), rng.standard_normal(d)
e = L["params"]["noiseSd"] * z2                       # == L["e"]
g = wm * np.array(L["motherG"]) + wc * np.array(L["civ"]["mean"]) + L["params"]["mutationSd"] * z1   # children
```

Both arms draw genomes. In the control arm (`traitSource: "mock"`) they are
recorded and never applied, so they are a placebo genome with the same
distribution.

### adapters.jsonl (which model each life used)

One line per routing event of a life (`agents/src/agent/router.ts`),
`{t, kind, lifeId, arm, ...}`:

- `base`: the life uses the base model (`reason`: `control arm` or
  `all-zero genome`, then also `routeKind: "base-zero-genome"`), with `pod`,
  `model`. No mixer call. The zero rule: only an exactly all-zero genome (no
  pole coefficient at all) skips the mixer; any non-zero value, however small,
  is registered. In the control arm with `CONTROL_ADAPTER`, `model` is the
  adapter's served name (`concise`) and `controlAdapter` is `{name, source,
  bSha256, scale}`.
- `registered`: the mixer registered the life's adapter: `pod`, `model` (the name
  every call of this life uses), `coefficients` (exactly as sent), `set`,
  `attempts`, `ms`, `response` (the mixer's answer: `weights`, `coefficients`,
  `scaling` `{version, sha256, cap, cap_bound, scale, total_cost,
  total_cost_applied, unscaled, clipped}`, `identity` `{set, a0_sha256,
  b_sha256}`). With a pinned identity (`MIXED_*`) the pod's mixer `/health` was
  checked against the pin first, and the reply's spec, hashes and weights (the
  spec's rule computed in the harness) were checked before the life played.
- `register-failed`: one failed attempt: `status` (HTTP; 0 = no answer),
  `transient`, `error`, `attempts`. Transient failures are retried with
  backoff (1 s doubling to `MIXER_RETRY_MAX_S`) for as long as the life lasts.
- `rebuild`: a 409 (same id with another genome, or stale pole files): the
  registration was deleted and posted again.
- `failed`: a permanent refusal (400 / 422, a mixer answering the base model
  for a non-zero genome, a pod whose pinned identity differs, or a reply whose
  weights, spec or hashes are not the pinned ones; the registration is then
  deleted again): no more attempts; the life is never played on another model.
  With the turn clock the world waits for it at most `TURN_STUCK_HOLD_S`, then
  goes on without it: every act window is a missed turn for it (outages.jsonl
  `without`, `missed-turn`) until it dies.
- `re-register`: the pod lost the life's registration (a call on its model
  answered 404, or `reverify` after a pause did not find it under that model);
  `reason`, the old `model`, `reregistrations`. Its calls are held until the
  new `registered` line.
- `reverify`: after a pause, before resuming (`lifeId` empty): `{checked,
  reregistered[], problems[]}`.
- `pod-problem`: a registration found the pod off the pin, or its mixer applying
  other weights than the spec's: `pod`, `problem`. The world pauses (outages
  kind `serving`) and the life is held and retried; with the pause hook absent
  (tests) the life fails instead.
- `held`: a model call was held because the adapter was not ready
  (`heldTurns` so far).
- `released` / `release-failed`: the registration was deleted (at death, or by
  the reconciler for a life that ended up dead or lost).
- `pole-set-recorded`: the run's pole-set signature on a pod (the pole set is frozen for the run).
- `genome-without-mother` (with `reason`), `mixer-row-problem` (the mixer lists a living
  life's adapter as `stale` or with a `load_error`), `list-failed`.

The life record carries the summary as `LifeRecord.adapter`
(`LifeAdapter`: `arm, coefficients, set, pod, model, status, registeredAt,
releasedAt, attempts, lastError, heldTurns`, `routeKind`, and `controlAdapter` in the
control arm with a fixed adapter). `routeKind` says which route the life's
calls took: `"mixer"` (its own adapter), `"base-zero-genome"` (an exactly zero
genome: the base model, the mixer not asked) or `"control"`. In the mixed arm
it also has `weights` (`{pole: weight}` the mixer applies to each pole's B;
`{}` for a zero genome), `scaling` (`{version, sha256, capBound, scale,
floorFallback, floorScale, totalCost, totalCostApplied, clipped}`: the scaling
spec that produced the weights, whether the cost-weighted total cap bound, the
factor s (spec v2/v3: applied to each weight's part above its floor; with
`floorFallback` the floors alone exceeded the cap: v3 drops every excess, s = 0,
and multiplies the floors by `floorScale`; v2 multiplied every weight by s), the
totals before and after; null for a zero genome),
`identity` (`{set, a0Sha256, bSha256: {pole: sha256}}` for the poles used) and
`reregistrations`. The genome itself is `LifeRecord.genome` (`p` is the
expressed value per trait; the coefficients are `|p|` on the high pole for
`p > 0`, the low pole for `p < 0`). For analysis, a life's model is
`adapter.model`; its trait effect is `genome.e`; the strength it actually got
is `adapter.weights`; `adapter.heldTurns > 0` or a
late `registeredAt` means it played fewer turns early in life. Note: `status`
is `"base"` for every control life, also with `CONTROL_ADAPTER`, where the life
did run on the fixed adapter; read `adapter.model` and `adapter.controlAdapter`,
not `status`, to tell what a control life ran on.

### gameplay-random.jsonl

With the turn clock the game server seeds its gameplay randomness (family and food choices, map activity,
probabilistic transitions, language learning) from the world's terrain seed and a restart count, the epoch
(server/patches/zzzzzz-turn-gameplay-random.patch). The epoch file `mtsGameplayRandomEpoch.txt` in the world dir keeps
only the latest value, so on each boot the server also appends a line to `mtsGameplayRandomLog.txt` there
(`MTSGAMESEEDLOG 1 <seed a> <seed b> <epoch> <game time s> <wall time s>`, also printed on its stdout). The agents service
copies each line it has not recorded into the run dir (checked every 5 s):

`{t, seed: [a, b], epoch, gameTime, bootAt}`: `gameTime` is the server's game clock when the streams were selected (the
boot's paused clock; every draw of that epoch comes after it), `bootAt` the boot's wall time (ms). Each run dir gets
the world's whole history (lines from earlier runs on the same world included); read the latest run dir, or
deduplicate by `(seed, epoch, gameTime, bootAt)`. A fresh world starts at epoch 0; each restart of the server adds 1,
and a new terrain seed starts again at 0. A world that loads a different seed than its `biomeRandSeed.txt` named at
boot has two lines for that boot. Without the turn clock there is no file.

### narration.jsonl

Narrator outputs `{t, input, text, costUsd, latencyMs}`; `{t, dropped: true, finishReason, text}` when discarded.

### outages.jsonl

`{t, event: "paused", kind: "provider", since, reason, affected, hostSuspendedMs?}` /
`{t, event: "resumed", kind: "provider", since, pausedAt, resumedAt, probes, affected, lives, frozen, hostSuspendedMs?}`
when an LLM provider outage paused the run (records written before 2026-12-06 have no `kind`, `probes`, `affected`,
`lives` or `frozen`). With the turn clock (`frozen: true`) the pause freezes the world: no act windows, connections stay
open, nobody is flagged for the pause itself; `lives` counts the lives in the world that lived through it (each gets a
pause in its `interruptions`), and lives are flagged only by the validity rule below. Without the turn clock the world
runs on while nobody plays: agents disconnect, and lives alive from `since` (the first outage-class failure of a decision
call) to the resume are flagged `outage` (`validForStudy: false`); `affected` counts them. The cut, replies and serving
pauses below keep their own flags (bad replies, or play on the wrong weights, are not something a frozen world undoes). `{t, event: "probe", kind: "provider", n, ok, detail, ms, nextAt?}`
per recovery probe (one tiny call whenever the backoff allows; `nextAt`: when the next may go). Life summaries (year
lines) and thinking turns never count toward the outage clock (their own health: `/api/state` `stats.summaries`,
`stats.thinkTurns`).

Every pause kind (provider, cut, replies, serving) sends an alert through the run's chain when it begins, a reminder
every 30 minutes while it lasts (`{t, event: "reminder", kind, pausedAt, pausedMs, affected, probes, hostSuspendedMs?}`
here too), and a note with the totals when it resumes. The owner pause (pause.flag) is the owner's own act and sends
none (interventions.jsonl records it); the daily spend pause (`DAILY_COST_USD`, not an outage record) sends an alert
when it begins and when it ends.

Turn-clock failure records (docs/turn-clock.md "Failures"):

- `{t, event: "held", since, turns, missing, gameTime}`: the coordinator has withheld every act window for
  `HOLD_RECORD_MS` (10 s) because some agents in the world had no decision; `missing` maps agent ids to why (`failed`:
  the call failed in transport or returned nothing, `timeout`: still running at `TURN_DECIDE_TIMEOUT_S`, `refused`: the
  provider refused that life's request (a 4xx), `slow`: that life's calls keep timing out while the provider answers the
  others (`TURN_SLOW_AFTER` timeouts in one held stretch; its own cause from then on in that life), `adapter`: its adapter was not ready or failed for good (mixed arm),
  `away`: its character is in the world but its connection is down or, after a restart, it is not back in its body yet;
  `*`: the model failing and nobody got a reply). `{t, event: "unheld", since, until, heldMs, turns, missing, lives,
  into?}` when it ends (an act window ran, or a pause began: `into: "pause"`). Shorter holds are ordinary slow turns and
  are not written. A hold that lasts `LLM_OUTAGE_PAUSE_S` sends an alert. If what holds it has no bound (docs/turn-clock.md
  "Failures": a transport failure or the game server unreachable, `cause: "outage"`; two or more lives failing for their
  own causes with nobody else playing, `cause: "systemic"`), it is also a recorded pause: `{t, event: "paused", kind:
  "held", cause, since, pausedAt, turns, missing, failing, fine, reason}` (`failing` / `fine`: agents in the world failing
  and fine) and `{t, event: "resumed", kind: "held", cause, since, pausedAt, resumedAt, heldMs, turns, into?}`; meanwhile
  `/api/state` says `status: "paused"`, `pauseKind: "held"`.
- `{t, event: "player-save-failed", failures, new}`: the game server reported player saves it could not write
  (`failures` since it started, `new` since the last check; zz-save-failures.patch, with the turn clock). Written with
  each alert: once, then at most every 30 min while the count keeps growing.
- `{t, event: "player-save-failed", ...}` also counts eligibility reports (`mtsBirthReady.txt`) the server could not
  write at a settled boundary: each boundary or new body that could not be published counts once
  (zzzzz-birth-readiness-clock.patch; the server retries the report every loop pass until it is written).
- `{t, event: "held-share", windowMs, heldMs, share, top: [{id, why, ms}]}`: the world was held more than
  `TURN_HELD_ALERT_SHARE` of the wall time over the last `TURN_HELD_ALERT_WINDOW_S` (`share`); `top`: the agents that held
  it most in that window, by cause (alert sent; at most one per window).
- `{t, event: "without", agentId, lifeId, why, since, heldMs, boundMs, lifeHeldMs?, error}`: this life's own cause
  (`refused`, `adapter`, `slow`) or its absence (`away`) held the world past its bound (`boundMs`: `TURN_STUCK_HOLD_S` for a
  life's first hold, `TURN_STUCK_REHOLD_S` for every later one, `TURN_AWAY_HOLD_S` for one away): the world goes on
  without it (alert sent; `heldMs`: this hold; `lifeHeldMs`: everything this life's own failures have held the world;
  `error`: what failed). Each act window from then on that runs while it is in
  the world without a decision is a `missed-turn`. `{t, event: "back", agentId, lifeId, why, since, missed, ended}` when
  it has a decision again, is back in its body, its call failed in transport (held again as an outage), or (`ended:
  true`) its life ended meanwhile.
- `{t, event: "connection-lost", agentId, playerId, lifeId}`: a living character's connection dropped (a dropped socket,
  a game-server restart). The world holds until it is back.
- `{t, event: "reconnected", agentId, playerId, lifeId, sameProcess, changed, memory, stepsCut, clean, missedTurn?}`: a
  login gave an open life back. `sameProcess` false = after an agents-service restart; `changed`: what differs from the
  body as last seen (`position`, `food`, `held`; compared after a dropped connection, and after a restart whose state was
  saved by a graceful stop or when the connection dropped, as when the game server dies and deploy/start.sh restarts
  everything); `memory`: `kept`, `restored` (from `research/agent-state/`), `lost`; `stepsCut`: action-list
  steps that never ran (the agent is told so); `clean`: the old process stopped gracefully (the world was frozen at once);
  `missedTurn`: the old process died with an act window open, so this life missed (part of) that turn.
- `{t, event: "not-restored", agentId, playerId, lifeId}`: the slot got another body while its character was out of
  reach (also under the same player id, when the body was age 0 at another game time: a game server restarted without
  its saves hands out the old ids again; the life record's `bornGame`, docs/turn-clock.md "Reconnects after a restart").
- `{t, event: "missed-turn", agentId, lifeId, act, why, gameTime}`: an act window ran without this life's decision while
  it was in the world (the world was going on without it: `without`; `why` as there; `act`: the act window count of this
  process; `gameTime`: the server's game time, continuous across restarts).
- `{t, event: "rollback-body", agentId, playerId, lifeId, ended, diedAt}`: a login was handed the body of a life our
  records saw die (`lifeId`, died at `diedAt`): the game server came back from a save taken before the death (kill -9
  within its save interval). The body is ended at once (DIE; `ended: false` = the server refused, an alert says so); the
  dead record is unchanged, nothing is merged into it, and the slot's next login waits as after that death.
- `{t, event: "restored-orphan", agentId, playerId, openLife}`: the game server's player saves hold a body for this
  slot's email that is not its open life (`openLife`: the open life's id, or null): the slot logs in once, reconnect-only,
  to end it (`rollback-body`); without such a body the server creates nothing. Only at the start of a resumed run or
  after a game-server restart (a login attempt found nothing listening), never after a connection lost while the
  server ran.
- `{t, event: "dead-end", since, noNewEves, waiting, gameTime}`: nobody is alive (no slot in the world or logging in,
  no open life in the records) and no Eve is allowed (`noNewEves`: `NO_NEW_EVES=1` or the flag
  `research/no-new-eves`), so nobody can ever join again; with the turn clock the clock rests for good. `since`: when
  the last life ended (wall ms); written once, after 30 s; an alert goes out then and every 30 min while it lasts. The
  run is not ended automatically.
- `{t, event: "empty-world", since, waiting, gameTime}`: nobody has been alive for `EMPTY_WORLD_ALERT_S` (default
  600 s of wall time) although a join is still possible (`waiting`: slots not in the world). Written once per stretch,
  with an alert then and every 30 min while it lasts.
- `{t, event: "empty-world-over", since, ms}`: somebody is alive again after one of the two records above.

`{t, event: "host-suspended", from, to, suspendedMs}`: the wall clock ran ahead of the monotonic clock by 10 s or more
between two 5-second checks, i.e. the host was suspended (a laptop asleep) from about `from` to `to`. A pause whose
stretch includes a suspend, or begins within 10 minutes after one ends, carries `hostSuspendedMs` (the calls in flight
fail on waking, so such an outage starts right after the suspend). Deadline errors in llm.jsonl give the elapsed time on
the monotonic clock and add "the host was suspended for about N s meanwhile" when the wall clock says otherwise.

Thinking-cut pauses (`LLM_THINK_CUT` sentence/paragraph; `kind: "cut"`): the cut's
own steps kept failing (second requests, broken streams) while the provider as a
whole answered. Records:
- `{t, event: "paused", kind: "cut", since, failingSince, pausedAt, stretchMs, flagged, reason, calls, failures}`:
  `failingSince` is the first failed cut call in the alarm window, `since` when the
  alarm fired, `stretchMs` = `pausedAt - failingSince`;
- `{t, event: "probe", kind: "cut", n, ok, detail}` per recovery probe (one real
  decision: the latest prompt an agent sent, the run's limit, a registered adapter
  in the mixed arm); `{t, event: "probe-gave-up", kind: "cut", probes, detail}` after
  `LLM_THINK_CUT_PROBE_MAX` failed probes (the run stays paused); `{t, event:
  "probe-rearmed", kind: "cut"}` when `POST /api/resume` starts probing again;
- `{t, event: "resumed", kind: "cut", since, failingSince, pausedAt, resumedAt, probes, flagged}`.

What the cut's alarm counts (`stats.thinkCut`: `step2Calls`, `step2Failures`,
`streamFailures`, `singleCalls`): every second request (a failure when it errs or
its reply can't be read as JSON), every broken first-step stream (a failure), and
every decision answered in one request because the thought ended by itself or at
the hard stop (a success). A call that passed its deadline, or one never made
because the client was backing off or over budget, is not counted.

Ordinary-reply pauses (`kind: "replies"`, `LLM_REPLY_ALARM_*`): ordinary decisions kept coming back unreadable (no
JSON) or cut off (finish reason length): at least `LLM_REPLY_ALARM_MIN_CALLS` in `LLM_REPLY_ALARM_WINDOW_S` with a
share of `LLM_REPLY_ALARM_FAIL_SHARE` or more. The same records as a cut pause with `kind: "replies"` (paused, probe,
probe-gave-up, probe-rearmed, resumed); a probe works when it returns a readable action that was not cut off. Counts:
`stats.replies` (`singleCalls` = ordinary replies counted, `recentCalls` / `recentFailures` in the window, `failing`).

`{t, event: "replies-lost", replies, invalid, unreadable, share, top: [{id, replies, unreadable, cutOff, invalid}]}`
(`EXCLUSIVE_ACTIONS=1` only): in the replies' alarm window (`LLM_REPLY_ALARM_WINDOW_S`) at least
`LLM_REPLY_ALARM_MIN_CALLS` ordinary replies came back and `LLM_REPLY_ALARM_FAIL_SHARE` or more of them lost the turn,
unreadable or read without a valid action (at least one of the latter). An alert, at most every 30 min; nothing
pauses and no reply is judged differently. `/api/state` `stats.replies` has the counts (`invalidActions`,
`invalidShare`, `recentInvalid`, `recentLostShare`, `byAgent`).

Control arm with `CONTROL_ADAPTER` (every kind of pause): when the pause's cause is
gone, the run resumes only after every pod is seen to serve the run's pinned
adapter build (GET `/v1/models`): `{t, event: "served-ok", kind, controlAdapter}`.
If a pod serves another build, or it can't be read, `{t, event: "served-refused",
kind, controlAdapter, detail}`, an alert, and the run stays paused;
`POST /api/resume` checks again (`{t, event: "served-recheck", kind}`). The
recovery probes of both kinds call the adapter's name.

Mixed arm with a pinned identity (`MIXED_*`; both kinds of pause): the same
records with `mixedIdentity` in place of `controlAdapter`. The check reads every
pod's mixer `/health` against the pin (pole set and poles, the manifest's and
the vLLM worker's B and A0 hashes, the scaling spec's version and hash, no base
adapters, dense mode, canary passing, dual stream off), then `reverify`
re-registers open lives the pod no longer lists; only then `served-ok` and
`resumed`. Pods that are only not ready (vLLM down, canary not passing, worker
restarting) are re-checked every `MIXED_RECHECK_S`: `{t, event: "served-wait",
kind, detail, since}` each time, refused with an alert only after
`MIXED_RESUME_WAIT_S`; a mismatch is refused at once.

Serving pauses (mixed arm with the pin; `kind: "serving"`): `{t, event: "paused",
kind: "serving", since, pausedAt, flagged, reason}` when the serving watch found a
pod off the pin (at once) or not ok for `MIXED_HEALTH_GRACE_S` (`flagged: true`:
lives alive from `since` to the pause are flagged `outage`), or a registration
found a pod-level problem (`flagged: false`). `flagged` is true only when the
problem shows lives could have played wrongly (a mismatch, a failing canary or
worker). `{t, event: "serving-not-ok", detail, since, fails, unreachableOnly,
graceMs}` per failed watch check before the pause (`fails`: consecutive failed
checks; a soft pause needs `MIXED_HEALTH_FAILS` of them, one not only
unreachable, and `graceMs`, which doubles after each recent serving pause). It resumes like
any pause (the identity check above): `{t, event: "resumed", kind: "serving",
since, pausedAt, resumedAt, flagged}`.

The rule for lives: during a cut pause the turn clock holds and nobody plays, so
the pause itself loses no turns; turns were lost only in the failing stretch
before it (each failed cut call is a missed turn). Lives alive in
`[failingSince, pausedAt]` are flagged `outage` only when that stretch lasted at
least `LLM_OUTAGE_PAUSE_S` (the allowance a provider outage gets before it pauses
and flags), and then over exactly that stretch (`flagged: true`). A shorter
stretch (a quick alarm, or a false one) flags no life; the pause is still
recorded. Analyses that want stricter filtering can use `failingSince`,
`pausedAt` and the lives' turn records.

### Validity (outage flags on the life record)

A life record carries `outage` and `validForStudy` (false = exclude from study analyses) and, since 2026-12-06,
`interruptions = {pauses, pausedMs, disconnects, restored, missedTurns, lastMissedGameS?, lastMissedAt?, stepsCut,
heldWorldMs?, reasons}`: what failures did to it (`heldWorldMs`: wall ms its own failures, a refused request or its
adapter, held the world, over its life; not a reason to flag it) (`lastMissedGameS`: the server's game time of its last missed turn; records before
2026-12-06 have `lastMissedAct`, an act count that restarted at 0 with each agents-service process). With the turn clock a life is flagged `outage: true` / `validForStudy: false` only
when something actually changed for it; `reasons` says what:

- `missed-turns`: game time passed without its decision in `MISSED_TURNS_FLAG` (3) or more turns over its life. A
  missed turn is an act window that ran while it was in the world and due, without its decision (the world going on
  without it after the bound: `without` in outages.jsonl; an agents-service crash with a window open). 3 turns are 7.2 game s: a food pip lasts at least 23 game s here
  (`minFoodDecrementSeconds` 5 + the new-player bonus 18), so fewer than 3 cost under a third of a pip.
- `hunger-after-missed-turns`: it died of hunger within `HUNGER_AFTER_TURNS` (25) turns of game time (25 x `TURN_GAME_S`
  = one game year) of a missed turn: the hunger may have built up while it could not act. Counted in the server's game
  time, so restarts of either process don't change it.
- `restored-changed`: it came back after a lost connection or a restart with its body changed (position, food, held
  item): a game-server rollback to its last save (player-saves.patch, after `kill -9`; with the turn clock the save of the last round's end, so only a kill in an act window can change a body). A body saved mid-walk that
  comes back anywhere along that walk (between its start and destination, one tile of slack) is not changed; a graceful
  stop saves the body only once the server reports the clock paused.
- `memory-lost`: an agents-service restart resumed it without its saved short-term state.
- `not-restored`: its connection dropped and the slot got another body instead of it.

Not flagged: pauses and held stretches that froze the world (counted in `pauses`, `pausedMs`), a dropped connection that
came back to the same body as it was, action-list steps dropped by a failure and told to the agent (`stepsCut`). Without
the turn clock the old rule applies (alive during a provider outage pause: flagged). The cut, replies and serving pauses
flag as described above. `npx tsx agents/src/tools/rescore-outages.ts <run dir>` applies this rule to a run's logs alone
(for runs recorded before it existed).

### fieldnotes.jsonl

`FieldNote`: `{t, runId, windowStart, windowEnd, text, model, costUsd}`, one
per 20-minute window.

### lives/<playerId>.jsonl

Per-life copy of that character's events (birth, death, thought, say, action,
craft), the source for `/api/lives/<id>/log`. `<playerId>-<n>.jsonl` when the
server reused a player id.

## Across runs

- `research/lives.snapshot.json` (+ `.prev.json`): every life record (traits,
  genome, adapter, family, birth/death, cause, ...), rewritten every few minutes.
  `research/lives.journal.jsonl`: changes since the snapshot, one full record
  per line, last line per `lifeId` wins (compacted at startup). Together they
  are the life/lineage database (`agents/src/lifestore.ts`).
- `research/spend.jsonl`: `{t, usd}` per LLM cost, the rolling 24 h ledger.
- `research/interventions.jsonl`: every human intervention and every alert,
  append-only, for reporting where a human stepped in (study design §6.9;
  [monitor.md](monitor.md)). Written by the distress monitor
  (`agents/src/monitor/`) and by the agents service (owner pause). One object
  per line, `t` in ms; `kind` is one of:
  - `alert`: an email sent at once. `{alertId, flag, runId, agentId, lifeId,
    playerId, recipient: "owner", via: "smtp"|"github"|"file", confirmed,
    detail, evidence[], errors?}`. `flag` is `repetition`, `situation` or
    `thrashing`; `confirmed` is the judge model's confirmation (`null` = not
    checked: judge down or over budget). The address itself is never logged.
  - `digest-item`: a flag kept for the daily digest, same fields (no `via`),
    plus `suppressed: "agent-cooldown"|"hourly-cap"|"daily-cap"` when an
    immediate flag was held back by a rate limit.
  - `digest`: the daily digest was sent `{items, alertIds[], recipient, via}`.
  - `suppressed-notice`: the one-a-day notice that the email cap was reached.
  - `alert-failed`: every transport failed `{alertId?, reason?, error}`.
  - `pause` / `resume`: the owner paused or resumed the run (pause.flag;
    written by the agents service) `{runId, by: "owner", reason, alive?,
    pausedAt?}`.
  - `alert` with `flag: "run"`: an alert of the run itself (cut, replies,
    serving, identity refusals) `{flag, recipient: "owner", via, detail,
    errors?}`; `alert` with `flag: "adapter"`: the monitor's alert for an
    adapter problem (a life's adapter failed for good, a pod problem, a serving
    pause).
  - `resume-wait`: lifting the owner pause found the pods only not ready; looked
    at again every `MIXED_RECHECK_S` up to `MIXED_RESUME_WAIT_S`.
  - `resume-served-ok` / `resume-refused` / `resume-recheck`: with a pinned
    adapter build (the control arm's `CONTROL_ADAPTER`, or the mixed arm's
    `MIXED_*`), lifting the owner pause first checks the pods like an outage's
    resume: `resume-served-ok` `{by: "owner", controlAdapter | mixedIdentity}`
    then `resume`; or `resume-refused` `{by, detail, controlAdapter |
    mixedIdentity}`, an alert, and the run stays paused until `POST
    /api/resume` (`resume-recheck`) checks again.
  - `owner-action`: what the owner did about an alert, recorded by hand
    (`npm run monitor -- note --alert <id> --action "..."`) `{alertId, action,
    by: "owner"}`.
  - `monitor-start`, `monitor-fault` `{error}`, `judge-error` `{call: "year"|
    "confirm", lifeId, error}`: the monitor's own health.
- `research/pause.flag`: while this file exists the run is paused by the owner
  (its text is the reason). See [monitor.md](monitor.md).
- `research/monitor-state.json` (rate-limit state and pending digest items),
  `research/monitor-tail.json` (the monitor's read positions in `llm.jsonl`,
  by inode), `research/monitor-outbox/*.eml` (a copy of every email the
  monitor sent or would have sent): the monitor's working files, rewritten in
  place.
- `research/current-run.json`: the run a continuous restart resumes.
- `research/explored-<runId>.json`: every map cell any agent has seen (the minimap).
- `inventions.jsonl`: first time each technology item was made, per run.
- `story.jsonl`: versions of "the story so far".
- `/data/worlds/archive/<stamp>/world.tar.gz`: the game server's world (map,
  players, server logs) when a world was regenerated; the newest few within
  `WORLD_ARCHIVE_MAX_MB` are kept on the server, the backup keeps all it saw.

Snapshot, journal, spend and current-run files are rewritten in place, so each
backup that sees them changed carries a fresh copy; the latest backup wins.
