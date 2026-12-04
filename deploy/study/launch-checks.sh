#!/usr/bin/env bash
# The study launch's tree checks (deploy/study/run-world.sh runs this before a world starts; also testable alone):
#
#   deploy/study/launch-checks.sh <repo> <server build dir> <app root>
#
# Prints the commit that would run and the patch-list digest ("commit <sha>", "patches <sha>"), and for the control's
# fixed adapter what the pods serve ("control-adapter <B sha256> <scale>"), and exits 0, or explains the refusal and
# exits 1:
# - <repo> is a git checkout with uncommitted changes (no bypass), or neither a checkout nor an image with a
#   STUDY_COMMIT file;
# - a hot-update override exists at <app root>/current (start.sh would run it instead of <repo>);
# - no game server at <build>/OneLife/server/OneLifeServer, or it was not built from <repo>/server/patches
#   (server/build.sh writes the list it applied to <build>/OneLife/server/mtsPatches.txt), or the binary's sha256
#   is not the "binary" line of that list (the list is written only after a successful build);
# - the control arm has a fixed adapter (CUT_ARM=control, ADAPTER_NAME=CONTROL_ADAPTER) and a pod does not serve it
#   from a directory built from the manifest entry ADAPTER_SOURCE (CONTROL_ADAPTER_SOURCE), the pods disagree on its
#   B hash or scale, those differ from the local manifest's entry (ADAPTER_MANIFEST, default
#   ~/ohol-traits/adapters/manifest.json, when it exists), the name does not change the model's output, or a
#   free-text reply through it begins with "{" (agents/src/tools/adapter-probe.ts): the control would otherwise run on
#   plain base, or on an adapter that breaks the json-false calls;
# - LLM_THINK_CUT is sentence or paragraph (THINK_CUT=...) and the cut's two steps fail against the configured pods
#   (agents/src/tools/cut-probe.ts; in the control arm on the adapter's model name).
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
# the control arm's fixed adapter (CONTROL_ADAPTER, CONTROL_ADAPTER_SOURCE; run-world.sh passes ADAPTER_NAME,
# ADAPTER_SOURCE): every pod must serve that entry under that name, built at the same scale from the same B, and it
# must change the output and answer free text as text. Its B hash and scale go to stdout for run-world.sh.
# ADAPTER_PROBE_DIR: the agents dir to run the probe from (default <repo>/agents).
cut_model=""; served_adapter=""
if [ "${CUT_ARM:-}" = control ] && [ -n "${ADAPTER_NAME:-}" ]; then
  probe_dir="${ADAPTER_PROBE_DIR:-${CUT_PROBE_DIR:-$repo/agents}}"
  if ! out="$(cd "$probe_dir" && OHOL_NO_DOTENV=1 npx tsx src/tools/adapter-probe.ts --base "${CUT_BASE:-}" ${CUT_PODS:+--pods "$CUT_PODS"} \
      --key-file "${CUT_KEY_FILE:-}" --name "$ADAPTER_NAME" --source "${ADAPTER_SOURCE:-}" \
      --manifest "${ADAPTER_MANIFEST-$HOME/ohol-traits/adapters/manifest.json}" 2>&1)"; then
    printf '%s\n' "$out" | sed 's/^/[adapter-probe] /' >&2
    echo "CONTROL_ADAPTER=$ADAPTER_NAME (${ADAPTER_SOURCE:-}), but the pods don't serve it as configured (adapter-probe above): refusing to start the control" >&2
    exit 1
  fi
  printf '%s\n' "$out" | grep -v '^served ' | tail -1 | sed 's/^/[adapter-probe] /' >&2
  served_adapter="$(printf '%s\n' "$out" | sed -n 's/^served //p' | tail -1)"
  cut_model="$ADAPTER_NAME"
fi
# the sentence / paragraph thinking cut: both of its steps must work against the configured pods (through whatever
# proxy the world uses) before a world starts. run-world.sh passes the arm's settings: THINK_CUT (LLM_THINK_CUT),
# CUT_BASE (LLM_BASE_URL), CUT_PODS (LLM_PODS), CUT_KEY_FILE (LLM_API_KEY_FILE), CUT_IDLE_S (LLM_THINK_CUT_IDLE_S),
# CUT_ARM (STUDY_ARM; mixed: an adapter model is probed through each pod's mixer), CUT_MIXER_KEY_FILE (MIXER_API_KEY_FILE),
# CUT_MIXER_SET (MIXER_SET).
# CUT_PROBE_DIR: the agents dir to run the probe from (default <repo>/agents).
if [ -n "${THINK_CUT:-}" ] && [ "$THINK_CUT" != hard ]; then
  probe_dir="${CUT_PROBE_DIR:-$repo/agents}"
  if ! out="$(cd "$probe_dir" && OHOL_NO_DOTENV=1 npx tsx src/tools/cut-probe.ts --base "${CUT_BASE:-}" ${CUT_PODS:+--pods "$CUT_PODS"} \
      --key-file "${CUT_KEY_FILE:-}" --idle-s "${CUT_IDLE_S:-60}" ${CUT_ARM:+--arm "$CUT_ARM"} ${cut_model:+--model "$cut_model"} \
      ${CUT_MIXER_KEY_FILE:+--mixer-key-file "$CUT_MIXER_KEY_FILE"} ${CUT_MIXER_SET:+--mixer-set "$CUT_MIXER_SET"} 2>&1)"; then
    printf '%s\n' "$out" | sed 's/^/[cut-probe] /' >&2
    echo "LLM_THINK_CUT=$THINK_CUT, but the thinking cut's two steps don't work against the configured pods (cut-probe above): refusing to start" >&2
    exit 1
  fi
  printf '%s\n' "$out" | tail -1 | sed 's/^/[cut-probe] /' >&2
fi
echo "commit $commit"
if [ -n "$served_adapter" ]; then echo "control-adapter $served_adapter"; fi
echo "patches $(printf '%s\n' "$want" | sha)"
