// Runs ON the world's machine, started by tools/logreader.ts through `fly ssh console -C "node -e ..."`.
// It only reads: it lists the run's log files and prints the bytes the laptop does not have yet. It opens files with
// "r" and nothing else; it writes nothing, removes nothing and starts nothing.
//
// Argument (base64 JSON): {root, run, have, budget}
//   root    where the run folders are ("/data")
//   run     the folder under root (its logs are in <root>/<run>/logs); null = the one whose current-run.json is newest
//   have    what the laptop has, by path under logs/: {size, head} for files that grow (head: sha1 of the first
//           min(4096, size) bytes), {size, mtimeMs} for files copied whole
//   budget  at most this many bytes of file content in this call
// Output: lines "@@LR <json>". A piece of a file: {p, from, size, data (base64 of gzip), reset?, renameFrom?, whole?,
// mtimeMs?}. The last line: {done: true, folder, behind (bytes still to copy), error?}.
(() => {
  const fs = require("fs"), path = require("path"), zlib = require("zlib"), crypto = require("crypto");
  const A = JSON.parse(Buffer.from(process.argv[1], "base64").toString());
  const out = (o) => process.stdout.write("@@LR " + JSON.stringify(o) + "\n");
  const CHUNK = 4 * 1024 * 1024;
  let budget = A.budget;
  const have = A.have || {};
  const read = (p, from, len) => {
    const fd = fs.openSync(p, "r");
    try {
      const b = Buffer.alloc(len);
      return b.subarray(0, fs.readSync(fd, b, 0, len, from));
    } finally {
      fs.closeSync(fd);
    }
  };
  const head = (p, n) => crypto.createHash("sha1").update(read(p, 0, n)).digest("hex");
  const pack = (b) => zlib.gzipSync(b).toString("base64");
  const stat = (p) => {
    try {
      const s = fs.statSync(p);
      return s.isFile() ? s : null;
    } catch (e) {
      return null;
    }
  };
  const ls = (p) => {
    try {
      return fs.readdirSync(p);
    } catch (e) {
      return [];
    }
  };

  let folder = A.run;
  if (folder == null) {
    let best = null;
    for (const d of ["", ...ls(A.root)]) {
      const s = stat(path.join(A.root, d, "logs", "research", "current-run.json"));
      if (s && (!best || s.mtimeMs > best.m)) best = { d, m: s.mtimeMs };
    }
    folder = best ? best.d : null;
  }
  if (folder == null || !/^[A-Za-z0-9_.-]*$/.test(folder)) return out({ done: true, folder: null, behind: 0, error: "no run folder with logs yet" });
  const logs = path.join(A.root, folder, "logs");
  const dirs = ls(logs).filter((d) => /-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(d)).sort();

  // rotated generations of <stem>.jsonl, oldest first: <stem>.<stamp>.jsonl, then <stem>.<stamp>-2.jsonl, ...
  const rotated = (dir, stem) => {
    const re = new RegExp("^" + stem + "\\.(\\d{8}T\\d{6}Z)(?:-(\\d+))?\\.jsonl$");
    return ls(path.join(logs, dir))
      .map((f) => ({ f, m: re.exec(f) }))
      .filter((x) => x.m)
      .sort((a, b) => (a.m[1] < b.m[1] ? -1 : a.m[1] > b.m[1] ? 1 : Number(a.m[2] || 1) - Number(b.m[2] || 1)))
      .map((x) => x.f);
  };
  // the sizes of a growing log, taken now: its rotated files, then the live one
  const stream = (dir, stem) => {
    const list = [];
    for (const f of [...rotated(dir, stem), stem + ".jsonl"]) {
      const s = stat(path.join(logs, dir, f));
      if (s) list.push({ p: dir + "/" + f, abs: path.join(logs, dir, f), size: s.size, live: dir + "/" + stem + ".jsonl", rotated: f !== stem + ".jsonl" });
    }
    return list;
  };

  let behind = 0;
  const sendGrowing = (list) => {
    let complete = true;
    const moved = new Set();
    for (const f of list) {
      const h = have[f.p];
      let from = 0;
      let extra = {};
      if (!h && f.rotated) {
        // the live file under its rotated name: the laptop renames its copy and goes on from where it was
        const lh = have[f.live];
        if (lh && lh.size > 0 && !moved.has(f.live) && f.size >= lh.size && head(f.abs, Math.min(4096, lh.size)) === lh.head) {
          from = lh.size;
          extra = { renameFrom: f.live };
          moved.add(f.live);
        }
      } else if (h) {
        const same = !moved.has(f.p) && f.size >= h.size && (h.size === 0 || head(f.abs, Math.min(4096, h.size)) === h.head);
        if (same) from = h.size;
        else extra = { reset: true };
      }
      const start = from;
      while (from < f.size && budget > 0) {
        const b = read(f.abs, from, Math.min(CHUNK, f.size - from, budget));
        if (!b.length) break;
        out({ p: f.p, from, size: f.size, ...extra, data: pack(b) });
        extra = {};
        from += b.length;
        budget -= b.length;
      }
      if (from < f.size) {
        complete = false;
        behind += f.size - from;
      } else if (from === start && (extra.reset || extra.renameFrom)) out({ p: f.p, from, size: f.size, ...extra, data: "" });
    }
    return complete;
  };
  const sendWhole = (p, always) => {
    const abs = path.join(logs, p);
    const s = stat(abs);
    if (!s) return;
    const h = have[p];
    if (h && (!always || (h.size === s.size && Math.abs(h.mtimeMs - s.mtimeMs) < 2))) return;
    const b = read(abs, 0, s.size);
    out({ p, whole: true, from: 0, size: b.length, mtimeMs: s.mtimeMs, data: pack(b) });
  };

  // an action's events are written after its decision line: the events' sizes are taken first, and events are sent
  // only once every decision line up to now has been, so the laptop never holds an event without its line
  const events = dirs.flatMap((d) => stream(d, "events"));
  const llm = dirs.flatMap((d) => stream(d, "llm"));
  for (const d of dirs) for (const f of ls(path.join(logs, d, "prompts"))) if (/^[0-9a-f]{64}\.txt$/.test(f)) sendWhole(d + "/prompts/" + f, false);
  sendWhole("research/current-run.json", true);
  sendWhole("research/lives.snapshot.json", true);
  const journal = stat(path.join(logs, "research", "lives.journal.jsonl"));
  if (journal) sendGrowing([{ p: "research/lives.journal.jsonl", abs: path.join(logs, "research", "lives.journal.jsonl"), size: journal.size, live: "", rotated: false }]);
  if (sendGrowing(llm)) sendGrowing(events);
  else for (const f of events) behind += Math.max(0, f.size - ((have[f.p] && have[f.p].size) || 0));
  out({ done: true, folder, behind });
})();
