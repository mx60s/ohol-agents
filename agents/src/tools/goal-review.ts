// Opt-in experiment. A review can suggest a thinking turn. It cannot act, edit a goal or write a memory.
import type { AgentHooks } from "../agent/agent.ts";
import { validActionTypes } from "../agent/reply.ts";
import { JEV_DEFAULT_MODEL, type DecisionsRequest, type DecisionsResult } from "../jev.ts";
import { validateChoice } from "./jev-replay/client.ts";

type Reviewer = NonNullable<AgentHooks["reviewGoal"]>;
type Context = Parameters<Reviewer>[0];
export const GOAL_CHECK_INTERVAL = 5;
const ownActions = new Set([...validActionTypes(true), "say", "pick_up"]);
const OWN_LIMIT = 12;
const NEARBY_LIMIT = 6;
const criteria = {
  achieved: "The intended result has happened.",
  failed: "The pursuit has broken down, been abandoned, or become impossible.",
  ongoing: "There is unfinished work the person is pursuing or can still carry out.",
};

type Activity = { t: number; entry: { action: string; result: string } | { saw: string } | { heard: string } };
const brief = (text: string) => text.length > 240 ? text.slice(0, 239) + "…" : text;

export function goalCheckRequest(input: Context): DecisionsRequest {
  // Events at the same frozen game instant as goal setting have ambiguous order.
  const sinceGoal = (t: number) => t > input.goalSetAt && t <= input.worldTime;
  const own: Activity[] = input.history
    .filter((e) => sinceGoal(e.t) && ownActions.has(e.action.split(" ", 1)[0]))
    .slice(-OWN_LIMIT)
    .map(({ t, action, result }) => ({ t, entry: { action: brief(action), result: brief(result) } }));
  const nearby: Activity[] = [];
  const view = input.nearbyActivity?.();
  if (view) {
    for (const event of view.seen.filter((e) => sinceGoal(e.t) && e.people.length > 0).slice(-NEARBY_LIMIT)) {
      // An event coalesced by the world can have repeat counts spanning the goal boundary.
      const { t, kind, text, people } = event;
      nearby.push({ t, entry: { saw: brief(view.describeSeen({ t, kind, text, people })) } });
    }
    for (const h of view.heard.filter((h) => sinceGoal(h.t) && !h.notice && h.speakerId != null && h.speakerId !== input.playerId).slice(-NEARBY_LIMIT)) {
      const who = view.speaker(h.speakerId!);
      nearby.push({ t: h.t, entry: { heard: brief(`${who} ${h.read ? "read aloud" : "said"} "${h.spoken ?? h.text}"`) } });
    }
  }
  const chronological = (a: Activity, b: Activity) => a.t - b.t;
  const activity = [...own, ...nearby.sort(chronological).slice(-NEARBY_LIMIT)].sort(chronological).map((e) => e.entry);
  return {
    model: JEV_DEFAULT_MODEL, state: { goal: input.goal, recentActivitySinceGoal: activity },
    questions: { status: { type: "choice", criteria, instructions:
      "Which status best describes the person's goal given the recorded activity? Consider the whole goal, including its priorities and alternatives. Quoted speech records what someone said." } },
  };
}

export function makeGoalReviewer(
  send: (request: DecisionsRequest) => Promise<DecisionsResult>,
  record: (entry: Record<string, unknown>) => void,
): Reviewer {
  const lives = new Map<string, { key: string; firstRound: number; lastWindow: number; decisions: number }>();
  return async (input) => {
    const { agentId, playerId, lifeIndex, round, goal, goalSetAt, canNudge } = input;
    const window = input.committedWindows ?? round;
    const key = JSON.stringify([playerId, lifeIndex, goalSetAt, goal]);
    const prev = lives.get(agentId);
    if (!prev || prev.key !== key) {
      // This is the first decision WITH the new goal. No work has been done on it yet.
      lives.set(agentId, { key, firstRound: round, lastWindow: window, decisions: 0 });
      return false;
    }
    if (window <= prev.lastWindow) return false;
    prev.lastWindow = window;
    if (++prev.decisions % GOAL_CHECK_INTERVAL !== 0) return false;
    const request = goalCheckRequest(input);
    const audit = { agentId, playerId, lifeIndex, round, goalSetAt, firstRound: prev.firstRound, decisions: prev.decisions, canNudge, request };
    try {
      const response = await send(request);
      const outcome = validateChoice(response.answers.status, Object.keys(criteria));
      // Recheck after a cooldown. Never queue a stale suggestion.
      const suggest = outcome.choice !== "ongoing" && canNudge;
      record({ ...audit, ...outcome, suggest, usage: response.usage, latencyMs: response.latencyMs, model: response.model });
      return suggest;
    } catch {
      record({ ...audit, error: "goal review unavailable", suggest: false });
      return false;
    }
  };
}
