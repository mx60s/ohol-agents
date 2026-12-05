#!/usr/bin/env bash
# Full deploy of the study world on Fly (fly.toml): only from a committed checkout, with the commit written into
# the image (/app/STUDY_COMMIT, which deploy/study/launch-checks.sh reports and the run records).
#   deploy/study/fly-deploy.sh [extra fly deploy args]
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO"
# the image runs the control world from these files: a placeholder pod id would deploy a machine that refuses to start
# in a loop, and NEW_RUN=1 would start a new run on every machine restart (the Fly world starts on a fresh volume with
# NEW_RUN=0 and resumes its run across redeploys and restarts; NEW_RUN is never flipped on Fly)
if grep -Eq '^(LLM_BASE_URL|LLM_PODS)=.*(CONTROL|MIXED)_POD_[0-9]+' deploy/study/control.env; then
  echo "deploy/study/control.env still has a placeholder pod id (CONTROL_POD_n): fill in the serving pod's id and commit" >&2
  exit 1
fi
if grep -Eq '^NEW_RUN=1' deploy/study/shared.env deploy/study/control.env; then
  echo "NEW_RUN=1 in the study's settings: never on Fly (each restart would start a new run); start on a fresh volume with NEW_RUN=0" >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "uncommitted changes: commit them first (fly deploy builds the working tree; the image must be the recorded commit)" >&2
  git status --short >&2
  exit 1
fi
(cd agents && npx tsx src/tools/study-config.ts diff) || { echo "study-diff failed: not deploying" >&2; exit 1; }
exec fly deploy --remote-only --build-arg STUDY_COMMIT="$(git rev-parse HEAD)" "$@"
