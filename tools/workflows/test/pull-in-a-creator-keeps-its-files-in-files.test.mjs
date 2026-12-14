// workflow:pull-in-a-creator asked for creator_file (a creator.json under creators/<slug>/ on a computer) and rows_file (the
// pull's output file). Dec 13 2026: the recipe names no work place, the one-place guard refuses a new folder for it, and rule 22
// keeps what an AI makes in Files. The two answers are Files identities (1f: and 64 hex) kept through tool:your-files.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {correctedDefinition, correction} from '../do-work/correct-checks-read-bindings.mjs';

const original = JSON.parse(fs.readFileSync(new URL('./fixtures/pull-in-a-creator-before-files-identities.json', import.meta.url), 'utf8')).definition;
const rule = correction('pull-in-a-creator-keeps-its-files-in-files');
const fixed = correctedDefinition(original, rule).definition;
const step = (definition, id) => definition.steps.find(s => s.id === id);
const FILES = '1f:6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85';

test('the recipe as it was asks for a path on a computer (this fails on the stored recipe before the correction)', () => {
  assert.match(step(original, 'find-the-accounts').config.input.do, /creators\/<slug>\//);
  assert.equal(step(original, 'find-the-accounts').config.input.submit.properties.creator_file.pattern, undefined);
  assert.equal(step(original, 'pull-everything').config.input.submit.properties.rows_file.pattern, undefined);
});

test('after the correction no step names creators/ and both answers must be a Files identity', () => {
  assert.doesNotMatch(JSON.stringify(fixed), /creators\//);
  for (const [id, field] of [['find-the-accounts', 'creator_file'], ['pull-everything', 'rows_file']]) {
    for (const where of ['input', 'context']) {
      const property = step(fixed, id).config[where].submit.properties[field];
      assert.equal(property.type, 'string');
      const identity = new RegExp(property.pattern);
      assert.ok(identity.test(FILES));
      for (const path of ['creators/x/creator.json', '/work/creators/x/creator.json', '1f:abc', ' ' + FILES]) assert.ok(!identity.test(path), path);
      assert.match(step(fixed, id).config[where].do, /tool:your-files/);
    }
  }
});

test('only find-the-accounts and pull-everything change, and applying twice changes nothing', () => {
  assert.deepEqual(fixed.edges, original.edges);
  for (const old of original.steps) if (!['find-the-accounts', 'pull-everything'].includes(old.id)) assert.deepEqual(step(fixed, old.id), old);
  assert.equal(correctedDefinition(fixed, rule).changed, false);
});
