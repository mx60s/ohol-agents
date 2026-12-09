#!/usr/bin/env bash
# The study launch's tree checks (deploy/study/run-world.sh runs this before a world starts; also testable alone):
#
#   deploy/study/launch-checks.sh <repo> <server build dir> <app root>
#
# Prints the commit that would run and the patch-list digest ("commit <sha>", "patches <sha>") and exits 0, or
# explains the refusal and exits 1:
# - <repo> is a git checkout with uncommitted changes (no bypass), or neither a checkout nor an image with a
#   STUDY_COMMIT file;
# - a hot-update override exists at <app root>/current (start.sh would run it instead of <repo>);
# - no game server at <build>/OneLife/server/OneLifeServer, or it was not built from <repo>/server/patches
#   (server/build.sh writes the list it applied to <build>/OneLife/server/mtsPatches.txt), or the binary's sha256
#   is not the "binary" line of that list (the list is written only after a successful build);
# - the control arm has a fixed adapter (CUT_ARM=control, ADAPTER_NAME=CONTROL_ADAPTER) and a pod does not serve exactly
#   the pinned build (ADAPTER_SOURCE, ADAPTER_EXPECT_B_SHA256, ADAPTER_EXPECT_SCALE: shared.env's CONTROL_ADAPTER_SOURCE,
#   CONTROL_ADAPTER_EXPECT_*), the local manifest (ADAPTER_MANIFEST, default ~/ohol-traits/adapters/manifest.json,
#   when it exists) disagrees with the pins or its entry is not "final" (a candidate only with ADAPTER_ALLOW_CANDIDATE=1),
#   the name does not change the model's output, a year-line reply through it begins with "{", or the run a start would
#   resume (ADAPTER_LOG_DIR, ADAPTER_NEW_RUN) recorded another adapter (agents/src/tools/adapter-probe.ts);
# - STUDY_ENV_FILES is given (run-world.sh) and the run a start would resume was started with other play settings
#   (study-config.ts resume-check), or an ordinary decision, a thinking turn or a life summary does not work as
#   configured against a pod (mode-probe.ts);
# - the control arm has no fixed adapter (CONTROL_ADAPTER unset: plain base; the output says the adapter probe was
#   skipped) and the run a start would resume was started with one (adapter-probe.ts --none);
# - the mixed arm (CUT_ARM=mixed) has no pinned adapter identity (MIXED_POLES_B_SHA256, MIXED_A0_SHA256,
#   MIXED_SCALING_VERSION, MIXED_SCALING_SHA256, with MIXER_SET as CUT_MIXER_SET), or a pod's mixer and vLLM worker don't
#   report exactly that identity (all poles attached with the pinned B hashes, the pinned A0, the dense path on with its
#   canary passing, no base adapters, dual stream off, the pinned scaling spec), or the behavioural probes through the
#   real request path fail (zero genome = base, a strong pole differs from base, two genomes differ, the returned weights
#   equal the spec's rule, an over-cap genome comes back scaled), or the run a start would resume recorded another
#   identity (agents/src/tools/mixed-probe.ts);
# - LLM_BASE_URL or LLM_PODS (CUT_BASE, CUT_PODS) still carry a placeholder pod id (CONTROL_POD_n, MIXED_POD_n);
# - a mail file named in the arm file (MAIL_SMTP_USER_FILE, MAIL_SMTP_PASS_FILE, MAIL_ALERT_EMAIL_TO_FILE) is missing or empty;
# - BACKUP=hf and the backup repo's owner is still FILL_AT_STAGING, HF_TOKEN_FILE is missing or empty, or the repo does not
#   exist, can't be read with the token, or is public (agents/src/tools/backup.ts check);
# - the world dir (WORLD_CHECK_DIR) holds a game world while no run of this RUN_ID is being resumed, or its terrain seed
#   differs from MAP_SEED;
# - LLM_THINK_CUT is sentence or paragraph (THINK_CUT=...) and the cut's two steps fail against the configured pods
#   (agents/src/tools/cut-probe.ts; in the control arm on the adapter's model name).
set -euo pipefail
# the tag at the end of a probe's verdict line, for launch-park.sh: a probe exits 75 when every failure was "could not
# reach / not ready / timed out" (agents/src/tools/probe-exit.ts): [transient], checked again in place; any other failure
# means it reached the service and the answer was wrong (identity, hash, mode, scaling, a refused key): [config], parked
# after three in a row
probe_tag() { if [ "${1:-1}" = 75 ]; then echo "[transient]"; else echo "[config]"; fi; }
repo="$1"; build="$2"; app_root="$3"
# the alert mail's files (run-world.sh passes the arm's SMTP_USER_FILE, SMTP_PASS_FILE, ALERT_EMAIL_TO_FILE as MAIL_*):
# each one set must exist and not be empty, or the run's alerts would silently reach nobody
for kv in "SMTP_USER_FILE=${MAIL_SMTP_USER_FILE:-}" "SMTP_PASS_FILE=${MAIL_SMTP_PASS_FILE:-}" "ALERT_EMAIL_TO_FILE=${MAIL_ALERT_EMAIL_TO_FILE:-}"; do
  k="${kv%%=*}"; f="${kv#*=}"
  [ -z "$f" ] && continue
  f="${f/#\~/$HOME}"
  if [ ! -s "$f" ]; then
    echo "$k=$f is missing or empty: the alerts would reach nobody (on Fly: set the secret ${k%_FILE}_B64; locally: write the file), or set MONITOR_EMAIL=file with ALLOW_FILE_ONLY_ALERTS=1" >&2
    exit 1
  fi
done
# an old game world would be reused silently: with no run of this RUN_ID being resumed (LOG_DIR/research/current-run.json
# not this RUN_ID's, halted, or NEW_RUN=1) the world dir must hold no game world (map.db, playerSaves.txt, any .db); and a
# world whose terrain seed (biomeRandSeed.txt) differs from MAP_SEED is refused in any case. run-world.sh passes
# WORLD_CHECK_DIR (WORLD_DIR), WORLD_MAP_SEED (MAP_SEED), WORLD_RUN_ID (RUN_ID), ADAPTER_LOG_DIR (LOG_DIR), ADAPTER_NEW_RUN.
if [ -n "${WORLD_CHECK_DIR:-}" ]; then
  wd="${WORLD_CHECK_DIR/#\~/$HOME}"
  resuming=0
  cur="${ADAPTER_LOG_DIR/#\~/$HOME}/research/current-run.json"
  if [ "${ADAPTER_NEW_RUN:-0}" != 1 ] && [ -n "${ADAPTER_LOG_DIR:-}" ] && [ -s "$cur" ] && [ -n "${WORLD_RUN_ID:-}" ]; then
    prev="$(tr -d '\n' < "$cur" | sed -n 's/.*"runId" *: *"\([^"]*\)".*/\1/p')"
    if [ "${prev#"$WORLD_RUN_ID"-}" != "$prev" ] && ! tr -d '\n' < "$cur" | grep -Eq '"halted" *: *true'; then resuming=1; fi
  fi
  if [ -d "$wd" ]; then
    if [ -n "${WORLD_MAP_SEED:-}" ] && [ -s "$wd/biomeRandSeed.txt" ] && [ "$(tr -s ' \n' ' ' < "$wd/biomeRandSeed.txt" | sed 's/ *$//')" != "$WORLD_MAP_SEED" ]; then
      echo "the game world in $wd has terrain seed $(tr -s ' \n' ' ' < "$wd/biomeRandSeed.txt"), not MAP_SEED=$WORLD_MAP_SEED: refusing to play on other land. Move the world aside (mv $wd $wd.old-\$(date +%Y%m%d%H%M); on Fly: fly ssh console -a <the world's app> -C 'mv $wd $wd.old'), then start again" >&2
      exit 1
    fi
    if [ "$resuming" = 0 ]; then
      found="$( (cd "$wd" && ls -1 map.db playerSaves.txt *.db 2>/dev/null || true) | sort -u | tr '\n' ' ')"
      if [ -n "$found" ]; then
        echo "$wd already holds a game world ($found) but no run of RUN_ID=${WORLD_RUN_ID:-?} is being resumed: a new run would play on that old map, its graves and saved characters. Move the world aside (mv $wd $wd.old-\$(date +%Y%m%d%H%M); on Fly: fly ssh console -a <the world's app> -C 'mv $wd $wd.old'), then start again" >&2
        exit 1
      fi
    fi
  fi
fi
# a pod id left as the placeholder (CONTROL_POD_1, MIXED_POD_1 in the arm files, PILOT_POD_1 in pilot.env: filled at
# staging) refuses the start
if printf '%s %s' "${CUT_BASE:-}" "${CUT_PODS:-}" | grep -Eq '(CONTROL|MIXED|PILOT)_POD_[0-9]+'; then
  echo "the settings still have a placeholder pod id (CONTROL_POD_n / MIXED_POD_n / PILOT_POD_n in LLM_BASE_URL or LLM_PODS): fill in the serving pod's id first" >&2
  exit 1
fi
# the off-site backup (BACKUP=hf; run-world.sh passes BACKUP, BACKUP_HF_OWNER, BACKUP_HF_REPO, BACKUP_HF_ENDPOINT,
# HF_TOKEN_FILE): the owner filled in, the token file there, and the repo existing and private (tools/backup.ts check).
# BACKUP=off without ALLOW_NO_BACKUP=1 is refused earlier, by study-diff
if [ "${BACKUP:-off}" = hf ]; then
  own="${BACKUP_HF_OWNER:-}"; rp="${BACKUP_HF_REPO:-}"
  case "$rp" in */*) own="${rp%%/*}" ;; esac
  if [ -z "$own" ] || [ "$own" = FILL_AT_STAGING ]; then
    echo "BACKUP=hf but BACKUP_HF_OWNER is not filled in (FILL_AT_STAGING in shared.env): set the Hub account that owns the backup repo (deploy/README.md, staging checklist)" >&2
    exit 1
  fi
  tf="${HF_TOKEN_FILE:-}"; tf="${tf/#\~/$HOME}"
  if [ -z "$tf" ] || [ ! -s "$tf" ]; then
    echo "BACKUP=hf but HF_TOKEN_FILE (${HF_TOKEN_FILE:-unset}) is missing or empty (on Fly: set the secret HF_TOKEN_B64; locally: write the file)" >&2
    exit 1
  fi
  rc=0
  out="$(cd "${CUT_PROBE_DIR:-$repo/agents}" && BACKUP="$BACKUP" BACKUP_HF_OWNER="${BACKUP_HF_OWNER:-}" BACKUP_HF_REPO="${BACKUP_HF_REPO:-}" \
      BACKUP_HF_ENDPOINT="${BACKUP_HF_ENDPOINT:-}" HF_TOKEN_FILE="$tf" OHOL_NO_DOTENV=1 npx tsx src/tools/backup.ts check 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | sed 's/^/[backup-check] /' >&2
    echo "the backup repo can't be used (backup-check above): refusing to start $(probe_tag "$rc")" >&2
    exit 1
  fi
  printf '%s\n' "$out" | tail -1 | sed 's/^/[backup-check] /' >&2
fi
sha() { (sha256sum 2>/dev/null || shasum -a 256) | cut -d' ' -f1; }

if git -C "$repo" rev-parse HEAD >/dev/null 2>&1; then
  commit="$(git -C "$repo" rev-parse HEAD)"
  if [ -n "$(git -C "$repo" status --porcelain)" ]; then
    echo "uncommitted changes in $repo: commit them; a study world runs only a recorded commit" >&2
    exit 1
  fi
elif [ -s "$repo/STUDY_COMMIT" ]; then
  commit="$(tr -d '[:space:]' < "$repo/STUDY_COMMIT")"
  echo "[launch-checks] no git checkout at $repo: running commit $commit from $repo/STUDY_COMMIT (written when the image was built)" >&2
else
  echo "neither a git checkout nor a STUDY_COMMIT file at $repo: can't tell which commit would run" >&2
  exit 1
fi

if [ -e "$app_root/current" ] || [ -L "$app_root/current" ]; then
  echo "a hot-update override exists at $app_root/current: start.sh would run it instead of $repo; remove it first" >&2
  exit 1
fi

want="$( (cd "$repo/server/patches" && for p in *.patch; do printf '%s  %s\n' "$(sha < "$p")" "$p"; done) )"
# the pinned sources (server/sources.env): the build records the commits it checked out beside the patch list
src_want="$( . "$repo/server/sources.env" 2>/dev/null; printf 'source minorGems %s\nsource OneLife %s\nsource OneLifeData7 %s\n' "${MINORGEMS_COMMIT:-}" "${ONELIFE_COMMIT:-}" "${DATA_COMMIT:-}")"
if ! printf '%s\n' "$src_want" | grep -Eq '^source OneLife [0-9a-f]{40}$' || ! printf '%s\n' "$src_want" | grep -Eq '^source minorGems [0-9a-f]{40}$' || ! printf '%s\n' "$src_want" | grep -Eq '^source OneLifeData7 [0-9a-f]{40}$'; then
  echo "server/sources.env does not pin every game server source by a 40-hex commit (FILL AT STAGING?): refusing to start" >&2
  exit 1
fi
want="$(printf '%s\n%s' "$want" "$src_want")"
n="$(printf '%s\n' "$want" | wc -l | tr -d ' ')"
have="$build/OneLife/server/mtsPatches.txt"
if [ ! -x "$build/OneLife/server/OneLifeServer" ]; then
  echo "no game server at $build/OneLife/server/OneLifeServer: build it with server/build.sh $build" >&2
  exit 1
fi
if [ ! -s "$have" ] || [ "$(grep -v -e '^digest ' -e '^binary ' "$have")" != "$want" ]; then
  echo "the game server at $build was not built from this checkout's patches and pinned sources (server/patches, server/sources.env; no or different $have): rebuild with server/build.sh $build" >&2
  exit 1
fi
# the list is written after a successful build with the binary's digest: an old binary beside a new list
# (a failed rebuild) or a binary replaced afterwards doesn't match
listed="$(sed -n 's/^binary //p' "$have")"
if [ -z "$listed" ] || [ "$listed" != "$(sha < "$build/OneLife/server/OneLifeServer")" ]; then
  echo "the game server binary at $build/OneLife/server/OneLifeServer is not the one $have was written for (${listed:+digest differs}${listed:-no binary digest: built before this check}): rebuild with server/build.sh $build" >&2
  exit 1
fi
# the control arm's fixed adapter (run-world.sh passes the CONTROL_ADAPTER* settings as ADAPTER_*): every pod must serve
# exactly the pinned build; see adapter-probe.ts for the whole list. ADAPTER_PROBE_DIR: the agents dir to run the probe
# from (default <repo>/agents).
cut_model=""
if [ "${CUT_ARM:-}" = control ] && [ -n "${ADAPTER_NAME:-}" ]; then
  probe_dir="${ADAPTER_PROBE_DIR:-${CUT_PROBE_DIR:-$repo/agents}}"
  rc=0
  out="$(cd "$probe_dir" && OHOL_NO_DOTENV=1 npx tsx src/tools/adapter-probe.ts --base "${CUT_BASE:-}" ${CUT_PODS:+--pods "$CUT_PODS"} \
      --key-file "${CUT_KEY_FILE:-}" --name "$ADAPTER_NAME" --source "${ADAPTER_SOURCE:-}" \
      --expect-b-sha256 "${ADAPTER_EXPECT_B_SHA256:-}" --expect-scale "${ADAPTER_EXPECT_SCALE:-}" --allow-candidate "${ADAPTER_ALLOW_CANDIDATE:-0}" \
      --manifest "${ADAPTER_MANIFEST-$HOME/ohol-traits/adapters/manifest.json}" ${ADAPTER_LOG_DIR:+--log-dir "$ADAPTER_LOG_DIR"} \
      --new-run "${ADAPTER_NEW_RUN:-0}" --year-thinking "${ADAPTER_YEAR_THINKING:-1}" --think-budget "${ADAPTER_THINK_BUDGET:-600}" 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | sed 's/^/[adapter-probe] /' >&2
    echo "CONTROL_ADAPTER=$ADAPTER_NAME (${ADAPTER_SOURCE:-}), but the pods don't serve it as pinned (adapter-probe above): refusing to start the control $(probe_tag "$rc")" >&2
    exit 1
  fi
  printf '%s\n' "$out" | grep -E '^(pinned|manifest|no manifest|run |NEW_RUN|ADAPTER PROBE)' | sed 's/^/[adapter-probe] /' >&2
  cut_model="$ADAPTER_NAME"
elif [ "${CUT_ARM:-}" = control ]; then
  # no fixed adapter: the control arm runs plain base. The pods are not probed for an adapter (said in the launch output);
  # a run being resumed must also have been started without one
  probe_dir="${ADAPTER_PROBE_DIR:-${CUT_PROBE_DIR:-$repo/agents}}"
  rc=0
  out="$(cd "$probe_dir" && OHOL_NO_DOTENV=1 npx tsx src/tools/adapter-probe.ts --none 1 ${ADAPTER_LOG_DIR:+--log-dir "$ADAPTER_LOG_DIR"} \
      --new-run "${ADAPTER_NEW_RUN:-0}" 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | sed 's/^/[adapter-probe] /' >&2
    echo "CONTROL_ADAPTER is unset, but the run being resumed was started with one (adapter-probe above): refusing to start the control" >&2
    exit 1
  fi
  printf '%s\n' "$out" | sed 's/^/[adapter-probe] /' >&2
fi
# the mixed arm's pinned adapter identity and behaviour (run-world.sh passes shared.env's MIXED_* settings): every pod must
# serve exactly the pinned build, and personality adapters must reach the model through the mixer; see mixed-probe.ts.
# It runs before the resume check and mode-probe, so a pod that serves other files is refused before anything plays on it.
# The run a start would resume is compared here only without STUDY_ENV_FILES (with them, resume-check below compares
# mixedIdentity with the same rule). MIXED_PROBE_DIR: the agents dir to run the probe from (default <repo>/agents).
if [ "${CUT_ARM:-}" = mixed ]; then
  probe_dir="${MIXED_PROBE_DIR:-${CUT_PROBE_DIR:-$repo/agents}}"
  if [ -z "${MIXED_POLES_B_SHA256:-}" ]; then
    echo "STUDY_ARM=mixed without a pinned adapter identity (MIXED_POLES_B_SHA256 and the other MIXED_* settings in shared.env): refusing to start the mixed arm" >&2
    exit 1
  fi
  rc=0
  out="$(cd "$probe_dir" && OHOL_NO_DOTENV=1 npx tsx src/tools/mixed-probe.ts ${CUT_PODS:+--pods "$CUT_PODS"} \
      ${CUT_BASE:+--base "$CUT_BASE"} ${MIXER_URL:+--mixer "$MIXER_URL"} --key-file "${CUT_KEY_FILE:-}" --mixer-key-file "${CUT_MIXER_KEY_FILE:-}" \
      --set "${CUT_MIXER_SET:-}" --poles-b-sha256 "$MIXED_POLES_B_SHA256" --a0-sha256 "${MIXED_A0_SHA256:-}" \
      --scaling-version "${MIXED_SCALING_VERSION:-}" --scaling-sha256 "${MIXED_SCALING_SHA256:-}" --isolation-audit "${MIXED_ISOLATION_AUDIT:-0}" \
      ${STUDY_ENV_FILES:+--no-resume-check 1} ${ADAPTER_LOG_DIR:+--log-dir "$ADAPTER_LOG_DIR"} --new-run "${ADAPTER_NEW_RUN:-0}" 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | sed 's/^/[mixed-probe] /' >&2
    echo "the pods don't serve the mixed arm's pinned adapter identity, or adapters don't reach the model (mixed-probe above): refusing to start the mixed arm $(probe_tag "$rc")" >&2
    exit 1
  fi
  printf '%s\n' "$out" | sed 's/^/[mixed-probe] /' >&2
fi
# the world's play settings (STUDY_ENV_FILES, "shared.env:arm.env" from run-world.sh): the run a start would resume must
# have been started with the same thinking, reply and danger settings and control adapter (study-config.ts
# resume-check), and the model modes the agents use must work against every pod through the agents' own client code
# (mode-probe.ts: an ordinary decision, a thinking turn, a life summary; in the mixed arm on the launch probe agent
# "launch-probe:<pod>", the mixed probe's G1 genome, deleted again afterwards). resume-check covers the mixed arm's
# pinned identity too (mixedIdentity in RESUME_FIELDS)
if [ -n "${STUDY_ENV_FILES:-}" ]; then
  probe_dir="${CUT_PROBE_DIR:-$repo/agents}"
  rc=0
  out="$(cd "$probe_dir" && OHOL_NO_DOTENV=1 npx tsx src/tools/study-config.ts resume-check "$STUDY_ENV_FILES" 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | sed 's/^/[resume-check] /' >&2
    echo "the run being resumed was started with other settings (resume-check above): refusing to start" >&2
    exit 1
  fi
  printf '%s\n' "$out" | grep -E '^RESUME CHECK' | sed 's/^/[resume-check] /' >&2
  rc=0
  out="$(cd "$probe_dir" && OHOL_NO_DOTENV=1 npx tsx src/tools/mode-probe.ts --env-files "$STUDY_ENV_FILES" 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | sed 's/^/[mode-probe] /' >&2
    echo "the agents' model calls don't work as configured against the pods (mode-probe above): refusing to start $(probe_tag "$rc")" >&2
    exit 1
  fi
  printf '%s\n' "$out" | sed 's/^/[mode-probe] /' >&2
fi
# the sentence / paragraph thinking cut: both of its steps must work against the configured pods (through whatever
# proxy the world uses) before a world starts. run-world.sh passes the arm's settings: THINK_CUT (LLM_THINK_CUT),
# CUT_BASE (LLM_BASE_URL), CUT_PODS (LLM_PODS), CUT_KEY_FILE (LLM_API_KEY_FILE), CUT_IDLE_S (LLM_THINK_CUT_IDLE_S),
# CUT_ARM (STUDY_ARM; mixed: an adapter model is probed through each pod's mixer), CUT_MIXER_KEY_FILE (MIXER_API_KEY_FILE),
# CUT_MIXER_SET (MIXER_SET).
# CUT_PROBE_DIR: the agents dir to run the probe from (default <repo>/agents).
if [ -n "${THINK_CUT:-}" ] && [ "$THINK_CUT" != hard ]; then
  probe_dir="${CUT_PROBE_DIR:-$repo/agents}"
  rc=0
  out="$(cd "$probe_dir" && OHOL_NO_DOTENV=1 npx tsx src/tools/cut-probe.ts --base "${CUT_BASE:-}" ${CUT_PODS:+--pods "$CUT_PODS"} \
      --key-file "${CUT_KEY_FILE:-}" --idle-s "${CUT_IDLE_S:-60}" ${CUT_ARM:+--arm "$CUT_ARM"} ${cut_model:+--model "$cut_model"} \
      ${CUT_MIXER_KEY_FILE:+--mixer-key-file "$CUT_MIXER_KEY_FILE"} ${CUT_MIXER_SET:+--mixer-set "$CUT_MIXER_SET"} 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | sed 's/^/[cut-probe] /' >&2
    echo "LLM_THINK_CUT=$THINK_CUT, but the thinking cut's two steps don't work against the configured pods (cut-probe above): refusing to start $(probe_tag "$rc")" >&2
    exit 1
  fi
  printf '%s\n' "$out" | tail -1 | sed 's/^/[cut-probe] /' >&2
fi
echo "commit $commit"
echo "patches $(printf '%s\n' "$want" | sha)"
