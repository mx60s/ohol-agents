#!/bin/bash
# The whole replay experiment on the pod, start to finish, resumable (docs/replay.md). Start it detached and log out:
#
#   PACK=/workspace/replay/pack OUT=/workspace/replay/out nohup bash run_all.sh > /workspace/replay/run_all.log 2>&1 &
#
# Steps, in order, each writing its results under $OUT and a DONE marker in its own directory (a step with a marker is
# skipped on a rerun; a step cut short resumes where it stopped):
#   a1  round time, default vLLM: every variant of the pack, plus today with SUMMARY_AT_ACT, plus today and all_switches
#       with a 1.2 s act window (TIME_SCALE 0.5)
#   a2  round time under other vLLM settings (vLLM restarted for each, then today and all_switches): no EAGLE (NO_SPEC=1),
#       --max-num-batched-tokens 4096 and 16384, --max-num-seqs 48, long-prefill limits; then the default settings again
#   b   behaviour replay (the longest step)
#   c   recency probe
# then $OUT/DONE. Pull $OUT to the laptop afterwards and run report.py on it.
#
# Env: PACK, OUT (on the volume), SERVING (default /workspace/serving: the ohol-traits serving checkout with launch/),
# BASE_URL (http://127.0.0.1:8000/v1), KEY_FILE (/root/.serving_key), PY (python3), SKIP_SWEEP=1 to leave out a2.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PACK=${PACK:?set PACK}; OUT=${OUT:?set OUT}
SERVING=${SERVING:-/workspace/serving}; BASE_URL=${BASE_URL:-http://127.0.0.1:8000/v1}; KEY_FILE=${KEY_FILE:-/root/.serving_key}; PY=${PY:-python3}
RUN="$PY $HERE/run_replay.py --pack $PACK --out $OUT --base-url $BASE_URL --key-file $KEY_FILE"
mkdir -p "$OUT"
log() { echo "[$(date -u +%FT%TZ)] $*"; }
done_marker() { [ -f "$OUT/$1/DONE" ]; }
mark() { mkdir -p "$OUT/$1"; date -u +%FT%TZ > "$OUT/$1/DONE"; }

restart_vllm() {
  # $1: label; the rest: env assignments for serve.sh (NO_SPEC=1, EXTRA_VLLM_ARGS=...)
  local label="$1"; shift
  log "restarting vLLM for $label: $*"
  bash "$SERVING/launch/stop.sh" || true
  env MODE=control "$@" bash "$SERVING/launch/serve.sh" || { log "serve.sh failed for $label"; return 1; }
  for i in $(seq 1 120); do curl -sf -m 5 -H "Authorization: Bearer $(cat "$KEY_FILE")" "${BASE_URL%/v1}/health" > /dev/null && return 0; sleep 10; done
  log "vLLM not healthy for $label"; return 1
}

T0=$(date +%s)
over_budget() { local h=$(( ($(date +%s) - T0) / 3600 )); [ "$h" -ge "${MAX_HOURS:-9}" ] && { log "time budget of ${MAX_HOURS:-9} h reached: not starting $1"; return 0; }; return 1; }

# the order is the order of value: behaviour (loop turns first inside b), round time, recency, then the vLLM sweep
if ! done_marker b && ! over_budget b; then
  log "b: behaviour replay"
  $RUN b && mark b
fi

if ! done_marker a1 && ! over_budget a1; then
  log "a1: round time, default settings"
  for v in $(cd "$PACK/a" && ls *.jsonl.gz | sed 's/\.jsonl\.gz$//' | grep -v '^background$'); do $RUN a --variant "$v" --label default || log "a1 $v failed"; done
  $RUN a --variant today --summary-at-act --label default
  $RUN a --variant today --act-s 1.2 --label default
  $RUN a --variant all_switches --act-s 1.2 --label default
  $RUN a --variant all_switches --summary-at-act --act-s 1.2 --label default
  mark a1
fi

if ! done_marker c && ! over_budget c; then
  log "c: recency probe"
  $RUN c && mark c
fi

if [ "${SKIP_SWEEP:-0}" != 1 ] && ! done_marker a2 && ! over_budget a2; then
  log "a2: vLLM settings"
  sweep() { local label="$1"; shift; over_budget "sweep $label" && return; if restart_vllm "$label" "$@"; then for v in today all_switches; do $RUN a --variant "$v" --label "$label" || log "a2 $label $v failed"; done; fi; }
  sweep no_eagle NO_SPEC=1
  sweep mnbt4096 "EXTRA_VLLM_ARGS=--max-num-batched-tokens 4096"
  sweep mnbt16384 "EXTRA_VLLM_ARGS=--max-num-batched-tokens 16384"
  sweep seqs48 "EXTRA_VLLM_ARGS=--max-num-seqs 48"
  sweep long_prefill "EXTRA_VLLM_ARGS=--long-prefill-token-threshold 2048 --max-num-partial-prefills 4 --max-long-partial-prefills 2"
  restart_vllm default || log "could not restore the default vLLM settings"
  mark a2
fi

date -u +%FT%TZ > "$OUT/DONE"; log "driver finished (steps without a DONE marker were cut: see above)"
