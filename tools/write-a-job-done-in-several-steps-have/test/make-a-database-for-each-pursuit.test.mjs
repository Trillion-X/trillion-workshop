import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { definitionsOf } from '../../workflows/read-data/workflow-rows.mjs';
import { workflowEngine } from '../read-data/run-a-workflow.mjs';
import { makeWorkflowDefinitionRunner } from '../../run-a-workflow-definition-on-the-workflow-engine-in-one-call/src/workflow-definition-runner.mjs';

const definitions = definitionsOf('workflow:make-a-database-for-each-pursuit');
const recipe = definitions[0];
const input = {
  store: 'made-up-account-home-connection',
  operator_credential_name: 'made-up-operator-connection',
  credential_name: 'made-up-pursuit-connection',
  account_label: 'fixture',
  account: 'fixture-account',
  pursuit: 'fixture-pursuit',
  database: 'fixture_pursuit',
  uses_database: 'fixture_pursuit_uses',
  uses_credential_name: 'made-up-pursuit-uses-connection',
  host: 'db.example.com',
  pins: ['fixture-computer'],
  always_on: true,
};
const keepLogin = { name: input.credential_name, accepted: true, hosts: [input.host] };
const makeStore = { rows: [{ role: input.database, recipe: 'own-database', action: 'create' }], row_count: 1 };
const run = (answers, given = input) => makeWorkflowDefinitionRunner(workflowEngine).runWorkflowDefinition(
  { definitions, workflow_id: recipe.id, input: given, answers });

test('the pursuit login is kept on the named computers before an operator opens the database', async () => {
  const result = await run({});
  assert.equal(result.status, 'paused');
  const [asked] = result.waiting;
  assert.equal(asked.asks, 'tool:make-a-login-on-every-computer');
  assert.deepEqual(asked.input, {
    always_on: input.always_on,
    database: input.database,
    host: input.host,
    login: input.database,
    make_role: false,
    pins: input.pins,
  });

  const [operator] = (await run({ 'keep-the-login': keepLogin })).waiting;
  assert.equal(operator.asks, 'tool:run-sql-in-my-database');
  assert.equal(operator.input.credential_name, input.operator_credential_name);
  assert.equal(operator.input.role_credential_name, input.credential_name);
  assert.deepEqual(operator.input.recipe, { name: 'own-database', action: 'create' });
});

test('optional per-login limits are bound into the owner recipe only when given', async () => {
  const limits = { connection_limit: 20, statement_timeout_ms: 30000 };
  const [operator] = (await run({ 'keep-the-login': keepLogin }, { ...input, limits })).waiting;
  assert.deepEqual(operator.input.recipe.limits, limits);
});

test('one run makes both stores of a pursuit, the runs store with its consent stack and the uses store, then pairs them; provisioning keeps the live workflow path and carries the consent stack and retention index', async () => {
  const ownerGrants = [{ id: 'fixture-owner-grant', subject: 'fixture-owner' }];
  const path = [
    ['keep-the-login', keepLogin],
    ['make-the-database', makeStore],
    ['search-by-meaning', { row_count: 0 }],
    ['consent-stack', { row_count: 0 }],
    ['read-owner-grants', { rows: ownerGrants, row_count: 1 }],
    ['write-owner-grants', { row_count: 1 }],
    ['piece-gate-tables', { row_count: 0 }],
    ['piece-gate', { row_count: 0 }],
    ['read-it-back', { rows: [{ login: input.database, database: input.database, vector: '0.8.0' }], row_count: 1 }],
    ['keep-the-uses-login', { name: input.uses_credential_name, accepted: true, hosts: [input.host] }],
    ['make-the-uses-database', { rows: [{ role: input.uses_database, recipe: 'own-database', action: 'create' }], row_count: 1 }],
    ['uses-search-by-meaning', { row_count: 0 }],
    ['read-the-uses-store-back', { rows: [{ login: input.uses_database, database: input.uses_database, vector: '0.8.0' }], row_count: 1 }],
    ['pair-the-stores', { row_count: 1 }],
  ];

  const answers = {};
  for (const [id, answer] of path) {
    const waiting = await run(answers);
    assert.equal(waiting.status, 'paused');
    const [step] = waiting.waiting;
    assert.equal(step.step_id ?? step.id, id);
    switch (id) {
      case 'search-by-meaning':
        assert.equal(step.input.credential_name, input.credential_name);
        assert.equal(step.input.sql, 'CREATE EXTENSION IF NOT EXISTS vector');
        break;
      case 'consent-stack':
        assert.equal(step.input.credential_name, input.credential_name);
        assert.match(step.input.sql, /^DO \$pursuit_setup\$/);
        assert.match(step.input.sql, /CREATE INDEX row_changes_txid_position_idx ON public\.row_changes \(txid, position\)/);
        assert.match(step.input.sql, /CREATE OR REPLACE FUNCTION public\.prune_row_changes\(expected_waiters jsonb\)/);
        break;
      case 'read-owner-grants':
        assert.equal(step.input.credential_name, input.store);
        break;
      case 'pair-the-stores':
        assert.equal(step.input.credential_name, input.store);
        assert.deepEqual(step.input.params, [input.account_label, input.pursuit, input.account, input.credential_name, input.uses_credential_name]);
        assert.match(step.input.sql, /'uses_store', jsonb_build_object\('credential_name', \$5::text\)/);
        break;
      case 'keep-the-uses-login':
        assert.deepEqual(step.input, { always_on: input.always_on, database: input.uses_database, host: input.host, login: input.uses_database, make_role: false, pins: input.pins });
        break;
      case 'make-the-uses-database':
        assert.equal(step.input.credential_name, input.operator_credential_name);
        assert.equal(step.input.role_credential_name, input.uses_credential_name);
        assert.deepEqual(step.input.recipe, { name: 'own-database', action: 'create' });
        break;
      case 'uses-search-by-meaning':
        assert.equal(step.input.credential_name, input.uses_credential_name);
        assert.equal(step.input.sql, 'CREATE EXTENSION IF NOT EXISTS vector');
        break;
      case 'read-the-uses-store-back':
        assert.equal(step.input.credential_name, input.uses_credential_name);
        break;
      case 'write-owner-grants':
        assert.deepEqual(step.input.params, [JSON.stringify(ownerGrants), input.pursuit]);
        break;
      case 'piece-gate-tables':
        assert.match(step.input.sql, /^DO \$pursuit_setup\$/);
        break;
      case 'read-it-back':
        assert.equal(step.input.credential_name, input.credential_name);
        assert.match(step.input.sql, /current_user .* current_database\(\) .* extname = 'vector'/);
        break;
    }
    answers[id] = answer;
  }
  assert.equal((await run(answers)).status, 'completed');
});

test('no provision step embeds a database connection string or password', () => {
  assert.doesNotMatch(JSON.stringify(recipe.steps), /postgres(ql)?:\/\/|password/i);
});


test('the daily workflow binds the complete owner inventory into the Postgres pruning call', async () => {
  const { records } = JSON.parse(await readFile(new URL('../../workflows/recipes/prune-old-row-changes.json', import.meta.url), 'utf8'));
  const { definition, wakes } = records[0].payload;
  const [wake] = wakes;
  const [schedule] = wake.on.fact.watch.schedules;
  assert.equal(schedule.cadence.unit, 'day');
  assert.equal(wake.on.fact.match.schedule_id, schedule.schedule_id);
  assert.ok(wake.needs_input.includes('target.expected_waiters'));
  const target = {
    credential_name: input.credential_name,
    expected_waiters: [{ kept_as: 'fixture-wake', where: input.credential_name }],
  };
  const result = await makeWorkflowDefinitionRunner(workflowEngine).runWorkflowDefinition({
    definitions: [definition], workflow_id: definition.id, input: { target },
  });
  assert.equal(result.status, 'paused');
  const [{ asks, input: call }] = result.waiting;
  assert.equal(asks, 'tool:run-sql-in-my-database');
  assert.equal(call.credential_name, input.credential_name);
  assert.equal(call.sql, 'SELECT * FROM public.prune_row_changes($1::jsonb)');
  assert.deepEqual(call.params, [JSON.stringify(target.expected_waiters)]);
});
