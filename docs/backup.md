# Off-site backup of run data (BACKUP=hf)

A run's logs live on the machine running the world (on Fly the `/data` volume). The laptop job
(`deploy/backup-logs.sh`, deploy/README.md "Log backups") only runs while the laptop is awake. With `BACKUP=hf` the
world backs itself up to a private Hugging Face dataset repo, with no laptop involved.

Code: `agents/src/backup/` (`backup.ts` the cycle and the manifest, `hub.ts` the Hub client, `restore.ts`, `settings.ts`),
`agents/src/tools/backup.ts` (the command line), tests in `agents/src/backup/backup.test.ts` against a fake Hub
(`fakehub.ts`).

## How it runs

`deploy/study/run-world.sh` starts the uploader next to the world when `BACKUP=hf`, like the distress monitor: its own
process from the same clean environment, under `nice -n 19`, with a 256 MB heap
(`NODE_OPTIONS=--max-old-space-size=256`), restarted 60 s after it exits, stopped with the world. Its output goes to
`LOG_DIR/backup.out`. It reads the run's files and writes only its own manifest, status and staging copies under
`LOG_DIR/research/backup/`. If it fails, the game goes on. It never blocks the world: it reads files with their own
handles and holds at most one staged file in memory (regular files of a few MB; large files are read in parts).

One cycle every `BACKUP_EVERY_MIN` (30):

1. On the first cycle of a process: the repo must exist and be **private**; a public repo stops the backup, with an alert.
2. Scan `LOG_DIR`:
   - the run dirs of this `RUN_ID` (`<runId>-<stamp>/`, every run started from it: `<RUN_ID>-r<n>-<id>`);
   - `research/` (lives snapshot and journal, interventions, the monitor's state, tail and outbox, current-run, the
     per-agent memories, ...), except `research/backup/`;
   - the top-level `.json` / `.jsonl` files (`inventions.jsonl`, `story.jsonl`).
3. Upload, in commits of at most 40 files:
   - **rotated logs** (`llm.<stamp>.jsonl`, any rotated file: closed, never written again) gzipped, once;
   - **the big live logs** `llm.jsonl`, `events.jsonl`, `positions.jsonl` as numbered chunks of their new complete
     lines, gzipped (`<file>.chunks/g<generation>-<n>.jsonl.gz`, at most `BACKUP_CHUNK_MAX_MB` before compression per
     chunk); an unfinished last line waits for the next cycle. So at most one cycle of data is ever unbacked. When the
     live file rotates (a new inode), the next chunks are generation g+1; once the rotated file is up, the previous
     generation's chunks are deleted from the repo in the same commit (they are the same bytes);
   - **every other file** (settings.json, serving.json, adapters.jsonl, outages.jsonl, lives.jsonl, genomes.jsonl, the
     life logs `lives/<id>.jsonl`, prompts, the research files) whole, when its size or time changed and its bytes did;
   - **the game world** every `BACKUP_WORLD_EVERY_MIN` (60): the map and player databases and map state from
     `WORLD_DIR` (deploy/start.sh `WORLD_FILES`, plus the curse, trust and family-name files) as one
     `world/world-snapshot.tar.gz` that replaces the previous one. The server keeps writing while it is read, so a
     snapshot is for auditing and a careful restart, not a guaranteed consistent copy.
4. Write each run's part of the manifest to `<runId>/backup-manifest.json`.
5. Verify: list the repo and compare every manifest entry (size, and the LFS sha256 or the git blob id). A file missing
   or different is forgotten and uploaded again next cycle (a chunk is cut again from the live file when it still holds
   those bytes); an alert says how many.

Repo layout:

```
<runId>/logs/<path under LOG_DIR>           whole files as they are
<runId>/logs/<run dir>/<rotated>.jsonl.gz   rotated logs, gzipped
<runId>/logs/<run dir>/llm.jsonl.chunks/g1-000001.jsonl.gz ...
<runId>/world/world-snapshot.tar.gz
<runId>/backup-manifest.json
```

Files are committed through the Hub's commit API; gzipped and large files go through Git LFS (the Hub's preupload call
decides), with basic or multipart upload and verify. Every request is retried with backoff (2 s, 8 s, 32 s; `Retry-After`
on 429). About 3 GB a day of logs at 36 agents become roughly 0.3-0.5 GB a day on the Hub.

## The manifest and the log retention

`LOG_DIR/research/backup/manifest.json` lists every uploaded file: remote path, local path, kind, uploaded size and
sha256, the local bytes it holds (size and sha256, before compression), the chunk's byte range and generation, when it
was uploaded and last verified. It is written after every commit.

With `BACKUP=hf` the log cap (`LOG_MAX_TOTAL_MB`, agents/src/events.ts) deletes only rotated files the manifest lists as
verified with their current size (`backedUpChecker`). When the cap is reached but the old files are not backed up, it
deletes nothing, and the run alerts (at most hourly). The uploader itself never deletes a local file. With `BACKUP=off`
the cap behaves as before.

## Failures and alerts

Through the run's alert chain (`agents/src/runalert.ts`: the mail chain and `research/interventions.jsonl`), each repeated
at most every 6 hours while the problem lasts:

- `BACKUP_ALERT_FAILED_CYCLES` (3) failed cycles in a row;
- more than `BACKUP_ALERT_UNBACKED_MB` (1024) of run files not yet verified on the Hub;
- files missing or different on the Hub (found by the check, uploaded again);
- the repo is public;
- the log cap reached with only unbacked old files left (from the world process).

Status: `/api/state` `stats.backup` (from `research/backup/status.json`): `lastSuccessAt`, `lastAttemptAt`,
`lastError`, `consecutiveFailures`, `filesBackedUp`, `bytesBackedUp` (local bytes), `remoteBytes`, `unbackedBytes`,
`unbackedFiles`, `lastVerify {at, checked, missing}`, `lastWorldAt`.

## Settings

All in `deploy/study/shared.env` (both arms; study-diff compares them as `config.backup.*`):

| setting | default | what |
| --- | --- | --- |
| `BACKUP` | `off` | `off` or `hf`. The study sets `hf`. study-diff refuses `off` unless `ALLOW_NO_BACKUP=1` |
| `BACKUP_HF_OWNER` | (none) | the Hub account or organisation that owns the repo. shared.env has `FILL_AT_STAGING`; the start refuses it |
| `BACKUP_HF_REPO` | (none) | the dataset's name (`ohol-study-logs`); a value with a `/` is the whole `<owner>/<name>` |
| `BACKUP_HF_ENDPOINT` | `https://huggingface.co` | the Hub |
| `BACKUP_EVERY_MIN` | 30 | minutes between cycles |
| `BACKUP_WORLD_EVERY_MIN` | 60 | minutes between world snapshots |
| `BACKUP_ALERT_UNBACKED_MB` | 1024 | alert above this many MB not backed up |
| `BACKUP_ALERT_FAILED_CYCLES` | 3 | alert after this many failed cycles in a row |
| `BACKUP_CHUNK_MAX_MB` | 64 | the largest piece of a live file per chunk, before compression |
| `ALLOW_NO_BACKUP` | 0 | 1 = a start with `BACKUP=off` is accepted |
| `HF_TOKEN_FILE` | (none) | in each arm file: the file holding the token (Fly: `/run/secrets/hf_token` from the secret `HF_TOKEN_B64`) |

The token is only ever in that file: never in a setting, the environment, a command line, a log or settings.json (which
records `HF_TOKEN_FILE` as set or unset). `launch-checks.sh` refuses to start with `BACKUP=hf` while the owner is
`FILL_AT_STAGING`, when the token file is missing or empty, or when `tools/backup.ts check` finds the repo missing,
unreadable with the token, or public.

## Commands

```sh
cd agents
# the environment as run-world.sh builds it (BACKUP*, RUN_ID, LOG_DIR, WORLD_DIR, HF_TOKEN_FILE)
npx tsx src/tools/backup.ts check      # settings, token file, repo exists and is private
npx tsx src/tools/backup.ts once       # one cycle now
npx tsx src/tools/backup.ts watch      # what run-world.sh runs
```

**Restore** a run into a directory and check it against its manifest:

```sh
cd agents
BACKUP_HF_REPO=<owner>/ohol-study-logs HF_TOKEN_FILE=~/.config/ohol/hf_token \
  npx tsx src/tools/backup.ts restore --run <runId> --out ~/ohol-restore/<runId>
```

It downloads `<runId>/` to `<out>/hub/`, checks every file against `backup-manifest.json` (size and sha256), and rebuilds
the run's files under `<out>/restored/` with their paths under `LOG_DIR`: rotated files gunzipped and checked against the
original's sha256, each live file joined from its chunks (each chunk checked, the byte ranges contiguous), whole files
copied, and `world/world-snapshot.tar.gz`. Chunks of an older generation whose rotated file was not up yet become
`<file>.g<n>.partial`. It prints `RESTORE OK` or each problem and exits 1. Read access is enough (a read token works).

## Staging

See deploy/README.md, "Off-site backup (staging checklist)".

## What the tests cover, and what they can't

The tests run the uploader against a fake Hub: the first upload, incremental chunks, a rotation (the rotated file once,
its chunks deleted in the same commit), the check finding missing files and re-uploading them, failed cycles and their
alert, the unbacked alert, a public repo refused, multipart LFS and paged listings, the retention deleting only backed-up
files, and a restore checked against the manifest (including a tampered file). The real Hub's responses (preupload
modes, LFS batch and multipart headers, rate limits, the tree listing's paging) follow huggingface_hub's client but are
untested against huggingface.co until staging: run `backup.ts check` and one `backup.ts once` against the real repo, then
a `restore`, before relying on it.
