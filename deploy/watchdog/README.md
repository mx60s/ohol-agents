# The hourly watchdog

A scheduled Claude agent in the cloud (not on anyone's laptop) that looks at the live world once an hour, writes a
short note, and may pause the world for three tightly defined faults. It can do nothing else.

- `CHECKLIST.md`: what the agent does on each check, its limits, and the pause conditions. The scheduled task's prompt
  tells the agent to follow this file.
- `read_world.py`: reads `/api/state` twice and `/api/events` once, prints the numbers, findings, a sample of recent
  turns and a verdict. No packages needed. It is also the only code that can pause, and only with a token in the
  environment variable `OHOL_PAUSE_TOKEN`. Try it from anywhere: `python3 deploy/watchdog/read_world.py`.

## What the agent can see

Everything it needs is already public and read-only on the world's web service: the live numbers (`/api/state`), the
last 500 things agents did, said and thought (`/api/events?since=0`), deaths (`/api/deaths`) and each life's own log
(`/api/lives/<lifeId>/log`). No change to the world was needed. The raw model prompts and replies (`llm.jsonl` on the
machine's disk) are not reachable; the watchdog does not need them to judge health.

## Setting it up

1. Make the note page: a Claude doc titled "Pilot watchdog notes". The agent reaches it through the Claude Docs
   connector, and its owner reads it in claude.ai on any device.
2. Create a cloud scheduled task (claude.ai/code/routines, or the `schedule` skill in Claude Code) with: the cron
   expression `5 * * * *` (hourly, the shortest interval allowed), this repository as its source (branch `watchdog`
   until it is merged), only the Claude Docs connector attached, and this prompt:

   > You are the hourly watchdog for the pilot world. Follow deploy/watchdog/CHECKLIST.md in this repository exactly.
   > Your note page is the Claude doc at <link to the doc>. If the repository is not on disk, fetch the checklist from
   > https://raw.githubusercontent.com/mx60s/ohol-agents/watchdog/deploy/watchdog/CHECKLIST.md and read it first.

3. The task's cloud environment must be allowed to reach `artificial-selection-pilot.fly.dev` and
   `raw.githubusercontent.com` (the environment's network setting on claude.ai/code).
4. Talking to it: each hourly run is a session listed at claude.ai/code; open one and type. Runs do not share memory,
   so the note page is where anything lasting goes.

## The pause token

Version 1 runs without it: the agent observes, writes notes and says when it would have paused. To let it pause, the
world's control token must reach the agent as the environment variable `OHOL_PAUSE_TOKEN` through the cloud
environment's own settings for secret values, set by the owner in the web page. It must never be written into the
task's prompt, this repository, the note page or a chat. The same token also opens `/api/resume` and `/api/halt`. The agent's instructions and `read_world.py` only ever call
`/api/pause`, but that is a promise, not a lock. A lock would be a second, pause-only token that the world accepts for
`/api/pause` alone (a small change to `agents/src/api.ts` and the launch settings, not built yet); give the agent that
one rather than the full control token.
