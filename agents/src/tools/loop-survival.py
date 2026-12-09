#!/usr/bin/env python3
"""Do loops end sooner after a thinking turn? A survival-style comparison from the pilot logs alone.

  python3 loop-survival.py [--log-dir <run dir>] [--out <file>]

Reads llm.jsonl and the rotated llm.<stamp>.jsonl files of one run read-only (Python standard library only) and
prints the tables below; --out also writes them to a file.

Definitions
  Life: agentId + lifeIndex + playerId. Its decisions are the llm.jsonl lines with no "kind" and a reply, in time
  order (duplicates with the same t dropped).
  Action of a decision: the first action's type plus its target, normalised: "x,y" when it has x and y, the person
  (number without "#", or "x,y" when the person is given as a position) when it has one, "turns" for wait (so every
  wait is the same action whatever its length), nothing else for the other types (eat, emote, say, search, ...).
  A reply without a readable action counts as the action "none".
  Thinking decisions (action think) are taken out of the sequence before runs are counted: a think is not an action
  in the world, and leaving it in would end every loop it sits in by definition.
  Run length so far at a decision: how many consecutive decisions up to and including it have its action.
  Loop: a run of >= 5 consecutive decisions with the identical action. A loop ends at the first decision whose
  action differs.
  Completed thinking turn: a kind "think" line with outcome "kept" ("interrupted-kept" is reported on its own line).
  It is placed in its life at the latest unmatched decision with action think before the think line's t (the think
  line is written when the thinking ends); its startRound should equal that decision's round, and the number that do
  is printed.
  Think event: a completed thinking turn whose preceding decision (the last non-think decision before the think) had
  run length so far L >= 5. Ended = one of the next 5 decisions after the think (thinks skipped) has a different
  action from the loop's.
  Baseline: every decision with run length so far L >= 5 whose next 5 decisions contain no think decision. Ended = one
  of those 5 decisions has a different action.
  Windows cut short by the end of a life (fewer than 5 decisions left) count only if the loop ended within them.
  L buckets: 5-9, 10-19, 20-49, 50+. Age at a decision: "Age N of at most" in its view (the last one seen when a
  line has no view). Children: 3 <= age < 14. Adults: age >= 14. Babies (< 3) are in the totals only.
  Hazard = ended / n, with a Wilson 95% interval.
  Woken waits: a wait decision's result is read from the next decision's YOUR LAST ACTIONS (its newest action line,
  which must be the wait). Woken by speech not addressed to the agent: the result contains "woken:" and "spoke
  nearby" and neither "spoke to you" nor "said your name".
"""
import argparse, glob, json, math, os, re, sys
from collections import defaultdict

WINDOW = 5
MIN_LOOP = 5
BUCKETS = [(5, 9), (10, 19), (20, 49), (50, 10 ** 9)]

def bucket(L):
    for lo, hi in BUCKETS:
        if lo <= L <= hi: return f"{lo}-{hi}" if hi < 10 ** 9 else f"{lo}+"
    return None
BLABELS = [bucket(lo) for lo, _ in BUCKETS]

def wilson(k, n, z=1.96):
    if n == 0: return (float("nan"), float("nan"))
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (c - h, c + h)

def first_action(reply):
    try: r = json.loads(reply)
    except Exception: return None
    if not isinstance(r, dict): return None
    a = r.get("actions") if r.get("actions") is not None else r.get("action")
    if isinstance(a, list): a = a[0] if a else None
    return a if isinstance(a, dict) else None

def norm_action(a):
    if a is None: return "none"
    t = str(a.get("type", "none")).strip().lower()
    if t == "command" and str(a.get("name", "")).lower() == "think": t = "think"
    if t == "wait": return "wait turns"
    if "x" in a and "y" in a and "person" not in a: return f"{t} {a['x']},{a['y']}"
    if "person" in a:
        p = a["person"]
        if isinstance(p, dict): p = f"{p.get('x')},{p.get('y')}"
        else: p = str(p).lstrip("#").strip()
        return f"{t} {p}"
    return t

# also OBS_COMPACT's collapsed lines: "- 4 to 1 turns ago: give ... (×4)" (the newest of the run is what counts)
ACT_LINE = re.compile(r"^- (just now|\d+ turns? ago|\d+ to \d+ turns ago|\d+ turns ago to just now): (.*?)(?: \(×\d+\))?$")
# the age in either page form: "Age 25.7 of at most 60.", OBS_COMPACT "Age 25." or "Age: newborn." (0)
AGE_LINE = re.compile(r"^Age (\d+(?:\.\d+)?)(?: of at most \d+)?\.|^Age: (newborn)\.", re.M)

def age_of(obs):
    m = AGE_LINE.search(obs)
    if not m: return None
    return 0.0 if m[2] else float(m[1])

def newest_action_line(obs):
    i = obs.find("== YOUR LAST ACTIONS ==")
    if i < 0: return None
    j = obs.find("\n== ", i + 5)
    last = None
    for ln in obs[i:j if j > 0 else None].split("\n"):
        m = ACT_LINE.match(ln)
        if m and not m[2].startswith('"') and " -> " in m[2]: last = m[2]
    return last

def load(run):
    files = sorted(glob.glob(os.path.join(run, "llm.2*.jsonl"))) + [os.path.join(run, "llm.jsonl")]
    decs, thinks, seen = defaultdict(list), [], set()
    for f in files:
        if not os.path.exists(f): continue
        with open(f) as fh:
            for line in fh:
                try: r = json.loads(line)
                except Exception: continue
                k = r.get("kind")
                key = (r.get("agentId"), r.get("lifeIndex"), r.get("playerId"))
                if k == "think":
                    thinks.append(r); continue
                if k is not None or "reply" not in r or not r.get("agentId"): continue
                if (r.get("t"), key) in seen: continue
                seen.add((r.get("t"), key))
                obs = r.get("observation") or ""
                decs[key].append({"t": r["t"], "round": r.get("round"), "act": norm_action(first_action(r.get("reply"))),
                                  "age": age_of(obs), "newest": newest_action_line(obs) if obs else None})
    for key, ds in decs.items():
        ds.sort(key=lambda d: d["t"])
        age = None
        for d in ds:
            if d["age"] is None: d["age"] = age
            else: age = d["age"]
    return decs, thinks

def group(age):
    if age is None or age < 3: return "baby"
    return "child" if age < 14 else "adult"

def analyse(decs, thinks):
    # place each think line at its decision
    think_at = {}  # (key, index in full list) -> think line
    matched = round_ok = unmatched = 0
    for th in sorted(thinks, key=lambda r: r["t"]):
        key = (th.get("agentId"), th.get("lifeIndex"), th.get("playerId"))
        ds = decs.get(key, [])
        cand = [i for i, d in enumerate(ds) if d["act"] == "think" and d["t"] < th["t"] and (key, i) not in think_at]
        if not cand: unmatched += 1; continue
        i = cand[-1]
        think_at[(key, i)] = th
        matched += 1
        if ds[i]["round"] == th.get("startRound"): round_ok += 1

    base = defaultdict(lambda: [0, 0])     # (group, bucket) -> [n, ended]
    events = defaultdict(lambda: [0, 0])   # (outcome, trigger, group, bucket) -> [n, ended]
    think_totals = defaultdict(int)        # (outcome, trigger) -> completed thinks; also in-loop counts
    turns = defaultdict(lambda: [0, 0, 0])  # group -> [decisions, in a maximal run >= 5, run length so far >= 5]
    turns_type = defaultdict(lambda: [0, 0])  # group -> [decisions, in a maximal run >= 5 of the same action type]
    early_thinks = 0                          # thinks before a life's first action (not after any decision)
    waits = {"wait_in_loops": 0, "woken_nearby": 0, "woken_any": 0, "woken_addressed": 0, "all_waits": 0, "all_woken_nearby": 0, "unread": 0}

    for key, ds in decs.items():
        # the sequence without thinks; remember where thinks sat (before which non-think position)
        seq, think_before = [], defaultdict(list)  # think_before[p] = think lines between seq[p-1] and seq[p]
        has_think_before = defaultdict(bool)
        for i, d in enumerate(ds):
            if d["act"] == "think":
                has_think_before[len(seq)] = True
                if (key, i) in think_at: think_before[len(seq)].append(think_at[(key, i)])
                continue
            d = dict(d)
            d["next_newest"] = ds[i + 1]["newest"] if i + 1 < len(ds) else None
            seq.append(d)
        n = len(seq)
        run = [0] * n
        for p in range(n):
            run[p] = run[p - 1] + 1 if p and seq[p]["act"] == seq[p - 1]["act"] else 1
        maxrun = [0] * n
        p = 0
        while p < n:
            q = p
            while q + 1 < n and seq[q + 1]["act"] == seq[p]["act"]: q += 1
            for r_ in range(p, q + 1): maxrun[r_] = q - p + 1
            p = q + 1
        # the same with the action type alone (target ignored), for the share-of-turns comparison only
        tmax = [0] * n
        p = 0
        while p < n:
            q = p
            while q + 1 < n and seq[q + 1]["act"].split()[0] == seq[p]["act"].split()[0]: q += 1
            for r_ in range(p, q + 1): tmax[r_] = q - p + 1
            p = q + 1
        early_thinks += len(think_before.get(0, []))

        def ended_within(p, act):
            """does the loop with action act end in seq[p+1 .. p+WINDOW]? None if censored"""
            for q in range(p + 1, min(n, p + 1 + WINDOW)):
                if seq[q]["act"] != act: return True
            return False if p + WINDOW < n else None

        for p in range(n):
            g = group(seq[p]["age"])
            turns[g][0] += 1
            if maxrun[p] >= MIN_LOOP: turns[g][1] += 1
            if run[p] >= MIN_LOOP: turns[g][2] += 1
            turns_type[g][0] += 1
            turns_type[g][1] += int(tmax[p] >= MIN_LOOP)
            # baseline
            if run[p] >= MIN_LOOP and not any(has_think_before[q] for q in range(p + 1, p + 1 + WINDOW)):
                e = ended_within(p, seq[p]["act"])
                if e is not None:
                    for gg in (g, "all"):
                        base[(gg, bucket(run[p]))][0] += 1
                        base[(gg, bucket(run[p]))][1] += int(e)
            # think events: thinks sitting right after seq[p]
            for th in think_before.get(p + 1, []):
                oc, tr = th.get("outcome"), th.get("trigger")
                think_totals[(oc, tr, "all")] += 1
                if run[p] < MIN_LOOP: continue
                think_totals[(oc, tr, "in loop")] += 1
                e = ended_within(p, seq[p]["act"])
                if e is None: think_totals[(oc, tr, "censored")] += 1; continue
                for gg in (g, "all"):
                    events[(oc, tr, gg, bucket(run[p]))][0] += 1
                    events[(oc, tr, gg, bucket(run[p]))][1] += int(e)
            # waits
            if seq[p]["act"] == "wait turns":
                res = seq[p]["next_newest"]
                ok = res is not None and res.startswith("wait")
                nearby = ok and "woken:" in res and "spoke nearby" in res and "spoke to you" not in res and "said your name" not in res
                waits["all_waits"] += 1
                waits["all_woken_nearby"] += int(nearby)
                if maxrun[p] >= MIN_LOOP:
                    waits["wait_in_loops"] += 1
                    if not ok: waits["unread"] += 1
                    waits["woken_nearby"] += int(nearby)
                    waits["woken_any"] += int(ok and "woken:" in res)
                    waits["woken_addressed"] += int(ok and "woken:" in res and ("spoke to you" in res or "said your name" in res))
    return dict(base=base, events=events, think_totals=think_totals, turns=turns, turns_type=turns_type, early_thinks=early_thinks, waits=waits,
                matched=matched, round_ok=round_ok, unmatched=unmatched, nthinks=len(thinks))

def fmt(k, n):
    if n == 0: return f"{'-':>22}"
    lo, hi = wilson(k, n)
    return f"{k:>4}/{n:<5} {k / n:5.2f} [{lo:.2f}, {hi:.2f}]"

def report(res, run):
    out = []
    w = out.append
    w(f"Loop survival after thinking turns. Run: {os.path.basename(run.rstrip('/'))}. Script: agents/src/tools/loop-survival.py.")
    w(__doc__.split("Definitions", 1)[1].rstrip().replace("\n  ", "\n"))
    w("")
    tt = res["think_totals"]
    w(f"Think lines: {res['nthinks']}; placed at a think decision: {res['matched']} (startRound equal to that decision's round: {res['round_ok']}); not placed: {res['unmatched']}.")
    w(f"  {res['early_thinks']} of them came before the life's first action (nothing to compare with), and are left out below.")
    for oc in ("kept", "interrupted-kept"):
        for tr in ("nudge", "voluntary"):
            a = tt.get((oc, tr, "all"), 0)
            if not a: continue
            w(f"  {oc:<16} {tr:<9}: {a:>3} after an action, {tt.get((oc, tr, 'in loop'), 0):>3} during a loop (run >= 5), of which {tt.get((oc, tr, 'censored'), 0)} cut short by the end of the life")
    w("")
    w(f"Hazard: share of loops that ended within {WINDOW} decisions. Format: ended/n  share [Wilson 95%].")
    for g, gname in (("all", "All ages"), ("child", "Children, age 3-13"), ("adult", "Adults, age 14+")):
        w("")
        w(f"{gname}")
        w(f"  {'run so far':<11}{'baseline (no think)':>24}{'after kept think, nudged':>28}{'after kept think, voluntary':>28}{'after kept think, both':>26}")
        tot = {"b": [0, 0], "n": [0, 0], "v": [0, 0], "a": [0, 0]}
        for b in BLABELS:
            bn, be = res["base"].get((g, b), [0, 0])
            nn, ne = res["events"].get(("kept", "nudge", g, b), [0, 0])
            vn, ve = res["events"].get(("kept", "voluntary", g, b), [0, 0])
            for k_, (x, y) in (("b", (be, bn)), ("n", (ne, nn)), ("v", (ve, vn)), ("a", (ne + ve, nn + vn))):
                tot[k_][0] += x; tot[k_][1] += y
            w(f"  {b:<11}{fmt(be, bn):>24}{fmt(ne, nn):>28}{fmt(ve, vn):>28}{fmt(ne + ve, nn + vn):>26}")
        w(f"  {'all L>=5':<11}{fmt(*tot['b']):>24}{fmt(*tot['n']):>28}{fmt(*tot['v']):>28}{fmt(*tot['a']):>26}")
    ik = [(k, v) for k, v in res["events"].items() if k[0] == "interrupted-kept" and k[2] == "all"]
    w("")
    if ik:
        for k, (n, e) in ik: w(f"Interrupted-kept ({k[1]}), run {k[3]}: {e}/{n} ended within {WINDOW}.")
    else:
        w("Interrupted-kept thinking turns during a loop: none (the one interrupted-kept turn did not sit in a run of >= 5).")
    w("")
    w("Decisions in loops (thinks excluded from the sequence).")
    w(f"  {'group':<20}{'decisions':>10}{'in a run >= 5 (whole run)':>30}{'run so far >= 5 (middle of loop)':>36}")
    for g, gname in (("baby", "babies, age < 3"), ("child", "children, age 3-13"), ("adult", "adults, age 14+")):
        n, whole, mid = res["turns"][g]
        if n: w(f"  {gname:<20}{n:>10}{whole:>20} ({whole / n:4.0%}){mid:>26} ({mid / n:4.0%})")
    w("  With the action type alone (target ignored), share in a whole run >= 5: "
      + ", ".join(f"{gn} {res['turns_type'][g][1] / res['turns_type'][g][0]:.0%}" for g, gn in (("baby", "babies"), ("child", "children 3-13"), ("adult", "adults 14+")) if res["turns_type"][g][0]) + ".")
    tt = res["turns"]
    kids = [tt["baby"][i] + tt["child"][i] for i in range(3)]
    if kids[0]: w(f"  Counting babies with children (age 0-13): whole run {kids[1] / kids[0]:.0%}, middle of loop {kids[2] / kids[0]:.0%}.")
    w("  The owner's figures (78% for children 3-13, 35% for adults) are not reproduced by any of these definitions on this run's logs.")
    w("")
    W = res["waits"]
    w("Repeated-wait loops (wait decisions in a run of >= 5 waits).")
    w(f"  wait decisions in such loops: {W['wait_in_loops']} (result not readable from the next view: {W['unread']})")
    w(f"  woken at all: {W['woken_any']}; woken by speech addressed to the agent (spoke to you / said your name): {W['woken_addressed']}")
    if W["wait_in_loops"]:
        w(f"  woken only by speech nearby, not addressed: {W['woken_nearby']} ({W['woken_nearby'] / W['wait_in_loops']:.1%} of wait decisions in these loops)")
    w(f"  all wait decisions: {W['all_waits']}; woken only by speech nearby: {W['all_woken_nearby']}"
      + (f" ({W['all_woken_nearby'] / W['all_waits']:.1%})" if W["all_waits"] else ""))
    w("  These are the turns a wait woken only by urgent or addressed events would not have produced (the agent would have kept waiting).")
    return "\n".join(out) + "\n"

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--log-dir", default=None, help="run directory (default: the pilot-nudge-r1 run under ~/ohol-pilot/data/logs)")
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    run = a.log_dir or sorted(glob.glob(os.path.expanduser("~/ohol-pilot/data/logs/pilot-nudge-r1-*")))[-1]
    decs, thinks = load(run)
    text = report(analyse(decs, thinks), run)
    sys.stdout.write(text)
    if a.out:
        with open(a.out, "w") as f: f.write(text)

if __name__ == "__main__":
    main()
