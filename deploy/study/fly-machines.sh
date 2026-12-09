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
    # poll until the deploy has settled: `fly deploy --detach` returns before the machine updates are done, so a machine
    # can still be started after a first look. A listed machine found in any state but stopped, suspended, stopping or
    # gone is stopped, and stopped again on every look while it is not (fly refuses to stop a machine that is being
    # replaced, and the deploy then starts it). The check ends when all listed machines are stopped (or suspended, or gone)
    # on two looks in a row at least FLY_KEEP_STOPPED_MIN_S (30) after the start. After FLY_KEEP_STOPPED_WAIT_S (180), or
    # after FLY_KEEP_STOPPED_MAX_LIST_FAILS (6) failed machine lists in a row, it makes a last stop attempt on every listed
    # machine not known to be stopped, says which machine is in which state, and fails. Machines not listed (running
    # before the deploy) are never touched.
    [ "$#" -gt 0 ] || exit 0
    wait_s="${FLY_KEEP_STOPPED_WAIT_S:-180}"
    min_s="${FLY_KEEP_STOPPED_MIN_S:-30}"
    poll_s="${FLY_KEEP_STOPPED_POLL_S:-5}"
    max_fails="${FLY_KEEP_STOPPED_MAX_LIST_FAILS:-6}"
    start=$SECONDS
    warned=" "
    prev=""
    now=""
    known=0
    fails=0
    state_of() { printf '%s\n' "$now" | awk -v id="$1" '$1 == id { print $2 }'; }
    is_stopped() { case "$1" in stopped|suspended|destroyed) return 0 ;; *) return 1 ;; esac; }
    stop_one() {
      if fly machine stop "$1" -a "$app" >&2; then return 0; fi
      echo "WARNING: fly refused to stop machine $1 of $app (now ${2:-unknown}); trying again on the next look" >&2
      return 0
    }
    # the last attempt: stop every listed machine not known to be stopped, look once more, and say where each one is
    give_up() {
      echo "ERROR: $1" >&2
      if look="$(states)"; then now="$look"; known=1; else known=0; fi
      for id in "${ids[@]}"; do
        st=""
        if [ "$known" = 1 ]; then
          st="$(state_of "$id")"
          if is_stopped "$st" || [ -z "$st" ]; then continue; fi
        fi
        echo "ERROR: last attempt to stop machine $id of $app (now: ${st:-unknown})" >&2
        fly machine stop "$id" -a "$app" >&2 || echo "ERROR: fly refused to stop machine $id of $app" >&2
      done
      if look="$(states)"; then now="$look"; known=1; else known=0; fi
      for id in "${ids[@]}"; do
        if [ "$known" = 1 ]; then st="$(state_of "$id")"; else st="unknown (fly machine list failed)"; fi
        if is_stopped "$st" || [ -z "$st" ]; then
          echo "ERROR:   machine $id: ${st:-gone}" >&2
        else
          echo "ERROR:   machine $id: $st -- NOT STOPPED: stop it with fly machine stop $id -a $app" >&2
        fi
      done
      echo "ERROR: check with fly machine list -a $app" >&2
      exit 1
    }
    ids=("$@")
    while :; do
      if look="$(states)"; then
        now="$look"
        known=1
        fails=0
        cur=""
        final=1
        for id in "${ids[@]}"; do
          st="$(state_of "$id")"
          cur="$cur $id=$st"
          if is_stopped "$st" || [ -z "$st" ]; then continue; fi
          final=0
          [ "$st" = stopping ] && continue
          case "$warned" in
            *" $id "*) echo "WARNING: machine $id of $app is still $st: stopping it again" >&2 ;;
            *)
              echo "WARNING: machine $id of $app was stopped before the deploy and is now $st: stopping it again (start it with fly machine start $id -a $app)" >&2
              warned="$warned$id "
              ;;
          esac
          stop_one "$id" "$st"
        done
        if [ "$final" = 1 ] && [ "$cur" = "$prev" ] && [ $((SECONDS - start)) -ge "$min_s" ]; then break; fi
        if [ "$final" = 1 ]; then prev="$cur"; else prev=""; fi
      else
        fails=$((fails + 1))
        prev=""
        echo "WARNING: fly machine list -a $app failed ($fails in a row); trying again" >&2
        if [ "$fails" -ge "$max_fails" ]; then
          give_up "fly machine list -a $app failed $fails times in a row: cannot tell whether the machines stopped before the deploy ($*) are still stopped"
        fi
      fi
      if [ $((SECONDS - start)) -ge "$wait_s" ]; then
        give_up "the machines of $app ($*) did not settle stopped within ${wait_s}s"
      fi
      sleep "$poll_s"
    done
    ;;
  *) echo "usage: $0 stopped|keep-stopped <app> [machine id...]" >&2; exit 2 ;;
esac
