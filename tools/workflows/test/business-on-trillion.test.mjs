// tools/workflows: the business-setup meta-workflow (workflow:set-up-a-business-on-the-account) and its stage recipes.
// Every stage passes the strict step anatomy; every stage the parent starts exists; every workflow id a step names is
// shipped here or already in the public recipes; the parent's tool list is the set of tool ids the stages name; and no
// step uses a phrase that leaves a choice open or names a private identifier. Read from the recipe files (publicRecipes;
// each is rendered from its workflow row); a step's words are its asked step's (read-data/asked-steps.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { recipeProblems, CHECK_VOCABULARY } from '../read-data/recipe-problems.mjs';
import { publicRecipes } from '../read-data/public-recipes.mjs';
import { askedSteps } from '../read-data/asked-steps.mjs';

// The banana-level anatomy every step must carry (L082): the text fields, the references, a position, the submit
// object, and a good_answer with a Passes and a Fails example. Written out here so the test does not depend on a
// validator option that is not yet committed.
const TEXT_FIELDS = ['when', 'do', 'done_when', 'if_missing', 'why'];
// The anatomy is owed by a step someone answers; a step a program answers (a name of the form family:rest, such as
// tool:... or wake:arrive) is answered by what it names, as the recipe check holds (recipe-problems.mjs toolNamed).
const answeredBySomeone = step => !/^[a-z][a-z0-9-]*:\S+$/.test(String(step.name));
const anatomyProblems = (step, name) => {
  const problems = [];
  for (const field of TEXT_FIELDS) if (typeof step[field] !== 'string' || step[field].trim() === '') problems.push(`${name}.${field}`);
  for (const field of ['came_from', 'part_of']) if (!Array.isArray(step[field]) || step[field].length === 0) problems.push(`${name}.${field}`);
  if (step.submit?.type !== 'object') problems.push(`${name}.submit`);
  if (!/Passes:[\s\S]*\bFails:[\s\S]*\S/.test(step.good_answer ?? '')) problems.push(`${name}.good_answer`);
  return problems;
};

const BUNDLE = [
  'workflow:set-up-business-accounts-and-connections',
  'workflow:answer-comments-and-messages',
  'workflow:build-the-landing-page',
  'workflow:legal-pages-and-support',
  'workflow:make-short-videos-from-footage',
  'workflow:manage-member-billing',
  'workflow:measure-the-funnel-and-set-a-baseline',
  'workflow:onboard-new-buyers-in-five-days',
  'workflow:post-on-social-channels-on-a-schedule',
  'workflow:prove-the-launch-on-the-real-url',
  'workflow:publish-articles-and-newsletter-on-a-cadence',
  'workflow:recover-failed-payments-and-win-back',
  'workflow:retention-and-referral',
  'workflow:run-a-community',
  'workflow:run-a-course-from-list-rows',
  'workflow:set-up-a-business-on-the-account',
  'workflow:set-up-brand-and-branded-emails',
  'workflow:take-payments-with-stripe',
];
const all = publicRecipes();
const recipes = all.filter(recipe => BUNDLE.includes(recipe.id));
const parent = recipes.find(recipe => recipe.id === 'workflow:set-up-a-business-on-the-account');
// Every shipped recipe (send-each-post-at-its-time is one).
const shipped = new Set(all.map(recipe => recipe.id));
const TOOL = /tool:[a-z0-9][a-z0-9_.:-]*[a-z0-9]/g;
const WORKFLOW = /workflow:[a-z0-9][a-z0-9-]*[a-z0-9]/g;

test('the meta-workflow and its stages are shipped', () => {
  assert.ok(parent, 'parent recipe present');
  assert.deepEqual(BUNDLE.filter(id => !recipes.some(recipe => recipe.id === id)), []);
});

for (const recipe of recipes) {
  test(`${recipe.id} passes the recipe validator and the step anatomy with zero problems`, () => {
    assert.deepEqual(recipeProblems(recipe, CHECK_VOCABULARY), []);
    assert.deepEqual(askedSteps(recipe).filter(answeredBySomeone).flatMap(step => anatomyProblems(step, `${recipe.id}:${step.id}`)), []);
  });
}

test('every stage the parent starts is a business-on-trillion recipe, or a live shipped recipe run by reference', () => {
  const started = askedSteps(parent).filter(step => step.name === 'tool:run-workflow-definition').map(step => step.input.row);
  assert.ok(started.length >= 20, `parent starts ${started.length} stages`);
  const own = new Set(recipes.map(recipe => recipe.id));
  for (const row of started) assert.ok(own.has(row) || shipped.has(row), `${row} is neither shipped here nor a workflow row`);
});

test('every workflow id a step names is a shipped recipe or a business-on-trillion recipe', () => {
  const own = new Set(recipes.map(recipe => recipe.id));
  for (const recipe of recipes) {
    for (const match of JSON.stringify(recipe.definition?.steps ?? recipe.steps).matchAll(WORKFLOW)) {
      const id = match[0];
      if (id === recipe.id) continue;
      assert.ok(own.has(id) || shipped.has(id), `${recipe.id} names ${id}, which is not a known workflow`);
    }
  }
});

test('the parent tool list is exactly the tool ids every business-on-trillion step names (its own list excepted)', () => {
  const named = new Set();
  for (const recipe of recipes) for (const step of askedSteps(recipe)) {
    if (step.id === 'check-tools-live') continue;
    for (const match of JSON.stringify(step).matchAll(TOOL)) named.add(match[0].slice('tool:'.length));
  }
  const listText = askedSteps(parent).find(step => step.id === 'check-tools-live').do;
  const listed = listText.slice(listText.indexOf('this list: ') + 'this list: '.length, listText.indexOf('. An answer'));
  assert.deepEqual(listed.split(', ').sort(), [...named].sort());
});

test('no step leaves a choice open or names a private identifier', () => {
  const banned = /use judgement|use judgment|as appropriate|the appropriate place|if needed|etc\.|\/Users\/|ethos/i;
  for (const recipe of recipes) for (const step of askedSteps(recipe)) {
    assert.doesNotMatch(JSON.stringify(step), banned, `${recipe.id} ${step.id}`);
  }
});

test('every stage writes its own checklist row, and the parent makes the checklist those rows belong to', () => {
  for (const recipe of recipes.filter(item => item.id !== parent.id)) {
    const record = (recipe.definition?.steps ?? recipe.steps).find(step => step.id === 'record-the-stage');
    assert.ok(record, `${recipe.id} has its record-the-stage step`);
    // A stage records itself in its own words, or by running the shared block that does (an action step naming its row).
    const block = record.kind === 'action' ? all.find(item => item.id === record.config.definition_id) : record;
    assert.ok(block, `${recipe.id} record-the-stage runs ${record.config?.definition_id}, which is a workflow here`);
    assert.match(JSON.stringify(block), /setup_stages/, recipe.id);
  }
  assert.match(askedSteps(parent).find(step => step.id === 'make-the-checklist').do, /setup_stages/);
});
