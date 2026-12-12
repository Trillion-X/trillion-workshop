// Lifecycle rows validate the selected answer, after $.result removes the process's stdout wrapper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { select } from '../../../test-helpers/run-a-row.mjs';
import { startWorkflowRun } from '../do-work/start-a-workflow-run.mjs';
import { showWorkflowRun } from '../do-work/show-a-workflow-run.mjs';
import { cancelWorkflowRun } from '../do-work/cancel-a-workflow-run.mjs';
import { fakeDoor } from './door-fake.mjs';

const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records;
const row = name => rows.find(value => value.payload?.id === `tool:workflow-run-${name}`).payload;
const ajv = new Ajv({ strict: true, strictRequired: false, allErrors: true });
const validators = Object.fromEntries(['start', 'show', 'cancel'].map(name => [name, ajv.compile(row(name).output_schema)]));
const legacy = ajv.compile({ type: 'object', required: ['result'] });
const input = { caller: 'ai:test', database: 'person_for_test', workflow: 'workflow:test' };
const runKey = 'a'.repeat(64);
const wire = result => ({ result });

function accepts(name, stdout) {
  assert.equal(row(name).result_selector, '$.result');
  const selected = select(stdout, row(name).result_selector);
  assert.equal(validators[name](selected), true, JSON.stringify(validators[name].errors));
  return selected;
}

test('a real start producer answer survives selection and validation, with a known or unknown hearer count', async () => {
  for (const arrive of [{ kept: true, heard_by: 1 }, { kept: true }]) {
    const fake = fakeDoor({ arrive });
    const produced = await startWorkflowRun(input, { door: fake.door, fetchImpl: fake.fetchImpl });
    assert.equal(fake.sent().length, 1);
    assert.equal(produced.heard_by, arrive.heard_by ?? null);
    assert.equal(legacy(produced), false, 'the former wrapper schema rejects the valid selected answer');
    assert.deepEqual(accepts('start', wire(produced)), produced);
  }
});

test('a real show producer validates empty runs, multiple runs and nullable database fields', async () => {
  for (const tasks of [[], [
    { id: 'task:a', status: 'To do', workflow: 'workflow:a', step: 'gather', run_key: 'run-a' },
    { id: 'task:b', status: null, workflow: null, step: null, run_key: 'run-b' },
  ]]) {
    const fake = fakeDoor({ rows: tasks });
    const produced = await showWorkflowRun({ event_id: 'an-event', database: input.database }, { door: fake.door, fetchImpl: fake.fetchImpl });
    assert.equal(fake.calls.length, 1);
    assert.equal(legacy(produced), false);
    assert.deepEqual(accepts('show', wire(produced)), produced);
  }
});

test('a real cancel producer returns the run key, the withdrawal count and what became of its wf_runs row, without an engine cancellation', async () => {
  const fake = fakeDoor({ rows: [{ run: { run: runKey, actor: 'account', started_by: input.caller } }] });
  const produced = await cancelWorkflowRun({ run_key: runKey, caller: input.caller, database: input.database }, { door: fake.door, fetchImpl: fake.fetchImpl });
  assert.deepEqual(produced, { run_key: runKey, withdrawn: 0, run_row: 'cancelled' });
  assert.equal(fake.calls.some(call => call.method === 'tools:cancel'), false);
  assert.equal(legacy(produced), false);
  assert.deepEqual(accepts('cancel', wire(produced)), produced);
});

const valid = {
  start: { event_id: 'workflow-run-start:00000000-0000-4000-8000-000000000001', workflow: input.workflow, database: input.database, heard_by: 1 },
  show: { event_id: 'an-event', runs: [{ run_key: 'run-a', workflow: input.workflow, tasks: [{ id: 'task:a', status: 'To do', step: 'gather' }] }] },
  cancel: { run_key: runKey, withdrawn: 2, run_row: 'cancelled' },
};
const invalid = [
  ['start', 'missing event id', { ...valid.start, event_id: undefined }],
  ['start', 'wrong event type', { ...valid.start, event_id: 1 }],
  ['start', 'missing workflow', { ...valid.start, workflow: undefined }],
  ['start', 'wrong database type', { ...valid.start, database: [] }],
  ['start', 'wrong hearer count type', { ...valid.start, heard_by: '1' }],
  ['show', 'missing run list', { event_id: valid.show.event_id }],
  ['show', 'nonarray run list', { event_id: valid.show.event_id, runs: {} }],
  ['show', 'missing task list', { event_id: valid.show.event_id, runs: [{ run_key: 'run-a', workflow: null }] }],
  ['show', 'wrong task status type', { event_id: valid.show.event_id, runs: [{ ...valid.show.runs[0], tasks: [{ id: 'task:a', status: 1, step: 'gather' }] }] }],
  ['show', 'wrong step type', { event_id: valid.show.event_id, runs: [{ ...valid.show.runs[0], tasks: [{ id: 'task:a', status: 'To do', step: true }] }] }],
  ['cancel', 'missing run key', { withdrawn: 0, run_row: 'cancelled' }],
  ['cancel', 'wrong run key type', { run_key: 1, withdrawn: 0, run_row: 'cancelled' }],
  ['cancel', 'missing withdrawal count', { run_key: runKey, run_row: 'cancelled' }],
  ['cancel', 'missing run_row', { run_key: runKey, withdrawn: 0 }],
  ['cancel', 'unknown run_row', { run_key: runKey, withdrawn: 0, run_row: 'gone' }],
  ['cancel', 'fractional withdrawal count', { run_key: runKey, withdrawn: 0.5, run_row: 'cancelled' }],
  ['cancel', 'wrong withdrawal count type', { run_key: runKey, withdrawn: '2', run_row: 'cancelled' }],
];

for (const [name, reason, value] of invalid) {
  test(`${name} refuses a malformed selected answer: ${reason}`, () => {
    assert.equal(validators[name](JSON.parse(JSON.stringify(value))), false);
  });
}

for (const name of ['start', 'show', 'cancel']) {
  test(`${name} refuses a wrapper or process error as the selected result`, () => {
    assert.equal(validators[name](wire(valid[name])), false);
    assert.equal(validators[name](select({ error: 'refused before an answer' }, row(name).result_selector)), false);
  });
}

const keptOutput = process.env.WORKFLOW_LIFECYCLE_KEPT_OUTPUT;
test('the supplied kept process reply fits its row after the native selection step', { skip: !keptOutput }, () => {
  const stdout = JSON.parse(readFileSync(keptOutput, 'utf8'));
  const selected = select(stdout, row('start').result_selector);
  assert.equal(legacy(selected), false);
  accepts('start', stdout);
});
