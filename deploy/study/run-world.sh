#!/usr/bin/env bash
# Start one civilisation of the study from a clean environment: nothing from the calling shell reaches the
# world except the AMBIENT allow-list below; every other variable comes from deploy/study/shared.env, then
# <arm>.env (values taken literally, not shell-parsed, so JSON and spaces are safe). Then deploy/start.sh
# (game server + agents service). The agents service records the run's full effective settings, commit and
# server binary digest in <run dir>/settings.json; compare two worlds with
#   (cd agents && npx tsx src/tools/study-config.ts runs <run dir A>/settings.json <run dir B>/settings.json)
#
#   deploy/study/run-world.sh mixed|control [--check | --print-env]
#   EXTRA_ENV_FILE=deploy/study/pilot.env deploy/study/run-world.sh control      # a third file on top (a pilot run)
#   EXTRA_ENV_FILE=deploy/study/pilot.env:deploy/study/fly-pilot.env ...         # several, in order (the pilot on Fly)
#
# EXTRA_ENV_FILE (read from the calling shell, the only setting that is): a settings file (or several, ":"-separated) inside this checkout loaded
# after the arm file, so it may change anything (docs/pilot.md). study-diff applies it to both arms, the resume check
# and the mode probe read it, its contents go into STUDY_SETTINGS_SHA256 and the world's environment records
# EXTRA_ENV_FILE=<path>, so settings.json shows a run started with it.
#
# --check: only the arm check (npm run study-diff). --print-env: print the environment the world would get
# (key variables as set/unset) and exit. The arm check always runs first; a failure stops the start. A
# checkout with uncommitted changes is refused (the recorded commit must be what runs; no bypass), and so is a
# hot-update override or a game server not built from this checkout's patches. start.sh is pointed at this
# checkout ($REPO) for the agents, the viewer and the server scripts. With STUDY_MONITOR=1 the distress monitor runs next to the world as its own supervised
# process (see below).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
arm="${1:-}"
mode="${2:-}"
[ "$arm" = mixed ] || [ "$arm" = control ] || { echo "usage: $0 mixed|control [--check|--print-env]" >&2; exit 2; }

# EXTRA_ENV_FILE may name several files separated by ":" (loaded in that order, each inside this checkout): a pilot on
# Fly is EXTRA_ENV_FILE=deploy/study/pilot.env:deploy/study/fly-pilot.env (the pilot's play settings, then the host's
# paths and secret files). $extra is the colon-joined list of absolute paths, $extras the same as an array.
extras=()
if [ -n "${EXTRA_ENV_FILE:-}" ]; then
  IFS=: read -r -a parts <<< "$EXTRA_ENV_FILE"
  for f in ${parts[@]+"${parts[@]}"}; do
    [ -z "$f" ] && continue
    case "$f" in /*) ;; *) f="$(pwd)/$f" ;; esac
    [ -f "$f" ] || { echo "EXTRA_ENV_FILE=$EXTRA_ENV_FILE: no such file: $f" >&2; exit 2; }
    f="$(cd "$(dirname "$f")" && pwd)/$(basename "$f")"
    # inside this checkout only: the clean-tree check then covers it, so the recorded commit says what ran
    case "$f" in "$REPO"/*) ;; *) echo "EXTRA_ENV_FILE=$f is outside $REPO: put it in the checkout (deploy/study/) and commit it" >&2; exit 2 ;; esac
    extras+=("$f")
  done
fi
extra="$(IFS=:; echo "${extras[*]-}")"
(cd "$REPO/agents" && npx tsx src/tools/study-config.ts diff ${extra:+--extra "$extra"} >&2) || { echo "study-diff failed: not starting" >&2; exit 1; }
[ "$mode" = --check ] && exit 0

# what the calling shell may pass through: process plumbing only, nothing that changes play
AMBIENT=(PATH HOME USER LOGNAME LANG LC_ALL TZ TMPDIR SHELL TERM)
vars=()
for k in "${AMBIENT[@]}"; do
  if [ -n "${!k:-}" ]; then vars+=("$k=${!k}"); fi
done

load() {
  local f="$1" line k v
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "$line" ] && continue
    [ "${line:0:1}" = "#" ] && continue
    k="${line%%=*}"; v="${line#*=}"
    if [[ "$v" =~ ^\"(.*)\"$ ]] || [[ "$v" =~ ^\'(.*)\'$ ]]; then v="${BASH_REMATCH[1]}"; fi
    vars+=("$k=$v")
  done < "$f"
}
load "$HERE/shared.env"
load "$HERE/$arm.env"
for f in ${extras[@]+"${extras[@]}"}; do load "$f"; done
if [ -n "$extra" ]; then vars+=("EXTRA_ENV_FILE=$extra"); fi
envval() { local k="$1" kv v=""; for kv in "${vars[@]}"; do [ "${kv%%=*}" = "$k" ] && v="${kv#*=}"; done; printf '%s' "$v"; }
# a leading ~/ in the world's directories means the calling user's home (pilot.env keeps no home path in the repo)
for k in DATA_DIR WORLD_DIR LOG_DIR APP_ROOT STUDY_OHOL_BUILD MTS_CLOCK_DIR; do
  v="$(envval "$k")"
  case "$v" in "~/"*) vars+=("$k=$HOME/${v#"~/"}") ;; esac
done

# run exactly the tree checked: start.sh's code paths point into $REPO, never at /app, /opt/ohol or a hot-update
# override. The game server comes from STUDY_OHOL_BUILD (default $REPO/.ohol-build, made by server/build.sh from
# this checkout's patches). launch-checks.sh refuses uncommitted changes (no bypass), an override, or a server
# built from other patches.
build="$(envval STUDY_OHOL_BUILD)"; build="${build:-$REPO/.ohol-build}"
data="$(envval DATA_DIR)"; app_root="$(envval APP_ROOT)"; app_root="${app_root:-${data:-/data}/app}"
if [ "$mode" = --print-env ]; then
  commit="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || tr -d '[:space:]' < "$REPO/STUDY_COMMIT" 2>/dev/null || echo unknown)"
  patches="(not checked with --print-env)"
else
  refusal="$(mktemp)"
  park_state="$(envval LOG_DIR)"; park_state="${park_state:-${data:-/data}/logs}/research/launch-refusals.txt"
  # a refused start: one alert through the owner's mail chain (agents/src/tools/launch-alert.ts: at most one an hour for
  # the same reason), then launch-park.sh decides. A refusal that may pass by itself (a pod down at boot, a probe failing)
  # is checked again here after a capped backoff (30 s doubling to 10 min), as long as it takes, without restarting the
  # machine. A configuration refusal gives up this start (exit 1: on Fly the machine restarts after a backoff), and the
  # same one three times in a row parks the machine (exit 0, which Fly's on-failure policy leaves stopped)
  while :; do
    checks="$(STUDY_ENV_FILES="$HERE/shared.env:$HERE/$arm.env${extra:+:$extra}" THINK_CUT="$(envval LLM_THINK_CUT)" CUT_BASE="$(envval LLM_BASE_URL)" CUT_PODS="$(envval LLM_PODS)" \
      CUT_KEY_FILE="$(envval LLM_API_KEY_FILE)" CUT_IDLE_S="$(envval LLM_THINK_CUT_IDLE_S)" CUT_ARM="$(envval STUDY_ARM)" \
      CUT_MIXER_KEY_FILE="$(envval MIXER_API_KEY_FILE)" CUT_MIXER_SET="$(envval MIXER_SET)" \
      ADAPTER_NAME="$(envval CONTROL_ADAPTER)" ADAPTER_SOURCE="$(envval CONTROL_ADAPTER_SOURCE)" \
      ADAPTER_EXPECT_B_SHA256="$(envval CONTROL_ADAPTER_EXPECT_B_SHA256)" ADAPTER_EXPECT_SCALE="$(envval CONTROL_ADAPTER_EXPECT_SCALE)" \
      ADAPTER_ALLOW_CANDIDATE="$(envval CONTROL_ADAPTER_ALLOW_CANDIDATE)" ADAPTER_LOG_DIR="$(envval LOG_DIR)" ADAPTER_NEW_RUN="$(envval NEW_RUN)" \
      ADAPTER_YEAR_THINKING="$(envval MEMORY_YEAR_THINKING)" ADAPTER_THINK_BUDGET="$(envval LLM_REASONING_MAX_TOKENS)" \
      MIXED_POLES_B_SHA256="$(envval MIXED_POLES_B_SHA256)" MIXED_A0_SHA256="$(envval MIXED_A0_SHA256)" \
      MIXED_SCALING_VERSION="$(envval MIXED_SCALING_VERSION)" MIXED_SCALING_SHA256="$(envval MIXED_SCALING_SHA256)" MIXER_URL="$(envval MIXER_URL)" \
      MIXED_ISOLATION_AUDIT="$(envval MIXED_ISOLATION_AUDIT)" \
      WORLD_CHECK_DIR="$(envval WORLD_DIR)" WORLD_MAP_SEED="$(envval MAP_SEED)" WORLD_RUN_ID="$(envval RUN_ID)" \
      BACKUP="$(envval BACKUP)" BACKUP_HF_OWNER="$(envval BACKUP_HF_OWNER)" BACKUP_HF_REPO="$(envval BACKUP_HF_REPO)" \
      BACKUP_HF_ENDPOINT="$(envval BACKUP_HF_ENDPOINT)" HF_TOKEN_FILE="$(envval HF_TOKEN_FILE)" \
      MAIL_SMTP_USER_FILE="$(envval SMTP_USER_FILE)" MAIL_SMTP_PASS_FILE="$(envval SMTP_PASS_FILE)" MAIL_ALERT_EMAIL_TO_FILE="$(envval ALERT_EMAIL_TO_FILE)" \
      "$HERE/launch-checks.sh" "$REPO" "$build" "$app_root" 2> >(tee "$refusal" >&2))" && break
    sleep 1
    env -i "${vars[@]}" bash -c "cd '$REPO/agents' && exec npx tsx src/tools/launch-alert.ts --reason-file '$refusal'" >&2 || true
    verdict=0
    decision="$("$HERE/launch-park.sh" "$refusal" "$park_state")" || verdict=$?
    if [ "$verdict" = 2 ]; then
      sleep "$(printf '%s\n' "$decision" | sed -n 's/^retry //p' | head -n 1 | grep -E '^[0-9]+$' || echo 30)"
      : > "$refusal"
      continue
    fi
    rm -f "$refusal"
    [ "$verdict" = 0 ] && exit 0
    exit 1
  done
  "$HERE/launch-park.sh" --clear "$park_state" || true
  rm -f "$refusal"
  commit="$(printf '%s\n' "$checks" | sed -n 's/^commit //p')"
  patches="$(printf '%s\n' "$checks" | sed -n 's/^patches //p')"
fi
vars+=("IMAGE_APP_DIR=$REPO" "SERVER_DIR=$REPO/server" "AGENTS_DIR=$REPO/agents" "VIEWER_DIST=$REPO/viewer/dist" "OHOL_BUILD=$build")
vars+=("STUDY_COMMIT=$commit" "STUDY_PATCHES_SHA256=$patches")
vars+=("STUDY_SETTINGS_SHA256=$(cat "$HERE/shared.env" "$HERE/$arm.env" ${extras[@]+"${extras[@]}"} | (sha256sum 2>/dev/null || shasum -a 256) | cut -d' ' -f1)")

if [ "$mode" = --print-env ]; then
  for kv in "${vars[@]}"; do
    k="${kv%%=*}"
    if [[ "$k" =~ (_API_KEY|_TOKEN|_SECRET|_PASS)(_FILE)?$ ]] || [[ "$k" =~ ^(ALERT_EMAIL_TO|ALERT_EMAIL_FROM|SMTP_USER)(_FILE)?$ ]]; then
      if [ -n "${kv#*=}" ]; then echo "$k=<set>"; else echo "$k=<unset>"; fi
    else echo "$kv"; fi
  done
  exit 0
fi
# the distress monitor (STUDY_MONITOR=1): a separate, low-priority process from the same clean environment,
# restarted 30 s after it exits, stopped when the world (this pid, after exec) is gone. It only reads logs; if it
# fails, the game goes on. Output: <LOG_DIR>/monitor.out
if [ "$(envval STUDY_MONITOR)" = 1 ]; then
  logdir="$(envval LOG_DIR)"
  mkdir -p "$logdir"
  world_pid=$$
  (
    while kill -0 "$world_pid" 2>/dev/null; do
      env -i "${vars[@]}" nice -n 10 bash -c "cd '$REPO/agents' && exec npx tsx src/tools/monitor.ts watch --log-dir '$logdir'" || true
      echo "[run-world] monitor exited; restarting in 30 s" >&2
      sleep 30
    done
  ) >> "$logdir/monitor.out" 2>&1 &
fi
# the off-site backup (BACKUP=hf, docs/backup.md): its own process from the same clean environment, at the lowest
# priority with a bounded heap, restarted 60 s after it exits, stopped with the world. It only reads the run's files (and
# writes its manifest and status under LOG_DIR/research/backup); if it fails, the game goes on. Output: <LOG_DIR>/backup.out
if [ "$(envval BACKUP)" = hf ]; then
  logdir="$(envval LOG_DIR)"
  mkdir -p "$logdir"
  world_pid=$$
  (
    while kill -0 "$world_pid" 2>/dev/null; do
      env -i "${vars[@]}" NODE_OPTIONS=--max-old-space-size=256 nice -n 19 bash -c "cd '$REPO/agents' && exec npx tsx src/tools/backup.ts watch --log-dir '$logdir'" || true
      echo "[run-world] backup exited; restarting in 60 s" >&2
      sleep 60
    done
  ) >> "$logdir/backup.out" 2>&1 &
fi
exec env -i "${vars[@]}" "$REPO/deploy/start.sh"
