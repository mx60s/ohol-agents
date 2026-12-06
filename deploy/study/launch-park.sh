#!/usr/bin/env bash
# After a refused study start (run-world.sh, launch-checks.sh said no): decide whether to wait and check again, give up
# this start, or park.
#
#   deploy/study/launch-park.sh <refusal file> <state file>
#       exit 2, stdout "retry <seconds>": a refusal that may pass by itself: a probe (adapter-probe, mixed-probe,
#               mode-probe, cut-probe, the backup check) could not reach a pod or the Hub, found it not ready yet, or timed
#               out; launch-checks.sh ends such a verdict line with "[transient]" (the probe exited 75,
#               agents/src/tools/probe-exit.ts). run-world.sh waits that long and runs the checks again in place, for as
#               long as it takes (30 s doubling to 10 min: LAUNCH_TRANSIENT_BASE_S, LAUNCH_TRANSIENT_MAX_S). The machine
#               is not restarted, so neither a 9 s restart loop nor Fly's restart budget is involved, and an outage at
#               boot is ridden out like an outage during the run. Its HTTP service is not up meanwhile; that is safe on
#               Fly: failing http_service checks only take a machine out of routing, they never restart or stop it
#               ("your Machines won't automatically restart or stop due to failing their health checks",
#               docs.fly.io/reference/health-checks), and auto_stop_machines is "off" in every fly*.toml.
#       exit 1: a configuration refusal (it won't pass by itself: everything else, including a probe that reached the
#               pod and got the wrong answer, an identity, hash, mode or scaling mismatch, "[config]"), not yet
#               LAUNCH_PARK_AFTER times: give up this start
#               (on Fly after LAUNCH_RETRY_S x the count, so the machine restarts every minute or two, not every 9 s).
#       exit 0: the same configuration refusal LAUNCH_PARK_AFTER times in a row (default 3): park. run-world.sh exits 0,
#               and the Fly apps' restart policy (on-failure) leaves a machine that exited 0 stopped, so it costs
#               nothing until someone fixes the cause and starts it again (fly machine start).
#   deploy/study/launch-park.sh --clear <state file>     (a start that passed the checks: forget the refusals)
#
# The reason is launch-checks.sh's last non-empty stderr line (its own one-line verdict; the probe output above it
# carries latencies and model text that differ every time), normalised (digits -> 0, spaces collapsed, lower case).
# The state file holds "<kind> <reason sha256> <count>", kind = config | transient. Parking clears it.
set -euo pipefail

if [ "${1:-}" = --clear ]; then
  rm -f "${2:?state file}"
  exit 0
fi
refusal="${1:?refusal file}"
state="${2:?state file}"
after="${LAUNCH_PARK_AFTER:-3}"
base="${LAUNCH_TRANSIENT_BASE_S:-30}"
cap="${LAUNCH_TRANSIENT_MAX_S:-600}"

reason="$(grep -v '^[[:space:]]*$' "$refusal" 2>/dev/null | tail -n 1 || true)"
norm="$(printf '%s' "$reason" | tr '[:upper:]' '[:lower:]' | tr -s '[:space:]' ' ' | sed -e 's/[0-9]/0/g' -e 's/^ //' -e 's/ $//')"
sha="$(printf '%s\n' "$norm" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)"

# refusals that may pass by themselves: a probe that could not reach a pod or the Hub, found it not ready or timed out
# (launch-checks.sh tags its verdict line "[transient]"); a probe that reached it and got the wrong answer is "[config]",
# like every other refusal
kind=config
if printf '%s' "$norm" | grep -Eq '\[transient\]$'; then kind=transient; fi

prev_kind="" prev_sha="" prev_n=0
if [ -f "$state" ]; then read -r prev_kind prev_sha prev_n < "$state" || true; fi
[[ "$prev_n" =~ ^[0-9]+$ ]] || prev_n=0
n=1
if [ "$prev_kind" = "$kind" ] && { [ "$kind" = transient ] || [ "$prev_sha" = "$sha" ]; }; then n=$((prev_n + 1)); fi
mkdir -p "$(dirname "$state")" 2>/dev/null || true

if [ "$kind" = transient ]; then
  echo "$kind $sha $n" > "$state" 2>/dev/null || true
  wait_s="$base"
  for ((i = 1; i < n && wait_s < cap; i++)); do wait_s=$((wait_s * 2)); done
  [ "$wait_s" -gt "$cap" ] && wait_s="$cap"
  echo "launch refused for a reason that may pass by itself (try $n): checking again in ${wait_s}s, without restarting: $reason" >&2
  echo "retry $wait_s"
  exit 2
fi

if [ "$n" -ge "$after" ]; then
  rm -f "$state"
  echo "launch refused $n times in a row for the same configuration reason: parking. Exiting 0, so the restart policy (on-failure) leaves the machine stopped; fix the cause, then start it again (fly machine start). The reason: $reason" >&2
  exit 0
fi
echo "$kind $sha $n" > "$state" 2>/dev/null || true
wait_s=$(( ${LAUNCH_RETRY_S:-30} * n ))
if [ -n "${FLY_MACHINE_ID:-}" ] && [ "$wait_s" -gt 0 ]; then
  echo "launch refused ($n of $after with this reason before parking); retrying after ${wait_s}s" >&2
  sleep "$wait_s"
else
  echo "launch refused ($n of $after with this reason before parking)" >&2
fi
exit 1
