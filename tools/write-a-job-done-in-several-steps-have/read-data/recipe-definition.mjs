// Pure recipe validation and conversion into an engine definition.
// The caller supplies the recipe and its conditions. This module opens no account, marketplace, UI, or store.
// The managed workflow service re-exports these same functions for its existing callers.
import { checkProblems, checkSteps } from '../../workflows/read-data/check-bindings.mjs';
import { hasVariants, variantStepProblems, variantSteps } from './variants.mjs';
import { actorPolicyProblems } from '../../require-that-a-workflow-steps-ai-answer-comes/src/workflow-actor-policy.mjs';
import { droppedPipeProblems } from '../../workflows/read-data/kept-piped-values.mjs';
import { askStepIdProblems } from '../../workflows/read-data/ask-step-ids.mjs';

const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
// Who an ask asks is data the engine resolves (workflow-core step_executor: config.name is a literal or a binding). A step
// no tool runs asks the run's own actor, the one the host started the run for, so no kind of answerer is named anywhere.
export const RUN_ACTOR = Object.freeze({ $kind: 'binding', select: { from: 'context', path: 'actor.user_id' } });
const toolNamed = name => typeof name === 'string' && name.startsWith('tool:');
const named = name => nonempty(name) || (object(name) && name.$kind === 'binding');

const PIN = /^1f:[a-f0-9]{64}$/;
export function pinProblems(pinned, name) {
  if (pinned === undefined) return [];
  if (!object(pinned) || !PIN.test(pinned.version ?? '') || !object(pinned.fields) || !Object.values(pinned.fields).every(value => PIN.test(value ?? ''))) {
    return [`${name} must be { version: "1f:...", fields: { field: "1f:..." } }, as describe_workflow shows it; leave it out and saving fills it in.`];
  }
  return [];
}

const STEP_ID = /^[a-z0-9][a-z0-9_-]*$/;

// What is wrong with a recipe row, every problem at once. A recipe that passes can be run by any account.
export function recipeProblems(recipe) {
  const problems = [];
  if (!object(recipe)) return ['The workflow must be an object.'];
  if (!/^workflow:[a-z0-9][a-z0-9-]*$/.test(recipe.id ?? '')) problems.push('id must be "workflow:" followed by lowercase letters, numbers and dashes.');
  if (!nonempty(recipe.job)) problems.push('job must say in plain words what the workflow gets done.');
  if (recipe.made_from !== undefined && !(Array.isArray(recipe.made_from) && recipe.made_from.every(id => /^workflow:[a-z0-9][a-z0-9-]*$/.test(id ?? '')) && !recipe.made_from.includes(recipe.id))) problems.push('made_from must list the ids of the workflows this one was made from ("workflow:..."), never its own id.');
  if (recipe.input_schema !== undefined && !(object(recipe.input_schema) && recipe.input_schema.type === 'object')) problems.push('input_schema must be a JSON Schema with "type": "object".');
  if (recipe.definition !== undefined) return [...problems, ...definitionProblems(recipe.definition)];
  if (!Array.isArray(recipe.steps) || recipe.steps.length === 0) return [...problems, 'steps (or definition) must list at least one step.'];
  const seen = new Set();
  const actorAsks = new Map(recipe.steps.map(step => [step?.id, { name: step?.run_tool?.tool_id ?? RUN_ACTOR, policy: step?.actor_policy }]));
  recipe.steps.forEach((step, index) => {
    const name = `steps[${index}]`;
    if (!object(step)) { problems.push(`${name} must be an object.`); return; }
    if (!STEP_ID.test(step.id ?? '')) problems.push(`${name}.id must be lowercase letters, numbers, dashes or underscores.`);
    else if (seen.has(step.id)) problems.push(`${name}.id "${step.id}" is used twice.`);
    seen.add(step.id);
    if (hasVariants(step)) {
      if (!nonempty(step.do)) problems.push(`${name}.do must say what the step gets done.`);
      problems.push(...variantStepProblems(step, name, { later: recipe.steps.slice(index + 1).map(after => after?.id), earlier: seen }));
      return;
    }
    if (!nonempty(step.do)) problems.push(`${name}.do must say what to do in this step.`);
    if (!(object(step.submit) && step.submit.type === 'object')) problems.push(`${name}.submit must be a JSON Schema with "type": "object" for what the step hands back.`);
    if (step.run_tool !== undefined && !(object(step.run_tool) && /^tool:/.test(step.run_tool.tool_id ?? '') && (step.run_tool.input === undefined || object(step.run_tool.input)))) problems.push(`${name}.run_tool must be { tool_id: "tool:...", input: { field: value, or { "from": path } } }.`);
    else if (step.run_tool !== undefined) problems.push(...pinProblems(step.run_tool.pinned, `${name}.run_tool.pinned`));
    problems.push(...checkProblems(step.checks, name, step.id, seen));
    problems.push(...actorPolicyProblems(step.actor_policy, { name, step_id: step.id, asks: actorAsks, prior: id => id !== step.id && seen.has(id) }));
  });
  return problems.length ? problems : unreachedProblems(recipe);
}

// A step no earlier step leads to would start the run on its own: the steps a `then` passes over are reached by nothing.
// A recipe whose checks cannot be made into steps yet is refused where it is made into a definition, not here.
function unreachedProblems(recipe) {
  let edges;
  try { ({ edges } = definitionOf(recipe)); } catch { return []; }
  const entered = new Set(edges.map(edge => edge.to));
  return recipe.steps.slice(1).filter(step => !entered.has(hasVariants(step) ? `${step.id}#table` : step.id))
    .map(step => `steps "${step.id}" is reached by no step before it: a then passes over it; name it in that then, or move it.`);
}

// What is wrong with an engine definition written directly: { steps: [{ id, kind, config }], edges: [{ from, to, kind }] }.
// The engine decides everything else when it runs; this names what would make every run of it fail.
function definitionProblems(definition) {
  if (!object(definition) || !Array.isArray(definition.steps) || definition.steps.length === 0) return ['definition must be { steps: [...], edges: [...] } with at least one step.'];
  const problems = [];
  const ids = new Set();
  definition.steps.forEach((step, index) => {
    const name = `definition.steps[${index}]`;
    if (!object(step) || !/^[a-z0-9][a-z0-9_#-]*$/.test(step.id ?? '') || !nonempty(step.kind)) { problems.push(`${name} must have an id (lowercase letters, numbers, dashes, underscores or #) and a kind.`); return; }
    if (ids.has(step.id)) problems.push(`${name}.id "${step.id}" is used twice.`);
    ids.add(step.id);
    if (step.kind === 'ask' && !named(step.config?.name)) problems.push(`${name}.config.name must say who answers: a tool id, or a binding such as the run's own actor ${JSON.stringify(RUN_ACTOR)}.`);
    if (step.kind === 'ask') problems.push(...pinProblems(step.config?.context?.pinned, `${name}.config.context.pinned`));
    // A supplied call can bind both its method and input; the execution owner checks their resolved values.
    if (step.kind === 'ask' && !toolNamed(step.config?.name) && !(object(step.config?.name) && step.config.name.$kind === 'binding' && object(step.config.input) && step.config.input.$kind === 'binding') && !(nonempty(step.config.input?.do) && object(step.config.input?.submit) && step.config.input.submit.type === 'object')) problems.push(`${name}.config.input must say what is done (do) and the shape it hands back (submit, a JSON Schema with "type": "object").`);
    if (step.kind === 'variants') problems.push(...variantStepProblems(step, name, { earlier: ids }));
    if (step.kind === 'check') problems.push(`${name} is a check step, which the engine no longer has: put the rules in a step's \`checks\`, or judge them with a \`return\` step and an \`on_result\` edge to a \`fail\` step.`);
  });
  if (!Array.isArray(definition.edges ?? [])) problems.push('definition.edges must be a list of { from, to, kind }.');
  for (const [index, edge] of (definition.edges ?? []).entries()) if (!object(edge) || !ids.has(edge.from) || !ids.has(edge.to)) problems.push(`definition.edges[${index}] must join two steps of the definition.`);
  const actorAsks = new Map(definition.steps.filter(step => step?.kind === 'ask').map(step => [step.id, { name: step.config?.name, policy: step.config?.context?.actor_policy }]));
  const precedes = (from, to) => {
    const visited = new Set(), pending = [from];
    while (pending.length) {
      const id = pending.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      for (const edge of Array.isArray(definition.edges) ? definition.edges : []) if (edge?.from === id) {
        if (edge.to === to) return true;
        pending.push(edge.to);
      }
    }
    return false;
  };
  for (const step of definition.steps.filter(step => step?.kind === 'ask')) problems.push(...actorPolicyProblems(step.config?.context?.actor_policy, {
    name: `definition.steps.${step.id}.config.context`, step_id: step.id, asks: actorAsks, prior: id => id !== step.id && actorAsks.has(id) && precedes(id, step.id),
  }));
  problems.push(...droppedPipeProblems(definition));
  problems.push(...askStepIdProblems(definition));
  return problems;
}

// A tool input written with { "from": path } (the first value there) or { "all_from": path } (every value there),
// as the engine's bindings of the values at a path.
function bindingsOf(template) {
  if (Array.isArray(template)) return template.map(bindingsOf);
  if (!object(template)) return template;
  const pathKeys = Object.keys(template);
  const optionalPath = pathKeys.length === 2 && template.omit_if_missing === true && pathKeys.includes('omit_if_missing');
  if (Array.isArray(template.from) && (pathKeys.length === 1 || optionalPath)) return { $kind: 'binding', values: template.from, ...(optionalPath ? { omit_if_missing: true } : {}) };
  if (Array.isArray(template.all_from) && (pathKeys.length === 1 || optionalPath)) return { $kind: 'binding', values: template.all_from, take: 'all', ...(optionalPath ? { omit_if_missing: true } : {}) };
  return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, bindingsOf(value)]));
}

// A recipe row as the engine definition it runs as. Every ask carries, as its context, what a person or AI reading the
// run sees of that step, so the host can name the step and check an answer's shape whoever answers it.
export function definitionOf(row) {
  const shell = { id: row.id, name: row.label ?? row.id, kind: 'workflow', is_active: true, version: 1 };
  const uses = [];
  const use = definitions => uses.push(...definitions.filter(used => !uses.some(known => known.id === used.id)));
  if (row.definition) {
    const written = row.definition.steps.map(step => (step.kind === 'ask' ? { ...step, config: { ...step.config, context: { ...(object(step.config.context) ? step.config.context : {}), step_id: step.id } } } : step));
    if (!written.some(hasVariants)) return { ...shell, edges: row.definition.edges ?? [], ...(Array.isArray(row.definition.uses) ? { uses: row.definition.uses } : {}), steps: written };
    // A step of kind "variants" becomes its steps: an edge into it leads to its first, an edge out of it leaves from its
    // own id (the winner's answer), and its then adds the edges to the steps it names.
    if (Array.isArray(row.definition.uses)) use(row.definition.uses);
    const nodes = new Map(written.filter(hasVariants).map(step => [step.id, variantSteps(step, { workflow: row.id, ask: askOf, bindingsOf })]));
    const first = id => nodes.get(id)?.first ?? id;
    const steps = written.flatMap(step => nodes.get(step.id)?.steps ?? [step]);
    const edges = (row.definition.edges ?? []).map(edge => (nodes.has(edge.to) ? { ...edge, to: first(edge.to) } : edge));
    for (const node of nodes.values()) {
      edges.push(...node.edges, ...(node.routes ?? []).map(({ to, edge }) => edge(first(to))));
      use(node.uses);
    }
    return { ...shell, steps, edges, ...(uses.length ? { uses } : {}) };
  }
  const steps = [];
  const edges = [];
  // An edge-maker waits for the step after it in the list; a step a `then` names is entered only from the step that names it,
  // and the steps a then map names are alternatives, so whichever ran, the run goes on at the first step after them that
  // the map does not name.
  let pending = [];
  const routed = new Map();
  for (const step of row.steps) {
    const node = hasVariants(step) ? variantSteps(step, { workflow: row.id, ask: askOf, bindingsOf }) : null;
    const entry = node ? node.first : step.id;
    steps.push(...(node ? node.steps : [askOf(step)]));
    if (routed.has(step.id)) edges.push(...routed.get(step.id).map(edge => edge(entry)));
    else { edges.push(...pending.map(edge => edge(entry))); pending = []; }
    let onwards = node ? node.onwards : to => ({ from: step.id, to, kind: 'always' });
    if (node) {
      edges.push(...node.edges);
      use(node.uses);
      for (const { to, edge } of node.routes ?? []) routed.set(to, [...(routed.get(to) ?? []), edge]);
    } else if (step.checks?.length) {
      const judged = checkSteps(step.id, step.checks);
      steps.push(...judged.steps);
      edges.push(...judged.edges);
      use(judged.uses);
      onwards = judged.onwards;
    }
    if (onwards) pending.push(onwards);
  }
  return { ...shell, steps, edges, ...(uses.length ? { uses } : {}) };
}

// The ask a recipe step is: of the tool it runs, or of the run's own actor, carrying as its context what a person or AI
// reading the run sees of the step.
function askOf(step) {
  const shown = { step_id: step.id, title: step.title ?? step.id, do: step.do, submit: step.submit, checks: (step.checks ?? []).map(check => check.says), ...(step.actor_policy ? { actor_policy: step.actor_policy } : {}), ...(step.run_tool?.pinned ? { pinned: step.run_tool.pinned } : {}) };
  return { id: step.id, kind: 'ask', config: { name: step.run_tool?.tool_id ?? RUN_ACTOR, input: step.run_tool ? bindingsOf(step.run_tool.input ?? {}) : { do: step.do, submit: step.submit, checks: shown.checks }, context: shown } };
}

