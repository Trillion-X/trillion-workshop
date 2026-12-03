// The server gate of a cited recording (read-data/preview-window.mjs, do-work/serve-a-preview-window.mjs): a viewer without
// access is answered the bytes of 15 s from the cited second and refused every byte past them; a viewer with access gets every
// byte. Recordings are made here with ffmpeg (a picture with a key frame every 2 s and a sound track; the index at the end,
// and again at the front), served over HTTP by the gate, and played by ffmpeg through it, as a browser plays the address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { PreviewWindowRefused, compactPreviewOf, previewWindowOf, recordingIndexOf, topBoxesOf, wholeFile, windowedRange } from '../read-data/preview-window.mjs';
import { compactPreviewRangeAnswer, rangeReads, recordingRangeAnswer } from '../do-work/serve-a-preview-window.mjs';

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const skip = !ffmpeg && 'ffmpeg is not here';
const folder = ffmpeg ? tempFolder(join(tmpdir(), 'preview-window-')) : null;
const CITED = 20;
const PREVIEW = 15;

/** 60 s at 25 frames a second, a key frame every 2 s, with sound; `front` puts the index before the media. */
function recording(front) {
  const file = join(folder, front ? 'front.mp4' : 'end.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=60', '-f', 'lavfi', '-i',
    'sine=frequency=330:sample_rate=48000:duration=60', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50',
    '-c:a', 'aac', '-b:a', '64k', ...(front ? ['-movflags', '+faststart'] : []), file]);
  assert.equal(made.status, 0, String(made.stderr));
  return readFileSync(file);
}

const readerOf = source => async (at, length) => Buffer.from(source.subarray(at, at + length));

/** The picture packets ffprobe finds: {time, pos, size}. */
function picturePackets(file) {
  const out = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,pos,size', '-of', 'csv=p=0', file]).stdout.toString();
  return out.trim().split('\n').map(line => line.split(',')).map(([time, size, pos]) => ({ time: Number(time), size: Number(size), pos: Number(pos) }));
}

const inSpans = (spans, from, to) => spans.some(span => span.from <= from && to <= span.to);
const touchesSpans = (spans, from, to) => spans.some(span => span.from < to && from < span.to);

/** Serves `source` through the gate: the window a request gets is `windowFor(index)`. Answers the server's base address. */
async function gateServer(source, windowFor) {
  const reads = { stream: async (from, to) => Readable.toWeb(Readable.from([source.subarray(from, to + 1)])) };
  const index = await recordingIndexOf(readerOf(source), source.length);
  const asked = [];
  const server = createServer(async (req, res) => {
    asked.push(req.headers.range ?? null);
    const answer = await recordingRangeAnswer({ method: req.method, range: req.headers.range ?? null, total: source.length, window: windowFor(index), reads });
    res.writeHead(answer.status, answer.headers);
    if (answer.body) Readable.fromWeb(answer.body).pipe(res);
    else res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { address: `http://127.0.0.1:${server.address().port}/lesson.mp4`, asked, close: () => new Promise(resolve => server.close(resolve)) };
}

/** Plays `seconds` from `at` through the address with ffmpeg: {frames, ok, errors}. */
async function play(address, at, seconds) {
  const run = spawn('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', address, '-t', String(seconds), '-map', '0:v:0', '-f', 'framemd5', '-']);
  let out = '', errors = '';
  run.stdout.on('data', part => { out += part; });
  run.stderr.on('data', part => { errors += part; });
  const [code] = await once(run, 'close');
  return { frames: out.split('\n').filter(line => line && !line.startsWith('#')).length, ok: code === 0, errors };
}

for (const front of [false, true]) {
  const where = front ? 'index at the front' : 'index at the end';

  test(`${where}: the window holds every byte of the picture from the key frame at or before the cited second to its end, and no picture packet after it`, { skip }, async () => {
    const source = recording(front);
    const packets = picturePackets(join(folder, front ? 'front.mp4' : 'end.mp4'));
    const index = await recordingIndexOf(readerOf(source), source.length);
    assert.ok(Math.abs(index.duration - 60) < 0.2, `duration ${index.duration}`);
    const window = previewWindowOf(index, CITED, PREVIEW);
    assert.equal(window.from, CITED, 'a key frame lies on the cited second (every 2 s)');
    const frame = 1 / 25;
    for (const packet of packets) {
      if (packet.time >= window.from - 1e-6 && packet.time < CITED + PREVIEW - 1e-6) {
        assert.ok(inSpans(window.spans, packet.pos, packet.pos + packet.size), `picture at ${packet.time}s is in the window`);
      }
      if (packet.time >= CITED + PREVIEW + frame) {
        assert.ok(!touchesSpans(window.spans, packet.pos, packet.pos + packet.size), `picture at ${packet.time}s is outside the window`);
      }
    }
    const allowed = window.spans.reduce((sum, span) => sum + span.to - span.from, 0);
    assert.ok(allowed < source.length * 0.4, `the window is ${allowed} of ${source.length} bytes`);
  });

  test(`${where}: a viewer without access plays 15 s from the cited second, and is refused every second after it`, { skip }, async () => {
    const source = recording(front);
    const gate = await gateServer(source, index => previewWindowOf(index, CITED, PREVIEW));
    try {
      const watched = await play(gate.address, CITED, PREVIEW - 1);
      assert.ok(watched.ok, watched.errors);
      assert.ok(watched.frames >= (PREVIEW - 1) * 25 - 2, `${watched.frames} frames of the preview`);
      const after = await play(gate.address, CITED + PREVIEW + 3, 5);
      assert.ok(after.frames === 0, `no frame after the window plays (${after.frames} did)`);
      assert.ok(gate.asked.length > 0);
    } finally {
      await gate.close();
    }
  });

  test(`${where}: a viewer whose access opens the recording plays any second of it`, { skip }, async () => {
    const source = recording(front);
    const gate = await gateServer(source, index => wholeFile(index.total));
    try {
      const late = await play(gate.address, 50, 5);
      assert.ok(late.ok, late.errors);
      assert.ok(late.frames >= 5 * 25 - 2, `${late.frames} frames at 50 s`);
    } finally {
      await gate.close();
    }
  });
}

test('the range answer: inside the window it is clamped to the window, its first byte outside is 416, whole access answers every byte', { skip }, async () => {
  const source = recording(false);
  const index = await recordingIndexOf(readerOf(source), source.length);
  const window = previewWindowOf(index, CITED, PREVIEW);
  const total = source.length;
  const media = window.spans.filter(span => span.to - span.from > 1000);
  const last = media.at(-1);
  // A range from inside the window to the end of the file stops at the window's edge.
  const clamped = windowedRange(`bytes=${last.from}-`, total, window.spans);
  assert.equal(clamped.status, 206);
  assert.equal(clamped.to, last.to - 1);
  assert.equal(clamped.content_range, `bytes ${last.from}-${last.to - 1}/${total}`);
  // Bytes past the window are refused, whether asked from their start, by a suffix, or past the end of the file.
  const past = Math.max(...window.spans.filter(span => span.to < total - 1).map(span => span.to));
  assert.equal(windowedRange(`bytes=${past}-${past + 99}`, total, window.spans).status, 416);
  assert.equal(windowedRange(`bytes=${total}-`, total, window.spans).status, 416);
  assert.equal(windowedRange('bytes=0-9,100-199', total, window.spans).status, 416);
  assert.equal(windowedRange('items=0-9', total, window.spans).status, 416);
  // No range asked of a windowed file is the window's first part, never the whole file.
  const unasked = windowedRange(null, total, window.spans);
  assert.equal(unasked.status, 206);
  assert.ok(unasked.to < total - 1);
  // Every byte, for a viewer with access.
  assert.deepEqual(windowedRange(null, total, wholeFile(total).spans), { status: 200, from: 0, to: total - 1 });
  assert.equal(windowedRange(`bytes=${past}-`, total, wholeFile(total).spans).to, total - 1);
  assert.equal(windowedRange('bytes=-100', total, wholeFile(total).spans).from, total - 100);
});

test('the served answer: a refused range reads nothing from the store; HEAD reads nothing; other methods are 405', { skip }, async () => {
  const source = recording(false);
  const index = await recordingIndexOf(readerOf(source), source.length);
  const window = previewWindowOf(index, CITED, PREVIEW);
  let streamed = 0;
  const reads = { stream: async (from, to) => { streamed += to - from + 1; return Readable.toWeb(Readable.from([source.subarray(from, to + 1)])); } };
  const past = Math.max(...window.spans.filter(span => span.to < source.length).map(span => span.to));
  const refused = await recordingRangeAnswer({ range: `bytes=${past}-`, total: source.length, window, reads });
  assert.equal(refused.status, 416);
  assert.equal(refused.body, null);
  assert.equal(refused.headers['content-range'], `bytes */${source.length}`);
  assert.equal(refused.headers['cache-control'], 'private, no-store');
  assert.equal(streamed, 0);
  const head = await recordingRangeAnswer({ method: 'HEAD', range: 'bytes=0-15', total: source.length, window, reads });
  assert.equal(head.status, 206);
  assert.equal(head.body, null);
  assert.equal(streamed, 0);
  assert.equal((await recordingRangeAnswer({ method: 'POST', total: source.length, window, reads })).status, 405);
});

test('range reads from a store that answers HTTP ranges: exact bytes, the length from Content-Range, a store refusal throws', async () => {
  const source = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
  const server = createServer((req, res) => {
    if (req.url === '/gone') { res.writeHead(404); res.end(); return; }
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    res.writeHead(206, { 'content-range': `bytes ${from}-${to}/${source.length}` });
    res.end(source.subarray(Number(from), Number(to) + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const reads = rangeReads({ address: `${base}/file` });
    assert.equal(await reads.total(), 5000);
    assert.deepEqual(await reads.readAt(100, 50), source.subarray(100, 150));
    const body = Buffer.from(await new Response(await reads.stream(4990, 4999)).arrayBuffer());
    assert.deepEqual(body, source.subarray(4990, 5000));
    await assert.rejects(rangeReads({ address: `${base}/gone` }).readAt(0, 10), /answered 404/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('a recording in fragments, or with no index, has no preview window', async () => {
  const box = (type, size) => { const b = Buffer.alloc(size); b.writeUInt32BE(size); b.write(type, 4, 'latin1'); return b; };
  const fragmented = Buffer.concat([box('ftyp', 16), box('moov', 8), box('moof', 16), box('mdat', 32)]);
  await assert.rejects(topBoxesOf(readerOf(fragmented), fragmented.length), PreviewWindowRefused);
  const noIndex = Buffer.concat([box('ftyp', 16), box('mdat', 32)]);
  await assert.rejects(recordingIndexOf(readerOf(noIndex), noIndex.length), /no moov/);
  const broken = Buffer.concat([box('ftyp', 16), (() => { const b = box('mdat', 32); b.writeUInt32BE(9999); return b; })()]);
  await assert.rejects(recordingIndexOf(readerOf(broken), broken.length), /runs past the recording/);
});

test('a browser reads contiguous ranges of a compact preview built only from the vetted packet bytes', { skip }, async () => {
  const source = recording(true);
  const index = await recordingIndexOf(readerOf(source), source.length);
  const from = CITED + 1;
  const preview = compactPreviewOf(index, from, PREVIEW);
  assert.equal(preview.mediaStart_s, 1, 'a non-keyframe citation starts a second inside the compact file');
  const requests = [];
  const reads = {
    stream: async (from, to) => {
      requests.push({ from, to });
      return Readable.toWeb(Readable.from([source.subarray(from, to + 1)]));
    },
  };
  const outside = await compactPreviewRangeAnswer({ range: `bytes=${preview.length}-`, preview, reads });
  assert.equal(outside.status, 416);
  assert.equal(requests.length, 0);
  const head = await compactPreviewRangeAnswer({ method: 'HEAD', preview, reads });
  assert.equal(head.headers['content-length'], String(preview.length));
  assert.equal(requests.length, 0);
  const first = await compactPreviewRangeAnswer({ range: 'bytes=0-', preview, reads });
  assert.equal(first.status, 206);
  assert.equal(first.headers['content-range'], `bytes 0-${preview.length - 1}/${preview.length}`);
  const projected = Buffer.from(await new Response(first.body).arrayBuffer());
  assert.equal(projected.length, preview.length);
  assert.deepEqual(requests, preview.spans.map(({ from, to }) => ({ from, to: to - 1 })));

  const expected = previewWindowOf(index, from, PREVIEW);
  for (const { from, to } of preview.spans) assert.ok(inSpans(expected.spans, from, to));
  const readProjected = (at, length) => Promise.resolve(projected.subarray(at, at + length));
  const compactIndex = await recordingIndexOf(readProjected, projected.length);
  assert.equal(compactIndex.duration, preview.mediaStart_s + PREVIEW);
  assert.deepEqual(compactIndex.tracks.map(track => track.kind), ['vide', 'soun']);
  const gate = await gateServer(projected, compactIndex => wholeFile(compactIndex.total));
  try {
    const watched = await play(gate.address, preview.mediaStart_s, PREVIEW);
    assert.ok(watched.ok, watched.errors);
    assert.equal(watched.frames, PREVIEW * 25);
    assert.equal((await play(gate.address, PREVIEW + preview.mediaStart_s + 0.1, 1)).frames, 0);
  } finally {
    await gate.close();
  }
});
