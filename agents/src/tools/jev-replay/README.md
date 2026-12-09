# Jev plan replay

This is an experiment for the OHOL agents checkout. It uses the existing game data, Body, FakeGame, recipe search and Jev client. It never opens a game socket or calls Qwen. Nothing in the live agent imports this harness.

## Review the saved run

The sample archive contains this directory under `agents/src/tools/jev-replay`, along with `traces` for the revised runs, `original-traces` for the earlier comparison and a standalone HTML reader at its root. Use the existing checkout and its installed dependencies. The recorded run used commit `b3ff204` plus this tool and Node 24.15.0. The current harness requires the updated `agents/src/game/search.ts` with both search modes. For verification, substitute the location of the extracted traces below. Run from the checkout root.

```sh
cd agents
node --import tsx src/tools/jev-replay/run.ts
node --import tsx src/tools/jev-replay/run.ts --show --case R279-P09
node --import tsx src/tools/jev-replay/run.ts --verify --out ../traces
node --import tsx src/tools/jev-replay/run.ts --verify --out ../original-traces
node --import tsx --test src/tools/jev-replay/*.test.ts
npm run typecheck
```

All of these commands work offline. The preview shows the first request size, verb count, question count and hash. Verification reconstructs each request, checks its hash, feeds the saved response through the game code, and checks the resulting decisions, outcomes and handoff against both the individual JSON file and runs.json. A changed prompt, menu or simulator may produce a mismatch.

## How Jev acts

The default asks for a verb and separate arguments in **one HTTP request per decision**. The decision API answers the questions independently. This follows the [parallel question pattern](https://docs.typesafe.ai/primitives/choice). The model selects from a finite set of verbs and named locations, objects, people and recipe topics. Only the argument for the chosen verb is used.

- `use` means interacting with an object using whatever is in hand. Empty hands can gather or pick something up. In the nearby list, `[use]` marks compatible objects. `[food]` marks food sources for the separate forage action. Other objects stay visible.
- `move` accepts a visible destination or a one-tile direction and uses the game's normal walk command. Targets retain coordinates so two similar objects remain distinguishable. The ordinary actions also include drop, eat, forage, give, feed, search, speak, explore, wait and return when applicable.
- If there are no eligible targets the verb is omitted. If there is one, the harness binds it after the verb is chosen. Otherwise a conditional question selects the target. A malformed or stale chosen target stops the replay with an error. A separate question at the end checks the outcome.
- Both the action and target prompts ask Jev to infer the person’s intent from the goal and plan together. Jev checks the observed results, considers a fallback if a step did not serve its purpose, and can consult a recipe for a missing prerequisite. The replay still hands off actual dialogue, unknown terrain and other players' reactions.
- `interactions.ts` checks the exact held and target IDs against the game's existing transition index. It accounts for depletion stages, loose pickups, age restrictions and container rules. It does not simulate candidate actions or run a recipe search to filter objects. A compatible use can still fail because of a blocked path or be counterproductive. For example, returning clay to the pit is mechanically valid.
- `options` in each logged decision counts verbs. `p` and `confidence` describe the verb only. The selected target has its own scores in `argument`. A null target probability means there was only one candidate. Unused conditional answers remain in the raw response and never execute.

## Immediate interaction previews

The shared observation shows the immediate effect beside each compatible object. For example, bare hands on a clay pit give `Clay Pit (-320, 472) [use] → get Clay, leave Clay Pit (3/4 left)`. When only one object is compatible, the verb itself names the action and its effect, such as `Use Clay on Clay Pit (3/4 left) (-320, 472) → put Clay back (4/4), hands empty`. With multiple objects, the target question refers to the same observation.

These previews reuse the eligibility lookup and describe what happens if the agent reaches the object unchanged. They do not evaluate progress, predict later events or remove valid actions that undo earlier work. An exact reverse transition identifies when an item goes back into its source. Only the result of executing an action enters the history. Previews add input text and require no extra model call.

To compare menus offline, run these commands from `agents`. The lesson starts with empty hands and several possible targets.

```sh
node --import tsx src/tools/jev-replay/run.ts --show --case R689-P07
node --import tsx src/tools/jev-replay/run.ts --show --case R689-P07 --no-use-previews
```

Previews are enabled by default for the replay harness. The optional `--no-use-previews` flag also works for new live trials. Verification reads the `usePreviews` boolean from each trace row. Older runs without the tag retain their original menus. This flag is independent of recipe search and stays outside the model request.

## Recipe hints and saved runs

New replays use the agent recipe search. For example, looking up a Bowl of Gooseberries now shows how to fire the bowl and fill it with six gooseberries. Earlier runs used the game client's hints, which returned no steps for this lookup.

New live runs record `searchMode` as `agent` on each JSONL row, outside the model request. Verification selects the recorded search mode automatically. Runs without a search tag use `client` so their original observations, actions and goal checks can be reproduced exactly. Verification rejects unknown or inconsistent tags. The menu format and search mode are independent.

## Comparing the decision instructions

The default asks Jev to read `previousGoal` and `plan` together. For example, gathering and dropping a stalk completes two steps of a plan. Whether the stalk can feed someone is a separate question. The target questions receive the same guidance because Jev answers them independently of the action question.

Use `--plan-first` to inspect the previous instructions. These offline commands keep the same goals, plans, interaction previews and recipes.

```sh
node --import tsx src/tools/jev-replay/run.ts --show --case R689-P07
node --import tsx src/tools/jev-replay/run.ts --show --case R689-P07 --plan-first
```

Use `--plan-only` to omit the separate goal from every Jev request, including the last check. The target prompts refer to the plan, and recipe topics come from the plan alone. Memories and actual earlier events remain visible. They may echo old intentions. The handoff contains `planStatusEstimate` instead of `goalStatusEstimate` for this variant. Compare actions and observed outcomes across variants because the final questions score different objectives.

```sh
node --import tsx src/tools/jev-replay/run.ts --show --case R279-P09 --plan-only
```

New traces record `intentMode` as `joint`, `plan-first` or `plan-only` outside the model request. Verification uses the earlier wording for untagged action menus. The joint and plan-first assessments both measure the original goal. The stopping rules are unchanged. Only selected targets with multiple options have scores. An unscored step like dropping an item carries no evidence of target uncertainty.

## Historical comparison

New trials use the action menu. Verification recognizes both archived flat menus by their request format. To inspect the earlier versions offline, use these commands from `agents`.

```sh
node --import tsx src/tools/jev-replay/run.ts --legacy --show --case R279-P09
node --import tsx src/tools/jev-replay/run.ts --legacy --repair-plan --show --case R279-P09
```

## Run another experiment

The following command makes paid requests. Set OPENROUTER_API_KEY in the environment, then supply a fresh output directory whose parent exists. No automatic retries. The client reserves $0.0027 per attempted request against a $0.50 limit per invocation. This is a conservative estimate at the trial price. Actual costs come from each response's usage.costUsd. The ledger measures reservations, never invoices. Check rates before reusing these settings.

```sh
node --import tsx src/tools/jev-replay/run.ts --live --case R121-P04 --repeats 1 --limit 10 --out ../new-jev-run
```

Omitting the case runs all three. Defaults are three repetitions and at most 20 decisions per run, plus one assessment. Use the same case, repeat count and limit for verification. A run that reaches the spending limit stops with an error. At this reservation rate the limit allows 185 requests, so nine runs hitting the maximum could exceed it. Output files include the game text used in prompts. Keep them local when working with private inputs.

## Inputs and interpretation

- `cases.json` freezes the three previously sampled Qwen plans. Each scene cites the pilot run, source lines at the start and six rounds later, and the planning prompt hash. The later observation comes from the historical pilot, so nearby events may reflect what originally happened. Other players are stationary after that point.
- Each decision includes the plan, the prior goal when enabled, selected memories and recent actions from before planning, nearby speech and events from the pause, current view and every attempted step with its outcome. Menu order is fixed for identical inputs. A listed attempt can fail.
- Choices cover visible actions and recipe queries derived from item names in the plan and, when enabled, the goal. The replay reconstructs only named objects and locations. Unrecorded terrain is treated as empty. It applies the first reported plant changes approximately and omits hunger drain and aging. These branches cannot measure survival, social reactions or full simulation speed.
- A choice to return is a control decision. Speech, exploration beyond the view and direct feeding stay pending for external resolution. The loop also stops at two consecutive failed actions, the third visit to the same physical and lookup state, or the limit. The loop check ignores elapsed time and can interrupt deliberate waiting.
- The separate final call judges the previous goal using observed outcomes, or the intended result of the plan in plan-only mode. A changed plan can be executed successfully while the old goal remains unfinished. The estimate is unverified. Only the `handoff` object would go to the actor. The stop reason, rankings and model details stay in the review log.
- Each JSONL file stores the actual requests and responses for a repetition. The matching JSON file contains the reconstructed result. In runs.json, a decision with a null step did not execute a game action. The final assessment is counted separately. Times measure individual HTTP calls from this machine.
