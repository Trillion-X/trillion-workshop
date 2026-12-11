import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { overlayOfEdit, wordsOfEdit } from '../do-work/version-parts.mjs';

const heard = (folder, name, words) => writeFileSync(join(folder, `heard-${Buffer.from(name).toString('hex').slice(-24)}.words.json`), JSON.stringify({ words }));

test('the cut\'s words are each spoken placement\'s words, cut to its in/out and placed at its start, in the cut\'s seconds', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  heard(folder, 'a.wav', [{ text: 'a', start: 0.1, end: 0.3 }, { text: 'b', start: 1.2, end: 1.6 }, { text: 'c', start: 2.5, end: 2.9 }]);
  const edit = { audio_graph: { narration: [
    { artifact: 'a.wav', name: 'b line', start: 3, in: 1, out: 2 },
    { artifact: 'room.wav', start: 0, in: 0, out: 5 },
  ] } };
  const made = wordsOfEdit(edit, name => name, join(folder, 'cut.words.json'));
  assert.deepEqual(made.words, [{ text: 'b', start: 3.2, end: 3.6 }], 'the word before in and the word after out are not this placement\'s; a placement with no name says nothing');
  assert.equal(made.by, 'the edit');
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'cut.words.json'), 'utf8')).words, made.words);
});

test('a words file made by another rule is made again, never read as this cut\'s', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  heard(folder, 'a.wav', [{ text: 'x', start: 0.5, end: 0.9 }]);
  const out = join(folder, 'cut.words.json');
  writeFileSync(out, JSON.stringify({ words: [{ text: 'old', start: 0, end: 1 }], by: 'the edit', derived_by: 'an older rule' }));
  const made = wordsOfEdit({ audio_graph: { narration: [{ artifact: 'a.wav', name: 'x', start: 2 }] } }, name => name, out);
  assert.deepEqual(made.words.map(word => word.text), ['x']);
});

test('the layer the edit names is handed with the timeline and the spec of the request that drew it, only when that request names its folder', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const drawn = join(folder, 'overlay-0', 'drawn');
  mkdirSync(drawn, { recursive: true });
  writeFileSync(join(drawn, 'overlay.mov'), 'x');
  writeFileSync(join(drawn, 'timeline.json'), '[]');
  const spec = { events: [{ type: 'boxed_words' }] };
  writeFileSync(join(folder, 'overlay-0', 'overlay-request.json'), JSON.stringify({ out: drawn, spec }));
  const edit = { video_overlays: [{ source_path: join(drawn, 'overlay.mov'), start: 0 }] };
  const made = overlayOfEdit(edit, join(folder, 'spec.json'));
  assert.equal(made.overlay, join(drawn, 'overlay.mov'));
  assert.equal(made.overlay_timeline, join(drawn, 'timeline.json'));
  assert.deepEqual(JSON.parse(readFileSync(made.overlay_spec, 'utf8')), spec);
  writeFileSync(join(folder, 'overlay-0', 'overlay-request.json'), JSON.stringify({ out: '/somewhere/else', spec }));
  assert.equal(overlayOfEdit(edit, join(folder, 'spec2.json')).overlay_spec, undefined, 'a request that drew another folder is not this layer\'s');
  assert.deepEqual(overlayOfEdit({ video_overlays: [{ source_path: 'assets/held.mov' }] }, join(folder, 'spec3.json')), {});
});
