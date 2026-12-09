#!/usr/bin/env bash
# Keep a stopped study world stopped across a deploy (deploy/study/fly-deploy.sh):
#
#   deploy/study/fly-machines.sh stopped <app>               ids of the app's stopped (or suspended) machines, one a line
#   deploy/study/fly-machines.sh keep-stopped <app> <id>...  stop again any of these machines the deploy started
#
# A deploy must not start a world that was stopped (docs/pilot.md "On Fly"). The configs set min_machines_running = 0
# (with auto_stop_machines = "off" it has no other effect; at 1 a deploy started the stopped pilot machine on 9 Dec), and
# this check makes sure of it whatever flyctl does: a machine the deploy left running is stopped at once, with a warning,
# before its launch checks (study-diff, the pod probes) let the world start.
set -euo pipefail
cmd="${1:-}"
app="${2:-}"
[ -n "$app" ] || { echo "usage: $0 stopped|keep-stopped <app> [machine id...]" >&2; exit 2; }
shift 2
# "<id> <state>" per machine, from fly's JSON (node: the image and the laptop both have it)
states() {
  fly machine list -a "$app" --json | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const list = JSON.parse(s || "[]");
      for (const m of Array.isArray(list) ? list : []) if (m && m.id) console.log(`${m.id} ${m.state ?? "unknown"}`);
    });'
}
case "$cmd" in
  stopped)
    states | awk '$2 == "stopped" || $2 == "suspended" { print $1 }'
    ;;
  keep-stopped)
    [ "$#" -gt 0 ] || exit 0
    now="$(states)"
    for id in "$@"; do
      st="$(printf '%s\n' "$now" | awk -v id="$id" '$1 == id { print $2 }')"
      case "$st" in
        stopped|suspended|destroyed|"") ;;
        *)
          echo "WARNING: machine $id of $app was stopped before the deploy and is now $st: stopping it again (start it with fly machine start $id -a $app)" >&2
          fly machine stop "$id" -a "$app" >&2
          ;;
      esac
    done
    ;;
  *) echo "usage: $0 stopped|keep-stopped <app> [machine id...]" >&2; exit 2 ;;
esac
