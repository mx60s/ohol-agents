// Lost turns of ordinary replies, invalid actions included, are watched (Population.checkReplyQuality,
// agent/replyquality.ts) without changing how a reply is judged or what pauses the run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rig } from "./alertrig.ts";

test("lost turns of ordinary replies, invalid actions included: an alert with EXCLUSIVE_ACTIONS=1 only, never a pause", () => {
  for (const exclusiveActions of [true, false]) {
    const { pop, P, alerts, rows, done } = rig({ exclusiveActions, llmReplyAlarmMinCalls: 30, llmReplyAlarmFailShare: 0.2 });
    P.agents.length = 0;
    try {
      const q = (pop as unknown as { llm: { replyQuality: import("./agent/replyquality.ts").ReplyQuality } }).llm.replyQuality;
      // 40 replies, 4 invalid: under the share
      for (let i = 0; i < 40; i++) {
        q.reply(`a0${i % 3}`, false, false);
        if (i % 10 === 0) q.invalid(`a0${i % 3}`);
      }
      pop.checkReplyQuality();
      assert.equal(alerts.length, 0);
      // 6 more invalid (10 of 40 = 25%): an alert, no pause
      for (let i = 0; i < 6; i++) {
        q.reply("a01", false, false);
        q.invalid("a01");
      }
      pop.checkReplyQuality();
      pop.checkReplyQuality();
      assert.equal(alerts.length, exclusiveActions ? 1 : 0);
      if (exclusiveActions) {
        assert.match(alerts[0].subject, /ordinary replies losing turns \(2\d%\)/);
        assert.match(alerts[0].body, /a01 \d+ invalid/);
        assert.equal(rows().filter((r) => r.event === "replies-lost").length, 1);
      }
      assert.equal(pop.state().run.status === "paused", false);
      const s = pop.state().stats.replies!;
      assert.equal(s.invalidActions, 10);
      assert.equal(s.byAgent!.a01.invalid, 7);
      assert.equal(s.recentFailures, 0, "the replies' alarm itself counts no invalid action");
    } finally {
      done();
    }
  }
});
