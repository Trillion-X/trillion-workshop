import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { previewEncode as finalPreviewEncode } from '../../media-composition/do-work/render-an-edit.mjs';
import { sendFile } from '../do-work/play-an-edit.mjs';
import { dryRunOfFiles, previewSegments } from '../do-work/preview-segments.mjs';
import { cacheFileOf, diffEdits, dryRunDiff, localDigestsFileOf, pathResolver, playPlan, previewEdit, segmentKeys } from '../do-work/recipe.mjs';

const previewEncode = (width, height) => ({ width: width / 2, height: height / 2, crf: 28 });
const folder = mkdtempSync(join(tmpdir(), 'recipe-'));
for (const name of ['a.mp4', 'b.mp4', 'c.mp4']) writeFileSync(join(folder, name), `bytes of ${name}`);
const editFile = join(folder, 'edit.json');
const clip = (id, source, extra = {}) => ({ id, kind: 'clip', source, in: 0, out: 1, frames: 30, ...extra });
const edit = (segments, extra = {}) => ({ encode: { width: 1080, height: 1920, fps: '30/1', target_bitrate: '40M', video_encoder: 'h264_videotoolbox' }, spine: { segments }, ...extra });
const resolve = pathResolver(editFile, folder);
const keysOf = value => Object.fromEntries(segmentKeys(previewEdit(value, previewEncode), resolve).map(item => [item.id, item.key]));

test('a segment keeps its key when only other segments change, and loses it when its own recipe or a file it names changes', () => {
  const parent = edit([clip('one', 'a.mp4'), clip('two', 'b.mp4'), clip('three', 'c.mp4')]);
  const child = edit([clip('one', 'a.mp4'), clip('two', 'b.mp4', { in: 0.5 }), clip('three', 'c.mp4')]);
  const before = keysOf(parent);
  const after = keysOf(child);
  assert.equal(before.one, after.one);
  assert.equal(before.three, after.three);
  assert.notEqual(before.two, after.two);
  writeFileSync(join(folder, 'a.mp4'), 'different bytes of a, longer');
  utimesSync(join(folder, 'a.mp4'), new Date(), new Date(Date.now() + 5000));
  assert.notEqual(keysOf(parent).one, before.one);
});

test('the preview encode drops the final encoder and bitrate and sets the preview size', () => {
  const preview = previewEdit(edit([clip('one', 'a.mp4')]), previewEncode);
  assert.equal(preview.encode.target_bitrate, undefined);
  assert.equal(preview.encode.video_encoder, 'libx264');
  assert.equal(preview.encode.width, 540);
});

test('a caption-only revision of a fitted comparison reuses its preview picture', () => {
  const crop = { x: 0, y: 0, w: 1920, h: 1080 };
  const sources = [
    { source: 'a.mp4', crop, fit: { fill: 'blur', cell: [1080, 896], inner: { x: 0, y: 288, w: 1080, h: 608 } } },
    { source: 'b.mp4' },
  ];
  const segment = { id: 'comparison', kind: 'split', layout: 'v', weights: [896, 1024], sources, in: 0, out: 1, frames: 30 };
  const parent = edit([segment]);
  const child = { ...parent, video_overlays: [{ source_path: 'c.mp4', start: 0, end: 1 }] };
  const projected = previewEdit(child, finalPreviewEncode);
  assert.deepEqual(projected.spine.segments[0].sources[0].fit.cell, [304, 252]);
  assert.equal(projected.spine.segments[0].sources[0].crop, crop);
  const diff = dryRunDiff(parent, child, resolve, finalPreviewEncode);
  assert.equal(diff.preview.reused, 1);
  assert.deepEqual(diff.preview.rerender, []);
  assert.deepEqual(diff.operations.map(item => item.layer), ['video_overlays']);
});

test('diffEdits names removed, moved, changed and added segments and changed layers', () => {
  const parent = edit([clip('one', 'a.mp4'), clip('two', 'b.mp4'), clip('three', 'c.mp4')], { image_overlays: [] });
  const child = edit([clip('three', 'c.mp4'), clip('one', 'a.mp4', { frames: 44 }), clip('four', 'a.mp4')], { image_overlays: [{ image_path: 'a.mp4', x: 0, y: 0, start: 0, end: 1 }] });
  const operations = diffEdits(previewEdit(parent, previewEncode), previewEdit(child, previewEncode), resolve);
  const by = op => operations.filter(item => item.op === op).map(item => item.segment ?? item.layer);
  assert.deepEqual(by('remove-segment'), ['two']);
  assert.deepEqual(by('move-segment'), ['three']);
  assert.deepEqual(by('change-segment'), ['one']);
  assert.deepEqual(by('add-segment'), ['four']);
  assert.deepEqual(by('change-layer'), ['image_overlays']);
  assert.deepEqual(diffEdits(previewEdit(parent, previewEncode), previewEdit(parent, previewEncode), resolve), []);
});

test('playPlan puts segments on one timeline and marks what changed and what was removed', () => {
  const plan = playPlan(edit([clip('a', 'a.mp4', { frames: 30 }), clip('b', 'b.mp4', { frames: 60 })], { image_overlays: [{ image_path: 'a.mp4', x: 4, y: 5, width: 130, start: 0, end: 3 }] }),
    name => `id-${name}`, [{ op: 'change-segment', segment: 'b' }, { op: 'remove-segment', segment: 'z' }]);
  assert.equal(plan.seconds, 3);
  assert.deepEqual(plan.segments.map(item => [item.id, item.start, item.change]), [['a', 0, null], ['b', 1, 'change-segment']]);
  assert.deepEqual(plan.removed, ['z']);
  assert.deepEqual(plan.images, [{ media: 'id-a.mp4', x: 4, y: 5, w: 130, start: 0, end: 3 }]);
});

test('playPlan gives the player the edit\'s safe_zone in its pixels, the zone the render holds images in, and null without one', () => {
  const zone = { x0: 120, x1: 780, y0: 288, y1: 1130, frame: { width: 1080, height: 1920 } };
  const marks = { image_overlays: [{ image_path: 'a.mp4', x: 60, y: 300, width: 130, start: 0, end: 3 }] };
  const held = playPlan(edit([clip('a', 'a.mp4', { frames: 30 })], { ...marks, safe_zone: zone }), name => `id-${name}`);
  assert.deepEqual(held.zone, { x0: 120, x1: 780, y0: 288, y1: 1130 });
  assert.equal(playPlan(edit([clip('a', 'a.mp4', { frames: 30 })], marks), name => `id-${name}`).zone, null);
});

test('sendFile answers byte ranges and the whole file', async () => {
  const file = join(folder, 'range.bin');
  writeFileSync(file, '0123456789');
  const server = createServer((request, response) => sendFile(request, response, file)).listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const part = await fetch(url, { headers: { range: 'bytes=3-6' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 3-6/10');
    assert.equal(await part.text(), '3456');
    assert.equal(await (await fetch(url, { headers: { range: 'bytes=-2' } })).text(), '89');
    assert.equal((await fetch(url, { headers: { range: 'bytes=40-50' } })).status, 416);
    assert.equal(await (await fetch(url)).text(), '0123456789');
  } finally { server.close(); }
});

test('a second preview reuses every segment, and a changed segment renders alone', { timeout: 180000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'segments-'));
  for (const name of ['p.mp4', 'q.mp4', 'r.mp4']) {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=270x480:rate=30:duration=2', '-pix_fmt', 'yuv420p', join(work, name)]);
  }
  const file = join(work, 'edit.json');
  const write = start => writeFileSync(file, JSON.stringify({
    encode: { width: 270, height: 480, fps: '30/1' },
    spine: { segments: [clip('p', 'p.mp4', { muted: true }), clip('q', 'q.mp4', { muted: true }), clip('r', 'r.mp4', { in: start, out: start + 1, muted: true })] },
  }));
  write(0);
  const cache = join(work, 'cache');
  const first = await previewSegments({ editFile: file, cache, out: null, root: work });
  assert.deepEqual([first.segments_rendered, first.segments_reused], [3, 0]);
  const kept = statSync(first.out);
  const again = await previewSegments({ editFile: file, cache, out: null, root: work });
  assert.deepEqual([again.segments_rendered, again.segments_reused, again.flat_reused], [0, 3, true]);
  const later = statSync(again.out);
  assert.deepEqual([later.ino, later.mtimeMs, later.size], [kept.ino, kept.mtimeMs, kept.size], 'a kept flat preview is never written over');
  assert.equal(existsSync(`${again.out}.part.mp4`), false, 'the flat\'s part file is moved into place, never left behind');
  write(0.5);
  const changed = await previewSegments({ editFile: file, cache, out: null, root: work });
  assert.deepEqual(changed.rendered.map(item => item.id), ['r']);
  assert.equal(changed.segments_reused, 2);
  assert.ok(Math.abs(changed.seconds - 3) < 0.05, `seconds ${changed.seconds}`);
  // a kept flat preview that does not read as a video is refused by name, never made again over itself
  writeFileSync(changed.out, 'not a video');
  await assert.rejects(previewSegments({ editFile: file, cache, out: null, root: work }), /does not read as a video; it is not written over/);
  assert.equal(readFileSync(changed.out, 'utf8'), 'not a video');
});

test('diffEdits does not call a segment moved when it only shifted because segments before it were added or removed', () => {
  const parent = edit([clip('one', 'a.mp4'), clip('two', 'b.mp4'), clip('three', 'c.mp4'), clip('four', 'a.mp4')]);
  const child = edit([clip('three', 'c.mp4'), clip('four', 'a.mp4'), clip('one', 'a.mp4')]);
  const moved = diffEdits(previewEdit(parent, previewEncode), previewEdit(child, previewEncode), resolve).filter(item => item.op === 'move-segment').map(item => item.segment);
  assert.deepEqual(moved.sort(), ['four', 'one', 'three']);
  const shifted = edit([clip('x', 'a.mp4'), clip('one', 'a.mp4'), clip('three', 'c.mp4'), clip('four', 'a.mp4')]);
  const ops = diffEdits(previewEdit(parent, previewEncode), previewEdit(shifted, previewEncode), resolve).map(item => [item.op, item.segment]);
  assert.deepEqual(ops, [['add-segment', 'x'], ['remove-segment', 'two']]);
});

test('dryRunDiff names the cuts that change with their time ranges and says which preview segments render again', () => {
  const parent = edit([clip('one', 'a.mp4'), clip('two', 'b.mp4', { in: 0, out: 1, frames: 30 }), clip('three', 'c.mp4')]);
  const child = edit([clip('one', 'a.mp4'), clip('two', 'b.mp4', { in: 0.5, out: 1.5, frames: 45 }), clip('three', 'c.mp4'), clip('four', 'a.mp4', { frames: 15 })]);
  const diff = dryRunDiff(parent, child, resolve, previewEncode);
  assert.equal(diff.empty, false);
  assert.deepEqual(diff.seconds, { parent: 3, child: 4 });
  const [changed, added] = diff.operations;
  assert.deepEqual([changed.op, changed.segment, changed.in_parent, changed.in_child], ['change-segment', 'two', { start: 1, end: 2 }, { start: 1, end: 2.5 }]);
  assert.deepEqual(changed.fields, [{ field: 'in', from: 0, to: 0.5 }, { field: 'out', from: 1, to: 1.5 }, { field: 'frames', from: 30, to: 45 }]);
  assert.deepEqual([added.op, added.segment, added.in_child], ['add-segment', 'four', { start: 3.5, end: 4 }]);
  assert.deepEqual(diff.preview.rerender.map(item => item.id), ['two', 'four']);
  assert.equal(diff.preview.reused, 2);
  assert.equal(diff.preview.cache, 'assumed to hold the parent edit');
  const everything = new Set(segmentKeys(previewEdit(child, previewEncode), resolve).map(item => item.key));
  assert.deepEqual(dryRunDiff(parent, child, resolve, previewEncode, everything).preview.rerender, []);
  assert.equal(cacheFileOf('1f:ab'), '1f-ab.mp4');
});

test('dryRunDiff of an edit against itself is empty, and a layer change names the item that changed', () => {
  const parent = edit([clip('one', 'a.mp4')], { image_overlays: [{ image_path: 'a.mp4', x: 1, y: 2, start: 0, end: 1 }], audio_graph: { narration: [{ artifact: 'a.mp4', start: 0 }] } });
  const same = dryRunDiff(parent, parent, resolve, previewEncode);
  assert.deepEqual([same.empty, same.operations, same.preview.rerender], [true, [], []]);
  const child = edit([clip('one', 'a.mp4')], { image_overlays: [{ image_path: 'a.mp4', x: 9, y: 2, start: 0, end: 1 }], audio_graph: { narration: [{ artifact: 'a.mp4', start: 0 }, { artifact: 'b.mp4', start: 1 }] } });
  const layers = Object.fromEntries(dryRunDiff(parent, child, resolve, previewEncode).operations.map(item => [item.layer, item.items]));
  assert.deepEqual(layers.image_overlays, [{ item: 'items:a.mp4', change: 'changed', fields: [{ field: 'x', from: 1, to: 9 }] }]);
  assert.deepEqual(layers.audio_graph, [{ item: 'narration:b.mp4', change: 'added' }]);
});

test('a dry run reads the preview cache: a segment with a file there is reused, the others render again', () => {
  const parentFile = join(folder, 'head.json');
  const childFile = join(folder, 'next.json');
  const head = edit([clip('one', 'a.mp4'), clip('two', 'b.mp4')]);
  const next = edit([clip('one', 'a.mp4'), clip('two', 'b.mp4', { out: 2, frames: 60 })]);
  writeFileSync(parentFile, JSON.stringify(head));
  writeFileSync(childFile, JSON.stringify(next));
  const cache = mkdtempSync(join(tmpdir(), 'recipe-cache-'));
  const encoded = value => segmentKeys(previewEdit(value, finalPreviewEncode), resolve);
  assert.equal(dryRunOfFiles({ editFile: childFile, parentFile, cache, root: folder }).preview.rerender.length, 2, 'an empty cache renders everything');
  writeFileSync(join(cache, cacheFileOf(encoded(head)[0].key)), 'segment one');
  const answer = dryRunOfFiles({ editFile: childFile, parentFile, cache, root: folder });
  assert.deepEqual(answer.preview.rerender.map(item => item.id), ['two']);
  assert.equal(answer.preview.cache, 'read');
  assert.equal(dryRunOfFiles({ editFile: parentFile, parentFile, cache, root: folder }).empty, true);
});

test('the digests of local inputs are kept in the cache folder, so a later pass does not read their bytes again', () => {
  const parentFile = join(folder, 'kept-head.json'), childFile = join(folder, 'kept-next.json');
  writeFileSync(parentFile, JSON.stringify(edit([clip('one', 'a.mp4'), clip('two', 'b.mp4')])));
  writeFileSync(childFile, JSON.stringify(edit([clip('one', 'a.mp4'), clip('two', 'c.mp4')])));
  const cache = mkdtempSync(join(tmpdir(), 'recipe-digests-'));
  dryRunOfFiles({ editFile: childFile, parentFile, cache, root: folder });
  assert.equal(existsSync(join(cache, 'local-input-digests.json')), false, 'the cache folder holds only what the recipe makes');
  const kept = JSON.parse(readFileSync(localDigestsFileOf(cache), 'utf8'));
  assert.deepEqual(kept.map(([path]) => path).sort(), ['a.mp4', 'b.mp4', 'c.mp4'].map(name => join(folder, name)).sort());
});
