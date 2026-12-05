import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the declared and shipped loudness package contain only its entrypoint, without unrelated libraries', () => {
  const row = JSON.parse(readFileSync(new URL('../records.json', import.meta.url), 'utf8')).things
    .find(item => item.payload?.id === 'tool:measure-loudness').payload;
  const shipped = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url), 'utf8'))[row.id];
  const needed = [{ package: 'media-composition', paths: ['do-work/measure-loudness.mjs'], at: '/opt/media-composition' }];
  assert.deepEqual(row.invoke.files.package_files, needed);
  assert.deepEqual(shipped, needed, 'the generated layout must not reintroduce unrelated React, NumPy or Pillow dependencies');
});
