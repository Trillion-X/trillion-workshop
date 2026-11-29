// tools/workflows/read-data/recipe-rows.mjs
//
// A workflow recipe is a row in a person's list of workflows, and its steps are rows in their list of workflow steps.
// A row holds no nested value, so what is nested (a recipe's input schema, source and wakes, a step's schema, checks,
// tool and actor policy) is kept as JSON text and read back here by parsing it. This module is that reading, and only
// that: it makes the recipe `payload` the validator and the runner take from the rows of one recipe.
//
//   recipeFromRows(recipeValues, stepValues[]) -> payload      one recipe from its row and its step rows
//
// A row is `{ id, values }` or `{ id, value }` (the records door); both are read.


const STEP_ANATOMY_TEXT = ['when', 'done_when', 'if_missing', 'why', 'good_answer'];
const STEP_ANATOMY_LISTS = ['came_from', 'part_of'];

const JSON_FIELDS = {
  recipe: ['input_schema', 'source', 'wakes', 'definition', 'skill', 'files'],
  step: ['checks', 'run_tool', 'actor_policy'],
};
// A workflow says when it fires on its own row (branches/fires-when.json), kept as JSON text like the fields above.
JSON_FIELDS.recipe.push('fires_when');
// A workflow the person keeps carries its kit (L082) on its own row, as JSON text like the fields above; a run carries it
// (tool:run-workflow-definition, kitFor).
JSON_FIELDS.recipe.push('kit');

const valuesOf = row => row?.values ?? row?.value ?? {};

function parsed(text, where) {
  try { return JSON.parse(text); } catch { throw new Error(`${where} holds text that is not JSON.`); }
}

function present(values, fields, where, into) {
  for (const field of fields) if (values[field] !== undefined && values[field] !== '') into[field] = parsed(values[field], `${where} ${field}`);
}

// One recipe's payload from its row and the rows of its steps (any order: the steps' `position` orders them).
export function recipeFromRows(recipeRow, stepRows) {
  const values = valuesOf(recipeRow);
  const where = `Recipe ${values.recipe ?? recipeRow?.id}`;
  if (typeof values.recipe !== 'string' || !values.recipe.startsWith('workflow:')) throw new Error(`${where} has no recipe id ("workflow:...").`);
  const payload = { kind: 'workflow-recipe', id: values.recipe, label: values.title, job: values.job };
  if (values.produces) payload.produces = values.produces;
  if (Array.isArray(values.made_from) && values.made_from.length) payload.made_from = values.made_from;
  present(values, JSON_FIELDS.recipe, where, payload);
  const ordered = stepRows.map(valuesOf).sort((a, b) => a.position - b.position);
  if (ordered.length === 0 && payload.definition === undefined) throw new Error(`${where} has no steps.`);
  if (ordered.length) {
    payload.steps = ordered.map(step => {
      const made = { id: step.step, title: step.title, do: step.do, submit: parsed(step.submit, `${where} step ${step.step} submit`) };
      present(step, JSON_FIELDS.step, `${where} step ${step.step}`, made);
      // The step anatomy (L082) is plain text and lists, so a row holds it as it is.
      for (const field of STEP_ANATOMY_TEXT) if (typeof step[field] === 'string' && step[field] !== '') made[field] = step[field];
      for (const field of STEP_ANATOMY_LISTS) if (Array.isArray(step[field]) && step[field].length) made[field] = step[field];
      return made;
    });
  }
  return payload;
}
