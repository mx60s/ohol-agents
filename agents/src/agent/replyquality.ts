// What ordinary replies were worth, for watching (/api/state stats.replies, Population.checkReplyQuality) and nothing
// else: how a reply is judged stays in Agent.decide / Agent.apply, and the replies' alarm that pauses the run
// (CutHealth, LLM_REPLY_ALARM_*) still counts only unreadable and cut-off replies. Counted here as well: replies that
// were read but carried no valid action (Agent.apply's "invalid action"; with EXCLUSIVE_ACTIONS=1 a reply with an extra
// field, a list or a mixed choice), which lose the turn as surely as an unreadable one.

export interface ReplyQualityCounts {
  replies: number;
  unreadable: number;
  cutOff: number;
  invalid: number;
}

export class ReplyQuality {
  totals: ReplyQualityCounts = { replies: 0, unreadable: 0, cutOff: 0, invalid: 0 };
  byAgent: Record<string, ReplyQualityCounts> = {};
  private recent: { t: number; kind: "ok" | "unreadable" | "invalid" }[] = [];
  constructor(readonly windowMs = 300_000, private now: () => number = Date.now) {}

  private of(agentId: string): ReplyQualityCounts {
    return (this.byAgent[agentId] ??= { replies: 0, unreadable: 0, cutOff: 0, invalid: 0 });
  }

  private trim(t: number) {
    while (this.recent.length && t - this.recent[0].t > this.windowMs) this.recent.shift();
  }

  /** an ordinary reply came back: unreadable (no valid JSON), cut off (finish reason length) or neither */
  reply(agentId: string, unreadable: boolean, cutOff: boolean) {
    const t = this.now();
    for (const c of [this.totals, this.of(agentId)]) {
      c.replies++;
      if (unreadable) c.unreadable++;
      if (cutOff) c.cutOff++;
    }
    this.recent.push({ t, kind: unreadable ? "unreadable" : "ok" });
    this.trim(t);
  }

  /** a reply that was read had no valid action (the turn was lost) */
  invalid(agentId: string) {
    const t = this.now();
    this.totals.invalid++;
    this.of(agentId).invalid++;
    // the reply was counted as read; it now counts as lost
    for (let i = this.recent.length - 1; i >= 0; i--) {
      if (this.recent[i].kind === "ok") {
        this.recent[i] = { t: this.recent[i].t, kind: "invalid" };
        break;
      }
    }
    this.trim(t);
  }

  /** the window's replies and lost turns (unreadable + invalid) */
  window(): { replies: number; unreadable: number; invalid: number; lostShare: number } {
    this.trim(this.now());
    const replies = this.recent.length;
    const unreadable = this.recent.filter((r) => r.kind === "unreadable").length;
    const invalid = this.recent.filter((r) => r.kind === "invalid").length;
    return { replies, unreadable, invalid, lostShare: replies ? (unreadable + invalid) / replies : 0 };
  }

  status() {
    const w = this.window();
    const rate = (c: ReplyQualityCounts) => (c.replies ? Math.round((c.invalid / c.replies) * 10000) / 10000 : 0);
    return {
      invalidActions: this.totals.invalid,
      invalidShare: rate(this.totals),
      recentInvalid: w.invalid,
      recentLostShare: Math.round(w.lostShare * 10000) / 10000,
      byAgent: Object.fromEntries(Object.entries(this.byAgent).sort(([a], [b]) => a.localeCompare(b)).map(([id, c]) => [id, { ...c, invalidShare: rate(c) }])),
    };
  }
}
