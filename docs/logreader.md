# Turn log reader

A page for reading what one agent was sent and what it answered, turn by turn, and the read-only endpoints behind it.
Code: `agents/src/turnlog.ts` (index and endpoints), `viewer/public/logs.html` (the page, one static file with plain
JS), `agents/src/tools/logreader.ts` and `logreader-remote.cjs` (the laptop tool).

Nothing is rebuilt. A turn's page is the recorded user message and the recorded system prompt (`prompts/<sha>.txt`),
word for word, whatever layout the run used (the old page, `OBS_COMPACT=1`, a later one).

## On the laptop

From `agents/`:

    npx tsx src/tools/logreader.ts                                  # the live pilot world
    npx tsx src/tools/logreader.ts --dir ~/ohol-pilot-data/pilot/logs   # a folder of logs

Then open http://localhost:8790/ . Options: `--app <fly app>` (default `artificial-selection-pilot`), `--run <folder
under /data>` (default: the one whose run is newest), `--port`, `--every <seconds>` (default 20), `--mirror <folder>`
(where the copy is kept, default `~/ohol-pilot-data/mirror`).

For a live world the tool keeps a copy of the run's `llm*.jsonl`, `events*.jsonl`, `prompts/` and the life records
under the mirror folder, and reads that. Every 20 s it asks the machine for the bytes it does not have yet (by byte
offset; a rotated file is recognised and renamed in the copy, not fetched again). The first copy of a long run takes a
minute or two. It runs two commands and no others: `fly status --json` and `fly ssh console -C "node -e ..."` with a
script that opens files for reading. It never starts, stops or changes a machine and never writes to the volume. While
the machine is not running, or has no logs yet, the page says so and the tool keeps trying. The server listens on
localhost only.

## Served by the world

The agents service serves the same page at `/logs` and the same endpoints, from its own log folder and life records.
The index is built the first time someone asks (read in 2 MB pieces between which the world runs) and then follows the
files.

## Endpoints

All `GET`, no token, like the viewer's other read endpoints. `run=<runId>` on any of them picks a run in the log
folder (default: the newest).

- `/api/turns/agents`: `{run, runs, now, lastT, lastSeq, agents: [...]}`. One entry per life: `agent` (the key,
  `<agentId>.<lifeIndex>`, e.g. `a03.1`), `name`, `flower`, `flowerHex`, `female`, `generation`, `family`,
  `motherName`, `alive`, `age`, `ageAtDeath`, `deathReason`, `bornAt`, `diedAt`, `turns`, `firstT`, `lastT`, `lastSeq`.
- `/api/turns?agent=<key>&after=<seq>&since=<ms>&limit=<n>&recent=1&background=1&full=1`: turns in log order.
  Without `agent`, everyone's. `after` is a cursor (the last `seq` you have); `since` a wall time. `recent=1` gives the
  last `limit` instead of the first. Default limit 200, at most 2000. `full=1` gives each turn in full (default 20, at
  most 50). `more: true` means ask again with `after` = the last seq returned. `background=1` adds the lines that are
  not a turn of the character (year notes, a nudge given up on).
- `/api/turns/<seq>`: one turn in full.

A turn summary: `seq`, `t` (wall ms), `agent`, `agentId`, `playerId`, `kind` (`decision`, `think` = the thinking
turn's own call, `error` = the call failed, `held` = no call was made, `note`, `nudge-skipped`), `round`, `n` (the
life's turn number in the log), `age` (as the page states it), `action`, `thought`, `say`, `result` (from the events
that followed), `marks`, token counts, `latencyMs`.

Marks: `invalid` (the reply could not be read, or named no valid action), `failed` (an action did not do what it was
meant to: `stepFailed` in `agent/steps.ts`, the harness's own test), `refused` (a think was not allowed), `think`,
`nudge`, `repeat-nudge` (the page ended with that line), `repeat` (the same action as the turn before), `cut` (the
reply ran out of tokens), `trimmed` (the page was shortened to fit the model), `error`, `held`, `said`, `died`.

A turn in full adds: `system` `{sha, text}`, `messages` (the other messages as sent), `reply` (raw), `reasoning`,
`error`, `events` (this life's events up to its next line, thoughts left out), `meta` (the rest of the record: model,
request parameters, the thinking turn's outcome, ...).

For a watchdog: `/api/turns?recent=1&limit=200` is the latest 200 turns of everyone with their results and marks;
`&since=<ms>` limits it to a window; `&full=1` adds the pages and raw replies.

`seq` is the line's position in the run's log, so it is the same for every reader of the same files; if the oldest
files are ever pruned it shifts, which is why the page's links use the agent key and the wall time
(`/logs#a03.1/1796877375938`: that agent's turn at or just before that time).

## The page

A list of people on the left (name, flower, age, generation, family, alive or dead). One person's turns in the middle,
oldest first, one line each: turn number, age, wall time, action and result, marks. Click a line, or use the left and
right arrow keys (or `k` / `j`), to open a turn: the thinking if any, the raw reply, the result, the lines of the page
that are new since the turn before, and, one click away, the whole page section by section, the system prompt and the
call's details. Names, flowers and `#N` numbers in the text are links to that person's log at the same moment. New
turns never move the page: they wait behind a "N new turns: show" button. "Copy link" gives a link to one agent and
turn.
