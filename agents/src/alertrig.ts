// A Population with three fake slots and fake life records, for the run-level checks (checkEmptyWorld,
// checkReplyQuality): alerts are collected, outages.jsonl is read back. Used by emptyworld.test.ts and replyquality.test.ts.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config, type Config } from "./config.ts";
import { EventLog } from "./events.ts";
import { Population } from "./population.ts";
import type { GameData } from "./game/gameData.ts";

export type Alert = { subject: string; body: string };

export function rig(over: Partial<Config> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "emptyworld-"));
  const alerts: Alert[] = [];
  const cfg: Config = { ...config, logDir: dir, runId: "e", llmBaseUrl: "http://127.0.0.1:9", llmApiKey: "k", llmModel: "m", continuous: true, turnClock: false, noNewEves: false, emptyWorldAlertMs: 600_000, ...over };
  const log = new EventLog(dir, "e");
  const pop = new Population(cfg, {} as GameData, log, { alert: (subject: string, body: string) => void alerts.push({ subject, body }) } as never);
  pop.started = true;
  const P = pop as unknown as { agents: { id: string; status: string }[]; extras: Record<string, unknown>; bornPlayers: Set<string> };
  // three slots; lives open by slot id (the life records' current life of each slot)
  const open = new Set<string>();
  P.agents.push({ id: "a01", status: "waiting" }, { id: "a02", status: "waiting" }, { id: "a03", status: "waiting" });
  P.extras.lives = {
    book: { current: (_run: string, id: string) => (open.has(id) ? { diedAt: null, lostAt: null } : { diedAt: 1, lostAt: null }) },
    runPopulation: () => ({ total: 3, living: open.size }),
  };
  const rows = () => {
    try {
      return readFileSync(path.join(log.dir, "outages.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const done = () => {
    P.agents.length = 0;
    pop.halt("over");
    rmSync(dir, { recursive: true, force: true });
  };
  return { pop, P, open, alerts, rows, dir, done };
}
