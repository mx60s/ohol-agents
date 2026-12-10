#!/usr/bin/env python3
"""Read the live world twice, a short time apart, and say in plain words how it is doing.

  python3 read_world.py                      # the pilot world, two readings 90 s apart
  python3 read_world.py --url http://localhost:8799 --gap 30
  python3 read_world.py --prev '<NUMBERS line from the last note>'     # also compare with an hour ago
  python3 read_world.py --pause-if-trouble   # may pause; only with OHOL_PAUSE_TOKEN set (see below)

It uses only public, read-only pages of the world's own web service: /api/state (the live numbers) and /api/events
(the last few hundred things agents did, said and thought). Python 3.8+, no packages to install.

What it prints: the numbers, a sample of recent turns, a list of findings (each marked ok, watch or TROUBLE), the
pause conditions that are met, one VERDICT line, and one NUMBERS line to paste into the note so the next check can
compare against it.

Pausing. This script can do exactly one thing to the world: POST /api/pause. It never resumes, halts, deploys or
touches a model server. It pauses only when all of these hold:
  - it was started with --pause-if-trouble,
  - the environment variable OHOL_PAUSE_TOKEN holds the world's control token (from a secret store; never put the
    token in a prompt, a file or a command line),
  - a pause condition (P1, P2 or P3 below) was true in both readings and is still true in a third reading taken just
    before pausing, and the world was running, not already paused, and rounds were going by.
Without the token it only reports that it would have paused.

Pause conditions (the world keeps going while the agents are not really playing, so lives are being lost to a fault):
  P1  the reply alarm is on: the world's own check says ordinary replies are failing.
  P2  half or more of recent replies are lost (unreadable, or with no valid action), over at least 30 recent replies.
  P3  the world is going on without several agents: at least 3 and at least a quarter of the living.
Everything else (world unreachable, already paused or halted, model down, no rounds going by, nobody alive, slow
rounds, agents repeating themselves) is reported and never paused: pausing would not help, or needs a person's judgment.

Exit code: 0 fine, 1 something to watch, 2 trouble, 3 trouble and a pause condition is met.
"""
import argparse, collections, json, math, os, sys, time, urllib.error, urllib.parse, urllib.request

DEFAULT_URL = "https://artificial-selection-pilot.fly.dev"
SLOW_ROUND_S = 20        # watch above this many seconds per round (earlier runs: 4-10 s with 36 agents)
LOST_SHARE_PAUSE = 0.5   # P2
LOST_SHARE_WATCH = 0.15
MIN_RECENT_REPLIES = 30  # P2 needs at least this many recent replies
REPEAT_WINDOW = 10       # an agent is "repeating" when REPEAT_SAME of its last REPEAT_WINDOW actions are the same
REPEAT_SAME = 9


def fetch(base, path, timeout=20, tries=3):
    """GET a JSON page; returns (data, None) or (None, short reason)."""
    err = "no attempt"
    for i in range(tries):
        try:
            req = urllib.request.Request(base + path, headers={"user-agent": "world-reader"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r), None
        except urllib.error.HTTPError as e:
            err = f"HTTP {e.code}"
        except Exception as e:  # timeouts, DNS, connection refused, bad JSON
            err = f"{type(e).__name__}: {str(e)[:80]}"
        if i + 1 < tries:
            time.sleep(8)
    return None, err


def g(d, *keys, default=None):
    for k in keys:
        if not isinstance(d, dict) or d.get(k) is None:
            return default
        d = d[k]
    return d


def numbers(state):
    """The handful of numbers a note needs, from one /api/state reading."""
    run, st = state.get("run") or {}, state.get("stats") or {}
    turn, rp, th = run.get("turn") or {}, st.get("replies") or {}, st.get("thinkTurns") or {}
    return {
        "at": int((state.get("now") or time.time() * 1000) / 1000),
        "run": run.get("id"), "status": run.get("status"), "pause": run.get("pauseKind"),
        "pauseReason": run.get("pauseReason"), "halt": run.get("haltReason"),
        "llmOk": g(run, "llmStatus", "ok", default=True), "llmError": g(run, "llmStatus", "lastError"),
        "round": turn.get("n"), "phase": turn.get("phase"), "heldRounds": turn.get("held"),
        "heldMs": turn.get("heldMs"), "missed": turn.get("missedTurns"), "without": len(turn.get("without") or []),
        "alive": st.get("alive"), "births": st.get("totalBirths"), "deaths": st.get("totalDeaths"),
        "families": st.get("families"), "gen": st.get("maxGeneration"), "calls": st.get("llmCalls"),
        "timeouts": st.get("llmAttemptTimeouts"), "aborts": st.get("llmDeadlineAborts"),
        "replyAlarm": bool(rp.get("failing")), "recentReplies": rp.get("recentCalls"),
        "recentFailures": rp.get("recentFailures"), "recentLost": rp.get("recentLostShare"),
        "invalidShare": rp.get("invalidShare"), "invalid": rp.get("invalidActions"),
        "thinkStarted": th.get("started"), "thinkKept": th.get("kept"), "thinkFailed": th.get("callFailures"),
        "summariesFailing": bool(g(st, "summaries", "failingSince")),
        "thinkCutFailing": bool(g(st, "thinkCut", "failing")),
        "stuckLives": len(g(state, "study", "failed", default=[]) or []),
    }


def pause_conditions(n):
    """The pause conditions true in one reading (only meaningful while the world is running and not paused)."""
    met = []
    if n["status"] != "running" or n["pause"]:
        return met
    if n["replyAlarm"]:
        met.append("P1")
    if (n["recentReplies"] or 0) >= MIN_RECENT_REPLIES and (n["recentLost"] or 0) >= LOST_SHARE_PAUSE:
        met.append("P2")
    if n["without"] >= max(3, math.ceil((n["alive"] or 0) / 4)):
        met.append("P3")
    return met


def diff(a, b, key):
    return (b[key] - a[key]) if isinstance(a.get(key), (int, float)) and isinstance(b.get(key), (int, float)) else None


def look_at_events(events):
    """Recent turns from /api/events: how fresh they are, who repeats, and a small sample to read."""
    out = {"count": len(events), "kinds": dict(collections.Counter(e.get("kind") for e in events))}
    if not events:
        return out
    out["spanMin"] = round((events[-1]["t"] - events[0]["t"]) / 60000, 1)
    out["lastAgeS"] = round(time.time() - events[-1]["t"] / 1000)
    acts = collections.defaultdict(list)
    for e in events:
        if e.get("kind") == "action" and e.get("agentId"):
            acts[e["agentId"]].append(e.get("text") or "")
    repeating = []
    for agent, texts in sorted(acts.items()):
        last = texts[-REPEAT_WINDOW:]
        if len(last) == REPEAT_WINDOW:
            text, n = collections.Counter(last).most_common(1)[0]
            if n >= REPEAT_SAME:
                repeating.append((agent, n, text[:70]))
    out["agentsWithEnoughActions"] = sum(1 for t in acts.values() if len(t) >= REPEAT_WINDOW)
    out["repeating"] = repeating
    out["system"] = [f'{time.strftime("%H:%M", time.gmtime(e["t"] / 1000))}Z {(e.get("text") or "")[:160]}'
                     for e in events if e.get("kind") == "system"][-8:]
    out["deaths"] = [f'{e.get("name") or "unnamed"}, age {g(e, "data", "age")}, {g(e, "data", "reason")}'
                     for e in events if e.get("kind") == "death"][-8:]
    sample = []
    for agent in sorted(acts, key=lambda a: -len(acts[a]))[:4]:
        mine = [e for e in events if e.get("agentId") == agent and e.get("kind") in ("action", "thought", "say")][-4:]
        sample.append((agent, [f'{e["kind"]}: {(e.get("text") or "")[:110]}' for e in mine]))
    out["sample"] = sample
    return out


def judge(a, b, gap_s, ev, prev):
    """Findings as (level, sentence); level is ok, watch or trouble."""
    f = []
    add = lambda level, text: f.append((level, text))
    rounds, calls = diff(a, b, "round"), diff(a, b, "calls")
    moving = bool(rounds and rounds > 0)

    if b["status"] == "running" and not b["pause"]:
        add("ok", "The world is running.")
    elif b["status"] == "paused" or b["pause"]:
        kind = b["pause"] or "unknown"
        why = {"owner": "someone paused it on purpose", "llm-outage": "the model server has been failing",
               "held": "the world is holding because agents cannot get decisions",
               "daily-cap": "the daily spending cap was reached"}.get(kind, kind)
        add("watch" if kind == "owner" else "trouble", f"The world is paused: {why}. Reason given: {b['pauseReason'] or 'none'}.")
    elif b["status"] == "halted":
        add("trouble", f"The run has ended (halted): {b['halt'] or 'no reason given'}.")
    else:
        add("trouble", f"The run is not started (status {b['status']}).")

    if b["llmOk"]:
        add("ok", "The model is answering.")
    else:
        add("trouble", f"The model is not answering: {b['llmError'] or 'no error text'}.")

    if b["status"] == "running" and not b["pause"]:
        if rounds is None:
            add("watch", "No round counter in the numbers, so round time could not be checked.")
        elif rounds < 0:
            add("watch", "The round counter went backwards: the agents service restarted during the check.")
        elif rounds == 0:
            if (b["alive"] or 0) > 0:
                add("trouble", f"No round finished in {gap_s:.0f} s although the world says it is running and "
                               f"{b['alive']} are alive ({calls or 0} model calls in that time): it may be silently stuck.")
        else:
            per = gap_s / rounds
            add("watch" if per > SLOW_ROUND_S else "ok", f"Rounds take about {per:.1f} s each ({rounds} in {gap_s:.0f} s).")

    alive = b["alive"]
    if alive == 0 and (b["round"] or 0) > 50:
        add("trouble", "Nobody is alive.")
    elif alive is not None:
        died = diff(a, b, "deaths") or 0
        level = "watch" if alive and died >= max(3, alive / 4) else "ok"
        add(level, f"{alive} alive in {b['families']} families; {b['births']} births and {b['deaths']} deaths so far, "
                   f"furthest generation {b['gen']}" + (f"; {died} died during this check." if died else "."))

    lost, recent = b["recentLost"], b["recentReplies"] or 0
    if b["replyAlarm"]:
        add("trouble", "The world's own reply alarm is on: ordinary replies are failing.")
    if lost is not None:
        text = f"{lost * 100:.0f}% of the last {recent} replies were lost (unreadable or no valid action)."
        if recent >= MIN_RECENT_REPLIES and lost >= LOST_SHARE_PAUSE:
            add("trouble", text)
        else:
            add("watch" if recent >= MIN_RECENT_REPLIES and lost >= LOST_SHARE_WATCH else "ok", text)
    elif b["invalidShare"] is not None:
        add("ok", f"Share of replies with no valid action over the whole run: {b['invalidShare']}.")

    if b["without"]:
        add("watch", f"The world is going on without {b['without']} agent(s) who could not get a decision.")
    missed = diff(a, b, "missed")
    if missed and moving and missed >= max(3, (alive or 0) / 2):
        add("watch", f"{missed} turns were missed during this check (an agent's turn passed without its decision).")
    held_ms = diff(a, b, "heldMs")
    if held_ms and held_ms / 1000 > gap_s * 0.5:
        add("watch", f"The world spent {held_ms / 1000:.0f} of the last {gap_s:.0f} s held, waiting for decisions.")
    if b["stuckLives"]:
        add("trouble", f"{b['stuckLives']} life/lives can never play (their model setup failed for good).")
    if b["summariesFailing"]:
        add("watch", "The yearly memory summaries are failing.")
    if b["thinkCutFailing"]:
        add("watch", "The step that ends thinking turns is failing.")

    if ev.get("count"):
        if b["status"] == "running" and not b["pause"] and ev["lastAgeS"] > 300:
            add("trouble", f"The newest recorded event is {ev['lastAgeS'] // 60} minutes old: agents are not acting.")
        rep, enough = ev["repeating"], ev["agentsWithEnoughActions"]
        if rep and enough and len(rep) >= max(3, enough / 3):
            add("watch", f"{len(rep)} of {enough} agents did the same action {REPEAT_SAME}+ times in their last {REPEAT_WINDOW}.")
        elif enough:
            add("ok", f"{len(rep)} of {enough} agents are repeating one action over and over.")
    elif "error" in ev:
        add("watch", f"Recent turns could not be read ({ev['error']}); judged from the numbers alone.")

    if prev:
        hours = (b["at"] - prev["at"]) / 3600 if prev.get("at") else None
        if hours and hours > 0.2 and prev.get("run") == b["run"]:
            dr, dc = diff(prev, b, "round"), diff(prev, b, "calls")
            if dr is not None and dr >= 0:
                level = "trouble" if dr == 0 and b["status"] == "running" and not b["pause"] else "ok"
                add(level, f"Since the last note ({hours:.1f} h ago): {dr} rounds, {dc} model calls, "
                           f"{diff(prev, b, 'births')} births, {diff(prev, b, 'deaths')} deaths, "
                           f"{diff(prev, b, 'thinkStarted')} thinking turns started.")
            else:
                add("watch", "The round counter is lower than in the last note: the agents service restarted since then.")
        elif prev.get("run") != b["run"]:
            add("watch", f"A different run is live now ({b['run']}); the last note was about {prev.get('run')}.")
    return f


def do_pause(base, conditions):
    """POST /api/pause with the token from the environment. Prints only the outcome; the token is never printed."""
    token = os.environ.get("OHOL_PAUSE_TOKEN", "").strip()
    if not token:
        return "would have paused, but no pause token is available (read-only)"
    reason = urllib.parse.quote(f"watchdog: {' '.join(conditions)}")
    req = urllib.request.Request(f"{base}/api/pause?reason={reason}", method="POST", data=b"",
                                 headers={"authorization": f"Bearer {token}", "user-agent": "world-reader"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            body = json.load(r)
        return f"PAUSED the world ({body.get('result')})" if body.get("ok") else f"pause was refused: {body.get('result')}"
    except urllib.error.HTTPError as e:
        return f"pause failed: HTTP {e.code}" + (" (the token was not accepted)" if e.code == 403 else "")
    except Exception as e:
        return f"pause failed: {type(e).__name__}"


def main():
    ap = argparse.ArgumentParser(description="Read the live world and report how it is doing.")
    ap.add_argument("--url", default=os.environ.get("WORLD_URL", DEFAULT_URL))
    ap.add_argument("--gap", type=float, default=90, help="seconds between the two readings")
    ap.add_argument("--prev", default="", help="the NUMBERS line (or its JSON) from the last note")
    ap.add_argument("--pause-if-trouble", action="store_true")
    args = ap.parse_args()
    base = args.url.rstrip("/")
    stamp = time.strftime("%Y-%m-%d %H:%MZ", time.gmtime())
    print(f"World check, {stamp}, {base}")

    s1, err = fetch(base, "/api/state")
    if s1 is None:
        print(f"\nTROUBLE  The world's web service did not answer ({err}). Either its machine is stopped (on purpose or"
              " not) or it has crashed. Nothing can be paused from here.")
        print("\nPAUSE CONDITIONS MET: none\nVERDICT: TROUBLE (unreachable)")
        print("NUMBERS " + json.dumps({"at": int(time.time()), "status": "unreachable"}))
        sys.exit(2)
    a = numbers(s1)
    t1 = time.time()
    time.sleep(max(0, args.gap))
    s2, err = fetch(base, "/api/state")
    if s2 is None:
        print(f"\nTROUBLE  The world answered once and then stopped answering ({err}).")
        print("\nPAUSE CONDITIONS MET: none\nVERDICT: TROUBLE (unreachable)")
        print("NUMBERS " + json.dumps(a))
        sys.exit(2)
    b, gap_s = numbers(s2), time.time() - t1

    evd, err = fetch(base, "/api/events?since=0", tries=2)
    ev = look_at_events((evd or {}).get("events") or []) if evd is not None else {"error": err}

    prev = None
    if args.prev:
        try:
            prev = json.loads(args.prev[args.prev.index("{"):])
        except ValueError:
            print("(the --prev text was not readable; comparing nothing)")

    findings = judge(a, b, gap_s, ev, prev)
    rounds = diff(a, b, "round")
    both = [c for c in pause_conditions(a) if c in pause_conditions(b)] if rounds and rounds > 0 else []

    print(f"\nRun {b['run']}: status {b['status']}, round {b['round']}, {b['alive']} alive, {b['calls']} model calls, "
          f"thinking turns {b['thinkStarted']} started / {b['thinkKept']} kept, held rounds {b['heldRounds']}, "
          f"missed turns {b['missed']}.")
    print("\nFindings")
    for level, text in findings:
        print(f"  {'TROUBLE' if level == 'trouble' else level:8}{text}")

    if ev.get("count"):
        print(f"\nRecent turns ({ev['count']} events over {ev['spanMin']} min, newest {ev['lastAgeS']} s old; {ev['kinds']})")
        for agent, lines in ev["sample"]:
            print(f"  {agent}")
            for line in lines:
                print(f"    {line}")
        for agent, n, text in ev["repeating"][:6]:
            print(f"  repeating: {agent} did \"{text}\" {n} of its last {REPEAT_WINDOW} actions")
        for line in ev["deaths"]:
            print(f"  death: {line}")
        for line in ev["system"]:
            print(f"  system: {line}")

    pause_note = ""
    if both and args.pause_if_trouble:
        s3, _ = fetch(base, "/api/state", tries=1)
        still = [c for c in both if s3 is not None and c in pause_conditions(numbers(s3))]
        pause_note = do_pause(base, still) if still else "the pause condition cleared on a third look; not pausing"
    elif both:
        pause_note = "not asked to pause (read-only)"

    worst = "TROUBLE" if any(l == "trouble" for l, _ in findings) or both else "WATCH" if any(l == "watch" for l, _ in findings) else "OK"
    print(f"\nPAUSE CONDITIONS MET: {' '.join(both) if both else 'none'}" + (f" -> {pause_note}" if pause_note else ""))
    print(f"VERDICT: {worst}")
    print("NUMBERS " + json.dumps(b, separators=(",", ":")))
    sys.exit(3 if both else 2 if worst == "TROUBLE" else 1 if worst == "WATCH" else 0)


if __name__ == "__main__":
    main()
