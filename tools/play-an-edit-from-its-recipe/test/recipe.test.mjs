import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sendFile } from '../do-work/play-an-edit.mjs';
import { previewSegments } from '../do-work/preview-segments.mjs';
import { diffEdits, pathResolver, playPlan, previewEdit, segmentKeys } from '../do-work/recipe.mjs';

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
  const again = await previewSegments({ editFile: file, cache, out: null, root: work });
  assert.deepEqual([again.segments_rendered, again.segments_reused, again.flat_reused], [0, 3, true]);
  write(0.5);
  const changed = await previewSegments({ editFile: file, cache, out: null, root: work });
  assert.deepEqual(changed.rendered.map(item => item.id), ['r']);
  assert.equal(changed.segments_reused, 2);
  assert.ok(Math.abs(changed.seconds - 3) < 0.05, `seconds ${changed.seconds}`);
});
