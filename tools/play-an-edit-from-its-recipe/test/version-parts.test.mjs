import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { overlayOfEdit, wordsOfEdit } from '../do-work/version-parts.mjs';

const hearing = words => (source, out) => writeFileSync(out, JSON.stringify({ source, words: words.map(([text, start, end]) => ({ text, start, end, start_heard: start })) }));

test('the cut\'s words are every word heard in the rendered cut, in cut seconds, whoever says them', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const out = join(folder, 'cut.words.json');
  const made = wordsOfEdit('/cut.mp4', out, hearing([['So', 0.2, 0.4], ['then', 0.5, 0.8]]));
  assert.deepEqual(made.words, [{ text: 'So', start: 0.2, end: 0.4 }, { text: 'then', start: 0.5, end: 0.8 }], 'a word of the person\'s own voice is kept as heard');
  assert.equal(made.by, 'the edit');
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')).words, made.words);
  assert.equal(existsSync(`${out}.heard.json`), false, 'the timer\'s own file is not left beside it');
});

test('a words file made by another rule is made again, never read as this cut\'s', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const out = join(folder, 'cut.words.json');
  writeFileSync(out, JSON.stringify({ words: [{ text: 'old', start: 0, end: 1 }], by: 'the edit', derived_by: 'an older rule' }));
  assert.deepEqual(wordsOfEdit('/cut.mp4', out, hearing([['x', 2, 2.3]])).words.map(word => word.text), ['x']);
});

const layerFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const drawn = join(folder, 'overlay-0', 'drawn');
  mkdirSync(drawn, { recursive: true });
  return { folder, drawn, edit: { video_overlays: [{ source_path: join(drawn, 'overlay.mov'), start: 0 }] } };
};

test('the layer the edit names is handed with its timeline and the spec of the request that drew it, only when that request names its folder', () => {
  const { folder, drawn, edit } = layerFolder();
  writeFileSync(join(drawn, 'overlay.mov'), 'x');
  writeFileSync(join(drawn, 'timeline.json'), '[]');
  const spec = { events: [{ type: 'boxed_words' }] };
  writeFileSync(join(folder, 'overlay-0', 'overlay-request.json'), JSON.stringify({ out: drawn, spec }));
  const made = overlayOfEdit(edit, join(folder, 'v.overlay-spec.json'));
  assert.equal(made.overlay, join(drawn, 'overlay.mov'));
  assert.equal(made.overlay_timeline, join(drawn, 'timeline.json'));
  assert.deepEqual(JSON.parse(readFileSync(made.overlay_spec, 'utf8')), spec);
  assert.ok(existsSync(join(folder, 'v.overlay-request.json')), 'the request is kept with the preview, so the layer can be drawn again');
  assert.deepEqual(overlayOfEdit({ video_overlays: [{ source_path: 'assets/held.mov' }] }, join(folder, 'w.overlay-spec.json')), {});
});

test('a layer whose file is gone is drawn again from the request kept with the preview', () => {
  const { folder, drawn, edit } = layerFolder();
  const request = { out: drawn, spec: { events: [{ type: 'boxed_words' }] } };
  writeFileSync(join(folder, 'v.overlay-request.json'), JSON.stringify(request));
  let asked = null;
  const made = overlayOfEdit(edit, join(folder, 'v.overlay-spec.json'), req => { asked = req; writeFileSync(join(drawn, 'overlay.mov'), 'y'); });
  assert.deepEqual(asked, request);
  assert.equal(made.overlay, join(drawn, 'overlay.mov'));
  assert.equal(made.overlay_drawn_again, true);
});

test('the version\'s own saved request is read before any path on disk, and draws the layer into the folder the edit names', () => {
  const { folder, drawn, edit } = layerFolder();
  const saved = { settings: { look: 'x' }, spec: { events: [{ type: 'boxed_words' }] } };
  writeFileSync(join(folder, 'overlay-0', 'overlay-request.json'), JSON.stringify({ out: drawn, spec: { events: [{ type: 'other' }] } }));
  let asked = null;
  const made = overlayOfEdit(edit, join(folder, 'v.overlay-spec.json'), req => { asked = req; writeFileSync(join(drawn, 'overlay.mov'), 'z'); }, saved);
  assert.deepEqual(asked, { assets: drawn, settings: saved.settings, spec: saved.spec, out: drawn }, 'the request on disk beside the layer is not used when the version holds one');
  assert.deepEqual(JSON.parse(readFileSync(made.overlay_spec, 'utf8')), saved.spec);
});

test('a layer with no file and no kept request is named not made, with the reason, never skipped silently', () => {
  const { folder, edit } = layerFolder();
  const made = overlayOfEdit(edit, join(folder, 'v.overlay-spec.json'));
  assert.match(made.overlay_not_made, /no request that drew it is kept/);
  assert.equal(made.overlay, undefined);
});
