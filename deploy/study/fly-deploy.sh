#!/usr/bin/env bash
# Full deploy of one study world on Fly: only from a committed checkout, with the commit written into the image
# (/app/STUDY_COMMIT, which deploy/study/launch-checks.sh reports and the run records).
#
#   deploy/study/fly-deploy.sh <world> [--allow-control] [extra fly deploy args]
#
# <world> names the Fly config, which names the app, its volume and the entrypoint (the arm and EXTRA_ENV_FILE):
#   control  fly.toml        app artificial-selection        run-world.sh control                 (needs --allow-control)
#   pilot    fly.pilot.toml  app artificial-selection-pilot  control + pilot.env + fly-pilot.env
#   smoke    fly.smoke.toml  app artificial-selection-pilot  the pilot + fly-smoke.env, with the fake vLLM pod (no GPU)
#   mixed    fly.mixed.toml  app artificial-selection-mixed  run-world.sh mixed
# The arm and the overlay files are read from the config's entrypoint, so the checks below look at exactly the files the
# machine will load. Refused: a config whose app is the control app without --allow-control; --app/-a/--config/-c in the
# extra args (the config decides the app); a placeholder pod id (CONTROL_POD_n, MIXED_POD_n, PILOT_POD_n) in the effective
# LLM_BASE_URL or LLM_PODS (the machine would refuse to start in a loop); NEW_RUN=1 in any of the world's files (each
# restart would start a new run: a Fly world starts on a fresh folder with NEW_RUN=0 and resumes its run across redeploys
# and restarts; NEW_RUN is never flipped on Fly); uncommitted changes; a failing study-diff with the world's overlays.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO"
CONTROL_APP=artificial-selection
world="${1:-}"
case "$world" in
  control) cfg=fly.toml ;;
  pilot|smoke|mixed) cfg="fly.$world.toml" ;;
  *) echo "usage: $0 control|pilot|smoke|mixed [--allow-control] [extra fly deploy args]" >&2; exit 2 ;;
esac
shift
allow_control=0
extra_args=()
for a in "$@"; do
  case "$a" in
    --allow-control) allow_control=1 ;;
    -a|--app|--app=*|-c|--config|--config=*) echo "$a: the Fly config ($cfg) decides the app; not passing it through" >&2; exit 2 ;;
    *) extra_args+=("$a") ;;
  esac
done
[ -f "$cfg" ] || { echo "no $cfg in $REPO" >&2; exit 2; }
app="$(sed -n 's/^app *= *"\([^"]*\)".*/\1/p' "$cfg" | head -1)"
[ -n "$app" ] || { echo "$cfg names no app" >&2; exit 2; }
if [ "$app" = "$CONTROL_APP" ] && [ "$allow_control" != 1 ]; then
  echo "$cfg deploys the study's control app ($CONTROL_APP): refusing without --allow-control (the owner's world)" >&2
  exit 1
fi
# the arm and EXTRA_ENV_FILE from the entrypoint line
entry="$(grep -E '^[[:space:]]*entrypoint *=' "$cfg" | head -1)"
arm="$(printf '%s' "$entry" | grep -oE 'run-world\.sh(",)? *"?(control|mixed)' | grep -oE '(control|mixed)$' | head -1 || true)"
[ -n "$arm" ] || { echo "$cfg: no deploy/study/run-world.sh control|mixed in the entrypoint" >&2; exit 2; }
extra="$(printf '%s' "$entry" | grep -oE 'EXTRA_ENV_FILE=[^" ]*' | head -1 | sed 's/^EXTRA_ENV_FILE=//' || true)"
files=(deploy/study/shared.env "deploy/study/$arm.env")
if [ -n "$extra" ]; then
  IFS=: read -r -a parts <<< "$extra"
  for f in "${parts[@]}"; do
    [ -z "$f" ] && continue
    lf="${f#/app/}"   # the image's /app is this checkout
    [ -f "$lf" ] || { echo "$cfg: EXTRA_ENV_FILE names $f, but there is no $lf in the checkout" >&2; exit 2; }
    files+=("$lf")
  done
fi
# the effective value of a key: the last file that sets it wins (run-world.sh loads them in this order)
effective() { local k="$1" v="" f line; for f in "${files[@]}"; do line="$(grep -E "^$k=" "$f" | tail -1 || true)"; [ -n "$line" ] && v="${line#*=}"; done; printf '%s' "$v"; }
if printf '%s %s' "$(effective LLM_BASE_URL)" "$(effective LLM_PODS)" | grep -Eq '(CONTROL|MIXED|PILOT)_POD_[0-9]+'; then
  echo "the $world world ($cfg: ${files[*]}) still has a placeholder pod id (CONTROL_POD_n / MIXED_POD_n / PILOT_POD_n): fill in the serving pod's id and commit" >&2
  exit 1
fi
if grep -Eq '^NEW_RUN=1' "${files[@]}"; then
  echo "NEW_RUN=1 in the study's settings (${files[*]}): never on Fly (each restart would start a new run); start on a fresh folder with NEW_RUN=0" >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "uncommitted changes: commit them first (fly deploy builds the working tree; the image must be the recorded commit)" >&2
  git status --short >&2
  exit 1
fi
over=""
for f in "${files[@]:2}"; do over="${over:+$over:}$REPO/$f"; done
(cd agents && npx tsx src/tools/study-config.ts diff ${over:+--extra "$over"}) || { echo "study-diff failed: not deploying" >&2; exit 1; }
echo "deploying the $world world: $cfg, app $app, arm $arm${extra:+, EXTRA_ENV_FILE=$extra}" >&2
# a stopped world stays stopped: note its stopped machines, deploy without waiting on them (--detach: a stopped machine
# has no health checks to pass), then stop again any the deploy started (deploy/study/fly-machines.sh)
stopped="$(deploy/study/fly-machines.sh stopped "$app" | tr '\n' ' ')"
if [ -n "${stopped// /}" ]; then
  echo "stopped machines ($stopped): they stay stopped; start the new version with fly machine start <id> -a $app" >&2
  # also when fly deploy fails part-way (set -e exits here): the trap still checks and stops them again
  # shellcheck disable=SC2064,SC2086
  trap "deploy/study/fly-machines.sh keep-stopped '$app' $stopped" EXIT
  fly deploy --config "$cfg" --remote-only --detach --build-arg STUDY_COMMIT="$(git rev-parse HEAD)" ${extra_args[@]+"${extra_args[@]}"}
else
  exec fly deploy --config "$cfg" --remote-only --build-arg STUDY_COMMIT="$(git rev-parse HEAD)" ${extra_args[@]+"${extra_args[@]}"}
fi
