import assert from 'node:assert/strict';
import test from 'node:test';
import { reachedDefinitions } from '../../workflows/read-data/workflow-rows.mjs';
import { workflowEngine } from '../read-data/run-a-workflow.mjs';
import { makeWorkflowDefinitionRunner } from '../../run-a-workflow-definition-on-the-workflow-engine-in-one-call/src/workflow-definition-runner.mjs';

// The row is the person's; where it cannot be read, each test is skipped with the reason (dec8-g10 lead's rule c).
const { definitions, skip } = reachedDefinitions('workflow:make-a-database-for-each-pursuit');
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
const run = (answers, given = input) => makeWorkflowDefinitionRunner(workflowEngine).runWorkflowDefinition(
  { definitions, workflow_id: recipe.id, input: given, answers });

test('the pursuit login is kept on the named computers before an operator opens the database', { skip }, async () => {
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

test('optional per-login limits are bound into the owner recipe only when given', { skip }, async () => {
  const limits = { connection_limit: 20, statement_timeout_ms: 30000 };
  const [operator] = (await run({ 'keep-the-login': keepLogin }, { ...input, limits })).waiting;
  assert.deepEqual(operator.input.recipe.limits, limits);
});
