# Replay experiment: round time, behaviour, recency

Measures the switches in deploy/study/shared.env (all off by default) on the pilot's own turns, on a pod, with no
laptop in the loop. Code: agents/src/tools/replay/ (prep.ts and variants.ts on the laptop; pod/run_replay.py,
pod/run_all.sh, pod/report.py on the pod, Python standard library only).

## What can and can't be rebuilt

The pilot's call log records each request exactly (system prompt by hash in prompts/, the user message, the request
parameters) but not the world state behind a view, so observe.ts can't rebuild a view under another setting. Each
variant is therefore a transformation of the recorded text: OBS_TRIMS with trims.ts itself, OBS_LAYOUT=v2 with
layout.ts after re-stamping (variants.ts recordedToV2, which gives exactly observe.ts's v2 view on synthetic states:
variants.test.ts), the wordings by replacing the recorded system prompt's sentence with prompt.ts's, the result lines
and the quiet cries by replacing the recorded texts with the new ones. Not faithful:
- v2's action window trimmed in tens can only be emulated from below (21-30 actions instead of 30-39: older lines are
  not in the log); the prefix behaviour is the same.
- Stamps: the log's "N turns ago" is game time rounded, so the same event can come out a turn apart on consecutive
  views; a stamp is written once per stream (StampMemory), as the live harness writes it.
- WAIT_WAKE=urgent changes when turns happen, so it can't be replayed turn by turn; docs/loop-survival.txt counts the
  waits that would not have ended: 962 of 3,325 waits in repeated-wait runs (28.9%) were woken only by speech not meant
  for the agent.
- RESULT_HINTS' PEOPLE note (a holder who can't nurse) needs the holder's age, which the replay reads from PEOPLE when
  present.
- Behaviour replay is one turn at a time: what a variant does to later turns, to other agents and to the world is not
  replayed.

## Commands

On the laptop, once (about 15 s; reads the pilot log read-only):

    cd agents
    NODE_OPTIONS=--max-old-space-size=6144 npx tsx src/tools/replay/prep.ts \
      --log-dir ~/ohol-pilot/data/logs/<pilot run dir> --out ~/ohol-replay/pack

Pack: 36 streams over the pilot's busiest 60 rounds (36 agents deciding, 1,688 decisions, 89 background calls), 10
round-time variants; 4,999 sampled turns (500 adult, 300 child, all 3,185 loop-middle turns: 2,087 children, 1,098
adults; the 114 turns of the carried-baby scene at rounds 667-724; 200 held babies and 200 people near them; 300 note
turns; 200 for thinking on), 66,510 requests, 71,509 samples; 1,000 recency items. About 45 MB.

Copy the pack and agents/src/tools/replay/pod/ to the pod's volume (scripts/pod.py put, or scp), with the serving
checkout at /workspace/serving, then on the pod:

    cd /workspace/replay
    PACK=/workspace/replay/pack OUT=/workspace/replay/out nohup bash pod/run_all.sh > run_all.log 2>&1 &

It resumes after a stop (steps with a DONE marker are skipped; a cut step continues), writes $OUT/DONE at the end.
`SKIP_SWEEP=1` leaves out the vLLM settings sweep; `--loop-cap N` at prep time samples N loop turns instead of all.
Pull $OUT back and:

    python3 agents/src/tools/replay/pod/report.py --pack ~/ohol-replay/pack --out ~/ohol-replay/out --md report.md

A smoke test against a fake server (no GPU) is how the tools were checked; nothing has run on a real pod yet.

## Time and GPU-hours (estimates, one H200, plain Qwen3-32B as in the pilot)

- a1 (14 runs of 60 rounds at ~9.5 s): ~2.2 h. a2 (5 vLLM settings x 2 variants + 6 restarts of ~6 min): ~2.2 h.
- b (71,509 samples, ~6 req/s at 36 concurrent; thinking-on and the nudge chains add ~1 h): ~4-4.5 h.
- c: ~5 min.
- Total ~8.5-9 GPU-hours (~$30 at $3.5/h). With --loop-cap 1000 and SKIP_SWEEP=1: ~4 h.

EAGLE: serve.sh runs EAGLE-3 (RedHatAI/Qwen3-32B-Thinking-speculator.eagle3) by default; the sweep's no_eagle run uses
NO_SPEC=1. The long-prefill flags (--long-prefill-token-threshold, --max-num-partial-prefills,
--max-long-partial-prefills) exist in recent vLLM; if the pod's version refuses them the run logs it and goes on.

## Retrofit of recorded turns (fine-tune data)

`agents/src/tools/retrofit-turn.ts` converts turns recorded under the 9 Dec pilot format ("#N" numbers, the long page)
to what the next pilot shows: PERSON_NAMES=1, OBS_COMPACT=1 and today's pilot system prompt (deploy/study/shared.env +
pilot.env; adult, child or thinking-turn variant from the recorded prompt). A page recorded with PERSON_NAMES and
OBS_COMPACT already (the pilot-comfort-p100-r1 run) is accepted too: its persons stay as they are and it gets the rest.
The rest follows the pilot's settings: YOUR LAST ACTIONS is cut to OBS_THOUGHTS different thoughts (0, the pilot's value: the thoughts block and a "Your
previous thought" line are left out) and the newest
OBS_ACTIONS actions (a run of repeats cut short keeps a time range only when the single times are known, else its
latest time and count); a nursing mother's "Your babies" line gets the RESULT_HINTS words the page can support (in her
arms: the food doesn't drain; on the ground: it cries "F" when hungry; not the "full for about N turns" estimate); a
fed baby on the ground gets "On the ground you are fine for about N turns." from the food line's drain rate (a page
recorded with OBS_COMPACT has no rate: nothing is added, and a note says so); YOUR PAST YEARS keeps at most the last
MEMORY_YEAR_LINES lines as recorded (single years; they are never written again as blocks, though the system prompt's
sentence is today's). From agents/:

    npx tsx src/tools/retrofit-turn.ts [--founder-languages off] < turns.jsonl > retrofitted.jsonl

Input lines `{id, system, observation, reply, replies?}`; output lines the same with the new `system`, `observation`
(the closing paragraphs converted too), `reply` and `replies`, plus `problems` ("<category>: what"; empty when the
conversion is exact, and then no "#N" is left anywhere), `problemCategories` and `notes` (choices made without a
problem, e.g. a history target named as it was at the time). Categories: person, wording (an old message the next
prompt contradicts with no exact equivalent today: the old invalid-action, /ORDER and no-food messages; the old
person-number errors are mapped to today's), language (speech not understood between founding families, which the next
prompt says understand each other; `--founder-languages off` words the prompt for a world without that and reports
none), join, system, input. People are
renamed with people.ts on a world rebuilt from the page, the page compacted with compact.ts; what the page doesn't say
(an unnamed person's flower out of view, a number shown nowhere with a name) is reported, not guessed.
`retrofit-turn.test.ts` renders 100 varied states both ways through the harness and checks the retrofit of the old page
equals the new one; `src/tools/retrofit-sample.ts <run dir> [n]` runs it over recorded pilot turns and counts the problems.
Not covered: wording changed by commits after the 9 Dec pilot (kept as recorded); "N people spoke nearby" counts in
JUST HAPPENED when two speakers' names now read alike; a pointer notice whose person changed age band since it arrived.
