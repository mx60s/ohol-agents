#!/usr/bin/env bash
# The study launch's tree checks (deploy/study/run-world.sh runs this before a world starts; also testable alone):
#
#   deploy/study/launch-checks.sh <repo> <server build dir> <app root>
#
# Prints the commit that would run and the patch-list digest ("commit <sha>", "patches <sha>") and exits 0, or
# explains the refusal and exits 1:
# - <repo> is a git checkout with uncommitted changes (no bypass), or neither a checkout nor an image with a
#   STUDY_COMMIT file;
# - a hot-update override exists at <app root>/current (start.sh would run it instead of <repo>);
# - no game server at <build>/OneLife/server/OneLifeServer, or it was not built from <repo>/server/patches
#   (server/build.sh writes the list it applied to <build>/OneLife/server/mtsPatches.txt), or the binary's sha256
#   is not the "binary" line of that list (the list is written only after a successful build).
set -euo pipefail
repo="$1"; build="$2"; app_root="$3"
sha() { (sha256sum 2>/dev/null || shasum -a 256) | cut -d' ' -f1; }

if git -C "$repo" rev-parse HEAD >/dev/null 2>&1; then
  commit="$(git -C "$repo" rev-parse HEAD)"
  if [ -n "$(git -C "$repo" status --porcelain)" ]; then
    echo "uncommitted changes in $repo: commit them; a study world runs only a recorded commit" >&2
    exit 1
  fi
elif [ -s "$repo/STUDY_COMMIT" ]; then
  commit="$(tr -d '[:space:]' < "$repo/STUDY_COMMIT")"
  echo "[launch-checks] no git checkout at $repo: running commit $commit from $repo/STUDY_COMMIT (written when the image was built)" >&2
else
  echo "neither a git checkout nor a STUDY_COMMIT file at $repo: can't tell which commit would run" >&2
  exit 1
fi

if [ -e "$app_root/current" ] || [ -L "$app_root/current" ]; then
  echo "a hot-update override exists at $app_root/current: start.sh would run it instead of $repo; remove it first" >&2
  exit 1
fi

want="$( (cd "$repo/server/patches" && for p in *.patch; do printf '%s  %s\n' "$(sha < "$p")" "$p"; done) )"
n="$(printf '%s\n' "$want" | wc -l | tr -d ' ')"
have="$build/OneLife/server/mtsPatches.txt"
if [ ! -x "$build/OneLife/server/OneLifeServer" ]; then
  echo "no game server at $build/OneLife/server/OneLifeServer: build it with server/build.sh $build" >&2
  exit 1
fi
if [ ! -s "$have" ] || [ "$(grep -v -e '^digest ' -e '^binary ' "$have")" != "$want" ]; then
  echo "the game server at $build was not built from this checkout's $n patches (no or different $have): rebuild with server/build.sh $build" >&2
  exit 1
fi
# the list is written after a successful build with the binary's digest: an old binary beside a new list
# (a failed rebuild) or a binary replaced afterwards doesn't match
listed="$(sed -n 's/^binary //p' "$have")"
if [ -z "$listed" ] || [ "$listed" != "$(sha < "$build/OneLife/server/OneLifeServer")" ]; then
  echo "the game server binary at $build/OneLife/server/OneLifeServer is not the one $have was written for (${listed:+digest differs}${listed:-no binary digest: built before this check}): rebuild with server/build.sh $build" >&2
  exit 1
fi
echo "commit $commit"
echo "patches $(printf '%s\n' "$want" | sha)"
