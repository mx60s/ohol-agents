#!/usr/bin/env bash
# Full deploy of the study world on Fly (fly.toml): only from a committed checkout, with the commit written into
# the image (/app/STUDY_COMMIT, which deploy/study/launch-checks.sh reports and the run records).
#   deploy/study/fly-deploy.sh [extra fly deploy args]
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO"
if [ -n "$(git status --porcelain)" ]; then
  echo "uncommitted changes: commit them first (fly deploy builds the working tree; the image must be the recorded commit)" >&2
  git status --short >&2
  exit 1
fi
(cd agents && npx tsx src/tools/study-config.ts diff) || { echo "study-diff failed: not deploying" >&2; exit 1; }
exec fly deploy --remote-only --build-arg STUDY_COMMIT="$(git rev-parse HEAD)" "$@"
