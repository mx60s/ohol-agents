#!/usr/bin/env bash
# Start one civilisation of the study from a clean environment: nothing from the calling shell reaches the
# world except the AMBIENT allow-list below; every other variable comes from deploy/study/shared.env, then
# <arm>.env (values taken literally, not shell-parsed, so JSON and spaces are safe). Then deploy/start.sh
# (game server + agents service). The agents service records the run's full effective settings, commit and
# server binary digest in <run dir>/settings.json; compare two worlds with
#   (cd agents && npx tsx src/tools/study-config.ts runs <run dir A>/settings.json <run dir B>/settings.json)
#
#   deploy/study/run-world.sh mixed|control [--check | --print-env]
#
# --check: only the arm check (npm run study-diff). --print-env: print the environment the world would get
# (key variables as set/unset) and exit. The arm check always runs first; a failure stops the start. A
# checkout with uncommitted changes is refused (the recorded commit must be what runs) unless
# STUDY_ALLOW_DIRTY=1. With STUDY_MONITOR=1 the distress monitor runs next to the world as its own supervised
# process (see below).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
arm="${1:-}"
mode="${2:-}"
[ "$arm" = mixed ] || [ "$arm" = control ] || { echo "usage: $0 mixed|control [--check|--print-env]" >&2; exit 2; }

(cd "$REPO/agents" && npx tsx src/tools/study-config.ts diff >&2) || { echo "study-diff failed: not starting" >&2; exit 1; }
[ "$mode" = --check ] && exit 0

if [ "$mode" != --print-env ] && [ "${STUDY_ALLOW_DIRTY:-0}" != 1 ] && [ -n "$(git -C "$REPO" status --porcelain 2>/dev/null)" ]; then
  echo "uncommitted changes in $REPO: commit them (or STUDY_ALLOW_DIRTY=1) so the recorded commit is what runs" >&2
  exit 1
fi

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
vars+=("STUDY_COMMIT=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)")
vars+=("STUDY_SETTINGS_SHA256=$(cat "$HERE/shared.env" "$HERE/$arm.env" | shasum -a 256 | cut -d' ' -f1)")

if [ "$mode" = --print-env ]; then
  for kv in "${vars[@]}"; do
    k="${kv%%=*}"
    if [[ "$k" =~ (_API_KEY|_TOKEN|_SECRET)(_FILE)?$ ]]; then
      if [ -n "${kv#*=}" ]; then echo "$k=<set>"; else echo "$k=<unset>"; fi
    else echo "$kv"; fi
  done
  exit 0
fi
# the distress monitor (STUDY_MONITOR=1): a separate, low-priority process from the same clean environment,
# restarted 30 s after it exits, stopped when the world (this pid, after exec) is gone. It only reads logs; if it
# fails, the game goes on. Output: <LOG_DIR>/monitor.out
envval() { local k="$1" kv v=""; for kv in "${vars[@]}"; do [ "${kv%%=*}" = "$k" ] && v="${kv#*=}"; done; printf '%s' "$v"; }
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
exec env -i "${vars[@]}" "$REPO/deploy/start.sh"
