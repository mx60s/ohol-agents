#!/usr/bin/env bash
# Fetch, patch, and build the stock OHOL server plus our dumpGameData tool.
#
# Usage: server/build.sh [build_dir]     (default: .ohol-build at repo root)
#
# Works on Linux (Docker/Railway) and macOS (local dev). Needs git, g++, make.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BUILD="${1:-$HERE/../.ohol-build}"
mkdir -p "$BUILD"
BUILD="$(cd "$BUILD" && pwd)"

# Pinned upstream sources, by commit, in one file both builds read (server/sources.env; a moving branch or tag would
# let two builds of "the same" server differ)
# shellcheck source=sources.env
. "$HERE/sources.env"
for v in ONELIFE_COMMIT MINORGEMS_COMMIT DATA_COMMIT; do
  [[ "${!v}" =~ ^[0-9a-f]{40}$ ]] || { echo "server/sources.env: $v must be a 40-hex commit (got '${!v}')" >&2; exit 1; }
done

case "$(uname -s)" in
  Darwin) PLATFORM=2 ;;
  *) PLATFORM=1 ;;
esac
JOBS="$( (nproc || sysctl -n hw.ncpu) 2>/dev/null || echo 4)"

cd "$BUILD"

fetch() { # name commit [sparse dirs...]: the checkout ends at exactly that commit (an existing one is moved to it)
  local name="$1" commit="$2"; shift 2
  if [ ! -d "$name/.git" ]; then
    git init -q "$name"
    git -C "$name" remote add origin "https://github.com/jasonrohrer/$name.git"
    if [ "$#" -gt 0 ]; then
      git -C "$name" config core.sparseCheckout true
      git -C "$name" sparse-checkout set "$@"
    fi
  fi
  if [ "$(git -C "$name" rev-parse HEAD 2>/dev/null)" != "$commit" ]; then
    git -C "$name" fetch -q --depth 1 ${1:+--filter=blob:none} origin "$commit"
    git -C "$name" checkout -q --force "$commit"
  fi
  [ "$(git -C "$name" rev-parse HEAD)" = "$commit" ] || { echo "$name is not at the pinned $commit" >&2; exit 1; }
}

echo "== fetching sources"
fetch minorGems "$MINORGEMS_COMMIT"
fetch OneLife "$ONELIFE_COMMIT"
fetch OneLifeData7 "$DATA_COMMIT" objects transitions categories tutorialMaps contentSettings

echo "== applying patches"
git -C OneLife checkout -q -- .
rm -f OneLife/server/mtsGameTime.h  # created by time-scale.patch (untracked)
rm -f OneLife/server/mtsPlayerSaves.h  # created by player-saves.patch
for p in "$HERE"/patches/*.patch; do
  git -C OneLife apply "$p"
  echo "applied $(basename "$p")"
done

# the patches this binary is built with, for the study launch check (deploy/study/run-world.sh): one line per
# patch (sha256, name), one per source repository ("source <repo> <commit>"), a digest of them all, and the sha256 of the binary built from them ("binary <sha>");
# run.sh links it into the run dir with the binary. The list is removed before the build and written only after
# a successful one, so a failed build can't leave an old binary beside a new list (launch-checks.sh also checks
# the binary's digest against the list).
LIST="$BUILD/OneLife/server/mtsPatches.txt"
rm -f "$LIST"
filesha() { (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | cut -d' ' -f1; }
{
  ( cd "$HERE/patches" && for p in *.patch; do printf '%s  %s\n' "$(filesha "$p")" "$p"; done )
  # the sources it was built from (the commits actually checked out), in the order launch-checks.sh expects
  for r in minorGems OneLife OneLifeData7; do printf 'source %s %s\n' "$r" "$(git -C "$BUILD/$r" rev-parse HEAD)"; done
} > "$BUILD/mtsPatches.pending"
echo "== building server"
cd "$BUILD/OneLife/server"
cp "$HERE/tools/mtsDumpGameData.h" ./mtsDumpGameData.h
./configure "$PLATFORM" > /dev/null
make -j"$JOBS" > /dev/null 2>&1 || make  # rerun serially to show errors
[ -x OneLifeServer ] || { echo "build produced no OneLifeServer" >&2; exit 1; }
{ cat "$BUILD/mtsPatches.pending"; echo "digest $(filesha "$BUILD/mtsPatches.pending")"; echo "binary $(filesha OneLifeServer)"; } > "$LIST.tmp"
mv "$LIST.tmp" "$LIST"
rm -f "$BUILD/mtsPatches.pending"
echo "$SERVER_CODE_VERSION" > serverCodeVersionNumber.txt

echo "== linking game data"
for d in objects transitions categories tutorialMaps contentSettings \
         dataVersionNumber.txt isAHAP.txt; do
  ln -sfn "../../OneLifeData7/$d" "$d"
done

echo "== dumping game data (objects + transitions JSON)"
# run in a scratch dir so the server's startup logs don't land in the build
SCRATCH="$BUILD/dump-scratch"
rm -rf "$SCRATCH" && mkdir -p "$SCRATCH"
for d in objects transitions categories tutorialMaps contentSettings \
         dataVersionNumber.txt isAHAP.txt settings; do
  ln -sfn "$BUILD/OneLife/server/$d" "$SCRATCH/$d"
done
(cd "$SCRATCH" && OHOL_DUMP_GAME_DATA="$BUILD/game-data.json" \
  "$BUILD/OneLife/server/OneLifeServer" > dump.log 2>&1) || {
  tail -20 "$SCRATCH/dump.log"; exit 1; }
echo "wrote $BUILD/game-data.json ($(wc -c < "$BUILD/game-data.json") bytes)"

echo "done: $BUILD/OneLife/server/OneLifeServer"
