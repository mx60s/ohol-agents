# Turn-based clock (lockstep)

Status: design, 2026-11-17. The user asked for it after the new-player runs showed
agents talking past each other: each agent ran its own 8 s loop while the world kept
moving, so replies landed on stale context, and model speed decided how often anyone
could act.

## The idea

The game clock only runs when the agents service says so. Each turn:

1. **Decide (world frozen).** Every agent that is free this turn builds its observation
   and calls the model, all at once. Nothing in the game moves, decays, ages or starves
   while they think, however long it takes.
2. **Act (world runs).** The service lets the game clock run for one turn's worth of game
   time. Agents send their actions (up to ACTION_LIST_MAX each; one with ACTION_LIST=0) during this window;
   speech said now is heard by everyone before the next decision.
3. Repeat.

Speed and reasoning length no longer change what an agent can do in game time. That is
also what the steering study needs (no latency confound).

## Units

- `TURN_GAME_S` (default **2.4**): game seconds the clock runs per turn. 60 game s = one
  year of age, so a year is 25 turns, the same as the current prompt and observation
  ("A year passes every 25 turns"). All "in N turns" text must use this.
- During the act window the clock runs at its normal rate for `TIME_SCALE` (k): the window
  lasts `TURN_GAME_S * k` wall seconds. With k = 1 that is 2.4 wall s per turn plus the
  decide phase.

## Server <-> agents protocol (files in the game server's run dir, `$WORLD_DIR`)

Setting `mtsTurnClock` (settings/mtsTurnClock.ini, 1 = on; env `TURN_CLOCK=1` via
server/run.sh). When off, the server behaves exactly as today.

- **`mtsClockTarget.txt`** (written by the agents service, atomically: write a temp file,
  then rename): one decimal number, the game time in seconds the clock may run up to, in
  the same units as the server's game clock (`MTSGameTime::getCurrentTime()`).
  The server's game clock advances at the normal (1/k) rate while it is below the target
  and **holds exactly at the target** once it reaches it. A target at or below the
  current game time means "stay paused". A missing file with `mtsTurnClock=1` means
  paused (the clock holds at its current value from boot).
- **`mtsClockNow.txt`** (written by the server, atomically): `<gameTimeSeconds> <paused 0|1>`,
  rewritten whenever the paused state changes and at most every 100 ms while running.
  The agents service polls it (every ~50 ms during an act window) to know when the
  window has ended. Once a player save has failed (player-saves.patch), the line has a third field, the number of
  failed saves since the server started (`zz-save-failures.patch`; without a failure it is as above). The agents
  service alerts when it grows (`Population.checkPlayerSaves`, at most once every 30 min while it keeps growing).
- The server re-reads the target when the file's mtime changes (stat at most every
  20 ms in its main loop). While paused, the main loop must keep serving the network
  (logins, read-only queries and buffering gameplay messages) and must not busy-spin or sleep through target
  changes: cap any socket wait at ~20 ms while paused.
- Game time is continuous across server restarts (it is persisted like
  timeScaleEpoch.txt), so player saves, ages and decay stay consistent.

## What runs on game time (frozen while paused)

Everything the server computes from its game clock: ages, hunger, heat, decay and regrowth
timers, walking (a walk only progresses while the clock runs), birth cooldowns, animal
movement and the speech cooldown. The study harness admits new characters at confirmed
turn boundaries. The server can still accept connections, answer queries and receive packets while paused.

## Agents service (TURN_CLOCK=1)

A `TurnCoordinator` in the Population replaces each agent's independent loop timing:

- **Decide phase:** every connected, alive agent that is not still busy executing a
  previous action list (e.g. mid-walk) and is not deliberately waiting gets one model
  call. The phase ends when all replies are in, or at `TURN_DECIDE_TIMEOUT_S` (default 20).
  The act window opens only when every agent due this turn has its decision, within a bound (see Failures).
- **Act phase:** the coordinator raises the target by `TURN_GAME_S` and the agents start
  their action lists. The phase ends when the server reports the clock is paused at the
  target. Actions that need more game time (long walks) keep going in later act
  windows; that agent skips decide phases until its list finishes.
- A requested wait and a baby's idle interval count action windows that actually open. A
  model retry at the same game time spends none of either interval.
- The craft macro budget, decay timers and every "in N turns" text use TURN_GAME_S.
- The starting founders log in one at a time at the same frozen instant. For later admissions,
  the scheduler checks the saved game-time deadline, the founders' grace and family room before
  taking that turn's roster. It waits for a login to settle before models read the world.
  Existing bodies can reconnect during a hold.
- An empty world can advance to a pending game-time admission. With no viable way to admit
  another character the clock rests. The pilot ends at extinction. The always-on service's
  optional regeneration grace uses wall time. The agents service alerts when nobody is alive: with
  no Eve allowed (`NO_NEW_EVES`) that is a dead end, alerted after 30 s and every 30 min after; nobody
  alive for `EMPTY_WORLD_ALERT_S` (600 s) while a join is pending is alerted the same way
  (outages.jsonl `dead-end`, `empty-world`). Neither ends the run.
- If the coordinator stops (agents service restart, hot update), the clock stays paused
  at its last target; nothing in the world moves until it comes back.
- Off (`TURN_CLOCK` unset): today's behaviour, unchanged.

A two-founder local check ran the native server and the pilot agent harness for 78
rounds. Each model returned the same wait action. With 5 ms and 650 ms model delays
the runs took 73 and 98 wall seconds, respectively. The first two children appeared
at 91.2 and 182.4 game seconds in both runs (38 and 76 completed rounds). The test
disabled jitter and shortened the founders' grace to exercise two births in 78 rounds.
The pilot keeps its existing jitter and three-year grace.

### When an annual memory appears

About once per game year, the agent service sends that character’s recent transcript for a
short summary. With the pilot’s `SUMMARY_AT_ACT=1` it starts the request when an action
window opens. Each decision prompt uses the latest finished summaries when it is built.
A summary arriving after that moment first appears in a later prompt. This background
delivery can change which turn first sees the summary when inference speeds differ.
An explicit `remember` action and a voluntary `think` turn use their own rules.
With the pilot's `MEMORY_YEAR_BLOCKS=1` the page shows blocks of several years: when a year's summary has arrived, the
block it belongs to is written again from that block's year lines by a second background request, started at a later
decision in the same way. Until it arrives the block reads as it did the year before.

## Stream

The world is still between act windows (characters freeze while everyone thinks, then move
for ~2.4 s). The stream should show this honestly; an optional small "thinking..." /
"turn 123" indicator is fine.

## Notes for the agents half (from the server half)

Implemented in `server/patches/turn-clock.patch` (extends `mtsGameTime.h` from
time-scale.patch); local check: `server/tools/turn-clock-test.sh` (use a fresh run dir).

- **File formats.** `mtsClockNow.txt` is `"%.6f %d\n"` (trailing newline). Game seconds
  are Unix-epoch sized (about 1.79e9), so write the target with at least 3 decimals.
  The server holds at exactly the parsed target, but it prints that value with 6 decimals, so
  don't compare floats for equality. Treat "window over" as `paused == 1 && g >= target - 0.001`.
- **Right after writing a target**, `mtsClockNow.txt` still says paused for up to about
  20-40 ms, until the server's next stat. Don't read that as "window over" (use the
  condition above).
- **Boot is always paused.** A `mtsClockTarget.txt` left over from before the server
  started is ignored until the file changes (new inode, size or mtime). After a server
  restart, compute the next target from `mtsClockNow.txt` (`g + TURN_GAME_S`), not from the
  last target you wrote, because the server may have restarted mid-window. Game time
  is persisted in `mtsClockGame.txt`. A restart resumes at the same game time, and player
  saves shift by about 0 s. World regeneration keeps the file, like timeScaleEpoch.txt.
- A target below the current game time never moves the clock back. Deleting the target
  file pauses the clock where it is.
- **Fresh study worlds** start at the same whole game second, `STUDY_GAME_START_S=1796688000`.
  That keeps native timers with one-second precision in the same phase in both worlds.
  Existing worlds continue from their saved clock. Log timestamps still show real dates.
- **Gameplay randomness** in a fresh turn-clock world uses the actual terrain seed. Separate
  streams cover family and food choices, map activity and probabilistic transitions. The saved
  restart count in `mtsGameplayRandomEpoch.txt` selects new streams on each server launch.
  Restarting a world can therefore give it different subsequent draws from an uninterrupted
  run. The native generators keep their usual distributions. The epoch file holds only the
  latest count, so each launch also appends its seed, epoch and starting game time to
  `mtsGameplayRandomLog.txt` (and prints it); the agents service copies new lines into the run
  dir's `gameplay-random.jsonl` (docs/data-format.md).
- **Walking.** The server computes positions from game time, so a walk freezes mid-path
  while paused and continues on resume with no jump (tested: 8 tiles, 2.13 s walk, half
  run, 30 s + 3 s paused, arrived 1.09 s after resume, expected 1.07). But `PM` total/eta
  seconds (and `PU` age_r, `HX` food time) are wall seconds *assuming the clock runs*.
  Client-side extrapolation such as `world.ts` `moveEndsAt = now + etaSec` is wrong
  across pauses. Use `PU` done_moving for arrival. While paused mid-walk the server still
  has the player on the in-between tile, so an action that needs the destination
  must wait for done_moving.
- **Gameplay commands.** Each movement, interaction and line of speech waits for an open
  action window. If a packet arrives after the window closes, the server keeps it in order
  for the next window. A disconnected character's queued input is discarded. Keepalives
  and read-only queries can still pass. A character may speak immediately after birth,
  then once per game second. A pause contributes zero to that cooldown.
- **Family languages.** In lockstep the initial translation between two families comes
  from the terrain seed and their founder IDs, so a different wall-clock start gives the
  same initial translation for that pair. Old servers did not record their cipher seed.
- Housekeeping runs on the wall clock in turn mode. That covers the login timeout and
  closing a dead player's socket (10 wall s after death, even while paused). The server
  has no idle timeout on logged-in clients, and a client sat through a 30 s pause without
  trouble. The stock periodic step (re-reading shutdownMode, periodic placements, the global
  message queue) runs on game time, so it is frozen while paused.
- CPU while paused: about 1.5% of one core (the loop wakes every 20 ms). Stock idle is about 0.5%.
- With `TURN_CLOCK` off, `server/run.sh` moves `mtsClockGame.txt` aside, so turning it
  back on starts from the normal game clock (no jump backwards). Turning it off jumps
  game time forward to the normal clock (pending decays fire), as with time-scale.

## Agents half (as built)

`agents/src/turnclock.ts` (`TurnCoordinator`, `FileClockPort`); the agents' side in
`agent/agent.ts` (`decideTurn` / `actTurn`), wired in `population.ts`. Settings:
`TURN_CLOCK=1`, `TURN_GAME_S` (2.4), `TURN_DECIDE_TIMEOUT_S` (20), `BABY_IDLE_TURNS` (10),
`MTS_CLOCK_DIR` (default `$WORLD_DIR`, else `.ohol-run`; deploy/start.sh exports it), and the bound on a held world
(see Failures): `TURN_STUCK_HOLD_S` (120), `TURN_STUCK_REHOLD_S` (10), `TURN_AWAY_HOLD_S` (300), `TURN_STUCK_RETRY_S` (30),
`TURN_SLOW_AFTER` (3), with `LLM_OUTAGE_PAUSE_S` (60 in the study) for when a hold with no bound becomes a recorded pause,
and the held-share alert's `TURN_HELD_ALERT_SHARE` (0.5) and `TURN_HELD_ALERT_WINDOW_S` (600).

- **Turn loop.** While the run is playing, read `mtsClockNow.txt` and wait for a confirmed pause. Settle due admissions and collect decisions,
  then write `target = g + TURN_GAME_S` from a fresh read (never from the last target, so
  a server restart mid-window is fine) and poll every 50 ms until
  `paused == 1 && g >= target - 0.001`. Act timeout: 4x the window + 5 s, then a system
  event, and no new turn until the server reports paused (a restarted server boots paused; the next target again comes
  from the server's `g`, so the clock never runs ahead). An operator pause, outage or spending halt holds the clock.
- **Eligible** to decide: alive, connected, not still running an earlier action list (a
  walk, a `wait`), not still waiting for a call, without a kept decision (see Failures). Babies (< 3): only
  with a salient event since their last decision, else every `BABY_IDLE_TURNS`. An agent
  that dies or disconnects mid-decide stops being waited for at once. Work from an earlier
  life never blocks a new one.
- **Act.** Every step of an action list waits for an open act window; lists that need
  more game time (long walks, craft) continue in later windows and the agent skips
  decide phases meanwhile. `wait N` ends after N more act windows open. Held attempts
  spend no waiting time. A salient event can wake the agent at an earlier decision boundary.
  The starvation reflex uses a 20-game-second cooldown, saved with the life across restarts.
  Older life saves have no recorded reflex cooldown. The harness rotates the first slot
  dispatched each window in stable slot order. Saved window counts preserve the rotation
  after a restart. A slow model reply gets the same dispatch position as a quick reply.
- **Game-paced clock.** Each agent's `World` runs on `TurnCoordinator.now()`: anchored to
  the server's reported game time (x k x 1000 ms), extrapolated while a window runs, and
  standing still while paused. Message receipt order distinguishes updates at the same game instant. So `PM`
  etas, ages, decay timers, walk deadlines, the craft budget and "N turns ago" all count
  game time, and a turn is exactly `TURN_GAME_S * k` s of it. Arrival still uses
  done_moving.
- **Stop** (halt, SIGTERM, hot update): the loop ends and cuts an open act window short by setting the
  target to the current game time (the server holds where it is within its ~20 ms stat); `stop()` then waits (at most
  1 s) until the server reports the clock paused, and the agents save their state after that. A decide phase cut short by a
  stop drops the replies without telling the agents anything.
- **State.** `/api/state` `run.turn = { n, phase: idle|decide|act, decided, total,
  gameTime, target, busy, turnGameS, held, acts, heldMs, heldMsBy, missedTurns, without }` (absent when off; the held-time
  fields: see Failures, "Held time per arm"; `without`: agents the world is going on without now). No per-turn event (it would
  flood events.jsonl).
- **Thinking turns** (`THINK_TURN=1`, `agent/thinkturn.ts`). The action `think`, run in act window W: the agent's act
  step starts one background call (the life's own model, the same system prompt, a fresh observation built without
  consuming its pending events or ticking memory, the thinking suffix; `THINK_TOKENS` + `THINK_ANSWER_TOKENS`,
  streamed, no cut) and keeps the agent busy through act windows W .. W+THINK_TURNS-1 (`actWindows`: turns whose act
  window was held don't count), so it skips those decide phases and is eligible again at the next one, whatever the
  call's speed. Nothing from the reply is applied before then, even when it came back early. At that decide phase the
  coordinator first runs `awaitReturn()` for every returning thinker at once: each waits for its call until
  `THINK_DEADLINE_S` after the call began (it may exceed `TURN_DECIDE_TIMEOUT_S`, at most 300 s; then aborts and drops it) and applies the reply (goal dated from now,
  remember, thought; a "think -> ..." history line). Only then do the decision calls and the decide timeout start, for
  everyone: slow thinking costs every agent wall time (recorded per think as `returnWaitMs` in llm.jsonl and per turn as
  `returnWaitMs` in positions.jsonl), never game time or a decision. In the rounds in between nobody waits for it (the
  call is not a decide-phase call). It can't start while anything urgent is around (an urgent event in the decision's
  observation or since, a dangerous animal within `DANGER_ALERT_TILES`, its own unheld baby crying in the last 3
  rounds; also wounded, sick, hungry or on cooldown: docs/study-config.md). Once started, every urgent salient event
  (`Salient.urgent`, except its own baby crying in its arms: holding nurses it), until the reply is applied, aborts the
  call at once (vLLM frees the sequence when the connection closes) and the agent decides at the next decide phase with
  the event under JUST HAPPENED. the reasoning streamed so far is kept, with no extra model call: on the next turn the think line says `interrupted
  after N turns: <why>; you had got this far: "<excerpt>"` and the recent thoughts get `(my thinking was interrupted:
  <why>) <excerpt>`, the excerpt being the last complete sentences of the partial thought, up to about 500 characters,
  starting at a sentence boundary (`thoughtExcerpt`); under about 20 tokens of thought only `interrupted after N turns:
  <why>` is said; a reply that had already come back is applied (goal, remember, thought) and the line says `you thought
  for N turns, cut short: <why>`. The kind "think" record keeps the partial thought in full (outcome
  `interrupted-kept`). A dangerous animal within the radius alerts a thinker every time
  (no cooldown, no repeat rule: it can't have been there at the start). Death, a dropped connection or a new life drops it. The calls are `isolated` (`ChatOptions.isolated` in
  `agent/llm.ts`): they never claim the probe slot or report success or failure to `LlmHealth`, so they cannot start a
  backoff, the outage clock, a held turn or the outage pause, nor hide a failing pod; a caller abort
  (`ChatOptions.signal`) is never a failure for any call. Cooldown: `THINK_COOLDOWN_TURNS` rounds from the start, as
  game seconds / `TURN_GAME_S` (held turns move no game time), saved per agent under `LOG_DIR/research/think-cooldown/`
  (restored for the same life after a restart). The danger alert's cooldown counts act windows too. A turn where no agent
  was asked to decide (everyone thinking, walking or waiting) is never held, even while the model fails: the thinkers
  need act windows to come back, and a returning thinker's decision is the call that can show the model works again. `/api/state`
  `stats.thinkTurns` counts them; `positions.jsonl` `states` marks thinkers. Measure on a GPU with
  `tools/cut-replay.ts --thinkers k` (round time with k thinking calls running) and `tools/think-replay.ts` (how often
  think is chosen, thinking tokens, repetition).
- **The thinking nudge** (`THINK_NUDGE=1`, `agent/thinknudge.ts`). Agents may think when they want; in addition a
  nudged life is asked to now and then. On a nudge's decision the hint line (the line before "What do you do next?") is
  replaced by `THINK_NUDGE_TEXT`, by default exactly `It may be time to reflect on your goals and what you have learned.
  Call "think" this round.` Nothing is forced: the agent still chooses its action, and if it does something else
  nothing happens.
  - *Who.* Each life is put in a group once, at its first decision or birth record: `u` = the first 48 bits of
    sha256(`nudge-group|<runId>|<runId>:<playerId>`) as a fraction; `nudged` when `u < THINK_NUDGE_SHARE`, else
    `control`. Reproducible from the logs, and a smaller share's group is part of a larger share's. A player id the game
    server hands out again after its own restart gets the same group (rare; the life records tell the lives apart).
  - *When.* Each life's phase offset is sha256(`nudge-offset|<runId>:<playerId>`) mod `THINK_NUDGE_EVERY_TURNS`, so a
    world's nudges are spread evenly over the rounds. Rounds are counted as act windows, measured as the server's game
    time / `TURN_GAME_S` (continuous across restarts). A nudge is due at round r when (r + offset) mod EVERY = 0. It is
    shown on the first decision at or after r where thinking is available by every rule of the thinking turn (age 3 or
    more, food above a quarter, not wounded or sick, no unheld crying baby, nothing urgent, no dangerous animal near, not
    on cooldown). One that finds no such decision within EVERY / 2 rounds (inclusive) is skipped. A nudge that fell due
    before the life was 3 is not counted at all, nor are those that fell due before the life's first decision in this
    process (so a nudge pending across an agents-service restart is dropped, not repeated). A voluntary think changes
    nothing in the schedule; it only starts the ordinary cooldown, which a due nudge then waits out like any other
    reason.
  - *Records.* Every decision line in `llm.jsonl` has `nudge: true|false`; a kind `"think"` line has `trigger`
    (`"nudge"`: started on a decision that showed the nudge; `"voluntary"`) and `nudgeGroup`; a skipped nudge writes
    `{kind: "nudge", outcome: "skipped", dueRound, nudgeRound, nudgeGroup, ...}`; the birth event, `lives.jsonl` and the
    life record carry `thinkNudge: {group, offset, every, share}`. `/api/state` `stats.thinkTurns` adds
    `nudgesShown`, `nudgesFollowed`, `nudgesSkipped`. With `THINK_NUDGE=0` none of these fields exist and every prompt
    is byte-identical to a world without the setting (agents/src/agent/thinknudge.test.ts).
- **Local check without a server:** `npx tsx agents/src/tools/turnclock-sim.ts` (real
  agents on FakeGame worlds, fake LLM over HTTP, fake server clock).
- **Reconnects after a restart:** ages lag wall time under the turn clock, so `lives.ts`
  `sameBody` (with `LifeBookOptions.gameClockLags`, from `TURN_CLOCK`) accepts a resumed
  character's age anywhere from `ageAtBirth - 0.5` up to the wall-time expectation + 3.
  That age test alone would let a new body pass for an open life with the same start age when the game server, restarted
  without its `playerSaves.txt`, hands out the old player ids again. So a login is the same body only if it was also age 0
  at the same game time (within `SAME_BIRTH_SLACK_YEARS`, 1 game year, which covers a restore's rollback): the agent
  compares the server's game time minus its age with the body it had (`agent.ts` `sameBirthOf`; without the turn clock
  on its own clock, allowing for a downtime the restore paused), and the life records keep it as `bornGame` (`lives.ts`
  `sameBirth`; birth events carry it with the turn clock on). Another body under our old id is a new life, and the old one
  is `not-restored`. A life lost within a year of its start age can still be mistaken (its new body's birth instant is
  within the slack).
  `presumedEndAt` / `possiblyAlive` for lost lives still assume a wall-time lifespan (they
  err towards "maybe alive"). They are estimates for missing records. Confirmed live bodies
  age on the server's game clock. New admissions and respawns use saved game-time deadlines.
- **End-to-end check (2026-11-17, laptop):** patched server + 4 agents + fake LLM
  (`fake-llm.ts --mixed`, 1.5 s latency): ~15 turns/min, decide phase 1.5 s, act 2.43 s; game
  clock never moved inside a decide phase (1694 samples); heard speech showed up in the
  hearer's next decision (turn N+1); walks of 8-10 tiles spanned 2-3 windows; killing and
  restarting the agents service reconnected all 4 characters to their open lives; a server
  restart resumed at the same game time (the coordinator logged one act timeout meanwhile).

## Failures (2026-12-06)

The rule: the world advances only when every life in it can take its turn. A failure ends in the coordinator holding (no
act window, the clock paused), not in disconnecting agents, and on recovery every agent continues its own life. What a
missing decision does depends on its **cause**, never on how many agents are missing.

- **Held turns.** After a decide phase, anyone due without a decision holds the turn: a call that failed or returned
  nothing, a call still running at `TURN_DECIDE_TIMEOUT_S`, or an agent whose character is in the world but out of reach
  (`TurnStatus.away`: its connection is down, it is logging back in, or, after a restart, it is not yet back in its body).
  Decisions that did come in are kept for the next act window (nothing moved since they were made), a reply that comes
  back late is kept the same way, and the next decide phase (after `holdMs`, 5 s) asks only those still without one. A
  held turn tells nobody anything. A failed call puts the events it consumed back, so the next observation shows them
  again. The old `holdWhen` rule (the model failing and nobody got a reply) still holds too.

| cause | examples | hold | after that |
|---|---|---|---|
| transport (`failed`, `timeout`) | network error, connection refused, timeout or the call deadline, a broken stream, 5xx, 429, 408, 401-404, the shared backoff refusing the call | no bound, for any number of agents, one included | nobody is let go. The failures count on the shared provider health: backoff, outage clock, the provider's outage pause after `LLM_OUTAGE_PAUSE_S` as before. Held that long, the run also reports paused (`pauseKind` `held`, outages.jsonl `paused` kind `held`, an alert with how many agents are failing and how many are fine): a human should look. It resumes by itself when every agent has a decision |
| the life's own (`refused`, `adapter`) | a 4xx refusal of that life's request (an over-long prompt, a 413, a 422 for invalid weights, a 404 for an agent model the mixer doesn't know); mixed arm: its adapter failed for good, its genome resolved to nothing, or its adapter still not ready after its own wait | the life's first such hold up to `TURN_STUCK_HOLD_S` (120 s); every later one in the same life `TURN_STUCK_REHOLD_S` (10 s). A decision in between does not give the long hold back | the world goes on without that life, however many lives this is and whatever the world's size (a lone survivor too): an alert naming life and error, a missed turn per act window, asked again every `TURN_STUCK_RETRY_S` (30 s). Never on the shared health |
| one life always timing out while the server answers the others (`slow`) | it is the only agent failing in transport, its calls timed out `TURN_SLOW_AFTER` (3) times in one held stretch, and the provider answered a call since the first of them (another agent's, or the outage pause's probe) | from then on in that life, as the life's own cause above (its first hold `TURN_STUCK_HOLD_S`, later ones `TURN_STUCK_REHOLD_S`); its calls stay off the shared health | as above; the alert says its calls time out while the model server answers the others. A decision ends it. Timeouts shared by two or more agents stay an outage |
| away while the game server answers (`away`) | a slot whose login the server turns away, a slot not back in its body after a restart | `TURN_AWAY_HOLD_S` (300 s) per absence | as above |
| away while the game server does not answer | every login attempt refused at the TCP level or timed out: the server is down | no bound | as transport (with nobody in the world ready there are no turns at all) |

- **Counting hold time.** Held time counts toward a life's bound only on turns held for bounded causes alone: a turn an
  outage holds anyway costs no life its allowance, and nobody is let go while an outage holds. Each life's own held
  time is recorded: `heldWorldMs` in its `interruptions`, and `lifeHeldMs` in the `without` record. The allowances (the
  long hold spent, the held time, a life whose timeouts are its own) are kept in `research/turn-state.json` and continue
  across an agents-service restart.
- **The held-share alert.** A slow agent that does get its replies holds turns too, which no other alert names. When the
  world has been held (no act window) for more than `TURN_HELD_ALERT_SHARE` (50 %) of the wall time over the last
  `TURN_HELD_ALERT_WINDOW_S` (10 min), an alert names the agents that held it most, with the cause and their last error
  (outages.jsonl `held-share`), at most once per window, and not while a pause already says the world is frozen.
- **Keeping a held world frozen.** A held world resumes by itself as soon as every agent has a decision. To keep it frozen
  while you investigate, set the owner pause (`POST /api/pause` or `research/pause.flag`); it holds until removed.
- **The safety net.** When two or more lives are failing for their own causes and nobody else in the world is playing
  (no decision in hand, no action list running), nobody is let go: the world holds rather than run with nobody playing
  (a bad deploy, a template every request trips on). After `LLM_OUTAGE_PAUSE_S` this is a recorded pause (`pauseKind`
  `held`, outages.jsonl `paused` kind `held` cause `systemic`, an alert), and it resumes by itself once any of them
  decides. A single life failing alone is not this case: it is let go after its bound like any other.
- **Gone on without.** An act window that runs while such a life is in the world without a decision is a missed turn for
  it (`missed-turn`, counted toward the validity flag), and it is told at its next decision how many turns it could not
  act. It is asked again only every `TURN_STUCK_RETRY_S`, and its call never holds a decide phase (a reply that comes in
  time acts; a late one is dropped). A decision, or for one away being back in its body, ends this (`back` record,
  alert). If its call then fails in transport, it is held again like everyone else: an outage lets nobody go. A life
  gone on without no longer freezes an open act window by being away.
- **The shared provider health.** A request the provider refuses for what it is (4xx other than 401-404, 408, 429:
  `requestOnlyError`; and the mixer's route errors, `lifeOnlyError`; together `lifeCauseError` in agent/llm.ts) never
  starts a backoff or the outage clock. Every other failure does, whoever made the call: nothing is forgiven.
- **The context guard.** A decision whose prompt the provider refuses as longer than the model's context (vLLM's 400
  "maximum context length") is sent once more, at once and within the same deadline, on a shorter observation (the last
  8 history lines, 5 memories, the last thought; no past-life notes or search), and recorded (`contextTrimmed` in
  llm.jsonl). Only if that is refused too does the life hold the world, as its own cause.
- **Births and joins.** On a confirmed game boundary the scheduler checks the maternal
  eligibility sample in `mtsBirthReady.txt` and waits for each permitted birth to settle.
  A held decision never authorizes a fresh birth. Reconnecting an existing body or
  reconciling a restored one can proceed while the world waits. The server reports the
  sample's game time and the highest player ID issued so the scheduler can recognize a
  sample taken before the preceding mother gave birth. A report that cannot be written (a full or read-only
  disk) is owed for its game time and retried on every loop pass until it is written, so the
  boundary still admits once the disk recovers; each such boundary counts once with the failed
  player saves in `mtsClockNow.txt`. A save of a new body that fails is retried after 1 s,
  doubling up to 30 s, never on every loop pass.
- **Freeze mid-window.** An agent going away while a window runs (also in the moment before its agent notices the closed
  socket), and a stop, set the target to the current game time.
- **Stalled server clock.** A clock that doesn't reach the target within the act timeout (4x the window + 5 s), or keeps
  reporting running, holds the turns until it reports paused; a restarted server (it boots paused below the old target)
  counts as paused after the timeout.
- **Pauses** (provider outage, cut, replies, serving, owner): with the turn clock the coordinator just stops; connections
  stay open (the server has no idle timeout; the client sends `KA` every 15 s anyway) and logins are held. A decide phase
  that ends after a pause began opens no window; its decisions are kept.
- **Lost connection.** The study client asks to reconnect to its existing body.
  A patched server explicitly answers `NO_RECONNECT_BODY` when an authenticated
  reconnect cannot find it. A temporary login refusal keeps the agent waiting for its
  existing body under the usual away limit. The agent logs back in at once (250 ms, doubling to 5 s while the server refuses; measured: back
  in its body about 750 ms after the drop at the soonest), keeps its memory, and the world holds meanwhile. The action
  list running at the drop ends there: one history line says which step was cut short and which steps did not run, and
  the list never continues on the new connection (every step, wait, walk and craft step checks the connection it started
  on: `Agent.sameConn`, `Body.interruptReason`).
- **Agents-service restart.** Each agent saves its short-term state (`research/agent-state/<run>-<agent>.json`: history,
  goal, thoughts, pending events, the steps left) after each act phase, before each action list and at a graceful stop;
  a resumed life restores it and is told about steps that were cut. History, goal and reminder dates,
  thoughts and kept notes retain their ages in game seconds across a change of `TIME_SCALE`. New saves
  record the scale. Older files use their session's archived `settings.json` when available and otherwise
  assume the current scale. A graceful stop saves only once the server reports the clock paused (and 150 ms more for its last messages), so a
  food tick between the freeze and the save is no longer read as a rollback. A body saved mid-walk is compared along that
  walk: anywhere on its saved path (its start, then each tile the server gave for it; one tile of slack) is the same
  walk, not a change; a point elsewhere in the walk's bounding box is a change.
  `research/turn-state.json` holds the coordinator's phase, the run's held-time counters and each life's hold allowance
  (`counters.lifeHolds`, by `<agent id>|<character>`), so a restart knows whether
  the old process died with a window open and continues the counters.
- **Restored slots.** After a restart of either process (a resumed run), each slot with an open life counts as away until
  it logs in to that body, or the server gives it another (then the life is `not-restored`); bounded by
  `TURN_AWAY_HOLD_S` as above while the server answers.
- **Rolled-back deaths.** A life our records saw die is never resumed (`LifeBook.reconnectOf`). If the game server came
  back from a save taken before that death (kill -9 in the round of the death, or within the periodic save interval
  without the turn clock), the slot ends the body at once with DIE
  (player-saves.patch accepts DIE from a restored player at any age), outages.jsonl records `rollback-body`, the dead
  record stays as it was, and the slot's next login waits as after that death. Bodies in the server's `playerSaves.txt`
  for our slots' emails that are no open life make their slot log in once to do this (`restored-orphan`), so such a body
  never stands in the world unplayed and can't become a mother who never acts. The file is read only at the start of a
  resumed run and after a game-server restart (our characters come back after a login attempt found nothing listening),
  never after a connection lost while the server ran: its periodic save can still list a life that died in the last
  save interval. That login is reconnect-only (`RLOGIN`): the server hands back a body it holds for the email, which is
  then ended, or answers `REJECTED` and creates nothing. It interrupts the slot's respawn wait but changes none of its
  login rules: its next ordinary login still waits out the respawn delay, founders' grace, family room and a held world.
  `mtsPlayerSavesMaxWaitSeconds` is 24 h, a backstop for a body nobody logs in to.
- **Records and validity**: docs/data-format.md "outages.jsonl" and "Validity".

**Held time per arm.** The mixed arm holds its world while a newborn's adapter registers (`TRAIT_MOTHER_WAIT_S` up to
30 s plus the mixer's registration) and while a lost registration is redone; the control arm never does. Both are
bounded as above (an adapter not ready is the life's own cause, `adapter`, with that life's hold budget), and the wall
time each world spends held is counted: `/api/state` `run.turn.heldMs` and `heldMsBy` (per cause: `adapter`, `refused`,
`failed`, `timeout`, `away`, `model`; a held turn with several causes counts for each), `missedTurns`, and `heldMs` in every positions.jsonl line (cumulative for the
run, continued across restarts). Holding moves no game time, so lives are unaffected, but wall time per game year differs
between the arms: **compare the arms at equal game time** (ages, game years, turns), never at equal wall time.

Game seconds that can pass after each failure before the world stands still (k = TIME_SCALE), measured with the fault
tool below (`gameSAfterFault`, 10 runs per case at 24 game s per wall s, and once at real speed):

| failure | before (pilot code) | now |
|---|---|---|
| model unreachable or erroring, all agents | the window in progress, plus each turn whose decide phase ended while the shared provider health read ok (pilot: 1-2 windows of 2.4 s per failing stretch with every decision failed); then the outage pause, which disconnected every agent | the window in progress and at most one more whose decisions were all in before the failure: <= 4.8 s, no missed turn; the outage pause after `LLM_OUTAGE_PAUSE_S` freezes without disconnecting |
| model failing in transport for some agents (timeouts, 5xx, an overloaded pod), the others fine | unbounded: the others' replies opened every window, the failing ones lost every turn | <= 4.8 s, then held with no bound, nobody let go, no missed turn; a recorded pause after `LLM_OUTAGE_PAUSE_S` (the provider's outage pause too once its health says so) |
| the provider refusing some lives' requests (a 400 for an over-long prompt, a 422), the others fine | as above | <= 4.8 s (after the context guard's one shorter retry), then held at most `TURN_STUCK_HOLD_S` (120 s) the first time in each life and `TURN_STUCK_REHOLD_S` (10 s) later; then the world goes on without each (a missed turn per window, alerted) until it decides again, however many they are, a lone survivor too |
| every life left refusing (a bad deploy) | as above | <= 4.8 s, then held with no bound (nobody is let go while nobody else plays); a recorded pause after `LLM_OUTAGE_PAUSE_S` |
| model slower than the timeout | unbounded: late replies dropped, the agent told it was too slow; agents still thinking were not waited for, so windows ran without them | none without turns: turns go on at the model's pace, each with every decision (a call still running at the timeout holds as transport) |
| agents-service graceful stop / restart | the rest of the window in progress (<= 2.4 s) with nobody acting; resumed lives lost their short-term memory | ~0.02 s / k (the target is set to the current game time); memory restored; the world holds until every restored life is back in its body (bounded: `TURN_AWAY_HOLD_S`) |
| agents-service crash (SIGKILL, OOM) | <= 2.4 s; memory lost | <= 2.4 s (the window in progress; one missed turn per life only if a window was open); memory restored from the last save |
| game-server crash or restart | the clock stops with the process | same; the world holds until every agent is back; players come back from player-saves; a rolled-back dead life's body is ended |
| game-server `kill -9`: what the restore loses | players back to the last periodic save (every 30 wall s: about 12 rounds at k = 1, 37 at k = 0.33) | killed between rounds: the last saved boundary and any subsequently checkpointed birth; killed in an act window: that round only (measured on the real server: at most 1 round, <= 2.4 game s, at k = 1 and 0.33; see below) |
| host suspend / network loss | <= the window in progress | <= 4.8 s (the window in progress, which the server's clock catches up to on waking, and one more whose decisions were in), then held |
| backup or monitor dying | nothing (no dependency) | nothing: the world runs on (tested) |
| one agent's connection dropping | the others played on: windows ran without it for the ~8 s of its reconnect | ~0.02 s / k (frozen at once), held until it is back (about 750 ms at the soonest; bounded: `TURN_AWAY_HOLD_S`) |

Checked by `npx tsx agents/src/tools/fault-inject.ts [--repeat N] [--speed S] [case ...]` (real agents on the fake TCP
server `game/fakeServer.ts` with a local fake model; each case on a fresh world of 3 agents unless it says otherwise; it
exits 1 when a case breaks its guarantee, including a case that never got to run act windows; the cases other than the
provider outage run in npm test, `src/faultinject.test.ts`). The hold rule's cases: `model-errors-some` (two of three
failing in transport: held past every per-life bound, a recorded pause), `partial-503-few-due` (one of eight getting
503s: the same), `single-agent-permanent`, `refused-three-of-many` (three of eight refused: each let go after its bound),
`refused-lone-agent` (a world of one), `adapter-failed-for-good`, `same-life-twice` (the second hold of a life is the short
one), `all-life-failing` (the safety net: held, a recorded pause), `death-then-reconnect` (Rolled-back deaths), `server-restart-no-save` (a new
body under a recycled player id is a new life).

What a game-server crash loses (player-saves.patch, `mtsPlayerSaves=1`): with SIGTSTP (deploy/start.sh's stop) the save
is exact. With the turn clock the server also saves its players each time the clock pauses at its target, the end of a
round (`mtsPlayerSavesAtRoundEnd`, default 1; it does nothing without the turn clock or without player saves): at the top
of the main-loop pass after the one that reached the target, so everything due up to the target has been handled, and
the clock reports that pause in `mtsClockNow.txt` only after the save is written, so the agents never start a decide
phase (or save their own state, which they do at the same pause) before the server's save of it exists. The periodic
save (`mtsPlayerSavesIntervalSeconds`, 30 wall s) stays as the fallback, and the only save without the turn clock. After
`kill -9`, players roll back to the last save while the map does not: an item picked up since is lost, one dropped since
exists twice, a baby born since is gone, and a character that died since is back (ended at once, above). Killed between
rounds, the settled round is already on disk. With the study's admission settings, the
server also saves a newly issued body at the frozen boundary before publishing its updated
eligibility report. A crash before that save completes can lose the latest birth. Previously
the exposure could last through an entire model decision. Killed during an act window,
the round in progress can be lost. A restored body that moved, ate or lost a food pip in
that window is flagged `restored-changed`. Each save writes every living player to a temp file, fsyncs
and renames it: about 1 ms at 3-11 players in the main loop (the server logs the 1st and 50th save's time and every
500th), about 3 ms for a 60-player file on the laptop's disk; it runs while the clock is paused, so it moves no game
time and can delay the next window by at most that long.

Measured with `npx tsx agents/src/tools/fault-inject.ts --real-server .ohol-build` (the real server built from these
patches, 3 agents on the fake model, `kill -9` alternately between rounds and in an act window, then a restart;
`--full` restarts the agents service too, as deploy/start.sh does):

| run | kills | between rounds: lost | in a window: lost | bodies changed / lives flagged |
| --- | --- | --- | --- | --- |
| k = 1, agents service up | 6 | 4 kills: 0 | 2 kills: 0.47, 1.16 game s (1 round) | none |
| k = 1, `--full` | 4 | 2 kills: 0 | 2 kills: 0.92, 1.49 game s (1 round) | 2 lives (one walked, one lost a food pip in the lost round) |
| k = 0.33, agents service up | 12 | 7 kills: 0 | 5 kills: 0 to 2.09 game s (at most 1 round) | 3 lives, all in one window kill (each had walked a tile) |
| k = 0.33, `--full` | 4 | 3 kills: 0 | 1 kill: 0.74 game s (1 round) | none |
| k = 1, `--round-end-save 0` (before) | 2 | 26.95 and 0.19 game s (12 rounds and 1: where the 30 s save happened to fall) | | 2 lives |
| k = 0.33, `--round-end-save 0` (before) | 2 | 58.16 and 53.84 game s (25 and 23 rounds) | | 2 lives each |

Every restored life was the same character (same player id, memory kept, no new lives). The two runs at k = 0.33 with
the round-end save off also had one agent not back in its body within 120 s of the restart (not looked into further; it
is the old behaviour, and the round-end save never showed it).

The study's settings (deploy/study/shared.env) restore a save however old it is (`mtsPlayerSavesMaxDowntimeSeconds`
10^9: the game clock does not run while the server is down, so a long stop ages and starves nobody), and a restored
player nobody logs in to dies after `mtsPlayerSavesMaxWaitSeconds` = 24 h of wall time, counted from the server's start
(stock: 30 min and 15 min). The agents record each reconnect (`reconnected` in outages.jsonl) and flag a life whose body
came back changed.
