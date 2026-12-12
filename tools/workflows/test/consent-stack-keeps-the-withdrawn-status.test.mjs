import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

const file = readFileSync(new URL('../sql/consent-stack.sql', import.meta.url), 'utf8');
const [{ changes }] = correction('consent-stack-keeps-the-withdrawn-status').steps;

test('the status list holds Withdrawn once, beside the other kept statuses, and the correction record makes exactly that change', () => {
  assert.equal(file.split("('Withdrawn', 'todo', '#94a3b8', false, 12, true)").length, 2);
  const [change] = changes;
  const before = file.replace(change.text_after, change.text_before);
  assert.notEqual(before, file);
  const step = { config: { input: { sql: before } } };
  changeAtPath(step, change);
  assert.equal(step.config.input.sql, file);
});

test('no program of the workflows tool inserts a task status of its own', () => {
  const cancel = readFileSync(new URL('../do-work/cancel-a-workflow-run.mjs', import.meta.url), 'utf8');
  assert.equal(/task_statuses/.test(cancel), false);
});
