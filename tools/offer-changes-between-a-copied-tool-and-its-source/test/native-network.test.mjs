import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const invocation = id => card.records.find(row => row.payload?.id === id).payload.invoke;

test('the native copy follower receives the network supplied by its existing native grant', () => {
  const invoke = invocation('tool:keep-tool-copies-in-step');
  assert.equal(invoke.kind, 'computer');
  assert.deepEqual(invoke.capabilities, ['use-this-computer-as-you']);
  assert.equal(Object.hasOwn(invoke, 'may_reach'), false, 'an empty list overrides the native grant with a deny-all proxy');
});

test('the separate offer tool keeps its selected vault credential and host fence', () => {
  const invoke = invocation('tool:offer-changes-between-a-copied-tool-and-its-source');
  assert.deepEqual(invoke.may_reach, []);
  assert.match(JSON.stringify(invoke), /git_credential_name/);
  assert.deepEqual(invoke.capabilities, ['use-git-in-a-folder']);
});
