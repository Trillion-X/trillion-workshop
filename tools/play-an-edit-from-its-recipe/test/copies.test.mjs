// A preview's pictures read the smaller copies the Files stream serves its preview reader (live-namespace proxies.json
// readers.preview): the stream says what it served (x-files-served), the copy is known by its own identity so a segment's key
// follows the bytes it reads, and each crop given in the original's pixels is scaled to the copy on even pixels. The sound and
// every recording the stream serves no copy of keep reading the original. Made-up recordings only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onCopies, pathResolver, segmentKeys } from '../do-work/recipe.mjs';
import { pictureNames, previewCopies } from '../do-work/preview-segments.mjs';

const hex = letter => '1f:' + letter.repeat(64);
const edl = { encode: { width: 304, height: 540, fps: '30/1' }, spine: { segments: [
  { id: 'a', kind: 'clip', source: 'big.mp4', in: 0, out: 1, crop: { w: 882, h: 1568, x: 1603, y: 392 } },
  { id: 'b', kind: 'split', sources: [{ source: 'big.mp4', crop: { w: 1000, h: 1000, x: 11, y: 7 } }, 'small.mp4', { source: 'small.mp4', crop: { w: 10, h: 10, x: 1, y: 1 } }] },
  { id: 'c', kind: 'clip', source: 'small.mp4', in: 0, out: 1, crop: { w: 100, h: 100, x: 3, y: 3 } },
] } };

test('a crop in the original\'s pixels is scaled to the copy on even pixels, in clips and split cells, and nothing else changes', () => {
  const copied = onCopies(edl, new Map([['big.mp4', { scale: 0.5 }]]));
  assert.deepEqual(copied.spine.segments[0].crop, { w: 442, h: 784, x: 802, y: 196 }, '1603 x 0.5 = 801.5, the nearest even pixel 802');
  assert.deepEqual(copied.spine.segments[1].sources[0].crop, { w: 500, h: 500, x: 6, y: 4 });
  assert.equal(copied.spine.segments[1].sources[1], 'small.mp4');
  assert.equal(copied.spine.segments[1].sources[2], edl.spine.segments[1].sources[2], 'a cell of a recording with no copy is the same object');
  assert.equal(copied.spine.segments[2], edl.spine.segments[2], 'a segment that reads no copy is handed back as it is');
  assert.equal(onCopies(edl, new Map()), edl, 'no copies, the same edit');
  assert.deepEqual(pictureNames(edl), ['big.mp4', 'big.mp4', 'small.mp4', 'small.mp4', 'small.mp4']);
});

test('the stream is asked once per recording what it serves the preview; a copy is read at its own address and known by its identity', { timeout: 60000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'preview-copies-'));
  const make = (name, height) => {
    const file = join(folder, name);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${(height * 16) / 9}x${height}:rate=30:duration=0.2`, '-pix_fmt', 'yuv420p', file]);
    return readFileSync(file);
  };
  const original = make('original.mp4', 216), copy = make('copy.mp4', 108);
  const heads = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://x');
    const asked = url.pathname.endsWith(hex('a')) ? 'big' : 'small';
    const served = asked === 'big' && url.searchParams.get('for') === 'preview';
    if (request.method === 'HEAD') heads.push(`${asked}?${url.searchParams}`);
    const bytes = served ? copy : original;
    response.writeHead(200, { 'content-length': bytes.length, 'content-type': 'video/mp4', 'x-files-served': served ? `proxy-1080p-grade ${hex('c')}` : 'original' });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}/stream/`;
  try {
    const remote = new Map([['big.mp4', { identity: hex('a'), url: base + hex('a') }], ['small.mp4', { identity: hex('b'), url: base + hex('b') }]]);
    const copies = await previewCopies(remote, pictureNames(edl));
    assert.deepEqual(heads.sort(), ['big?for=preview', 'small?for=preview'], 'one ask per recording, however many segments read it');
    assert.deepEqual(Object.fromEntries(copies.scales), { 'big.mp4': { scale: 0.5, kind: '1080p-grade', identity: hex('c') } });
    assert.deepEqual(copies.remote.get('big.mp4'), { identity: hex('c'), url: `${base}${hex('a')}?for=preview` });
    assert.equal(copies.remote.get('small.mp4'), remote.get('small.mp4'), 'a recording the stream serves as itself is read as itself');
    // A segment that reads a copy has its own key; one that reads no copy keeps the key it had.
    const editFile = join(folder, 'edit.json');
    const before = segmentKeys(edl, pathResolver(editFile, folder, remote));
    const after = segmentKeys(onCopies(edl, copies.scales), pathResolver(editFile, folder, copies.remote));
    assert.notEqual(after[0].key, before[0].key);
    assert.notEqual(after[1].key, before[1].key);
    assert.equal(after[2].key, before[2].key);
  } finally { server.closeAllConnections(); server.close(); }
});
