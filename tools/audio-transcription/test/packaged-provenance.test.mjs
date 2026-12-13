import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = file => JSON.parse(readFileSync(join(root, file), 'utf8'));
const descriptors = read('tools/audio-transcription/what-this-tool-does-and-how-to-run-it.json').records;
const packages = read('package-files.json');
const ids = ['tool:hear-a-recording', 'tool:hear-a-link', 'tool:transcribe-file'];
const required = ['blake3.mjs', 'ffmpeg', 'ffmpeg.mjs', 'identity.mjs', 'made-from.mjs', 'made_from.py'];

for (const id of ids) {
  test(id + ' packages the existing Python and JS provenance runner', () => {
    const parts = descriptors.find(row => row.payload.id === id).payload.invoke.files.package_files;
    const pathsFor = entries => entries.filter(part => part.package === 'content-identity' && part.at === '/opt/content-identity').flatMap(part => part.paths);
    assert.ok(pathsFor(parts).includes('read-data/made_from.py'), id + ': missing explicit Python runner');
    for (const file of required) {
      assert.ok(pathsFor(packages[id]).includes('read-data/' + file), id + ': missing packaged ' + file);
      assert.ok(existsSync(join(root, 'tools/content-identity/read-data', file)), file);
    }
    const tmp = mkdtempSync(join(tmpdir(), 'audio-package-'));
    try {
      for (const name of ['audio-transcription', 'content-identity']) {
        for (const part of packages[id].filter(p => p.package === name)) {
          for (const path of part.paths) {
            if (name === 'audio-transcription' && !['do-work','read-data'].includes(path)) continue;
            const dest = join(tmp, name, path);
            mkdirSync(dirname(dest), { recursive: true });
            cpSync(join(root, 'tools', name, path), dest, { recursive: true });
          }
        }
      }
      const result = spawnSync('python3', [join(tmp, 'audio-transcription/do-work/audio_transcription.py'), '--help'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      assert.match(result.stdout, /transcribe/);
      rmSync(join(tmp, 'content-identity/read-data/made_from.py'));
      const missing = spawnSync('python3', ['-I', join(tmp, 'audio-transcription/do-work/audio_transcription.py'), '--help'], { encoding: 'utf8' });
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr, /ModuleNotFoundError: No module named ['"]made_from['"]/);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
}
