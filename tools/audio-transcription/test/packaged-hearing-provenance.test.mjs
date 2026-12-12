import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runRow } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesAfter } from '../../../test-helpers/write-package-files.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const base = '3743ddb5db6aa349fb4323ce6287e417272bc299';
const ids = ['tool:transcribe-file', 'tool:hear-a-recording'];
const records = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records;
const packing = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url)));
const voicePython = join(userInfo().homedir, '.local/share/tool-environments/audio-transcription/bin/python');
const python = existsSync(voicePython) ? voicePython : 'python3';

test('the published hearing layouts retain the exact existing-owner package delta', { timeout: 240000 }, () => {
  const expected = JSON.parse(packageFilesAfter({ repo, base, ref: 'HEAD' }));
  for (const id of ids) assert.deepEqual(packing[id], expected[id]);
});

function importFixture(id, withoutProvenance = false) {
  const row = structuredClone(records.find(record => record.payload.id === id).payload);
  row.id = 'test:unpublished-hearing-provenance-import';
  row.invoke.files.package_files = structuredClone(packing[id]);
  if (withoutProvenance) {
    row.invoke.files.package_files = row.invoke.files.package_files.map(item => item.package === 'content-identity'
      ? { ...item, paths: item.paths.filter(path => path !== 'read-data/made_from.py') } : item)
      .filter(item => !item.paths || item.paths.length);
  }
  row.invoke.files.package_files.push({ package: 'audio-transcription', paths: ['test/assert-hearing-provenance.py'], at: '/opt/audio-transcription' });
  // Execute the actual Python imports from that staged layout. No recognizer,
  // external model, database, network service or sound conversion is a fixture.
  row.invoke.run = [python, '-I', '/opt/audio-transcription/test/assert-hearing-provenance.py'];
  row.invoke.programs = {};
  row.invoke.capabilities = [];
  delete row.invoke.stdin;
  return row;
}

test('both actual packaged hearing layouts load the existing Python provenance owner', async () => {
  for (const id of ids) {
    const result = await runRow(importFixture(id), {});
    assert.equal(result.cannot, undefined, result.cannot);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.last.python_provenance_imported, true);
    assert.equal(result.last.ffmpeg_provenance_runner_present, true);
    assert.equal(result.calls.length, 0);
  }
});

test('omitting that same Python file reproduces the real native hearing failure', async () => {
  const result = await runRow(importFixture('tool:transcribe-file', true), {});
  assert.equal(result.cannot, undefined, result.cannot);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /ModuleNotFoundError: No module named 'made_from'/);
});
