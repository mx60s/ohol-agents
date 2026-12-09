# Deploying the always-on world to Fly.io

A single Fly app (`artificial-selection`) runs one machine with both processes,
which talk over `127.0.0.1`. (The mixed study world and the pilot each have their own such app: see "Study worlds on Fly:
control, pilot, mixed".) `deploy/start.sh` supervises them:

| process | port | data |
| --- | --- | --- |
| OHOL game server (`OneLifeServer`, compiled in `deploy/Dockerfile`) | 8005, internal only | `/data/world` (map/player DBs, server logs); `/data/worlds` (archived worlds) |
| agents service + built viewer (`/` = site, `/api/*`) | 8787, public via `http_service` | `/data/logs` (`LOG_DIR`: run logs, `research/`, spend, story) |
| (hot updates) | | `/data/app` (`versions/<v>`, `current`, `previous`) |

`/data` is a single Fly volume, `as_data`.

**Why one machine:** Fly's private network (6PN) is IPv6-only, and the game
server binds IPv4 only. In minorGems `network/linux/SocketServerLinux.cpp` it
calls `socket(AF_INET, …)` and binds `sin_addr.s_addr = INADDR_ANY`, which is
`0.0.0.0` with no `AF_INET6`. A second app could not reach it over
`*.internal` without patching the server. On one machine, loopback IPv4 works
and there is only one VM to pay for.

The GitHub Pages site (`.github/workflows/pages.yml`) calls this API
cross-origin. `SITE_API_URL` defaults to `https://artificial-selection.fly.dev`,
or set the repository variable `SITE_API_URL`.

## What start.sh does

1. On first boot, it creates `/data/world` and `/data/logs` on the empty
   volume. `server/run.sh` then links the build into `/data/world`, and the
   server creates a new world. Each boot after that reuses the existing world.
   If the server's `log.txt` grows past 64 MB, start.sh rotates it to
   `log.txt.1`.
2. Starts `server/run.sh /opt/ohol /data/world` and waits up to 180 s for
   `127.0.0.1:8005`.
3. Starts the agents service (`node --import tsx src/main.ts`) with
   `OHOL_HOST=127.0.0.1`, `LOG_DIR=/data/logs`, `CONTINUOUS=1`,
   `AUTOSTART=1` and `GAME_SERVER_EPOCH` (when it launched the game server).
   The code comes from the hot-update override `/data/app/current` if it is
   valid and was installed on this image (see [Hot update](#hot-update)),
   otherwise from the image (`/app/agents`, `/app/viewer/dist`).
4. On SIGTERM or SIGINT (`kill_signal = "SIGTERM"`, `kill_timeout = 60s`):
   - It sends SIGTERM to the agents service. The agents disconnect, flush the
     journal and write `research/lives.snapshot.json`. In continuous mode the
     open lives stay open: the next start resumes the run (below).
   - It then sends **SIGTSTP** to OneLifeServer, the server's own graceful-quit
     signal. SIGTERM would just kill it.
   - It exits 0. Any process still running after its timeout gets SIGKILL.
5. If the **agents service** exits on its own (crash, OOM, missing key), only
   the agents service is restarted. The game server and every living
   character stay up, and the restarted agents log back into their
   characters. Backoff doubles from `AGENTS_BACKOFF_BASE` (2 s) up to
   `AGENTS_BACKOFF_MAX` (60 s); a run of `AGENTS_STABLE_S` (120 s) resets it.
   After `AGENTS_MAX_CRASHES` (5) quick crashes in a row it is a crash loop:
   a hot-update override is dropped (back to the image's code, logged in
   `/data/app/disabled.log`); already on the image's code, it retries every
   `AGENTS_GIVEUP_RETRY_S` (300 s) and leaves the world running.
6. **SIGUSR1** restarts only the agents service (graceful SIGTERM, then a new
   start that re-reads the override). This is how a hot update applies.
7. If the **game server** exits, start.sh stops the agents and exits 1.
   `[[restart]] policy = "on-failure"` brings the machine back (a new world
   epoch; with player saves on, the run resumes and the agents reconnect to
   the restored characters). An exit 0 (a stop, a parked refusal) leaves it stopped.

8. On **SIGUSR2** with a request file, it regenerates the world without
   exiting. See [World regeneration](#world-regeneration).

start.sh writes its pid to `/tmp/as-supervisor.pid` and its state (pids,
which code the agents run, crash count, `world_regens`) to
`/tmp/as-supervisor.state`.

Note: Fly's HTTP checks only gate routing and deploys. They do not restart a
machine. The restart comes from start.sh exiting when the game server dies.

### Run identity across restarts

The agents' login emails derive from the run id, and OHOL hands a still-living
body back to the same email. With `CONTINUOUS=1` the current run is kept in
`/data/logs/research/current-run.json` and a restart of the agents service
(crash, SIGUSR1, hot update) reuses it, so every slot reconnects to its
character. Reconnects are `system` events with `data.reconnect: true`, never
births; the life records stay open and valid. A fresh run (new emails, new
characters, the old ones become `lost`) starts on:
- a game-server restart (full deploy, machine restart), but only when the
  server does not keep players across restarts: with `mtsPlayerSaves=1` (our
  settings; player-saves.patch) the run resumes and every slot reconnects to its
  restored character (`RESUME_ACROSS_SERVER_RESTART` unset follows the setting;
  `=0` forces a fresh run, `=1` always resumes). Before 2026-12-06 a restart
  always started a fresh run, so the restored characters waited under the old
  run's emails until `mtsPlayerSavesMaxWaitSeconds` (15 min) and died;
- a halt (`/api/halt`, spend cap);
- `NEW_RUN=1`, or the one-shot flag `/data/logs/research/new-run.flag`
  (`deploy/hot-update.sh --new-run` sets it; a world regeneration sets it
  too);
- a changed `RUN_ID`.

### World regeneration

With `CONTINUOUS=1`, `REGEN_ON_EXTINCTION` is on by default (`=0` turns it
off; it is always off outside continuous mode). When everyone has died, the
world is wiped and a fresh run starts.

**Trigger (agents service, `agents/src/regen.ts`).** The run counts as
extinct when all of these hold:
- it has had at least one life (a fresh run's first logins don't count);
- none of its lives is alive or possibly alive (a `lost` life may still be
  alive until its presumed end);
- no slot is connecting or in the world;
- it is started, not halted, and not paused by an LLM outage or the daily cap.

A halted run is never extinct. From the first moment the run is extinct, the
login scheduler's pause gate holds every login. The gate checks extinction
itself, without waiting for the 5 s tick, so no fresh Eve is born into the
old world while the decision is pending. If a slot that was already past the
gate is born, the run is not extinct any more and the grace period starts
over. After `EXTINCT_GRACE_S` (180 s) of extinction, the agents emit a
`system` event `world extinct: …`, write the reason to `REGEN_REQUEST_FILE`
(`/data/worlds/regen-request.json`, set by start.sh), and send SIGUSR2 to the
pid in `SUPERVISOR_PIDFILE`. If that fails (no start.sh, an older image) or
nothing happens within `REGEN_TIMEOUT_S` (600 s), logins resume in the old
world.

**Action (start.sh).** On SIGUSR2 with the request file, start.sh:
1. stops the agents (SIGTERM, which writes the research snapshot);
2. stops the game server (SIGTSTP, which does the final player save);
3. commits: moves the request into `/data/worlds/regen-pending/` with an
   atomic rename;
4. moves the world files out of `/data/world` (list below);
5. archives them as `/data/worlds/archive/<UTC stamp>/world.tar.gz`, with
   the request;
6. writes the new-run flag (a JSON record with the reason and the archive);
7. removes `regen-pending`;
8. starts the game server, then the agents.

It does not exit. The new run's first event is
`world regenerated: <reason>; previous run <id>; old world archived to <dir>`.
The old run's lives, events and research data are left as they are.

**What is wiped.** These files are verified against the OHOL source:
`map.cpp` `wipeMapFiles()` is the stock apocalypse wipe, and start.sh adds
what that wipe keeps on purpose.
- `map.db`, `mapTime.db`, `biome.db`, `floor.db`, `floorTime.db`,
  `grave.db`, `eve.db`, `meta.db`, `lookTime.db`, `playerStats.db`;
- `statue.db` and `statueTime.db`;
- `biomeRandSeed.txt` (without it the terrain is new, see `reseedMap`);
- `lastEveLocation.txt`, `recentPlacements.txt`, `eveRadius.txt`,
  `landingLocations.txt`, `shutdownLongLineagePos.txt`,
  `mapDummyRecall.txt`;
- `playerSaves.txt` (+ `.tmp`, `.bad`) from `player-saves.patch`;
- any `<name>.temp` and `lookTime_temp.db`.

These are kept:
- `settings/` and the build links;
- the server logs;
- `curses.db`, `curseCount.db` and `trust.db` (keyed by email, and the new
  run has new emails);
- `mtsFamilyNames.txt` (surnames stay unique across worlds);
- `timeScaleEpoch.txt` (the game clock just continues).

**Archive limits.** start.sh keeps the newest `WORLD_ARCHIVE_KEEP` (10)
archives that fit in `WORLD_ARCHIVE_MAX_MB` (1024) together. It skips the
archive (and still wipes) when packing it would leave less than
`WORLD_ARCHIVE_MIN_FREE_MB` (1024) free on the volume.

**Crash safety.** The commit point is `regen-pending/`. If start.sh finds it
at boot, it finishes the wipe before any game server starts. Every step is
idempotent, and `regen-pending` is removed last. A request that was never
committed (a crash while stopping) is dropped at boot, and the old world
starts as it was. The agents resume its run, and if it is still extinct they
ask again after the grace period. A half-wiped world never starts.

**By hand:**
`echo '{"reason":"manual"}' > /data/worlds/regen-request.json && kill -USR2 $(cat /tmp/as-supervisor.pid)`.
SIGUSR2 without the file is ignored.

## Updating: hot update vs full deploy

| change | how | the world |
| --- | --- | --- |
| `agents/src/**`, `viewer/**`, `data/game-data.json.gz` | `deploy/hot-update.sh` | keeps running; agents reconnect within seconds |
| `server/**` (patches, settings, run.sh), the OHOL pins | `fly deploy` | restarts: every living character ends, fresh run |
| `deploy/start.sh`, `deploy/Dockerfile`, `deploy/app-switch.sh` | `fly deploy` | restarts |
| agents dependencies (`agents/package-lock.json`) | `fly deploy` (hot-update refuses) | restarts |
| `fly.toml` `[env]`, `fly secrets set` | `fly deploy` / secrets apply | restarts |
| (nobody alive for `EXTINCT_GRACE_S`, `REGEN_ON_EXTINCTION=1`) | automatic, SIGUSR2 to start.sh | regenerated: archived, wiped, fresh run; the machine stays up |
| viewer art (`npm run assets`, the OneLifeData7 pin) | `fly deploy` | restarts |

### Hot update

Run from the repo root on your laptop, with `fly` logged in:

```sh
deploy/hot-update.sh                 # build, upload, switch, restart the agents, verify
deploy/hot-update.sh --new-run       # same, and start a fresh run (new characters)
deploy/hot-update.sh --skip-viewer-ci   # reuse viewer/node_modules instead of npm ci
deploy/hot-update.sh status          # what the machine runs, versions, supervisor state
deploy/hot-update.sh rollback        # back to the previous version (toggles)
deploy/hot-update.sh rollback --image   # back to the image's own code
```

Steps:
1. Type-checks the agents. Builds the viewer (`npm ci`, then `npm run build`
   with `VITE_API_URL=same-origin`) into a staging dir. The OHOL art is not
   uploaded: the machine links the image's `/app/viewer/dist/ohol`.
2. Packs `agents/{src,package.json,package-lock.json,tsconfig.json}` (no
   tests), `data/`, `viewer/dist`, `deploy/app-switch.sh` and `VERSION`
   (`<UTC time>-<git sha>[-dirty]`) into a tarball, about 1 MB.
3. Uploads it and `app-switch.sh` with `fly ssh sftp put`, then runs
   `app-switch.sh install` over `fly ssh console`. It:
   - unpacks into `/data/app/versions/<version>`;
   - refuses if `agents/package-lock.json` differs from the image's;
   - links the image's `node_modules`, art and data;
   - records the image's `IMAGE_STAMP`;
   - atomically switches the `/data/app/current` link (the old target goes to
     `/data/app/previous`);
   - keeps the 5 newest versions;
   - sends SIGUSR1 to the supervisor.
4. Polls `/health` until it reports the new `appVersion`, then `/api/state`
   until every character that was alive before is alive again with the same
   player id under the same run id. Exit 1 if not verified within
   `VERIFY_TIMEOUT_S` (240 s); roll back then.

Env: `FLY_APP` (default from `fly.toml`), `APP_URL` (default
`https://<app>.fly.dev`). The first hot update needs an image built from this
version of `deploy/` (start.sh with the override and SIGUSR1 support), so run
one full deploy first.

During the restart (a few seconds, plus tsx's startup) the characters are
connected but unplayed, like a short lag. A character that dies in that window
is recorded when the slot logs in again (its life becomes `lost`).

### Full deploy and a stale override

A full `fly deploy` restarts the machine: the game server and every living
character end, and the agents start a fresh run. An override belongs to the
image it was installed on. On the first start of a new image, start.sh sees
that `current/BASE_IMAGE_STAMP` differs from `/app/IMAGE_STAMP`, logs it,
unlinks `current` and runs the image's code. The versions stay on the volume
for inspection. A deploy always runs the code it was built from, so a deploy
never silently runs an older hot update.

Commit before hot-updating. A later full deploy builds from your working tree,
so hot-updated code that was never committed is lost then.

## First deploy

These commands need the user's go-ahead because they create billable
resources. Run them from the repo root (where `fly.toml` lives).

```sh
fly auth login                          # if needed
fly apps create artificial-selection    # add --org <org> if not personal
fly volumes create as_data --size 3 --region sjc -y

# secrets (staged: stored now, applied by the first deploy)
fly secrets set --stage \
  OPENROUTER_API_KEY='sk-or-...' \
  CONTROL_TOKEN="$(openssl rand -hex 24)"
# write the CONTROL_TOKEN down: it is the dashboard's start/stop password

fly deploy                              # remote builder, deploy/Dockerfile
```

`fly deploy` builds on Fly's remote builder, so local Docker isn't needed. The
build compiles OHOL and clones OneLifeData7 twice: once for the server and once
for the viewer's art. Expect several minutes.

### The study's control world on Fly

`fly.toml` now runs one civilisation of the study: its entrypoint is `deploy/study/run-world.sh control`, `[env]` is
empty on purpose, and every setting comes from `deploy/study/shared.env` and `control.env` (docs/study-config.md). The
start runs the same checks as a local start: study-diff, then `launch-checks.sh` (the image's commit from
`/app/STUDY_COMMIT`, the game server at `/opt/ohol` built from the image's `server/patches`, the adapter probe's
"no control adapter" path, the resume check and `mode-probe.ts` against the pod; a placeholder pod id refuses). Deploy
only with `deploy/study/fly-deploy.sh` (it refuses uncommitted changes and passes the commit to the build).

The keys reach the world as files (`[[files]]` in `fly.toml`, from base64 secrets), never in `[env]` or on a command
line:

| secret | file | what |
| --- | --- | --- |
| `LLM_API_KEY_B64` | `/run/secrets/llm_api_key` | the serving pod's vLLM key (`LLM_API_KEY_FILE`) |
| `OPENROUTER_API_KEY_B64` | `/run/secrets/openrouter_api_key` | narrator, director, story, field notes, the monitor's judge |
| `CONTROL_TOKEN_B64` | `/run/secrets/study_control_token` | the control token for `POST /api/pause`, `/resume`, `/start`, `/halt` |

Set them without putting a key in a command's arguments, e.g.
`printf 'LLM_API_KEY_B64=%s\n' "$(base64 < ~/.config/ohol/serving_api_key)" | fly secrets import --stage` (`printf`
is a shell builtin; `base64` reads the file). Before the first study start fill the pod id in `control.env`
(`CONTROL_POD_1`) and commit.

More secrets, for the alert mail (docs/monitor.md "Email"): `SMTP_USER_B64` -> `/run/secrets/smtp_user`,
`SMTP_PASS_B64` -> `/run/secrets/smtp_pass`, `ALERT_EMAIL_TO_B64` -> `/run/secrets/alert_email_to`.

### Study worlds on Fly: control, pilot, mixed

Every world that has to stay up runs on its own Fly app with its own volume, never on a laptop (a laptop that sleeps drops
the world's network and invalidates its data). All of them use the same image (`deploy/Dockerfile`), the same start path
(`deploy/study/run-world.sh`: study-diff, `launch-checks.sh`, `start.sh`, the distress monitor and the backup process), the
same secrets-as-files layout and the same machine (performance-2x, 4 GB, sjc); a world differs only in its Fly config's
app, volume and entrypoint (`agents/src/tools/study-config.test.ts` checks the configs agree on everything else):

| world | config | app | volume | entrypoint (arm + overlays) |
| --- | --- | --- | --- | --- |
| control (study) | `fly.toml` | `artificial-selection` | `as_data` | `run-world.sh control` |
| mixed (study) | `fly.mixed.toml` | `artificial-selection-mixed` | `mixed_data` | `run-world.sh mixed` |
| pilot | `fly.pilot.toml` | `artificial-selection-pilot` | `pilot_data` | `control` + `pilot.env:fly-pilot.env` (data in `/data/pilot`) |
| host smoke test | `fly.smoke.toml` | `artificial-selection-pilot` | `pilot_data` | the pilot + `fly-smoke.env`, fake vLLM pod in the machine (data in `/data/smoke`) |

The configs outside the control app set `auto_start_machines = false`, so a stopped world stays stopped when something
(an uptime check, a viewer) requests its URL; `fly.toml` still has `true`. The pilot configs carry no mail `[[files]]`
(a pilot alerts to its outbox only), because Fly will not start a machine whose `[[files]]` name a secret the app lacks.

**Deploy** only with `deploy/study/fly-deploy.sh <world>` (`control`, `pilot`, `smoke`, `mixed`), from a clean checkout of
`traits`. It reads the arm and the overlays from the config's entrypoint and refuses: uncommitted changes; a placeholder
pod id (`CONTROL_POD_n`, `MIXED_POD_n`, `PILOT_POD_n`) in the world's effective `LLM_BASE_URL` / `LLM_PODS`; `NEW_RUN=1` in
any of its files; a failing study-diff with its overlays; `--app` / `--config` in the extra arguments; and the control app
(`artificial-selection`) unless `--allow-control` is given. Extra arguments go to `fly deploy`. A deploy to a stopped
machine updates it and leaves it stopped (`fly machine start` then starts the new version): the configs set
`min_machines_running = 0`, and the script deploys with `--detach` when the app has stopped machines and, also when the deploy
fails, watches them until they settle and stops again any the deploy started (`deploy/study/fly-machines.sh`); machines
running before are never stopped.

**Create an app, its volume and its secrets** (here the mixed world; for the pilot replace `mixed` by `pilot`). Each secret
is read from a key file by `base64` and printed by the shell builtin `printf` into `fly secrets import`'s stdin, so no
key is ever a command's argument:

```sh
APP=artificial-selection-mixed
fly apps create $APP --org personal
fly ips allocate-v4 --shared -a $APP && fly ips allocate-v6 -a $APP   # first deploy may fail to allocate them itself
fly volumes create mixed_data -a $APP --size 3 --region sjc --snapshot-retention 7 -y
(umask 077; openssl rand -hex 24 > ~/.config/ohol/mixed_control_token)   # this world's control token, only on the laptop
b64() { base64 < "$1" | tr -d '\n'; }
{ printf 'LLM_API_KEY_B64=%s\n' "$(b64 ~/.config/ohol/serving_api_key)"
  printf 'OPENROUTER_API_KEY_B64=%s\n' "$(b64 ~/.config/ohol/openrouter_api_key)"
  printf 'CONTROL_TOKEN_B64=%s\n' "$(b64 ~/.config/ohol/mixed_control_token)"
  printf 'HF_TOKEN_B64=%s\n' "$(b64 ~/.config/ohol/hf_token)"
  printf 'SMTP_USER_B64=%s\n' "$(b64 ~/.config/ohol/smtp_user)"          # study worlds only (mail alerts)
  printf 'SMTP_PASS_B64=%s\n' "$(b64 ~/.config/ohol/smtp_pass)"
  printf 'ALERT_EMAIL_TO_B64=%s\n' "$(b64 ~/.config/ohol/alert_email_to)"; } | fly secrets import --stage -a $APP
fly secrets list -a $APP                 # names and digests only
```

**Fill in at staging (mixed world)**, then commit: the pod ids in `deploy/study/mixed.env` (`MIXED_POD_1` in `LLM_PODS`
and `LLM_BASE_URL`, one entry per pod with its `mixer` URL); `BACKUP_HF_OWNER` in `shared.env` (the backup repo's owner,
see "Off-site backup" below; both worlds share the line); optionally `POD_LAUNCH_FLAGS`. The adapter identity
(`MIXED_POLES_B_SHA256`, `MIXED_A0_SHA256`, `MIXED_SCALING_*`, `MIXER_SET`) is already pinned in `shared.env`, and the launch's
`mixed-probe.ts` refuses pods that don't serve exactly it. Then `deploy/study/fly-deploy.sh mixed`. The mixed and control
worlds share region, machine and image, so neither arm gets a faster host.

**Watch** (`APP` as above; the mixed and control worlds keep their data in `/data`, the pilot in `/data/pilot`):

```sh
fly status -a $APP; fly checks list -a $APP
fly logs -a $APP                                       # the start's checks, start.sh, agents, game server
curl -s https://$APP.fly.dev/api/state | jq '{run: .run.id, status: .run.status, turn: .run.turn.n, alive: .stats.alive}'
fly ssh console -a $APP -C "tail -n 40 /data/logs/monitor.out"
fly ssh console -a $APP -C "ls /data/logs/research/monitor-outbox"
fly ssh console -a $APP -C "sh -c 'du -sh /data/*; df -h /data'"
```

Set up an **outside uptime check** on `https://<app>.fly.dev/api/state` for each world (any external monitor, every few
minutes, alert when it fails or `run.status` is not `running`): Fly's own checks only mark the machine, they alert nobody,
and a world whose start is refused never gets as far as its own monitor.

**Pause, resume, stop** (the control token from `~/.config/ohol/<world>_control_token`; the header is built by `printf`,
not put on curl's command line):

```sh
auth() { printf 'Authorization: Bearer %s\n' "$(cat ~/.config/ohol/mixed_control_token)"; }
curl -s -X POST -H @<(auth) https://$APP.fly.dev/api/pause         # the world holds, lives kept
curl -s -X POST -H @<(auth) https://$APP.fly.dev/api/resume
fly ssh console -a $APP -C "touch /data/logs/research/pause.flag"  # the owner pause flag (rm to resume)
fly machine list -a $APP; fly machine stop <machine id> -a $APP     # stop, resumable: start.sh stops agents, then the server
fly machine start <machine id> -a $APP                              # resumes the run (the launch checks run again)
curl -s -X POST -H @<(auth) https://$APP.fly.dev/api/halt          # END the run (not resumed); then stop the machine
```

**A held world** (`pauseKind` `held` in `/api/state`, alert "paused: world held"): the turn clock keeps asking the agents
without a decision and resumes by itself the moment every agent has one, so a pod that recovers for a minute lets the
world run on. To keep it frozen while you investigate, set the owner pause (`/api/pause` or the `pause.flag` above): it
holds until you remove it, and resuming re-checks the served adapters. Then look at the alert's list (who is failing
and why), `outages.jsonl` (`held`, `paused` kind `held`, `held-share`) and `llm.jsonl` errors for those agents.

A machine restart (crash, host maintenance, `fly machine restart`, a redeploy) stops the agents and the game server
cleanly when it can (SIGTERM, 60 s), then boots, runs every launch check again and resumes the same run, as after a laptop
restart; every living character ends with a game server restart, as `start.sh` documents. A start the checks refuse exits 1
and the machine restarts at once: it refuses again about every 10 s, indefinitely, billed as a running machine, writing one
alert per hour to the outbox (or by mail) and a line per attempt to `fly logs`. Stop the machine, fix, deploy, start.

**Data and reports.** Run the report on the machine and keep the output locally, or copy the logs off:

```sh
fly ssh console -a artificial-selection-pilot -C "sh -c 'cd /app/agents && npx tsx src/tools/pilot-report.ts --log-dir /data/pilot/logs --notes /tmp/think-notes.txt; cat /tmp/think-notes.txt'" | tee ~/ohol-pilot/report-fly.txt
fly ssh console -a $APP -C "tar czf /tmp/logs.tgz -C /data logs" && fly ssh sftp get /tmp/logs.tgz ./logs-$APP-$(date +%F).tgz -a $APP
fly volumes snapshots create <vol id> -a $APP                       # before anything risky; daily ones are kept 7 days
```

**Tear down** (only after copying what matters; the volume and its snapshots go with the app):

```sh
fly machine destroy <machine id> -a $APP --force      # the volume survives
fly volumes destroy <vol id> -a $APP                  # the data is gone
fly apps destroy $APP                                 # app, machines, volumes, secrets, IPs
```

**Cost per world** (Fly price list, sjc multiplier 1.192): performance-2x 4 GB running $66.00 × 1.192 ≈ $79/month; stopped,
the root filesystem only ($0.15/GB/month, about $0.02 for this ~100 MB image); the volume $0.15/GB/month provisioned (3 GB
$0.45, growing with auto-extend by about 3 GB a day at 36 agents, so about $4.50/month at 30 GB); snapshots $0.08/GB/month
past the first 10 GB; egress $0.02/GB. A world running a month with a full volume: about $85-90.

### Off-site backup (staging checklist)

The study backs its run data up to a private Hugging Face dataset repo by itself (`BACKUP=hf` in shared.env;
docs/backup.md), so no laptop has to be awake. Before the first study start:

1. **Create the repo.** On huggingface.co, New Dataset: owner = the account (or organisation) that will hold the data,
   name `ohol-study-logs` (or another, then change `BACKUP_HF_REPO`), visibility **Private**. The uploader refuses a
   public repo.
2. **Create a write token limited to that one repo.** Settings, Access Tokens, Create new token, type **Fine-grained**;
   under "Repositories permissions" search for and add only `<owner>/ohol-study-logs` and tick "Write access to contents
   and settings of selected repos" (nothing under user or organisation permissions). Save it to a file without echoing
   it into the shell history, e.g. `pbpaste > ~/.config/ohol/hf_token && chmod 600 ~/.config/ohol/hf_token` after copying
   it.
3. **Give it to the world as a file.** On Fly, the secret `HF_TOKEN_B64` (fly.toml `[[files]]` writes it to
   `/run/secrets/hf_token`, control.env `HF_TOKEN_FILE`):
   `printf 'HF_TOKEN_B64=%s\n' "$(base64 < ~/.config/ohol/hf_token)" | fly secrets import --stage -a <app>`, for each
   world's app (mixed.env names the same file, `/run/secrets/hf_token`, on its own app).
4. **Fill in the owner.** In `deploy/study/shared.env` replace `BACKUP_HF_OWNER=FILL_AT_STAGING` with the repo's owner
   and commit. The start refuses while it is the placeholder.
5. **Check it.** `cd agents && BACKUP=hf BACKUP_HF_OWNER=<owner> BACKUP_HF_REPO=ohol-study-logs
   HF_TOKEN_FILE=~/.config/ohol/hf_token npx tsx src/tools/backup.ts check` prints `BACKUP CHECK OK`; the launch runs
   the same check and refuses otherwise. After the first cycles, look at `/api/state` `stats.backup` and
   `LOG_DIR/backup.out`, and try a restore (docs/backup.md "Commands").

The laptop job below can keep running as a second copy; it is no longer the only one.

**Runs and restarts on Fly.** The Fly world starts on a fresh volume (no `/data/world`, no `/data/logs`) with
`NEW_RUN=0`, and from then on resumes its run across machine restarts and redeploys; `NEW_RUN` is never flipped on Fly
(a restart with it would start a new run, and a redeploy on another commit mid-run is refused by the resume check).
`fly-deploy.sh` refuses `NEW_RUN=1` and a control.env that still has the placeholder pod id. A start also refuses a
world dir that already holds a game world when this `RUN_ID`'s run is not being resumed (e.g. a dev world left on the
volume): move it aside with `fly ssh console -a artificial-selection -C "mv /data/world /data/world.old"`.

**When a start is refused**, `deploy/study/launch-park.sh` reads launch-checks' verdict line. A refusal that may pass by
itself (a pod not answering or still booting, a probe through the pods or the backup check failing: the verdict names the
probe, "(mode-probe above)" etc.) is checked again in place after 30 s, doubling to 10 min, for as long as it lasts: the
machine is not restarted, so an outage at boot is ridden out like one during the run. A configuration refusal (anything
else: uncommitted changes, a wrong build, a placeholder pod id, ...) is retried twice (the machine restarts after a 30 s,
then 60 s wait); the same one a third time parks it (exit 0, which the on-failure restart policy leaves stopped,
so it is not billed as running). The restart policy is `retries = 10` within Fly's 5-minute window, so game-server crash
restarts spread over a long study don't use it up. No monitor runs then, so each refusal sends an alert through the mail chain (at most one
an hour for the same reason; `agents/src/tools/launch-alert.ts`). The Fly health
checks allow 300 s after boot for the launch probes. **Set up an outside uptime check** as well (any external monitor,
e.g. a free uptime service), polling `https://artificial-selection.fly.dev/api/state` every few minutes and alerting the
owner when it fails or when `status` is not `running`: it catches a machine that never got as far as sending mail.

The sections below describe the earlier always-on setup (settings in `[env]`); for the study they are superseded by the
above.

### Secrets

| name | required | what |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | yes | LLM calls. Without it the agents service exits on start; start.sh retries it with backoff (then every 5 min). The game server stays up, but nobody plays. |
| `CONTROL_TOKEN` | strongly recommended | password for `POST /api/start` and `/api/halt` (`?token=` or `Authorization: Bearer`). If it is unset, nobody can start or stop runs, because `OPEN_CONTROL=0`. |

Non-secret settings live in `[env]` in `fly.toml`. Edit them and run
`fly deploy`, or use `fly secrets set` for one-off overrides:
- `CONTINUOUS=1`, `AUTOSTART=1`, `OPEN_CONTROL=0`, `AGENT_COUNT=4`
- `REGEN_ON_EXTINCTION` (default 1 with `CONTINUOUS=1`), `EXTINCT_GRACE_S`
  (180), `REGEN_TIMEOUT_S` (600); start.sh: `WORLD_ARCHIVE_KEEP` (10),
  `WORLD_ARCHIVE_MAX_MB` (1024), `WORLD_ARCHIVE_MIN_FREE_MB` (1024) (see
  [World regeneration](#world-regeneration))
- `TIME_SCALE` (game clock k x slower), `TURN_CLOCK=1` (lockstep turns: the game
  clock only runs up to the agents' target, see [docs/turn-clock.md](../docs/turn-clock.md);
  default off). Both are read by the server (`server/run.sh`) and the agents service
- turn clock, agents service only (with `TURN_CLOCK=1`): `TURN_GAME_S` (2.4 game s
  per turn, 25 turns a year), `TURN_DECIDE_TIMEOUT_S` (20; replies later than this are
  dropped), `BABY_IDLE_TURNS` (10), `MTS_CLOCK_DIR` (where the clock files are; start.sh
  exports it as `$WORLD_DIR`)
- the model
- the narrator, director and story intervals
- `DAILY_COST_USD` and `MAX_TOTAL_COST_USD`, both 0 (off)

**Consider setting `DAILY_COST_USD`.** With `CONTINUOUS=1` there is no per-run
cap, so LLM spend is unbounded by default. Game settings use
`OHOL_SETTING_<name>=<value>` (see `server/run.sh`).

## CORS and control

- Every response carries `access-control-allow-origin: *`, so
  `https://mvonebers.com` (and any other origin) can GET `/api/state`,
  `/api/lives`, `/api/stream` (SSE) and so on. All of that data is public and
  read-only.
- Control endpoints need `POST` and the correct token. Without it they return
  403 from any origin: no token, wrong token, or GET with the right token. The
  only bypass is `OPEN_CONTROL=1`, and fly.toml sets 0.

## Check it

```sh
fly status                       # machine state, checks
fly checks list                  # /health and /api/state
fly logs                         # live stdout: [start.sh] lines, agents, game server
curl -s https://artificial-selection.fly.dev/health
curl -s https://artificial-selection.fly.dev/api/state | head -c 400
open https://artificial-selection.fly.dev/            # site served by the agents service
fly ssh console                  # shell on the machine
fly ssh console -C "du -sh /data/world /data/logs"
fly volumes list                 # size / auto-extend
```

Start/stop from a shell:
`curl -X POST -H "Authorization: Bearer $CONTROL_TOKEN" https://artificial-selection.fly.dev/api/halt`
(or `/api/start`).

## Back up and restore /data

**Volume snapshots** are the primary backup.
- Fly takes one daily (`snapshot_retention = 7` days in fly.toml).
- They are block-level and crash-consistent.

```sh
fly volumes list                              # note the vol_... id
fly volumes snapshots create <vol_id>         # take one now (e.g. before a risky deploy)
fly volumes snapshots list <vol_id>
```

To restore a snapshot, swap the volume:

```sh
fly machine list                              # note the machine id
fly machine destroy <machine_id> --force      # the volume survives
fly volumes create as_data --snapshot-id <snap_id> --size 3 --region sjc -y
fly deploy                                    # new machine attaches the unattached as_data volume
fly volumes destroy <old_vol_id>              # only after checking the restored world
```

If two unattached `as_data` volumes exist, destroy or rename the old one
before `fly deploy` so the deploy picks the right one.

**Off-site copy (tarball).** The game server writes continuously. For a clean
copy, halt the agents first (`/api/halt`). Pulling a tarball while it runs
still works, but it is only crash-consistent.

```sh
fly ssh console -C "tar czf /tmp/as-data.tgz -C /data ."
fly sftp get /tmp/as-data.tgz ./as-data-$(date +%F).tgz
```

To restore from a tarball, upload it, unpack it over `/data`, then restart.
Restarting stops both processes, and the world loads from the restored files.

```sh
fly sftp put ./as-data-YYYY-MM-DD.tgz /tmp/as-data.tgz
fly ssh console -C "sh -c 'cd /data && tar xzf /tmp/as-data.tgz'"
fly machine restart <machine_id>
```

Caveat: unpacking while the server is running can race with its writes. The
safest order is snapshot first, then restore, then restart right away.

## Log backups (laptop, every 3 hours)

(The study world now backs itself up to a private Hugging Face repo, see docs/backup.md and "Off-site backup (staging
checklist)" above. This laptop job still works as a second copy.)

Every log is kept on the volume (rotated files get stable names,
`llm.<YYYYMMDDTHHMMSSZ>.jsonl`; `LOG_MAX_TOTAL_MB` 8192 is a last-resort cap that
never deletes a rotated file younger than 24 h). The laptop copies them off-site.
Every file is described in `docs/data-format.md`.

`deploy/backup-logs.sh` runs on the laptop and only reads from the server:

1. It lists `/data/logs` and `/data/worlds/archive` over `fly ssh console` (path, size, mtime).
2. It compares that list with `~/ohol-archive/manifest.tsv` (path, size, mtime, uploaded-at, archive).
3. It streams the new or changed files as one `tar czf -` over ssh, under `nice`.
   The file list goes in on stdin (`tar -T -`), so there is no argument-length limit.
4. It checks the download (`gzip -t`, and the tar listing against the expected files).
   Then it writes `My Drive/ohol-archive/backups/ohol-<UTC stamp>.tar.gz` to your Google Drive,
   with `ohol-<UTC stamp>.files.tsv` next to it (path, size, mtime, `live`/`rotated`).
   It checks the Drive copy, and only then appends the files to the manifest.

Live files that are still written (events.jsonl, llm.jsonl, positions.jsonl,
`lives/*.jsonl`, `research/lives.snapshot.json`, ...) are included whenever they
changed. So the newest backup always has their latest copy. A live copy may end
in a torn line.

On its first run, the script copies the manual backup
`~/ohol-archive/ohol-data-20261118T1945.tar.gz` to Drive as
`ohol-20261119T034500Z-initial.tar.gz` and seeds the manifest from it.

The script also behaves like this:
- It exits non-zero with a message when the Drive folder is missing or offline.
- If Google Drive for desktop isn't running, it starts it in the background.
  Set `OHOL_START_DRIVE=0` to fail instead.
- A lock (`~/ohol-archive/backup.lock`) keeps a second copy from running.
- It logs to `~/ohol-archive/backup.log`.

**Install** (launchd, every 3 h and at login; the job runs a copy of the script, so
switching branches doesn't stop it; re-run the `cp` after changing the script):

```sh
mkdir -p ~/ohol-archive/bin && cp deploy/backup-logs.sh ~/ohol-archive/bin/
sed -e "s#__HOME__#$HOME#g" -e "s#__FLY__#$(which fly)#g" deploy/com.ohol.backup.plist > ~/Library/LaunchAgents/com.ohol.backup.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.ohol.backup.plist
launchctl kickstart gui/$(id -u)/com.ohol.backup     # run once now
tail -f ~/ohol-archive/backup.log
```

**macOS privacy (one time).** macOS keeps background jobs out of the Google Drive
folder (`~/Library/CloudStorage`). Until you allow it, each scheduled run logs
"macOS doesn't let this job read your Google Drive folder (Operation not permitted)"
and exits 1. To allow it, open System Settings > Privacy & Security > Full Disk Access,
click +, press Cmd-Shift-G and enter `/bin/bash`, then turn it on. Check with
`launchctl kickstart gui/$(id -u)/com.ohol.backup; tail ~/ohol-archive/backup.log`.
Running the script from a Terminal works without this.

**Uninstall:**
`launchctl bootout gui/$(id -u)/com.ohol.backup && rm ~/Library/LaunchAgents/com.ohol.backup.plist`

**Restore.** `deploy/restore-logs.sh <out dir> [runId ...]` extracts every
backup in timestamp order. A later copy of a live file overwrites an earlier one,
and each rotated file lands once. The result has the server's layout
(`<out dir>/logs/<runId>-<startStamp>/...`). By hand it is the same:
`for a in $(ls ohol-2*.tar.gz | sort); do tar xzf "$a" -C out; done`.

## Roll back

A hot update rolls back with `deploy/hot-update.sh rollback` (see
[Hot update](#hot-update)). That keeps the world running. A full release
rolls back like this, which restarts the world:

```sh
fly releases --image                          # past releases with their image refs
fly deploy --image registry.fly.io/artificial-selection:deployment-<id>
```

The volume is not rolled back, because world and research data persist across
releases. If a bad release corrupted data, restore a snapshot as above.

## Stop / tear down

```sh
fly machine stop <machine id>  # stop the world (the volume is still billed); fly machine start <id> brings it back
# (fly scale count 0 destroys the machine; the next deploy creates a new one on the same volume)
fly apps destroy artificial-selection   # deletes the machine and volumes: back up first
```

## Sizing: shared-cpu-1x, 1 GB

Measured on the dev machine: physical footprint from macOS `footprint`, with
the stack running for about 3 h, 4 agents and continuous mode.

| process | footprint (peak) | `ps` RSS |
| --- | --- | --- |
| OneLifeServer (world from that session) | 93 MB | 10 MB (most pages compressed) |
| agents service (`node` + tsx loader) | 171 MB (175 MB) | 50 MB |
| agents service, fresh start (local test) | – | 57 MB |

Together that is about 265 MB, with Linux and the Fly init taking roughly
another 100 MB. 1 GB leaves about 3x headroom for:
- the game server's DB caches growing with the map
- the lives book growing in memory
- tsx's esbuild transform at startup

Both processes are mostly idle. The agents service waits on LLM calls, and the
game server ticks a small world. CPU use was 1–2 % each, so a shared vCPU is
enough.

If memory climbs over weeks (check `fly ssh console -C "ps -o rss,comm -e"` or
the Fly metrics dashboard), run `fly scale memory 2048`.

On disk: the 3-hour world was 2.2 MB (`map.db` 27 KB, `playerStats.db`
640 KB, `log.txt` 584 KB), and all local agent logs were 5.7 MB. Two things
grow over time, the game's `log.txt` (about 5 MB/day at this rate, rotated
past 64 MB) and the research data, so 3 GB lasts a long time. The volume also
auto-extends to at most 10 GB once it is 80 % full.

## Estimated monthly cost (Fly, sjc)

Sources, checked 2026-11-16:
- [Fly pricing docs](https://fly.io/docs/about/pricing/): shared-cpu-1x/1GB
  costs $6.70/mo in iad/ewr, the cheapest regions. Extra RAM is $6.00/GB/mo.
  Volumes are $0.15/GB/mo provisioned. Snapshots are $0.08/GB/mo, with the
  first 10 GB free. North America egress is $0.02/GB. The shared IPv4 and
  IPv6 addresses are free.
- [fly.io/pricing](https://fly.io/pricing/): the sjc region multiplier is
  1.192 (shared-cpu-1x 256MB is $2.62 there).

| item | per month |
| --- | --- |
| shared-cpu-1x, 1 GB, always on, sjc ($6.70 × 1.192) | ≈ $7.99 |
| volume 3 GB × $0.15 | $0.45 |
| snapshots (7 daily, a few hundred MB at most; first 10 GB free) | $0 |
| egress (estimate ~20 GB: site assets + SSE viewers, × $0.02) | ≈ $0.40 |
| **total** | **≈ $9 / month** |

With 2 GB RAM, the machine costs ($2.19 + 1.75 GB × $6) × 1.192 ≈ $15.13, for
about $16/month in total.

The app needs no dedicated IPv4 ($2/mo). It is HTTP-only, and the game port is
not exposed. You would only need one to let human OHOL clients join over raw
TCP, which would also require a `[[services]]` block for 8005.

**OpenRouter LLM spend is separate and is likely the bigger cost.** Cap it with
`DAILY_COST_USD`.

## Local test (no Docker)

start.sh takes its paths from the environment, so it runs against a local
build on spare ports:

```sh
export DATA_DIR=/tmp/as-flytest/data OHOL_BUILD=$PWD/.ohol-build \
  SERVER_DIR=$PWD/server AGENTS_DIR=$PWD/agents VIEWER_DIST=$PWD/viewer/dist \
  GAME_PORT=8006 PORT=8898 OPENROUTER_API_KEY=... AGENT_COUNT=2
deploy/start.sh
```

start.sh refuses to start if `GAME_PORT` is already taken.

`deploy/test/supervisor-restart.sh` runs the restart scenarios end to end on
spare ports (game 8016, API 8896, fake LLM 8797), with `.ohol-build` and the
fake LLM, so no paid calls are made. It takes about a minute. The scenarios:
- SIGKILL the agents service;
- SIGUSR1 to the supervisor;
- a hot update in local mode (`HOT_UPDATE_LOCAL=1`), then a rollback;
- a crash-looping override;
- a stale override.

After each scenario, `supervisor-restart.sh` checks four things:
- the run id is the same;
- every character that was alive is alive again with the same player id and
  an older age;
- its life record is open and valid, with no new life, birth or death;
- the event seq continued and the game-server pid is unchanged.

`deploy/test/world-regen.sh` tests world regeneration in about 6 s, with a
fake game server and fake agents (no OHOL build, no LLM). It covers:
- a regeneration;
- a stray SIGUSR2;
- a crash after the commit;
- a crash before the commit.
