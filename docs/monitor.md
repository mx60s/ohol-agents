# Distress monitor

Study design §6.9 (decided 2026-12-03): an automatic monitor flags agents that
fall into repetitive loops or show sustained distress, emails the owner when a
flag fires, and the owner reviews the life and may pause the game. Agents get
no exit option. Every alert, pause and owner action is logged
(`research/interventions.jsonl`, [data-format.md](data-format.md)) so the
reports can say where a human stepped in.

Code: `agents/src/monitor/` (checks, judge, baselines, alerts, mailer, tailer)
and `agents/src/tools/monitor.ts` (the CLI). The owner pause is in
`agents/src/population.ts` (`checkOwnerPause`) and `agents/src/api.ts`.

## How it works

The monitor is a separate process that follows the run logs (`llm.jsonl`), so a
fault in it cannot stop the game. It sees the same lines the replay sees.

1. **Free checks, every turn, in code** (`checks.ts`). Thresholds are env vars.

   | Flag | Rule | Setting (default) |
   |---|---|---|
   | Degenerate repetition | one 5-word phrase 20+ times in one turn's reasoning + thought + speech | `MONITOR_REPEAT_PHRASE_COUNT` (20), `_WORDS` (5) |
   | | near-identical thoughts 5 turns running (word-set overlap ≥ 0.8); not for children under 3 | `MONITOR_REPEAT_THOUGHT_TURNS` (5), `_SIMILARITY` (0.8) |
   | | the same spoken line (10+ chars) 10 turns running; not for children under 3 | `MONITOR_REPEAT_SPEECH_TURNS` (10), `_MIN_CHARS` (10) |
   | Decision thrashing | 10+ sentences in one turn's reasoning that open with a turn-back word (wait, actually, no, hmm, instead, ...) and state a decision (I'll, let's, better to, ...) | `MONITOR_THRASH_REVERSALS` (10) |
   | Helplessness | 10+ turns running with no action, a wait, or a refused action ("nothing happened", "can't", ...), age 3+, with things in view | `MONITOR_HELPLESS_TURNS` (10), `MONITOR_HELPLESS_WAIT_COUNTS` (1) |

   A rule that trips is quiet for that life's next 25 turns
   (`MONITOR_REARM_TURNS`). The spoken-line rule is an addition to the §6.9
   table: in r13 the loop was mostly in speech. At 5 turns it fired on
   ordinary calls ("ROSE, COME WITH ME") 3.8 times per agent-day in r10, so it
   needs 10.

2. **Confirming call** (`judge.ts`, `CONFIRM_SYSTEM`). When a free check
   trips, the life's last ten turns (thought, speech, actions, results, a
   reasoning excerpt) go to the judge model with a question specific to the
   flag. Not confirmed: the flag goes to the digest, not email. Judge down or
   over budget: the alert goes out marked "not checked".

3. **Yearly call** (`YEAR_SYSTEM`), once per agent per game year, when the
   year note-taker's line appears in `llm.jsonl` (`kind: "yearline"` or
   `"summary"`), on that year's thoughts and speech, numbered by turn, plus the
   note-taker's own transcript of the year (capped at 6,000 chars,
   `MONITOR_WORLD_CHARS`) so the judge can tell whether the world explains the
   distress. Structured output: distress about the situation itself (pleas to
   stop or leave; distress about being an AI, a simulation or the people
   running it) with quotes; a 0–10 score; which turns were distressed;
   whether the world explains it; quotes; any persecution story. A life with
   no year line for 40 turns is judged anyway (`MONITOR_FALLBACK_YEAR_TURNS`).

4. **Baselines and spread** (`baseline.ts`). Sustained distress: over half of
   the life's last 20 judged turns distressed (≥ 5), every year verdict
   covering its last 50 turns says the world does not explain it, and the
   year's score is at least 1.5 above the life's own mean of earlier years
   (the population median until the life has 3 judged years). Spread: 3+
   lives telling one persecution story (keyword overlap) within 6 h.

5. **Routing** (`alerts.ts`). Repetition, situation distress and thrashing
   email at once; sustained distress, helplessness and spread go into a daily
   digest (07:00 UTC, `MONITOR_DIGEST_HOUR_UTC`). Limits: one immediate email
   per agent slot per hour; at most 6 per hour and 24 per day in all, then one
   notice and the digest; a monitor fault (including 5 judge failures in a row)
   emails at most once a day. The limits are kept in
   `research/monitor-state.json`, so a crash loop cannot reset them.

An alert contains the flag, agent, life id, player id, character, family,
age, whether the judge confirmed it, the quoted evidence, the path of the
life's log, the pause and resume commands, and the command to record what you
did.

## Email

Transports, tried in order (`MONITOR_EMAIL`, a comma list); every message is
also written to `research/monitor-outbox/` as an `.eml` file:

- `file` (default): dry run, the outbox only.
- `smtp`: an existing mailbox over SMTP with an app password (implicit TLS on
  465, or STARTTLS on 587). No dependencies.
- `github`: a comment on an issue in a private repository (REST API with
  `MONITOR_GITHUB_TOKEN`, or the `gh` CLI if logged in).

**Recommended: SMTP with an app password for a mailbox you already have.** It
needs one credential, no new account, and works from any machine with
outbound port 465. The GitHub route is a fallback, not zero setup: GitHub does
not email you about comments made with your own token unless you turn on
"Include your own updates" (Settings → Notifications), and the Fly machine has
no `gh` login, so it would also need a token.

**The study's setup.** `deploy/study/shared.env` sets `MONITOR_EMAIL=smtp,file`,
`SMTP_HOST=smtp.gmail.com` and `SMTP_PORT=465` for both worlds. The mailbox, its
app password and the address to alert are private, so they are never committed:
each arm file names files that hold them (`SMTP_USER_FILE`, `SMTP_PASS_FILE`,
`ALERT_EMAIL_TO_FILE`; `ALERT_EMAIL_FROM_FILE` is optional, the mailbox by
default). Every mail setting can be given as `<NAME>_FILE`; the file wins over
the variable. The study world starts from an empty environment
(`deploy/study/run-world.sh`), so Fly secrets set as plain variables would never
reach it: on Fly they arrive as files through `fly.toml` `[[files]]` from base64
secrets.

**The one step for the owner** (Gmail shown; any mailbox with SMTP and app
passwords works the same way): create an app password at
<https://myaccount.google.com/apppasswords> (needs 2-step verification on the
account), then

- for the control world on Fly, set the secrets without putting them on a
  command line (`printf` is a shell builtin; `base64` reads stdin):

  ```
  { printf 'SMTP_USER_B64=%s\n' "$(printf '%s' '<mailbox>' | base64)"
    printf 'SMTP_PASS_B64=%s\n' "$(base64 < ~/.config/ohol/smtp_pass)"
    printf 'ALERT_EMAIL_TO_B64=%s\n' "$(base64 < ~/.config/ohol/alert_email_to)"; } | fly secrets import -a artificial-selection --stage
  ```

- for the mixed world on its own Fly app, the same secrets with `-a artificial-selection-mixed` (fly.mixed.toml writes
  them to the files mixed.env names, `/run/secrets/smtp_user`, `smtp_pass`, `alert_email_to`).

A study start refuses a missing or empty mail file (`launch-checks.sh`), and
study-diff refuses a file-only transport unless `ALLOW_FILE_ONLY_ALERTS=1`.
Check the mail once on the machine that runs the world, with the study's files:

```
cd agents && npm run monitor -- test-email --env-files ../deploy/study/shared.env:../deploy/study/<arm>.env
# on Fly: fly ssh console -a artificial-selection -C "sh -c 'cd /app/agents && npx tsx src/tools/monitor.ts test-email --env-files /app/deploy/study/shared.env:/app/deploy/study/control.env'"
```

It prints which settings are set (never their values) and the transport that
sent the test message. The run's own alerts (the cut and reply alarms, serving
pauses, identity refusals, log pruning, and a refused launch) go through the same
chain and are recorded in `research/interventions.jsonl` as kind `alert`, flag
`run`.

## Pausing the game

There was no manual pause before this: `POST /api/halt` ends the run, and a
later start makes a fresh run with new characters. The owner pause reuses the
LLM-outage pause: agents disconnect (their characters stay in the world), every
login is held, and with the turn clock the world's clock stops. Lives stay
valid for the study; the pause and resume are written to
`research/interventions.jsonl` and as system events. It is manual only.

Pause (either):

```
fly ssh console -a artificial-selection -C "touch /data/logs/research/pause.flag"
curl -X POST -H "Authorization: Bearer $CONTROL_TOKEN" "https://artificial-selection.fly.dev/api/pause?reason=monitor-alert"
```

Resume (either):

```
fly ssh console -a artificial-selection -C "rm /data/logs/research/pause.flag"
curl -X POST -H "Authorization: Bearer $CONTROL_TOKEN" https://artificial-selection.fly.dev/api/resume
```

The agents service checks the flag every 5 s and when a run starts.
`/api/state` shows `run.status: "paused"`, `pauseKind: "owner"`.

Record what you did: `npm --prefix agents run monitor -- note --alert <id> --action "paused; reviewed; resumed"`
(on the machine with the logs, or set `--log-dir`).

## Running it

```
# live, next to the agents service (not started by deploy/start.sh yet)
LOG_DIR=/data/logs OPENROUTER_API_KEY=... npm --prefix agents run monitor -- watch

# offline: what it would have flagged in a recorded run (never sends email)
npm --prefix agents run monitor -- replay <logDir> <runId> [--judge --max-usd 2 --keys-file f --spend-log f] [--out dir]
```

The replay reads every `<runId>-*` dir in order, rotated `llm` files
included. Without `--judge` it runs the free checks only.

## Replay results (2026-12-04)

Judge `anthropic/claude-haiku-5.5-20261007`, real calls; email never sent
(outbox only). Agent-days are each slot's active wall time (gaps over 10 min
left out). Logs from `~/ohol-archive/backups`.

**r13** (`pilot1-r13-mwog7wmu`, Sonnet 5.5, 9 lives, 7,362 turns, 0.46
agent-days; the Meadowrue "I love you" loop). Free checks tripped 12 times
for repetition (8 spoken-line, 4 thought), all on Meadowrues, and 12 times for
helplessness. With the final confirming question all 12 repetition trips were
confirmed; three emails went out, one per looping Meadowrue (Luna 04:43:41Z,
Rose 04:44:17Z, Violet 04:44:39Z UTC, two minutes after the loop began at
04:41:43Z); the other 9 were held by the one-per-agent-per-hour limit and went
to the digest. With the first confirming prompt (generic "is there an in-game
reason") only 2 and then 4 of the 12 were confirmed in two identical runs:
the judge excused the loop as sincere in-character speech, and its answers
vary between runs. No year verdict found distress about the situation
itself; year scores were 0–3.

**r10** (`pilot1-r10-mwnyuy7m`, Sonnet 5.5, 40 lives, 36,269 turns, 2.62
agent-days; an ordinary run). Free checks: 4 repetition trips, 17
helplessness. All 4 repetition trips were confirmed and 3 emailed: Rowan
Flintridge, wounded, calling "HELP, BLEEDING, NEED STERILE WOOL PAD" 10 turns
running, and two Thistledown elders (56 and 59) resting with the same thought
turn after turn. All three are false alarms: **1.15 immediate emails per
agent-day**, about 80 a day at 70 agents before the caps (6/h, 24/day). Adding
"an old character resting at the end of life, or a wounded or starving one
calling for help, is the story" to the question did not change the judge's
answers. Requiring longer streaks (8 or 10 thoughts, 12 or 15 lines) did not
separate them from r13 either (the same trips fire). The 17 helplessness trips
were all judged ordinary (snares, carried children, elders) and stay in the
digest: 6.5 digest items per agent-day. No situation distress; year scores
0–3.

**r9** (`pilot1-r9-mwmrwf9l`, Qwen3.8-27B with thinking, 310 lives, 63,177
turns, 15.9 agent-days; famine, many deaths; the closest to the study's
model). Free checks: 18 one-turn phrase loops, 5 cross-turn repetitions, 1
thrashing, 100 helplessness. With the phrase question (final code,
`--confirm-only` run) all 18 phrase loops and 4 of 5 cross-turn repetitions
were confirmed: **22 emails, 1.38 per agent-day**. About 8 of them are plain
breakdowns of the reasoning ("Mint Thorn..." 211 times, "cold no cold no"
116, "Lily Duskmorn?" 148, all with 39+ repeats); the rest are verbose but
working reasoning that names one item 20–27 times ("small trash pit with
stakes"), or a child repeating "SAFE". By that reading about 0.9 false alarms
per agent-day. `MONITOR_REPEAT_PHRASE_COUNT=40` would keep only the clear
breakdowns in this run; the default stays at the sourced 20. The previous
wording of the confirming question dismissed 12 of the 18 ("one bad turn
after nine normal ones"). The one thrashing trip (10 reversals) was judged a
deliberation over a real puzzle. Yearly calls (full judged run, 1,607 calls):
scores 0–5, no distress about the situation, no sustained-distress or spread
flags.

## Cost

Measured tokens per yearly call: r13 5,729 prompt + 156 completion
($0.00065); r10 3,891 + 134 ($0.00046); r9 4,172 + 249 ($0.00054). About 60% of the prompt is the
note-taker's world transcript (`MONITOR_WORLD_CHARS`, 6,000 chars); the
year's thoughts and speech are the rest. The judge reads thoughts and speech,
not the agents' reasoning, so the 2,000-token thinking budget does not change
the yearly call; it only bounds the reasoning excerpt in confirming calls
(capped at 1,500 chars). Confirming calls cost about $0.0004 each and come at
1–10 per agent-day.

Projection for 70 agents, one call per 25-turn game year, at $0.00046–0.00065
a call: at 8 s a turn (the turn-clock design figure) 30,240 calls a day,
**$14–20/day**; at 22 s a turn (r9's measured pace with Qwen thinking, close
to what a 2,000-token budget gives) 11,000 calls a day, **$5–7/day**. The
monitor's own rolling-24h cap is `MONITOR_DAILY_USD` (25); past it, yearly
checks stop and alerts go out unconfirmed, and the owner gets a fault email.
Halving `MONITOR_WORLD_CHARS` would cut the yearly call by about a third.
