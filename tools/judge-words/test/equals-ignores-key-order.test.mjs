// tools/judge-words: equals and includes_all compare JSON values by what they hold, never by the order of their keys, so a
// rule kept in a store that reorders keys (Postgres jsonb) still matches the record it was written from (Dec 17 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeJudge } from '../do-work/judge-words.mjs';

const written = { rows: 1, row: { id: 'review:fixture', seconds: 2.5, version: '1f:fixture' }, kept: true };
const reordered = { kept: true, row: { version: '1f:fixture', id: 'review:fixture', seconds: 2.5 }, rows: 1 };

test('equals holds for the same object with its keys in another order, at every depth', () => {
  const judgeItems = makeJudge([{ id: 'outcome', path: 'observations', equals: [reordered] }]);
  assert.deepEqual(judgeItems([{ value: { observations: written } }]), []);
});

test('equals still fails on a changed value, a missing key, an extra key, or a list in another order', () => {
  const judgeItems = makeJudge([{ id: 'outcome', path: 'observations', equals: [written] }]);
  assert.equal(judgeItems([{ value: { observations: { ...written, rows: 2 } } }]).length, 1);
  const { kept, ...missing } = written;
  assert.equal(judgeItems([{ value: { observations: missing } }]).length, 1);
  assert.equal(judgeItems([{ value: { observations: { ...written, extra: 0 } } }]).length, 1);
  const listJudge = makeJudge([{ id: 'outcome', path: 'list', equals: [[1, 2]] }]);
  assert.deepEqual(listJudge([{ value: { list: [1, 2] } }]), []);
  assert.equal(listJudge([{ value: { list: [2, 1] } }]).length, 1);
});

test('includes_all finds a listed object whose keys are in another order', () => {
  const judgeItems = makeJudge([{ id: 'outcome', path: 'observations.row', includes_all: [{ seconds: 2.5, version: '1f:fixture', id: 'review:fixture' }] }]);
  assert.deepEqual(judgeItems([{ value: { observations: written } }]), []);
});
