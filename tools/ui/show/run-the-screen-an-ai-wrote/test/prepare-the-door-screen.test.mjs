import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepare } from '../prepare-the-door-screen.mjs';
import { makeScreenDocument } from '../make-screen-document.mjs';

const words = { title: 'Mine', order: ['kept'], kept: { method: 'tools:run', input: { tool: 'tool:read-the-screen-kept-for-an-operation', input: { operation: '{for_operation}' } }, code_at: '/result/rows' }, mine: ['ai:chat'] };

test('the unit gets its page made from the words, beside its other files', async () => {
  const { unit } = await prepare({ unit: 'a.service', files: [{ path: '/x/other', text: 'o' }], screen_files: [{ path: '/x/screen.html', words }] });
  assert.equal(unit.screen_files, undefined);
  assert.deepEqual(unit.files.map(file => file.path), ['/x/other', '/x/screen.html']);
  assert.equal(unit.files[1].text, await makeScreenDocument(words));
  const inside = /<script type="application\/json" id="screen-words">(.*?)<\/script>/s.exec(unit.files[1].text)[1];
  assert.deepEqual(JSON.parse(inside), words);
});

test('no screen files, a relative path, no words or a path written twice is refused', async () => {
  await assert.rejects(prepare({ unit: 'a.service' }), /no screen_files/);
  await assert.rejects(prepare({ unit: 'a.service', screen_files: [{ path: 'screen.html', words }] }), /absolute/);
  await assert.rejects(prepare({ unit: 'a.service', screen_files: [{ path: '/x/s.html' }] }), /an object/);
  await assert.rejects(prepare({ unit: 'a.service', files: [{ path: '/x/s.html', text: '' }], screen_files: [{ path: '/x/s.html', words }] }), /twice/);
});
