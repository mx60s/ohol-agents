#!/usr/bin/env bash
# After a refused study start (run-world.sh, launch-checks.sh said no): decide whether to try again or to park.
#
#   deploy/study/launch-park.sh <refusal file> <state file>     -> exit 1: try again (after a backoff on Fly); exit 0: park
#   deploy/study/launch-park.sh --clear <state file>             (a start that passed the checks: forget the refusals)
#
# A refusal may pass by itself (a pod still booting), so the first ones are retried. The same refusal
# LAUNCH_PARK_AFTER times in a row (default 3; the reason = the last 6 non-empty lines of launch-checks' stderr)
# parks the machine: run-world.sh then exits 0, and the Fly apps' restart policy (on-failure) leaves a machine that
# exited 0 stopped, so it costs nothing until someone fixes the cause and starts it again (fly machine start). Before
# that, on Fly (FLY_MACHINE_ID set) each retry waits LAUNCH_RETRY_S (30) x the count first, so a refusal loop restarts
# the machine every minute or two, not every 9 s. The state file holds "<reason sha256> <count>"; parking clears it, so
# the next manual start gets its tries again.
set -euo pipefail

if [ "${1:-}" = --clear ]; then
  rm -f "${2:?state file}"
  exit 0
fi
refusal="${1:?refusal file}"
state="${2:?state file}"
after="${LAUNCH_PARK_AFTER:-3}"

sha="$(grep -v '^[[:space:]]*$' "$refusal" 2>/dev/null | tail -n 6 | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)"
prev_sha="" prev_n=0
if [ -f "$state" ]; then read -r prev_sha prev_n < "$state" || true; fi
n=1
if [ "$prev_sha" = "$sha" ] && [[ "$prev_n" =~ ^[0-9]+$ ]]; then n=$((prev_n + 1)); fi

if [ "$n" -ge "$after" ]; then
  rm -f "$state"
  echo "launch refused $n times in a row for the same reason: parking. Exiting 0, so the restart policy (on-failure) leaves the machine stopped; fix the cause, then start it again (fly machine start)." >&2
  exit 0
fi
mkdir -p "$(dirname "$state")" 2>/dev/null || true
echo "$sha $n" > "$state" 2>/dev/null || true
wait_s=$(( ${LAUNCH_RETRY_S:-30} * n ))
if [ -n "${FLY_MACHINE_ID:-}" ] && [ "$wait_s" -gt 0 ]; then
  echo "launch refused ($n of $after with this reason before parking); retrying after ${wait_s}s" >&2
  sleep "$wait_s"
else
  echo "launch refused ($n of $after with this reason before parking)" >&2
fi
exit 1
