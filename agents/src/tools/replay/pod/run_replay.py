#!/usr/bin/env python3
"""The replay experiment's runner, on the pod (Python standard library only; no laptop in the loop). docs/replay.md.

  python3 run_replay.py a --pack P --out O --variant today [--act-s 2.4] [--summary-at-act] [--label default]
  python3 run_replay.py b --pack P --out O [--limit N]
  python3 run_replay.py c --pack P --out O

Requests go to vLLM's OpenAI API (--base-url, default http://127.0.0.1:8000/v1, model "base"); the serving key is read
from --key-file (default /root/.serving_key; never printed). Results are JSON lines under --out; every step resumes
where it stopped (a, per variant: skipped when its summary exists; b and c: requests already answered are skipped).

a: rounds in order, all of a round's decisions at once (36 streams), the streams' year-line and thinking calls launched
   at the round's start (or, with --summary-at-act, right after its decisions return, as SUMMARY_AT_ACT=1 does), then
   --act-s of nothing (the act window). Per round: the decide phase's wall time, prompt and cached tokens; per variant:
   the vLLM metrics' change (prefix cache hits and queries, queue, prefill, decode and first-token times).
b: each request `samples` times; a chain (repeat or scheduled nudge on a loop turn) continues with the thinking call
   when the reply's first action is think, and then the next ordinary turn with the goal the thinking set.
c: recency questions at temperature 0, thinking off, 10 tokens.
"""
import argparse, gzip, json, os, random, re, sys, threading, time, urllib.request
from concurrent.futures import ThreadPoolExecutor

def rows(path):
    with gzip.open(path, "rt") as f:
        for line in f:
            if line.strip():
                yield json.loads(line)

class Client:
    def __init__(self, base, model, key_file):
        self.base, self.model = base.rstrip("/"), model
        self.key = open(key_file).read().strip() if key_file and os.path.exists(key_file) else ""

    def chat(self, system, user, params, timeout=600):
        body = dict(params)
        body.update({"model": self.model, "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]})
        req = urllib.request.Request(f"{self.base}/chat/completions", data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "User-Agent": "replay/1", **({"Authorization": f"Bearer {self.key}"} if self.key else {})})
        t0 = time.monotonic()
        for attempt in range(3):
            try:
                with urllib.request.urlopen(req, timeout=timeout) as r:
                    j = json.loads(r.read())
                u = j.get("usage") or {}
                msg = (j.get("choices") or [{}])[0].get("message") or {}
                return {"ok": True, "text": msg.get("content") or "", "reasoning": msg.get("reasoning_content") or msg.get("reasoning"),
                        "prompt": u.get("prompt_tokens", 0), "cached": ((u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0),
                        "completion": u.get("completion_tokens", 0), "s": time.monotonic() - t0}
            except Exception as e:
                err = str(e)[:200]
                time.sleep(2 * (attempt + 1))
        return {"ok": False, "error": err, "s": time.monotonic() - t0}

    def metrics(self):
        url = re.sub(r"/v1$", "", self.base) + "/metrics"
        try:
            req = urllib.request.Request(url, headers={"Authorization": f"Bearer {self.key}"} if self.key else {})
            text = urllib.request.urlopen(req, timeout=30).read().decode()
        except Exception as e:
            return {"error": str(e)[:200]}
        out = {}
        for line in text.splitlines():
            if line.startswith("#") or not line.strip():
                continue
            m = re.match(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([0-9.eE+-]+|NaN)$", line)
            if not m or m.group(3) == "NaN":
                continue
            name = m.group(1)
            if any(k in name for k in ("prefix_cache", "queue_time", "prefill_time", "decode_time", "time_to_first_token", "e2e_request_latency",
                                       "prompt_tokens_total", "generation_tokens_total", "preemptions", "spec_decode")) and not name.endswith("_bucket"):
                out[name] = out.get(name, 0.0) + float(m.group(3))
        return out

def first_action(text):
    try:
        v = json.loads(text[text.index("{"): text.rindex("}") + 1])
    except Exception:
        return None, None
    a = (v.get("actions") or [None])[0] if isinstance(v.get("actions"), list) else v.get("action")
    if not isinstance(a, dict):
        return None, v
    t = str(a.get("type", next(iter(a), "none"))).lower()
    if t == "wait":
        return "wait", v
    if a.get("person") is not None:
        return f"{t} {a['person']}", v
    if a.get("x") is not None and a.get("y") is not None:
        return f"{t} {a['x']},{a['y']}", v
    return t, v

def gauges(cl, stop, acc):
    """sample vLLM's running / waiting gauges every 0.5 s while a round runs"""
    while not stop.is_set():
        m = cl.metrics()
        for k, v in m.items():
            if isinstance(v, float) and ("num_requests_running" in k or "num_requests_waiting" in k or "kv_cache_usage" in k or "gpu_cache_usage" in k):
                key = "running" if "running" in k else "waiting" if "waiting" in k else "kv"
                acc[key] = max(acc.get(key, 0), v)
        stop.wait(0.5)

def step_a(args, cl):
    out = os.path.join(args.out, "a", args.label, (args.name or args.variant) + ("+summary_at_act" if args.summary_at_act else "") + (f"+act{args.act_s}" if args.act_s != 2.4 else ""))
    os.makedirs(out, exist_ok=True)
    if os.path.exists(os.path.join(out, "summary.json")):
        print("done already:", out); return
    reqs = list(rows(os.path.join(args.pack, "a", f"{args.variant}.jsonl.gz")))
    bg = list(rows(os.path.join(args.pack, "a", "background.jsonl.gz")))
    ks = sorted({r["k"] for r in reqs})[: args.max_rounds or None]
    over = json.loads(args.params) if args.params else {}
    def params(p):
        q = dict(p); q.update(over)
        return {k: v for k, v in q.items() if v is not None}
    cl2 = Client(args.base_url2, args.model, args.key_file) if args.base_url2 else None
    def send(r):
        c = cl2 if (cl2 and r["stream"] % 2 == 1) else cl
        t0 = time.monotonic()
        x = c.chat(r["system"], r["user"], params(r["params"]))
        x["t0"], x["t1"] = t0, time.monotonic()
        return x
    pool = ThreadPoolExecutor(max_workers=64)
    m0 = cl.metrics()
    bg_futs = []
    with open(os.path.join(out, "rounds.jsonl"), "w") as f:
        for k in ks:
            these = [r for r in reqs if r["k"] == k]
            back = [b for b in bg if b["k"] == k]
            if not args.summary_at_act:
                bg_futs += [pool.submit(cl.chat, b["system"], b["user"], b["params"]) for b in back]
            t0 = time.monotonic()
            stop, acc = threading.Event(), {}
            gt = threading.Thread(target=gauges, args=(cl, stop, acc), daemon=True); gt.start()
            if args.shuffle: these = random.Random(k).sample(these, len(these))
            res = list(pool.map(send, these))
            decide = time.monotonic() - t0
            stop.set(); gt.join()
            # how many were in flight together: the most overlapping [start, end] intervals; how late the last one started
            ev = sorted([(x["t0"], 1) for x in res] + [(x["t1"], -1) for x in res])
            cur = peak = 0
            for _, d in ev:
                cur += d; peak = max(peak, cur)
            if args.summary_at_act:
                bg_futs += [pool.submit(cl.chat, b["system"], b["user"], b["params"]) for b in back]
            time.sleep(args.act_s)
            f.write(json.dumps({"k": k, "n": len(these), "background": len(back), "decide_s": decide, "round_s": decide + args.act_s,
                                "prompt": sum(r.get("prompt", 0) for r in res), "cached": sum(r.get("cached", 0) for r in res),
                                "completion": sum(r.get("completion", 0) for r in res), "errors": sum(1 for r in res if not r["ok"]),
                                "max_s": max((r["s"] for r in res), default=0), "min_s": min((r["s"] for r in res), default=0),
                                "in_flight_peak": peak, "start_spread_s": max((x["t0"] for x in res), default=t0) - t0,
                                "vllm_running_max": acc.get("running"), "vllm_waiting_max": acc.get("waiting"), "kv_max": acc.get("kv")}) + "\n")
            f.flush()
    for fu in bg_futs:
        fu.result()
    m1 = cl.metrics()
    delta = {k: m1.get(k, 0) - m0.get(k, 0) for k in m1 if isinstance(m1.get(k), float)}
    json.dump({"variant": args.variant, "name": args.name, "params": over, "two_servers": bool(cl2), "rounds": len(ks), "label": args.label, "act_s": args.act_s, "summary_at_act": args.summary_at_act, "metrics_delta": delta, "metrics_error": m0.get("error") or m1.get("error")},
              open(os.path.join(out, "summary.json"), "w"), indent=1)
    print("wrote", out)

def step_b(args, cl):
    out = os.path.join(args.out, "b"); os.makedirs(out, exist_ok=True)
    path = os.path.join(out, "results.jsonl")
    done = set()
    if os.path.exists(path):
        for line in open(path):
            try:
                j = json.loads(line); done.add((j["id"], j["variant"], j["sample"]))
            except Exception:
                pass
    lock = threading.Lock()
    f = open(path, "a")
    def run(q, sample):
        r = cl.chat(q["system"], q["user"], q["params"])
        act, val = first_action(r.get("text", "")) if r["ok"] else (None, None)
        rec = {"id": q["id"], "variant": q["variant"], "sample": sample, "ok": r["ok"], "action": act, "reply": val, "text": r.get("text", "")[:2000],
               "completion": r.get("completion"), "reasoning_chars": len(r.get("reasoning") or "")}
        ch = q.get("chain")
        if ch and act == "think":
            t = cl.chat(ch["think"]["system"], ch["think"]["user"], ch["think"]["params"])
            _, tv = first_action("{" + t.get("text", "").split("{", 1)[-1]) if t["ok"] else (None, None)
            goal = (tv or {}).get("goal") if isinstance(tv, dict) else None
            rec["think"] = {"ok": t["ok"], "goal": goal, "thought": (tv or {}).get("thought") if isinstance(tv, dict) else None, "completion": t.get("completion")}
            if goal:
                g = str(goal).replace("\n", " ")[:200]
                n = cl.chat(ch["next"]["system"], ch["next"]["user"].replace("{{GOAL}}", g), ch["next"]["params"])
                na, nv = first_action(n.get("text", "")) if n["ok"] else (None, None)
                rec["next"] = {"ok": n["ok"], "action": na, "reply": nv}
        with lock:
            f.write(json.dumps(rec) + "\n"); f.flush()
    jobs = []
    n = 0
    with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
        for q in rows(os.path.join(args.pack, "b", "requests.jsonl.gz")):
            for s in range(int(q.get("samples", 1))):
                if (q["id"], q["variant"], s) in done:
                    continue
                jobs.append(pool.submit(run, q, s))
                n += 1
                if args.limit and n >= args.limit:
                    break
            if args.limit and n >= args.limit:
                break
            if len(jobs) > 4 * args.concurrency:
                jobs = [j for j in jobs if not j.done()]
                while len(jobs) > 2 * args.concurrency:
                    time.sleep(0.2); jobs = [j for j in jobs if not j.done()]
        for j in jobs:
            j.result()
    f.close()
    print("b: sent", n)

def step_c(args, cl):
    out = os.path.join(args.out, "c"); os.makedirs(out, exist_ok=True)
    path = os.path.join(out, "results.jsonl")
    done = set()
    if os.path.exists(path):
        for line in open(path):
            try:
                j = json.loads(line); done.add((j["id"], j["layout"]))
            except Exception:
                pass
    params = {"max_tokens": 10, "temperature": 0, "chat_template_kwargs": {"enable_thinking": False}}
    lock = threading.Lock()
    f = open(path, "a")
    def run(it):
        r = cl.chat(it["system"], it["user"], params)
        m = re.search(r"-?\d+", r.get("text", "") or "")
        with lock:
            f.write(json.dumps({"id": it["id"], "layout": it["layout"], "bucket": it["bucket"], "truth": it["truth"], "answer": int(m.group(0)) if m else None, "ok": r["ok"]}) + "\n"); f.flush()
    with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
        list(pool.map(run, [it for it in rows(os.path.join(args.pack, "c", "items.jsonl.gz")) if (it["id"], it["layout"]) not in done]))
    f.close()
    print("c: done")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("step", choices=["a", "b", "c"])
    ap.add_argument("--pack", required=True); ap.add_argument("--out", required=True)
    ap.add_argument("--variant", default="today"); ap.add_argument("--label", default="default")
    ap.add_argument("--act-s", type=float, default=2.4); ap.add_argument("--summary-at-act", action="store_true")
    ap.add_argument("--base-url", default="http://127.0.0.1:8000/v1"); ap.add_argument("--model", default="base")
    ap.add_argument("--key-file", default="/root/.serving_key"); ap.add_argument("--concurrency", type=int, default=36)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--shuffle", action="store_true", help="send each round's requests in a shuffled order (default: by stream)")
    ap.add_argument("--max-rounds", type=int, default=0); ap.add_argument("--base-url2", default="")
    ap.add_argument("--params", default="", help="JSON merged into each request's parameters (null removes a key)")
    ap.add_argument("--name", default="", help="result directory name (default: the variant)")
    args = ap.parse_args()
    cl = Client(args.base_url, args.model, args.key_file)
    {"a": step_a, "b": step_b, "c": step_c}[args.step](args, cl)

if __name__ == "__main__":
    main()
