// Exercise the installed file layout, including the global declaration that the
// engine actually selects. Importing the source directly missed a stale layout.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runRow } from '../../../test-helpers/run-a-row.mjs';

const row = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records[0].payload;
const task = { cause: { kind: 'sample-run', detail: null } };
const sample = row.verify.find(item => item.input?.recipe);

test('the installed runner pauses for an unanswered step and completes only after both answers', async () => {
  const paused = await runRow(row, sample.input, { task });
  assert.equal(paused.code, 0, paused.stdout);
  assert.equal(paused.last.result.status, 'paused');
  assert.equal(paused.last.result.waiting[0].step_id, 'pick');

  const done = await runRow(row, { ...sample.input, answers: { pick: { flours: ['rye'] }, bake: { done: true } } }, { task });
  assert.equal(done.code, 0, done.stdout);
  assert.equal(done.last.result.status, 'completed');
  assert.deepEqual(done.last.result.execution_context.steps.bake.output, { done: true });
  assert.deepEqual(done.calls, [], 'caller-supplied answers need no records reads or writes');
});

test('a required recipe check still fails the installed workflow and blocks its later work', async () => {
  const failed = await runRow(row, { ...sample.input, answers: { pick: { flours: ['sawdust'] }, bake: { done: true } } }, { task });
  assert.equal(failed.code, 0, failed.stdout);
  assert.equal(failed.last.result.status, 'failed');
  assert.match(failed.last.result.error_message, /Only flours the card names.*sawdust/);
  assert.equal(failed.last.result.execution_context.steps.bake.status, 'skipped');
  assert.equal(failed.last.result.execution_context.steps.bake.output, null);
});

test('a recipe id without caller-supplied publication is refused instead of reading an installed catalog', async () => {
  const refused = await runRow(row, { row: 'workflow:caller-owned-recipe' }, { task });
  assert.equal(refused.code, 1);
  assert.match(refused.last.error, /Give exactly one recipe.*caller-owned-recipe.*published/);
  assert.deepEqual(refused.calls, []);
});

test('the missing recipe module that broke the deployed tool is a real startup failure', async () => {
  const missing = structuredClone(row);
  // A fixture id has no global override, so the same packer uses this one
  // deliberately incomplete declaration. Production source is never edited.
  missing.id = 'tool:workflow-missing-module-fixture';
  for (const item of missing.invoke.files.package_files) {
    if (item.package === 'write-a-job-done-in-several-steps-have')
      item.paths = item.paths.filter(path => path !== 'read-data/recipe-definition.mjs');
  }
  const failed = await runRow(missing, sample.input, { task });
  assert.equal(failed.code, 1);
  assert.equal(failed.last.code, 'ERR_MODULE_NOT_FOUND');
  assert.match(failed.last.error, /recipe-definition\.mjs/);
});


test('a copied runner carries the exact program and external package needed outside Workshop', () => {
  const pins = JSON.parse(readFileSync(new URL('../../../pinned-files.json', import.meta.url)));
  assert.deepEqual(row.invoke.programs.node, pins.programs.node);
  assert.deepEqual(row.invoke.packages['node_modules/@noble/hashes'], pins.packages['node_modules/@noble/hashes']);
  assert.ok(row.invoke.files.package_files.some(item => item.packages?.includes('node_modules/@noble/hashes')));
});
