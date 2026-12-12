// tools/workflows/read-data/asked-steps.mjs
//
// The steps of a recipe as their author wrote them. A recipe payload keeps the engine's graph in definition.steps; an ask
// step there keeps what it is handed in config.input and its author's words (title, do, submit, checks and the step anatomy
// when, done_when, if_missing, why, good_answer, came_from, part_of) in config.context. Steps a recipe check adds after its
// author's step (an id holding "#": S#checks, S#wrong, S#refused, S#again) are made from that step's checks, never written,
// and other kinds (action, loop, return, fail) carry no words, so neither is an asked step.
//
//   askedSteps(payload) -> [{ ...context, id, name, input }]   in definition order
//
// A recipe file moved unchanged from recipes/workflows.json until its row renders keeps that file's step layout (top-level
// steps); it gives its asked steps too, as the engine's own reader (definitionOf) takes both.

import { RUN_ACTOR } from '../../write-a-job-done-in-several-steps-have/read-data/recipe-definition.mjs';

export function askedSteps(payload) {
  // A file in the step layout (top-level steps, each its author's own words) gives those steps as written: a tool step names its
  // tool and is handed its run_tool input, any other is asked of the run's own actor with its words.
  if (!payload?.definition && Array.isArray(payload?.steps)) {
    return payload.steps.map(step => ({ ...step, name: step.run_tool?.tool_id ?? RUN_ACTOR, input: step.run_tool ? step.run_tool.input : { do: step.do, submit: step.submit, checks: step.checks } }));
  }
  return (payload?.definition?.steps ?? [])
    .filter(step => step?.kind === 'ask' && !String(step.id).includes('#'))
    .map(step => ({ ...(step.config?.context ?? {}), id: step.id, name: step.config?.name, input: step.config?.input }));
}
