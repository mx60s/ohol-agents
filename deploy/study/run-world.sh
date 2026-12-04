#!/usr/bin/env bash
# Start one civilisation of the study: deploy/study/shared.env, then <arm>.env, exported literally (values are
# not shell-parsed, so JSON and spaces are safe), then deploy/start.sh (game server + agents service).
#
#   deploy/study/run-world.sh mixed|control [--check]
#
# --check: only run the arm diff (agents: npm run study-diff) and print the variables that would be set
# (key variables shown as set/unset). The diff always runs first and a failure stops the start.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
arm="${1:-}"
[ "$arm" = mixed ] || [ "$arm" = control ] || { echo "usage: $0 mixed|control [--check]" >&2; exit 2; }

(cd "$REPO/agents" && npx tsx src/tools/study-config.ts diff) || { echo "study-diff failed: not starting" >&2; exit 1; }

load() {
  local f="$1" line k v
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "$line" ] && continue
    [ "${line:0:1}" = "#" ] && continue
    k="${line%%=*}"; v="${line#*=}"
    if [[ "$v" =~ ^\"(.*)\"$ ]] || [[ "$v" =~ ^\'(.*)\'$ ]]; then v="${BASH_REMATCH[1]}"; fi
    export "$k=$v"
    if [ "${CHECK:-0}" = 1 ]; then
      if [[ "$k" =~ (_API_KEY|_TOKEN|_SECRET)(_FILE)?$ ]]; then echo "$k=<${v:+set}${v:-unset}>" | sed 's/<[^u>][^>]*>/<set>/'; else echo "$k=$v"; fi
    fi
  done < "$f"
}
CHECK=0; [ "${2:-}" = --check ] && CHECK=1
load "$HERE/shared.env"
load "$HERE/$arm.env"
[ "$CHECK" = 1 ] && exit 0
exec "$REPO/deploy/start.sh"
