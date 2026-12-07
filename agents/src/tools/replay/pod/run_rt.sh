#!/bin/bash
# Round-time study on one pod, detached and resumable (docs/replay.md). The baseline is the safe observation switches
# (trims, no YOU COULD, year lines at the act window). Each run writes $OUT/a/<label>/<name>/summary.json; a run with a
# summary is skipped on a rerun.
#
#   PACK=... OUT=... SERVING=/workspace/replay-run/serving nohup bash run_rt.sh > rt.log 2>&1 &
#
# Steps: 1 baseline (60 rounds) and today for reference; 2 harness levers (reply max tokens 250 / 200, JSON decoding off,
# never-changing lines moved up); 3 thinking on for the ordinary turn (budget 600, 30 rounds); 4 vLLM settings one at a
# time (40 rounds each), then the best of each together; 5 two model replicas on this GPU (half the agents each), plain
# and with thinking on; before that, two pods (a second H200 serving half the agents) when its URL is written to
# $OUT/POD2_URL.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PACK=${PACK:?}; OUT=${OUT:?}; SERVING=${SERVING:-/workspace/replay-run/serving}; KEY_FILE=${KEY_FILE:-/root/.serving_key}; PY=${PY:-python3}
RUN="$PY $HERE/run_replay.py --pack $PACK --out $OUT --key-file $KEY_FILE"
log() { echo "[$(date -u +%FT%TZ)] $*"; }
mkdir -p "$OUT"
THINK='{"chat_template_kwargs":{"enable_thinking":true},"thinking_token_budget":600,"max_tokens":1000}'
health() { local port=$1; for i in $(seq 1 120); do curl -sf -m 5 -H "Authorization: Bearer $(cat "$KEY_FILE")" "localhost:$port/health" > /dev/null && return 0; sleep 10; done; return 1; }
restart() { # label, env assignments for serve.sh
  local label="$1"; shift
  log "vLLM for $label: $*"
  bash "$SERVING/launch/stop.sh" > /dev/null 2>&1; pkill -f 'vllm serve.*--port 8004' 2>/dev/null; sleep 5
  env MODE=control "$@" bash "$SERVING/launch/serve.sh" > /dev/null 2>&1
  health 8000 || { log "vLLM did not come up for $label"; return 1; }
  # the settings the server really runs with
  grep -m1 "non-default args" /logs/vllm.log | tail -c 1500 > "$OUT/vllm-args-$label.txt" 2>/dev/null
}
base() { $RUN a --variant safe --summary-at-act "$@"; }

log "1 baseline"
base --label default --name baseline
$RUN a --variant today --label default --max-rounds 40 --name today

log "2 harness levers"
base --label default --max-rounds 40 --name max250 --params '{"max_tokens":250}'
base --label default --max-rounds 40 --name max200 --params '{"max_tokens":200}'
base --label default --max-rounds 40 --name json_off --params '{"response_format":null}'
base --label default --max-rounds 40 --name shuffled --shuffle
$RUN a --variant safe_stableup --summary-at-act --label default --max-rounds 40 --name stable_up

log "3 thinking on"
base --label default --max-rounds 20 --name thinking_on --params "$THINK"

log "4 vLLM settings"
/opt/vv/bin/vllm serve --help=all > "$OUT/vllm-serve-help.txt" 2>&1 || /opt/vv/bin/vllm serve --help > "$OUT/vllm-serve-help.txt" 2>&1
sweep() { local label="$1"; shift; [ -f "$OUT/a/$label/baseline+summary_at_act/summary.json" ] && return; restart "$label" "$@" && base --label "$label" --max-rounds 30 --name baseline; }
sweep no_eagle NO_SPEC=1
sweep seqs32 "EXTRA_VLLM_ARGS=--max-num-seqs 32"
sweep seqs128 "EXTRA_VLLM_ARGS=--max-num-seqs 128"
sweep mnbt4096 "EXTRA_VLLM_ARGS=--max-num-batched-tokens 4096"
sweep mnbt16384 "EXTRA_VLLM_ARGS=--max-num-batched-tokens 16384"
sweep mnbt32768 "EXTRA_VLLM_ARGS=--max-num-batched-tokens 32768"
sweep long_prefill "EXTRA_VLLM_ARGS=--long-prefill-token-threshold 2048 --max-num-partial-prefills 4 --max-long-partial-prefills 2"
sweep gpu095 GPU_UTIL=0.95
sweep batch_invariant VLLM_BATCH_INVARIANT=1
# the best value of each setting together (lowest mean decide phase against the default's 40 rounds)
BEST=$($PY - "$OUT" <<'EOF'
import json, os, statistics, sys
out = sys.argv[1]
def dec(label):
    p = os.path.join(out, "a", label, "baseline+summary_at_act", "rounds.jsonl")
    if not os.path.exists(p): return None
    rr = [json.loads(l) for l in open(p)][:30]
    return statistics.mean(r["decide_s"] for r in rr) if rr else None
d0 = dec("default")
pick = lambda opts: min([o for o in opts if dec(o[0]) is not None] + [("default", "")], key=lambda o: dec(o[0]) if o[0] != "default" else d0)
env, extra = [], []
for o in [pick([("no_eagle", "NO_SPEC=1")]), pick([("gpu095", "GPU_UTIL=0.95")])]:
    if o[1]: env.append(o[1])
for o in [pick([("seqs32", "--max-num-seqs 32"), ("seqs128", "--max-num-seqs 128")]),
          pick([("mnbt4096", "--max-num-batched-tokens 4096"), ("mnbt16384", "--max-num-batched-tokens 16384"), ("mnbt32768", "--max-num-batched-tokens 32768")]),
          pick([("long_prefill", "--long-prefill-token-threshold 2048 --max-num-partial-prefills 4 --max-long-partial-prefills 2")])]:
    if o[1]: extra.append(o[1])
print(" ".join(env + ([f"'EXTRA_VLLM_ARGS={' '.join(extra)}'"] if extra else [])))
EOF
)
log "best together: $BEST"
echo "$BEST" > "$OUT/best-settings.txt"
if [ -n "$BEST" ]; then
  # shellcheck disable=SC2086
  eval "restart best $BEST" && base --label best --name baseline && base --label best --max-rounds 20 --name thinking_on --params "$THINK"
fi

log "5a two pods (half the agents on a second pod, reached through its proxy URL in \$OUT/POD2_URL)"
if restart two_pods; then
  for i in $(seq 1 120); do [ -s "$OUT/POD2_URL" ] && break; sleep 30; done
  if [ -s "$OUT/POD2_URL" ]; then
    U2=$(cat "$OUT/POD2_URL")
    base --label two_pods --name baseline --base-url2 "$U2"
    base --label two_pods --max-rounds 20 --name thinking_on --params "$THINK" --base-url2 "$U2"
  else log "no second pod within an hour: skipped"; fi
fi
date -u +%FT%TZ > "$OUT/POD2_DONE"

log "5b two replicas on one GPU"
if restart replicas GPU_UTIL=0.45; then
  MODEL=$([ -d /root/qwen3-32b-fp8 ] && echo /root/qwen3-32b-fp8 || echo Qwen/Qwen3-32B-FP8)
  SPEC='{"method":"eagle3","model":"RedHatAI/Qwen3-32B-Thinking-speculator.eagle3","num_speculative_tokens":3}'
  VLLM_API_KEY="$(cat "$KEY_FILE")" nohup /opt/vv/bin/vllm serve "$MODEL" --served-model-name base --host 0.0.0.0 --port 8004 \
    --max-model-len 16384 --gpu-memory-utilization 0.45 --max-num-seqs 64 --enable-prefix-caching --enable-prompt-tokens-details \
    --reasoning-parser qwen3 --reasoning-config.reasoning_start_str "<think>" --reasoning-config.reasoning_end_str "</think>" \
    --speculative-config "$SPEC" > /logs/vllm-8004.log 2>&1 &
  if health 8004; then
    base --label replicas --name baseline --base-url2 http://127.0.0.1:8004/v1
    base --label replicas --max-rounds 20 --name thinking_on --params "$THINK" --base-url2 http://127.0.0.1:8004/v1
  else log "second replica did not come up (see /logs/vllm-8004.log)"; fi
fi
date -u +%FT%TZ > "$OUT/DONE"; log "round-time study finished"
