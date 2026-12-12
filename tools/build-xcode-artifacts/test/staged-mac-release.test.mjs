import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runRow, laidSpecs } from '../../../test-helpers/run-a-row.mjs';

const cards = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const row = cards.records.find(record => record.payload.id === 'tool:release-a-mac-app-from-published-source').payload;
const request = { operation: 'inspect', app_commit: 'a'.repeat(40), engine_commit: 'b'.repeat(40),
  workshop_commit: 'c'.repeat(40), actor: 'ai:test-release',
  computer: { 'use-this-computer-as-you': {}, 'read-processes': {} } };

test('the authoritative package manifest loads the actual staged release entry and relative dependency', async () => {
  const packed = laidSpecs(row);
  assert.ok(packed.some(item => item.package === 'build-xcode-artifacts' && item.paths.includes('build/release-a-mac-app.mjs')));
  assert.ok(packed.some(item => item.package === 'build-a-linux-engine-archive' && item.paths.includes('do-work/build-engine-archive.mjs')));
  const result = await runRow(row, request);
  assert.equal(result.cannot, undefined);
  if (process.platform === 'darwin') {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.last?.result?.operation, 'inspect');
    assert.deepEqual(result.last.result.receipts, {});
  } else {
    assert.equal(result.code, 1);
    assert.match(result.last?.result?.refused?.said ?? '', /macOS/);
  }
  assert.equal(result.calls.length, 0);
  assert.equal(result.unanswered.length, 0);
});

test('a missing package entry fails before the release owner can execute', async () => {
  const missing = structuredClone(row);
  missing.id = 'tool:test-unpublished-mac-release-missing-package';
  missing.invoke.files.package_files = [];
  const result = await runRow(missing, request);
  assert.equal(result.code, 1);
  assert.equal(result.last, undefined);
  assert.match(result.stderr, /MODULE_NOT_FOUND|Cannot find module/);
  assert.equal(result.calls.length, 0);
});
