// A clip whose recording has a copy with the clip's own grade on it (live-namespace graded copies) reads that copy and renders no grade;
// any other clip renders its grade from the plain copy. A clip can be shown from a frame first (a slice of it), when nothing in it depends
// on where in the clip a frame is. Made-up recordings and tables only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clipGradeOf, onGraded, pathResolver, segmentKeys, sliceOf } from '../do-work/recipe.mjs';
import { previewCopies } from '../do-work/preview-segments.mjs';
import { gradeIdentity, gradeOf } from '../../live-namespace/do-work/make-proxies.mjs';

const hex = letter => '1f:' + letter.repeat(64);
const grade = 'format=gbrp16le,lut3d=file=log.cube,lut3d=file=grade/look.cube,hue=s=1.1';
const files = new Map([['log.cube', { identity: hex('1') }], ['grade/look.cube', { identity: hex('2') }], ['big.mp4', { identity: hex('a') }]]);
const resolve = Object.assign(name => (files.has(name) ? `/files/${name}` : null), { identityOf: name => files.get(name)?.identity ?? null });

test('a clip\'s grade is its filter and the identity of each table it reads; a grade that can not go on a copy is none', () => {
  const clip = { kind: 'clip', id: 'a', source: 'big.mp4', in: 0, out: 2, grade };
  assert.deepEqual(clipGradeOf(clip, resolve), { filter: grade, tables: { 'log.cube': hex('1'), 'grade/look.cube': hex('2') } });
  assert.equal(clipGradeOf({ ...clip, grade: 'lut3d=file=missing.cube' }, resolve), null, 'a table with no identity');
  assert.equal(clipGradeOf({ ...clip, grade: 'lut3d=file=${LUT}', grade_lut_ref: 'x' }, resolve), null, 'filled in at render time');
  assert.equal(clipGradeOf({ ...clip, grade: undefined }, resolve), null);
  assert.equal(clipGradeOf({ kind: 'split', sources: ['big.mp4'], grade }, resolve), null, 'split cells keep rendering their grade');
});

test('a clip with a graded copy of its own grade reads it and renders no grade; another grade, or no copy, is left as it is', () => {
  const gradeId = gradeIdentity(gradeOf(grade, clipGradeOf({ source: 'big.mp4', grade }, resolve).tables));
  const edl = { spine: { segments: [
    { kind: 'clip', id: 'a', source: 'big.mp4', in: 0, out: 2, grade, crop: { w: 10, h: 10, x: 0, y: 0 } },
    { kind: 'clip', id: 'b', source: 'big.mp4', in: 2, out: 4, grade: `${grade},curves=all='0/0 1/0.9'` },
    { kind: 'clip', id: 'c', source: 'other.mp4', in: 0, out: 1, grade },
  ] } };
  const idOf = segment => { const found = clipGradeOf(segment, resolve); return found ? gradeIdentity(gradeOf(found.filter, found.tables)) : null; };
  const graded = new Map([[`big.mp4\n${gradeId}`, `big.mp4@${gradeId}`]]);
  const after = onGraded(edl, graded, idOf);
  assert.deepEqual(after.spine.segments[0], { kind: 'clip', id: 'a', source: `big.mp4@${gradeId}`, in: 0, out: 2, crop: { w: 10, h: 10, x: 0, y: 0 } });
  assert.equal(after.spine.segments[1], edl.spine.segments[1], 'another grade renders its own');
  assert.equal(after.spine.segments[2], edl.spine.segments[2], 'a recording with no graded copy renders its grade');
  assert.equal(onGraded(edl, new Map(), idOf), edl);
});

test('a slice is the clip from a frame for a few frames, ends with the clip, and only a clip with nothing that moves along it slices', () => {
  const clip = { kind: 'clip', id: 'a', source: 'big.mp4', identity: hex('a'), muted: true, in: 98.9, out: 123.3, frames: 732, crop: { w: 1, h: 1, x: 0, y: 0 }, grade };
  assert.deepEqual(sliceOf(clip, 300, 90, 30), { ...clip, id: 'a@300', in: 108.9, out: 111.9, frames: 90 });
  assert.deepEqual(sliceOf(clip, 700, 90, 30), { ...clip, id: 'a@700', in: 122.233333, out: 123.3, frames: 32 }, 'the last slice ends with the clip');
  assert.equal(sliceOf(clip, 900, 90, 30).id, 'a@731', 'a frame past the end shows the last frame');
  assert.equal(sliceOf({ ...clip, reframe: { aspect_w: 9, aspect_h: 16, fill_mode: 'blur' } }, 0, 90, 30).frames, 90, 'a still reframe slices');
  assert.equal(sliceOf({ ...clip, reframe: { track: [{ t: 0, cx: 0.5 }] } }, 0, 90, 30), null, 'a moving reframe does not');
  assert.equal(sliceOf({ ...clip, speed: 2 }, 0, 90, 30), null);
  assert.equal(sliceOf({ ...clip, colour_match: { reference: 'x.mp4' } }, 0, 90, 30), null, 'measured at its in-point');
  assert.equal(sliceOf({ kind: 'split', sources: [] }, 0, 90, 30), null);
  // A slice has its own key, so it never stands in for the whole clip in the cache.
  const edl = { encode: { width: 304, height: 540, fps: '30/1' }, spine: { segments: [clip, sliceOf(clip, 300, 90, 30)] } };
  const [whole, part] = segmentKeys(edl, pathResolver('/x/edit.json', '/x', files));
  assert.notEqual(whole.key, part.key);
});

test('the stream is asked once per recording and grade for its graded copy; one it does not keep is named to be made', { timeout: 60000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'graded-copies-'));
  const make = name => {
    const file = join(folder, name);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=384x216:rate=30:duration=0.2', '-pix_fmt', 'yuv420p', file]);
    return readFileSync(file);
  };
  const original = make('original.mp4');
  const [kept, missing] = [hex('c'), hex('d')];
  const heads = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://x');
    const graded = url.searchParams.get('grade') === kept;
    if (request.method === 'HEAD') heads.push(url.searchParams.get('grade') ?? 'none');
    response.writeHead(200, { 'content-length': original.length, 'content-type': 'video/mp4',
      'x-files-served': graded ? `proxy-graded-${kept.slice(3)} ${hex('e')}` : `proxy-1080p-grade ${hex('f')}` });
    response.end(request.method === 'HEAD' ? undefined : original);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}/stream/`;
  try {
    const remote = new Map([['big.mp4', { identity: hex('a'), url: base + hex('a') }]]);
    const copies = await previewCopies(remote, ['big.mp4', 'big.mp4'], fetch, [{ name: 'big.mp4', grade: kept }, { name: 'big.mp4', grade: kept }, { name: 'big.mp4', grade: missing }]);
    assert.deepEqual(heads.sort(), [kept, missing, 'none'].sort(), 'one ask per recording and one per recording and grade');
    assert.equal(copies.graded.get(`big.mp4\n${kept}`), `big.mp4@${kept}`);
    assert.deepEqual(copies.remote.get(`big.mp4@${kept}`), { identity: hex('e'), url: `${base}${hex('a')}?for=preview&grade=${kept}` });
    assert.equal(copies.scales.get(`big.mp4@${kept}`).kind, `graded-${kept.slice(3)}`);
    assert.deepEqual(copies.ungraded, [{ name: 'big.mp4', grade: missing }]);
  } finally { server.closeAllConnections(); server.close(); }
});
