#!/usr/bin/env bash
# Run the OHOL server out of a persistent run dir (world .db files and logs
# land there).
#
# Usage: server/run.sh [build_dir] [run_dir]
#   defaults: .ohol-build and .ohol-run at repo root
#
# Every start: links all build artifacts into the run dir, copies the stock
# settings, then overlays our overrides from server/settings/.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BUILD="$(cd "${1:-$HERE/../.ohol-build}" && pwd)"
RUN="${2:-$HERE/../.ohol-run}"
mkdir -p "$RUN"
RUN="$(cd "$RUN" && pwd)"
SRC="$BUILD/OneLife/server"

cd "$RUN"

for f in "$SRC"/*; do
  name="$(basename "$f")"
  [ "$name" = "settings" ] && continue
  [ "$name" = "contentSettings" ] && continue
  # never clobber something the server created in the run dir
  if [ -e "$name" ] && [ ! -L "$name" ]; then continue; fi
  ln -sfn "$f" "$name"
done

rm -rf settings
cp -R "$SRC/settings" settings
for f in "$HERE"/settings/*.ini; do
  cp "$f" settings/
done

# Game-content settings (OneLifeData7/contentSettings): a real copy, overlaid
# with server/contentSettings/*.ini (e.g. periodicPlacements.ini: only the
# rocket launch site, see README). Delete an overlay file to get stock back.
rm -rf contentSettings
cp -RL "$SRC/contentSettings" contentSettings
for f in "$HERE"/contentSettings/*.ini; do
  [ -e "$f" ] || continue
  cp "$f" contentSettings/
done

# TIME_SCALE=k (same var the agents read): game clock runs k x slower, see
# server/patches/time-scale.patch. OHOL_SETTING_timeScale wins if both set.
if [ -n "${TIME_SCALE:-}" ]; then
  printf '%s' "$TIME_SCALE" > settings/timeScale.ini
  echo "setting override: timeScale=$TIME_SCALE (TIME_SCALE)"
fi

# TURN_CLOCK=1 (same var the agents read): game clock runs only up to the
# target in mtsClockTarget.txt, see server/patches/turn-clock.patch and
# docs/turn-clock.md. Default off. OHOL_SETTING_mtsTurnClock wins if both set.
if [ -n "${TURN_CLOCK:-}" ]; then
  printf '%s' "$TURN_CLOCK" > settings/mtsTurnClock.ini
  echo "setting override: mtsTurnClock=$TURN_CLOCK (TURN_CLOCK)"
fi

# Env overrides: OHOL_SETTING_<name>=<value> writes settings/<name>.ini
# e.g. OHOL_SETTING_maxPlayers=80
while IFS='=' read -r key value; do
  name="${key#OHOL_SETTING_}"
  printf '%s' "$value" > "settings/$name.ini"
  echo "setting override: $name=$value"
done < <(env | grep '^OHOL_SETTING_' || true)

# MAP_SEED="<a> <b>" (two unsigned ints): the terrain seed of a fresh world (map.cpp reads biomeRandSeed.txt;
# without it a new world gets a new seed). Written only when the run dir has no seed yet, so an existing world
# keeps its land. The study's two worlds share one (deploy/study/shared.env).
if [ -n "${MAP_SEED:-}" ]; then
  if ! [[ "$MAP_SEED" =~ ^[0-9]+\ [0-9]+$ ]]; then echo "MAP_SEED must be two unsigned integers, \"<a> <b>\"" >&2; exit 1; fi
  if [ ! -s biomeRandSeed.txt ]; then
    printf '%s' "$MAP_SEED" > biomeRandSeed.txt
    echo "map seed: $MAP_SEED (MAP_SEED, fresh world)"
  elif [ "$(tr -s ' \n' ' ' < biomeRandSeed.txt | sed 's/ *$//')" != "$MAP_SEED" ]; then
    echo "WARNING: MAP_SEED=$MAP_SEED but this world already has seed $(cat biomeRandSeed.txt); keeping the world's" >&2
  fi
fi

# Periodic placement on without our placement list would run the stock one
# (Dark Nosaj with a false apocalypse message, Cluestones): refuse to start.
pp="$(tr -d '[:space:]' < settings/allowPeriodicPlacements.ini 2>/dev/null || true)"
if [ "${pp:-0}" != 0 ] && [ ! -f "$HERE/contentSettings/periodicPlacements.ini" ]; then
  echo "run.sh: allowPeriodicPlacements=$pp but $HERE/contentSettings/periodicPlacements.ini is missing" >&2
  echo "run.sh: the image or checkout lacks server/contentSettings/; refusing to start with the stock placement list" >&2
  exit 1
fi

# The turn clock persists its game time in mtsClockGame.txt. With the turn
# clock off the server doesn't update that file, so set it aside: switching
# back on then starts from the normal game clock instead of jumping back.
tc="$(tr -d '[:space:]' < settings/mtsTurnClock.ini 2>/dev/null || true)"
if [ "${tc:-0}" = 0 ] && [ -f mtsClockGame.txt ]; then
  mv -f mtsClockGame.txt mtsClockGame.txt.off
  echo "turn clock off: moved mtsClockGame.txt to mtsClockGame.txt.off"
fi

# Match the phase of native whole-second timers across fresh study worlds.
# A world with an existing clock or database keeps its own timeline.
if [ "${tc:-0}" != 0 ] && [ -n "${STUDY_GAME_START_S:-}" ] &&
   [ ! -e mtsClockGame.txt ] && [ ! -e mtsClockGame.txt.off ] &&
   [ ! -e timeScaleEpoch.txt ] && [ ! -e map.db ] && [ ! -e playerSaves.txt ]; then
  if ! [[ "$STUDY_GAME_START_S" =~ ^[1-9][0-9]{0,9}$ ]]; then
    echo "STUDY_GAME_START_S must be a positive epoch in whole seconds" >&2
    exit 1
  fi
  printf '%s.000000\n' "$STUDY_GAME_START_S" > mtsClockGame.txt.tmp
  mv -f mtsClockGame.txt.tmp mtsClockGame.txt
  echo "fresh study game clock: $STUDY_GAME_START_S"
fi

if [ -n "${PORT_OVERRIDE:-}" ]; then
  printf '%s' "$PORT_OVERRIDE" > settings/port.ini
fi

echo "starting OneLifeServer in $RUN on port $(cat settings/port.ini)"
exec "$SRC/OneLifeServer"
