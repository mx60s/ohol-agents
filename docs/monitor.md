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

**The one step for the owner** (Gmail shown; any mailbox with SMTP and app
passwords works the same way): create an app password at
<https://myaccount.google.com/apppasswords> (needs 2-step verification on the
account), then set it with the other settings as Fly secrets:

```
fly secrets set -a artificial-selection MONITOR_EMAIL=smtp,file \
  SMTP_HOST=smtp.gmail.com SMTP_PORT=465 SMTP_USER=<mailbox> SMTP_PASS=<app password> \
  ALERT_EMAIL_TO=<address to alert>
```

Then check it once with `npm run monitor -- test-email` on the machine that
runs the monitor. Settings that are not secrets can also go in the
environment; the address is not committed anywhere.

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

See the end of this file once filled in.
