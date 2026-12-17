// A checked step takes new required answer fields and their check rules through one reviewed record, and a list grows by one
// value at its end without the record copying the whole list (changeAtPath, corrections/content-steps-answer-the-creator-vocabulary.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';
import { checkSteps } from '../read-data/check-bindings.mjs';

test('a list grows by one value at its end only when the key is its length and nothing was there', () => {
  const step = { config: { value: { held: ['a', 'b'] } } };
  changeAtPath(step, { path: ['config', 'value', 'held', '2'], value_after: 'c' });
  assert.deepEqual(step.config.value.held, ['a', 'b', 'c']);
  assert.throws(() => changeAtPath(step, { path: ['config', 'value', 'held', '5'], value_after: 'x' }), /change_path_missing/);
  assert.throws(() => changeAtPath(step, { path: ['config', 'value', 'held', '3'], value_before: 'z', value_after: 'x' }), /change_path_missing/);
  changeAtPath(step, { path: ['config', 'value', 'held', '0'], value_before: 'a', value_after: 'A' });
  assert.deepEqual(step.config.value.held, ['A', 'b', 'c']);
});

test('the record names every new field, rule and check step of idea, hook and script', () => {
  const record = correction('content-steps-answer-the-creator-vocabulary');
  assert.equal(record.recipe, 'workflow:make-one-piece-of-content-from-audience-to-publish');
  const steps = new Set(record.steps.map(part => part.step));
  for (const subject of ['idea', 'titles-and-hooks', 'script']) {
    for (const id of [subject, `${subject}#again`, `${subject}#checks`, `${subject}#wrong`, `${subject}#again#checks`, `${subject}#again#wrong`]) assert.ok(steps.has(id), id);
  }
  const added = record.steps.flatMap(part => part.changes.map(change => change.path.join('.')));
  for (const field of ['evergreen_or_trending', 'validated_by', 'rides', 'thumbnail_test', 'stakes', 're_hooks', 'opening_kind', 'link_to_next'])
    assert.ok(added.some(path => path.endsWith(`.properties.${field}`)), field);
});

test('the new script rules refuse an answer with no stakes, a re-hook off the script and a beat joined by and then', () => {
  const rules = [
    { kind: 'fields-present', path: ['this', 'stakes'], fields: ['beat', 'loses'], says: 'stakes' },
    { kind: 'subset-of', path: [['this', 'stakes', 'beat'], ['this', 're_hooks', '*', 'beat']], of: ['this', 'beats', '*', 'id'], says: 'on beats' },
    { kind: 'field-in', path: ['this', 'beats', '*'], field: 'link_to_next', values: ['but', 'therefore', 'last'], says: 'links' },
  ];
  const made = checkSteps('script', rules);
  assert.deepEqual(made.steps.map(step => step.id), ['script#checks', 'script#wrong', 'script#refused']);
  assert.equal(made.steps[0].config.value.held.length, 3);
});
