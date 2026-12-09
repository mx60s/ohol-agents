import type { AgentHooks } from "../agent/agent.ts";
import type { TurnClock } from "../agent/turns.ts";

export const GOAL_REMINDER_TURNS = 10;
export const GOAL_REMINDER_TEXT = 'Have you achieved your goal? If not, is your plan still working? Choose "think" if you need a new goal or a different plan.';

type GoalReviewer = NonNullable<AgentHooks["reviewGoal"]>;
type ReminderRecord = {
  agentId: string; playerId: number; lifeIndex: number; round: number; goal: string;
  goalSetAt: number; worldTime: number; turnsSinceGoal: number;
};

/** Remind on the first available decision after ten game turns with the same goal. */
export function makeTimedGoalReminder(clock: TurnClock, record: (row: ReminderRecord) => void): GoalReviewer {
  const intervalMs = GOAL_REMINDER_TURNS * clock.cycleMs;
  const last = new Map<string, ReminderRecord>();
  return async ({ agentId, playerId, lifeIndex, round, goal, goalSetAt, lastGoalReminderAt, worldTime, canNudge }) => {
    if (!canNudge || !goal) return false;
    const previous = last.get(agentId);
    const sameGoal = previous && previous.playerId === playerId && previous.lifeIndex === lifeIndex &&
      previous.goalSetAt === goalSetAt && previous.goal === goal;
    const since = Math.max(sameGoal ? previous.worldTime : goalSetAt, lastGoalReminderAt ?? goalSetAt);
    if (worldTime - since < intervalMs) return false;
    const row = { agentId, playerId, lifeIndex, round, goal, goalSetAt, worldTime,
      turnsSinceGoal: Math.floor((worldTime - goalSetAt) / clock.cycleMs) };
    last.set(agentId, row);
    record(row);
    return true;
  };
}
