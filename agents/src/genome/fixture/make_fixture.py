"""Reference values for genome.test.ts, from NumPy and the study's reference genome model.

    ~/ohol-traits/bench/.venv/bin/python agents/src/genome/fixture/make_fixture.py [bench dir]

Writes reference.json next to this file. The bench dir (default ~/ohol-traits/bench) holds
compbench/genome.py, the reference implementation of the genetic model (rule "new" = 0.90 / 0.05 / 0.05).
genome.test.ts checks the harness against this file always, and against a fresh run of this script when
GENOME_REFERENCE_PYTHON points at a Python with numpy and the bench dir is present.
"""
import json
import os
import sys

import numpy as np

bench = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/ohol-traits/bench")
sys.path.insert(0, bench)
from compbench import genome as G  # noqa: E402

out = {"numpy": np.__version__, "rules": {k: list(v) for k, v in G.RULES.items()}}

# 1. the generator itself: raw uint64, random(), standard_normal()
raw = []
for seed in [0, 42, 20261204, [7, 123456789012], 2**40, [20261204, 3735928559, 12345]]:
    r = np.random.default_rng(seed)
    u = [str(int(x)) for x in r.bit_generator.random_raw(5)]
    f = [float(x) for x in r.random(5)]
    z = r.standard_normal(100_000)
    raw.append({"seed": seed, "uint64": u, "random": f, "normal_first": [float(x) for x in z[:50]],
                "normal_sum": float(sum(float(x) for x in z)), "normal_abs_max": float(np.abs(z).max()),
                "normal_at": {str(i): float(z[i]) for i in range(0, 100_000, 9973)}})
out["raw"] = raw

# 2. founders: simplex_founders(default_rng(seed), 5, 0.3)
out["founders"] = [{"seed": s, "sd": 0.3, "points": G.simplex_founders(np.random.default_rng(s), 5, 0.3).tolist()}
                   for s in [20261204, 1, 2, 3, [20261204, 1]]]

# 3. one child, written as in G.simulate_civ (rule "new"), with the per-life generator
wm, wa = G.RULES["new"]
children = []
rng0 = np.random.default_rng(99)
for k in range(8):
    mother = rng0.normal(0, 0.35, 5)
    civ = rng0.normal(0, 0.1, 5)
    seed = [20261204, int(rng0.integers(2**32)), int(rng0.integers(2**32))]
    rng = np.random.default_rng(seed)
    g = wm * mother + wa * civ + rng.normal(0, 0.13, 5)
    e = rng.normal(0, 0.25, 5)
    p = G.setting(g, e, 1.0)
    children.append({"seed": seed, "mother": mother.tolist(), "civ": civ.tolist(), "g": g.tolist(), "e": e.tolist(),
                     "p": p.tolist()})
out["children"] = children

# 4. a whole neutral civ (G.simulate_civ, rule "new"), short, for a draw-for-draw replay
civs = []
for seed in [3, 11]:
    params = G.GeneticParams(rule="new", years=90, burn_in=0)
    res = G.simulate_civ(params, seed)
    civs.append({"seed": seed, "years": params.years, "extinctions": res["extinctions"],
                 "founders": res["founders"].tolist(),
                 "born": [{"id": b["id"], "year": b["year"], "mother": b["mother"], "gen": b["gen"],
                           "g": b["g"].tolist(), "e": b["e"].tolist(), "p": b["p"].tolist()} for b in res["born"]]})
out["civs"] = civs

# 5. adapters_for (pole naming)
out["adapters"] = [{"p": p, "adapters": G.adapters_for(p)} for p in
                   [{"O": 0.3, "C": -0.75, "E": 0.0, "A": 1.0, "N": -1e-9}]]

path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "reference.json")
if os.environ.get("GENOME_FIXTURE_STDOUT"):
    json.dump(out, sys.stdout)
else:
    with open(path, "w") as f:
        json.dump(out, f)
    print(f"wrote {path}")
