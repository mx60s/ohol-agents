#!/usr/bin/env python3
"""Round-time study table (run_rt.sh results): one row per vLLM setting and variant.

  python3 rt_report.py OUT > rt-report.md

Columns: decide phase mean with a bootstrap 95% interval, round median, cached share, prompt and completion tokens per
call, the most requests in flight together (client side) and running / waiting in vLLM (sampled every 0.5 s, median of
the per-round maxima), and vLLM's per-request queue, prefill and decode time and time to first token (server 1 only
when two servers share the agents)."""
import json, os, random, statistics, sys


def rows(p):
    return [json.loads(l) for l in open(p)] if os.path.exists(p) else []


def boot(xs, n=2000):
    if not xs: return (float("nan"),) * 3
    r = random.Random(1); m = [statistics.mean(r.choices(xs, k=len(xs))) for _ in range(n)]; m.sort()
    return statistics.mean(xs), m[int(0.025 * n)], m[int(0.975 * n)]


def med(xs):
    xs = [x for x in xs if x is not None]
    return f"{statistics.median(xs):.0f}" if xs else "n/a"


def main(out):
    base = os.path.join(out, "a")
    print("| vLLM setting | variant | rounds | decide s mean [95%] | round s median | cached share | in / call | out / call | in flight (client) | running / waiting (vLLM) | queue s | prefill s | decode s | TTFT s | errors |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for label in sorted(os.listdir(base)):
        for var in sorted(os.listdir(os.path.join(base, label))):
            d = os.path.join(base, label, var)
            rr = rows(os.path.join(d, "rounds.jsonl"))
            if not rr: continue
            s = json.load(open(os.path.join(d, "summary.json"))) if os.path.exists(os.path.join(d, "summary.json")) else {}
            m = s.get("metrics_delta", {})

            def hist(name):
                su = sum(v for k, v in m.items() if name in k and k.endswith("_sum"))
                co = sum(v for k, v in m.items() if name in k and k.endswith("_count"))
                return f"{su / co:.2f}" if co else "n/a"
            n = sum(r["n"] for r in rr); pr = sum(r["prompt"] for r in rr); ca = sum(r["cached"] for r in rr)
            de = boot([r["decide_s"] for r in rr])
            print(f"| {label} | {var.replace('+summary_at_act', '')} | {len(rr)} | {de[0]:.2f} [{de[1]:.2f}, {de[2]:.2f}] | "
                  f"{statistics.median(r['round_s'] for r in rr):.2f} | {ca / max(1, pr):.3f} | {pr / max(1, n):.0f} | "
                  f"{sum(r['completion'] for r in rr) / max(1, n):.0f} | {med(r.get('in_flight_peak') for r in rr)} of {med(r['n'] for r in rr)} | "
                  f"{med(r.get('vllm_running_max') for r in rr)} / {med(r.get('vllm_waiting_max') for r in rr)} | {hist('queue_time')} | "
                  f"{hist('prefill_time')} | {hist('decode_time')} | {hist('time_to_first_token')} | {sum(r['errors'] for r in rr)} |")


if __name__ == "__main__":
    main(sys.argv[1])
