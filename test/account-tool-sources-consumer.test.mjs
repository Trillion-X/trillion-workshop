// The shipped source-reader rows of tool:describe-the-workshop over a native task snapshot. No live account is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { answerOf, rowOf } from '../test-helpers/run-a-row.mjs';

const rows = JSON.parse(readFileSync(new URL('../tools/describe-the-workshop/what-this-tool-does-and-how-to-run-it.json', import.meta.url)));
const actual = rowOf(rows, 'tool:manage-my-api-descriptions');

test('the inner derive row of the source reader is recordless', () => {
  const inner = rowOf(rows, 'tool:derive-current-api-description-rows');
  assert.equal(inner.invoke.records, undefined);
  assert.equal(inner.record_model, undefined);
});

test('the shipped static row reads the native task snapshot, not a request field', async () => {
  const task = { source_data: { config: { kinds: {}, sources: [] }, reads: [] } };
  const result = await answerOf(actual, {}, { task });
  assert.equal(result.status, 0);
  assert.deepEqual(result.result, { every_account: [], yours: [], kinds: [] });
  const spoof = await answerOf(actual, { source_data: task.source_data }, { task });
  assert.equal(spoof.status, 1);
  assert.match(spoof.error, /Supply add, edit or remove/);
  assert.deepEqual(spoof.kept, []);
});
