// Persistence and queries for lives/lineages (logic is in lives.ts).
//
// On disk, under LOG_DIR:
//   research/lives.snapshot.json   all life records (rewritten atomically every few minutes)
//   research/lives.journal.jsonl   one full life record per line, appended on every
//                                  change since the snapshot; last line per lifeId wins
//   <run dir>/lives/<playerId>.jsonl  per-life event log (birth/death/thought/say/action/craft),
//                                  read from disk on request, never held in memory
// Startup: snapshot + journal replay, then lives that were still open are
// marked lost, except those of a resumed continuous run (load(keepOpen)),
// whose agents log back into the same bodies; then compaction.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LifeAdapter, LifeInterruptions, LifeLogResponse, LifeRecord, LineageRecord, DeathRecord, RunEvent, TraitSource } from "./api-types.ts";
import { LifeBook, computeLineages, possiblyAlive, toDeath, toRecord, type LifeCore } from "./lives.ts";
import { genomeParamsFromEnv, type GenomeParams } from "./traits.ts";
import { firstNameKey, surnameOf } from "./agent/naming.ts";

export interface LifeStoreOptions {
  logDir: string;
  /** genome settings (default: the study preset) */
  genome?: GenomeParams;
  traitSource: TraitSource;
  /** the run's living adults by lifeId, ages from the game (LifeBookOptions.livingAdults); set later by the population */
  livingAdults?: (runId: string) => string[] | null;
  now?: () => number;
  /** game clock slowdown k stamped on new lives (default config.timeScale) */
  timeScale?: number;
  /** TURN_CLOCK=1: ages lag wall time (LifeBookOptions.gameClockLags) */
  gameClockLags?: boolean;
}

/** Anything that emits RunEvents and has a run dir (EventLog). */
export interface EventSource {
  readonly dir: string;
  on(event: "event", fn: (e: RunEvent) => void): unknown;
}

export class LifeStore {
  readonly book: LifeBook;
  readonly dims: string[];
  readonly traitSource: TraitSource;
  private readonly logDir: string;
  private readonly dir: string;
  private readonly now: () => number;
  private dirty = new Set<string>();
  private journalLines = 0;
  private changedSinceSnapshot = false;
  private timers: NodeJS.Timeout[] = [];
  /** a journal append failed (e.g. disk full) and may have left a partial line */
  private journalTorn = false;

  constructor(opts: LifeStoreOptions) {
    this.logDir = path.resolve(opts.logDir);
    this.dir = path.join(this.logDir, "research");
    mkdirSync(this.dir, { recursive: true });
    const genome = opts.genome ?? genomeParamsFromEnv({});
    this.dims = genome.traits;
    this.traitSource = opts.traitSource;
    this.now = opts.now ?? Date.now;
    this.book = new LifeBook({
      genome, traitSource: opts.traitSource, now: this.now, timeScale: opts.timeScale, gameClockLags: opts.gameClockLags,
      livingAdults: (runId) => this.livingAdults?.(runId) ?? null,
    });
    this.livingAdults = opts.livingAdults ?? null;
  }

  private get snapshotFile() {
    return path.join(this.dir, "lives.snapshot.json");
  }
  /** the snapshot before the current one (fallback if the current one is unreadable) */
  private get prevSnapshotFile() {
    return path.join(this.dir, "lives.snapshot.prev.json");
  }
  private get journalFile() {
    return path.join(this.dir, "lives.journal.jsonl");
  }

  /**
   * Rebuild from disk. Returns the number of lives loaded. Open lives are
   * marked lost unless keepOpen says they will be reconnected (a resumed
   * continuous run, see runstate.ts).
   */
  load(keepOpen: (l: LifeCore) => boolean = () => false): number {
    if (!this.loadSnapshot(this.snapshotFile, true)) this.loadSnapshot(this.prevSnapshotFile, false);
    if (existsSync(this.journalFile)) {
      for (const line of readFileSync(this.journalFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          this.book.load(JSON.parse(line) as LifeCore);
        } catch {
          // torn last line after a crash: skip
        }
      }
    }
    // lives split by a missed reconnect (a ghost's) are merged back; the snapshot below persists it
    const healed = this.book.healSplitReconnects();
    if (healed.removed.length) console.log(`lives: merged ${healed.removed.length} split reconnects back (${healed.removed.join(", ")})`);
    this.book.rebuildEpochs();
    const relinked = this.book.relinkOrphans();
    if (relinked.length) console.log(`lives: re-attached orphaned babies to their mothers (${relinked.length} lives updated)`);
    // records from before per-person flowers get one (persisted by the snapshot below)
    this.book.assignMissingFlowers();
    // nothing from before this process is still being played, unless its run is being resumed
    this.book.markLost((l) => !keepOpen(l), null);
    this.snapshot(true);
    return this.book.lives.size;
  }

  /**
   * Load one snapshot file. An unreadable snapshot is moved aside, never
   * overwritten: load() ends with a snapshot, which used to replace a corrupt
   * file with just the journal's few records, losing the history for good.
   */
  private loadSnapshot(file: string, current: boolean): boolean {
    if (!existsSync(file)) return false;
    try {
      const arr = JSON.parse(readFileSync(file, "utf8"));
      if (!Array.isArray(arr)) throw new Error("not an array");
      for (const l of arr) if (l && typeof l.lifeId === "string") this.book.load(l as LifeCore);
      return true;
    } catch (e) {
      const aside = `${file}.corrupt-${this.now()}`;
      console.error(`lives snapshot ${path.basename(file)} unreadable; kept as ${path.basename(aside)}${current ? ", trying the previous snapshot" : ""}`, e);
      try {
        renameSync(file, aside);
      } catch {
        // leave it
      }
      return false;
    }
  }

  /** Periodic journal flush (activity counters) and snapshot/compaction. */
  startTimers(flushMs = 10_000, snapshotMs = 10 * 60_000) {
    this.timers.push(setInterval(() => this.flush(), flushMs).unref());
    this.timers.push(setInterval(() => this.snapshot(), snapshotMs).unref());
  }

  close() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.flush();
    this.snapshot();
  }

  /** the run's living adults with ages from the game (set by the population; null = estimate from records) */
  livingAdults: ((runId: string) => string[] | null) | null = null;
  /** run dir of each run attached in this process (for the genomes log) */
  private runDirs = new Map<string, string>();

  /** Follow a run's event stream. */
  attach(log: EventSource, runId: string) {
    this.runDirs.set(runId, log.dir);
    log.on("event", (e) => this.handle(runId, log.dir, e));
  }

  /**
   * The life's genome, drawn now if it is still missing (a baby whose mother's record never arrived:
   * then it is drawn as a child of an unknown mother). Null for an unknown life.
   */
  ensureGenome(lifeId: string, noMother = false): LifeRecord | null {
    const l = this.book.get(lifeId);
    if (!l) return null;
    if (!l.genome && this.book.drawGenomeOf(l, this.now(), noMother)) {
      this.dirty.add(l.lifeId);
      this.logDrawn(this.runDirs.get(l.runId) ?? null);
      this.flush();
    }
    return toRecord(l);
  }

  /** genome problems of a run (LifeBook.genomeProblems) */
  genomeProblems(runId: string, pendingMs: number): { lifeId: string; problem: string }[] {
    return this.book.genomeProblems(runId, this.now(), pendingMs);
  }

  /** Update a life's adapter record (agent/router.ts) and persist it. */
  setAdapter(lifeId: string, patch: Partial<LifeAdapter> & Pick<LifeAdapter, "arm">): LifeAdapter | null {
    const l = this.book.get(lifeId);
    if (!l) return null;
    const base: LifeAdapter = {
      arm: patch.arm, coefficients: {}, set: "", pod: null, model: null, status: "pending", registeredAt: null, releasedAt: null, attempts: 0,
      lastError: null, heldTurns: 0,
    };
    l.adapter = { ...base, ...(l.adapter ?? {}), ...patch };
    l.updatedAt = Math.max(l.updatedAt, this.now());
    this.dirty.add(l.lifeId);
    return l.adapter;
  }

  /** append newly drawn genomes to <run dir>/genomes.jsonl (docs/data-format.md "Genomes") */
  private logDrawn(runDir: string | null) {
    for (const l of this.book.takeDrawn()) {
      const dir = this.runDirs.get(l.runId) ?? runDir;
      if (!dir || !l.genome) continue;
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(path.join(dir, "genomes.jsonl"), JSON.stringify({
          t: l.genome.drawnAt, lifeId: l.lifeId, runId: l.runId, agentId: l.agentId, playerId: l.playerId, generation: l.generation,
          traitSource: l.traitSource, ...l.genome,
        }) + "\n");
      } catch (e) {
        console.error("genomes log write failed", e);
      }
    }
  }

  handle(runId: string, runDir: string, ev: RunEvent) {
    const r = this.book.apply(runId, ev);
    this.logDrawn(runDir);
    if (!r.life) return;
    if (r.created) {
      // "<runId>.<n>:<pid>" (a recycled player id) gets its own file: "<pid>-<n>.jsonl"
      const n = /^.*\.(\d+):\d+$/.exec(r.life.lifeId.slice(runId.length))?.[1];
      const rel = path.join(path.basename(runDir), "lives", `${r.life.playerId}${n ? `-${n}` : ""}.jsonl`);
      try {
        mkdirSync(path.join(this.logDir, path.dirname(rel)), { recursive: true });
        r.life.logPath = rel;
      } catch (e) {
        console.error("life log dir failed", e);
      }
    }
    if (r.loggable && r.life.logPath) {
      try {
        appendFileSync(path.join(this.logDir, r.life.logPath), JSON.stringify(ev) + "\n");
      } catch (e) {
        console.error("life log write failed", e);
      }
    }
    for (const l of r.changed) this.dirty.add(l.lifeId);
    if (r.important) this.flush();
  }

  /** Lives of a run that stopped (halt / shutdown) are no longer being played. */
  markRunLost(runId: string) {
    const lost = this.book.markLost((l) => l.runId === runId, this.now());
    for (const l of lost) this.dirty.add(l.lifeId);
    this.flush();
  }

  /** How many lives a run has had, and how many of them are alive or possibly alive now (world regeneration, regen.ts). */
  runPopulation(runId: string, now = this.now()): { total: number; living: number } {
    let total = 0, living = 0;
    for (const l of this.book.lives.values()) {
      if (l.runId !== runId) continue;
      total++;
      if (possiblyAlive(l, now)) living++;
    }
    return { total, living };
  }

  /**
   * An LLM outage paused the run: flag the run's lives that were alive at any
   * point from `from` (outage start) to `to` (now). Idempotent. Returns how
   * many lives were newly flagged.
   */
  markOutage(runId: string, from: number, to = this.now()): number {
    const flagged = this.book.markOutage(runId, from, to);
    for (const l of flagged) this.dirty.add(l.lifeId);
    this.flush();
    return flagged.length;
  }

  /** Record a failure's effect on a life (LifeBook.interrupt); written at once. Returns the record, or null. */
  interrupt(lifeId: string, f: (i: LifeInterruptions) => void): LifeRecord | null {
    const l = this.book.interrupt(lifeId, f, this.now());
    if (!l) return null;
    this.dirty.add(lifeId);
    this.flush();
    return this.get(lifeId);
  }

  /** Append changed records to the journal. */
  flush() {
    if (!this.dirty.size) return;
    const lines: string[] = [];
    const ids = [...this.dirty];
    for (const id of ids) {
      const l = this.book.get(id);
      if (l) lines.push(JSON.stringify(l));
    }
    this.dirty.clear();
    try {
      // after a failed (possibly partial) append, start on a fresh line so the torn one doesn't swallow this one
      appendFileSync(this.journalFile, (this.journalTorn ? "\n" : "") + lines.join("\n") + "\n");
      this.journalTorn = false;
      this.journalLines += lines.length;
      this.changedSinceSnapshot = true;
    } catch (e) {
      this.journalTorn = true;
      // keep the records dirty so they're written again once the disk has room
      for (const id of ids) this.dirty.add(id);
      console.error("lives journal write failed", e);
      return;
    }
    if (this.journalLines > 50_000) this.snapshot();
  }

  /** Write a full snapshot atomically and truncate the journal. */
  snapshot(force = false) {
    this.flush();
    if (!force && !this.changedSinceSnapshot) return;
    try {
      const tmp = this.snapshotFile + ".tmp";
      writeFileSync(tmp, JSON.stringify([...this.book.lives.values()]));
      if (existsSync(this.snapshotFile)) renameSync(this.snapshotFile, this.prevSnapshotFile);
      renameSync(tmp, this.snapshotFile);
      writeFileSync(this.journalFile, "");
      this.journalLines = 0;
      this.changedSinceSnapshot = false;
    } catch (e) {
      console.error("lives snapshot failed", e);
    }
  }

  // ---- queries -------------------------------------------------------------

  get(lifeId: string): LifeRecord | null {
    const l = this.book.get(lifeId);
    return l ? toRecord(l) : null;
  }

  /** Records with updatedAt > since, oldest update first. Never splits a group of equal updatedAt. */
  livesSince(since: number, limit: number): { lives: LifeRecord[]; more: boolean } {
    const all = [...this.book.lives.values()].filter((l) => l.updatedAt > since).sort((a, b) => a.updatedAt - b.updatedAt);
    let n = Math.min(limit, all.length);
    while (n > 0 && n < all.length && all[n].updatedAt === all[n - 1].updatedAt) n++;
    return { lives: all.slice(0, n).map(toRecord), more: n < all.length };
  }

  lineages(): LineageRecord[] {
    return computeLineages(this.book.lives.values(), this.dims, this.now());
  }

  /**
   * Every family surname any of our lives ever carried (living or dead, all
   * runs), most recently born first. The naming rule: no family name twice.
   */
  takenSurnames(): string[] {
    const out = new Set<string>();
    for (const l of [...this.book.lives.values()].sort((a, b) => b.bornAt - a.bornAt)) {
      const s = surnameOf(l.name);
      if (s) out.add(s);
    }
    return [...out];
  }

  /** First names ("AURORA", "AURORA II") used in the lineage of our life with this player id in this run. */
  familyFirstNames(runId: string, playerId: number): string[] {
    const me = this.book.byRunPlayer(runId, playerId);
    if (!me) return [];
    const out = new Set<string>();
    for (const l of this.book.lives.values()) {
      if (l.lineageId !== me.lineageId) continue;
      const k = firstNameKey(l.name);
      if (k) out.add(k);
    }
    return [...out];
  }

  deaths(limit: number): DeathRecord[] {
    return [...this.book.lives.values()]
      .filter((l) => l.diedAt != null)
      .sort((a, b) => b.diedAt! - a.diedAt!)
      .slice(0, limit)
      .map(toDeath);
  }

  /** A life's logged events, newest first, with seq < before. Null if the life is unknown. */
  readLog(lifeId: string, before: number | null, limit: number): LifeLogResponse | null {
    const l = this.book.get(lifeId);
    if (!l) return null;
    const empty: LifeLogResponse = { lifeId, events: [], nextBefore: null };
    if (!l.logPath) return empty;
    const file = path.resolve(this.logDir, l.logPath);
    if (!file.startsWith(this.logDir + path.sep) || !existsSync(file)) return empty;
    const events: RunEvent[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as RunEvent;
        if (before == null || e.seq < before) events.push(e);
      } catch {
        // skip torn line
      }
    }
    events.sort((a, b) => b.seq - a.seq);
    const page = events.slice(0, limit);
    return { lifeId, events: page, nextBefore: events.length > limit ? page[page.length - 1].seq : null };
  }

  /** Fields for AgentView. */
  agentFields(runId: string, agentId: string, playerId: number | null) {
    const l = playerId != null ? this.book.byRunPlayer(runId, playerId) ?? this.book.current(runId, agentId) : null;
    return { lifeId: l?.lifeId ?? null, lineageId: l?.lineageId ?? null, traits: l?.traits ?? null, flower: l?.flower ?? null };
  }

  /** Tester mode: the founding position of the family of the run's life with this player id (LifeBook.founderIndex), else null. */
  founderIndexOf(runId: string, playerId: number): number | null {
    const l = this.book.byRunPlayer(runId, playerId);
    return l ? this.book.founderIndex(runId, l.lineageId) : null;
  }

  /** The founding position (LifeBook.founderIndex) of a family of this run, by lineage id; null for other runs' families. */
  founderIndexOfLineage(runId: string, lineageId: string): number | null {
    return this.book.founderIndex(runId, lineageId);
  }

  /** Fields for PlayerView: our life (any run) with this player id that may be alive now. */
  playerFields(playerId: number) {
    const l = this.livingByPlayer(playerId);
    return l ? { lifeId: l.lifeId, lineageId: l.lineageId, flower: l.flower ?? null } : { lifeId: null, lineageId: null, flower: null };
  }

  /** The generation (1 = an Eve) of our life with this player id that may be alive now, else null. */
  generationOf(playerId: number): number | null {
    return this.livingByPlayer(playerId)?.generation ?? null;
  }

  /** The flower label ("blue daisy") of our life with this player id that may be alive now, else null. */
  flowerLabel(playerId: number): string | null {
    return this.livingByPlayer(playerId)?.flower?.label ?? null;
  }

  private livingByPlayer(playerId: number): LifeCore | null {
    const now = this.now();
    const l = this.book.findByPlayer(playerId, now);
    return l && possiblyAlive(l, now) ? l : null;
  }
}
