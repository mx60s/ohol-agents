#!/usr/bin/env python3
"""The replay experiment's report: one table per question, with intervals (docs/replay.md). Standard library only.

  python3 report.py --pack <pack dir> --out <results dir pulled from the pod> [--md report.md]

a  round time per variant and vLLM setting: decide phase and round (median, mean, 95% bootstrap interval over rounds),
   cached share of prompt tokens, vLLM's queue / prefill / decode / first-token means from its metrics.
b  behaviour per turn group and variant: share of first actions repeating the previous action, repeating a just-failed
   action, breaking the loop (loop turns), changing the action against the logged one; today twice for the run-to-run
   baseline; nudges taken and loops broken after the thinking call; notes and goals per wording (written, near-duplicate
   of a listed note, restating the goal) with a dump of the notes for reading.
c  recency probe: exact and within-one answers by layout and age of the event.
Intervals: Wilson 95% for shares, percentile bootstrap (2,000 resamples) for means.
"""
import argparse, difflib, gzip, json, os, random, re, statistics
from collections import defaultdict

def rows(p):
    op = gzip.open if p.endswith(".gz") else open
    with op(p, "rt") as f:
        for l in f:
            if l.strip():
                try: yield json.loads(l)
                except Exception: pass

def wilson(k, n, z=1.96):
    if n == 0: return (float("nan"),) * 3
    p = k / n; d = 1 + z * z / n; c = p + z * z / (2 * n); r = z * ((p * (1 - p) + z * z / (4 * n)) / n) ** 0.5
    return p, (c - r) / d, (c + r) / d

def boot(xs, reps=2000, seed=1):
    if not xs: return (float("nan"),) * 3
    rnd = random.Random(seed); m = [statistics.mean(rnd.choices(xs, k=len(xs))) for _ in range(reps)]; m.sort()
    return statistics.mean(xs), m[int(0.025 * reps)], m[int(0.975 * reps)]

f3 = lambda t: f"{t[0]:.3f} [{t[1]:.3f}, {t[2]:.3f}]"
f2 = lambda t: f"{t[0]:.2f} [{t[1]:.2f}, {t[2]:.2f}]"

STOP = set("i me my you your we a an the to of for and or in on at with is are be been am will need needs must should have has can could so more another again some any it its this that there then now first also just".split())
def words(s):
    s = re.sub(r"^\s*\d+\.\s*", "", s).lower()
    return {w[:-3] if len(w) > 4 and w.endswith("ing") else w[:-2] if len(w) > 4 and w.endswith(("es", "ed")) else w[:-1] if len(w) > 4 and w.endswith("s") else w for w in re.findall(r"[a-z]+|\d+", s) if w not in STOP}
def near(a, b):
    A, B = words(a), words(b)
    j = len(A & B) / max(1, len(A | B))
    return j >= 0.55 and difflib.SequenceMatcher(None, a.lower(), b.lower()).ratio() >= 0.78

def section_a(out, L):
    base = os.path.join(out, "a")
    if not os.path.isdir(base): L.append("(no round-time results)"); return
    L.append("## a. Round time (36 streams, 60 rounds)\n")
    L.append("| vLLM setting | variant | decide s (mean [95%]) | round s median | cached share | queue s | prefill s | decode s | TTFT s |")
    L.append("|---|---|---|---|---|---|---|---|---|")
    for label in sorted(os.listdir(base)):
        for var in sorted(os.listdir(os.path.join(base, label))):
            d = os.path.join(base, label, var)
            rr = list(rows(os.path.join(d, "rounds.jsonl"))) if os.path.exists(os.path.join(d, "rounds.jsonl")) else []
            if not rr: continue
            s = json.load(open(os.path.join(d, "summary.json"))) if os.path.exists(os.path.join(d, "summary.json")) else {}
            m = s.get("metrics_delta", {})
            def hist(name):
                su = sum(v for k, v in m.items() if name in k and k.endswith("_sum")); co = sum(v for k, v in m.items() if name in k and k.endswith("_count"))
                return f"{su / co:.2f}" if co else "n/a"
            pr = sum(r["prompt"] for r in rr); ca = sum(r["cached"] for r in rr)
            L.append(f"| {label} | {var} | {f2(boot([r['decide_s'] for r in rr]))} | {statistics.median(r['round_s'] for r in rr):.2f} | {ca / max(1, pr):.3f} | {hist('queue_time')} | {hist('prefill_time')} | {hist('decode_time')} | {hist('time_to_first_token')} |")
    L.append("")

def section_b(pack, out, L):
    p = os.path.join(out, "b", "results.jsonl")
    if not os.path.exists(p): L.append("(no behaviour results)"); return
    turns = {t["id"]: t for t in rows(os.path.join(pack, "b", "turns.jsonl.gz"))}
    res = defaultdict(list)
    for r in rows(p): res[(r["id"], r["variant"])].append(r)
    groups = defaultdict(lambda: defaultdict(list))
    for (tid, var), rs in res.items():
        t = turns.get(tid)
        if t: groups[t["group"]][var].append((t, rs))
    L.append("## b. Behaviour on sampled turns (first action of the reply)\n")
    L.append("Shares with Wilson 95% intervals. repeat = same action as the previous turn; repeat-failed = same as a previous action that failed; break = a loop turn whose action differs from the loop's; run-to-run = today's two samples differ.\n")
    for g, vs in groups.items():
        L.append(f"### {g} ({len(next(iter(vs.values())))} turns)\n")
        L.append("| variant | n | repeat | repeat-failed | break (loop turns) | took a think | run-to-run differs |")
        L.append("|---|---|---|---|---|---|---|")
        for var in sorted(vs, key=lambda v: (v != "today", v)):
            items = vs[var]
            acts = [(t, r) for t, rs in items for r in rs if r.get("ok")]
            n = len(acts)
            rep = sum(1 for t, r in acts if r["action"] == t["prevAction"])
            failed = [(t, r) for t, r in acts if t["prevFailed"]]
            repf = sum(1 for t, r in failed if r["action"] == t["prevAction"])
            loop = [(t, r) for t, r in acts if t["loopLen"] >= 5]
            brk = sum(1 for t, r in loop if r["action"] != t["prevAction"])
            th = sum(1 for t, r in acts if r["action"] == "think")
            rr = ""
            if var == "today":
                pairs = [rs for t, rs in items if len(rs) >= 2]
                rr = f3(wilson(sum(1 for rs in pairs if rs[0]["action"] != rs[1]["action"]), len(pairs)))
            L.append(f"| {var} | {n} | {f3(wilson(rep, n))} | {f3(wilson(repf, len(failed)))} | {f3(wilson(brk, len(loop)))} | {f3(wilson(th, n))} | {rr} |")
        L.append("")
    # nudge chains on loop turns
    L.append("### Nudges on loop turns: taken, and the loop after the thinking call\n")
    L.append("| line | n | took the think | thinking set a goal | next turn breaks the loop (of those) |")
    L.append("|---|---|---|---|---|")
    for var in ("repeat_a", "repeat_b", "scheduled", "plain_hint"):
        items = groups.get("loop", {}).get(var, [])
        rs = [(t, r) for t, rr in items for r in rr if r.get("ok")]
        took = [(t, r) for t, r in rs if r["action"] == "think"]
        goal = [(t, r) for t, r in took if (r.get("think") or {}).get("goal")]
        nxt = [(t, r) for t, r in goal if (r.get("next") or {}).get("ok")]
        brk = sum(1 for t, r in nxt if r["next"]["action"] != t["prevAction"])
        L.append(f"| {var} | {len(rs)} | {f3(wilson(len(took), len(rs)))} | {f3(wilson(len(goal), len(took)))} | {f3(wilson(brk, len(nxt)))} |")
    L.append("")
    # notes and goals per wording
    L.append("### Notes and goals per wording (turns where the agent wrote a note in the pilot)\n")
    L.append("| variant | n | wrote a note | note near-duplicate of a listed note | note restates the goal | goal given | goal differs from current |")
    L.append("|---|---|---|---|---|---|---|")
    dump = []
    for var, items in groups.get("notes", {}).items():
        rs = [(t, r) for t, rr in items for r in rr if r.get("ok") and isinstance(r.get("reply"), dict)]
        notes = [(t, r, n) for t, r in rs for n in ([r["reply"].get("remember")] if isinstance(r["reply"].get("remember"), str) else (r["reply"].get("remember") or [])) if isinstance(n, str) and n.strip()]
        wrote = sum(1 for t, r in rs if r["reply"].get("remember"))
        dup = sum(1 for t, r, n in notes if any(near(n, x) for x in t["notes"]))
        restate = sum(1 for t, r, n in notes if (t.get("goal") and near(n, t["goal"])) or (isinstance(r["reply"].get("goal"), str) and near(n, r["reply"]["goal"])))
        goal = [(t, r) for t, r in rs if isinstance(r["reply"].get("goal"), str) and r["reply"]["goal"].strip()]
        diff = sum(1 for t, r in goal if r["reply"]["goal"].strip() != (t.get("goal") or ""))
        L.append(f"| {var} | {len(rs)} | {f3(wilson(wrote, len(rs)))} | {f3(wilson(dup, len(notes)))} | {f3(wilson(restate, len(notes)))} | {f3(wilson(len(goal), len(rs)))} | {f3(wilson(diff, len(goal)))} |")
        dump += [f"{var}\t{t['life']}\tage {t['age']}\t{n}" for t, r, n in notes]
    open(os.path.join(out, "notes_dump.tsv"), "w").write("\n".join(sorted(dump)) + "\n")
    L.append(f"\nAll notes written: {os.path.join(out, 'notes_dump.tsv')}\n")

def section_c(out, L):
    p = os.path.join(out, "c", "results.jsonl")
    if not os.path.exists(p): L.append("(no recency results)"); return
    by = defaultdict(list)
    for r in rows(p): by[(r["layout"], r["bucket"])].append(r)
    L.append("## c. Recency probe: \"how many turns ago did this happen\" (thinking off)\n")
    L.append("| layout | age of event | n | exact | within 1 |")
    L.append("|---|---|---|---|---|")
    for (lay, b), rs in sorted(by.items(), key=lambda x: (x[0][0], ["1", "2", "3", "4-10", "11-30"].index(x[0][1]))):
        n = len(rs); ex = sum(1 for r in rs if r["answer"] == r["truth"]); w1 = sum(1 for r in rs if r["answer"] is not None and abs(r["answer"] - r["truth"]) <= 1)
        L.append(f"| {lay} | {b} | {n} | {f3(wilson(ex, n))} | {f3(wilson(w1, n))} |")
    L.append("")

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--pack", required=True); ap.add_argument("--out", required=True); ap.add_argument("--md")
    a = ap.parse_args()
    L = ["# Replay experiment report\n"]
    meta = os.path.join(a.pack, "meta.json")
    if os.path.exists(meta):
        m = json.load(open(meta)); L.append(f"Pack: {m.get('runDir')}; loop turns {m.get('loopTurns')}; b groups {m.get('b', {}).get('groups')}\n")
    section_a(a.out, L); section_b(a.pack, a.out, L); section_c(a.out, L)
    L.append("What this can and cannot show: views are the pilot's recorded text transformed by each switch, one turn at a time; the agents' later turns, other agents' reactions and the world's response are not replayed, so a variant's long-run effect (a loop that never starts) is not measured here. Round times are on one pod with the pilot's busiest 60 rounds.")
    text = "\n".join(L); print(text)
    if a.md: open(a.md, "w").write(text)

if __name__ == "__main__":
    main()
