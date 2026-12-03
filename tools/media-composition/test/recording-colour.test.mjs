// recording-colour.mjs: a recording's colour fact is read from the camera's own record inside the file first, its stream tags
// second, and says when neither says anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { colourFact, fromCameraWords, fromStreamTags, itemOf, rangeReader, readMany, readRecordingColour } from '../do-work/recording-colour.mjs';

const box = (type, body) => { const b = Buffer.alloc(8); b.writeUInt32BE(8 + body.length, 0); b.write(type, 4, 'latin1'); return Buffer.concat([b, body]); };
const record = (gamma, primaries, coding) => `<?xml version="1.0" encoding="UTF-8"?><NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20"><AcquisitionRecord><Group name="CameraUnitMetadataSet"><Item name="CaptureGammaEquation" value="${gamma}"/><Item name="CaptureColorPrimaries" value="${primaries}"/><Item name="CodingEquations" value="${coding}"/></Group></AcquisitionRecord></NonRealTimeMeta>`;

function clip(folder, name, tags = []) {
  const path = join(folder, name);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:d=0.2', '-pix_fmt', 'yuv420p', ...tags, '-c:v', 'libx264', path]);
  return path;
}

test('the camera words name the transfer, gamut and matrix', () => {
  assert.deepEqual(fromCameraWords('s-log3-cine', 'S-Gamut3Cine-SLog3', 'rec709'), { transfer: 's-log3', gamut: 's-gamut3.cine', matrix: 'bt709' });
  assert.deepEqual(fromCameraWords('s-log3', 'S-Gamut3-SLog3', 'rec2020'), { transfer: 's-log3', gamut: 's-gamut3', matrix: 'bt2020' });
  assert.deepEqual(fromCameraWords('s-log3-cine', null, null), { transfer: 's-log3', gamut: 's-gamut3.cine', matrix: null });
  assert.deepEqual(fromCameraWords('rec2100-hlg', 'rec2020', 'rec2020'), { transfer: 'hlg', gamut: 'bt2020', matrix: 'bt2020' });
  assert.deepEqual(fromCameraWords('rec709', 'rec709', 'rec709'), { transfer: 'display', gamut: 'bt709', matrix: 'bt709' });
  assert.equal(itemOf(record('s-log3', 'x', 'y'), 'CaptureGammaEquation'), 's-log3');
});

test('stream tags name HLG, PQ and Rec.709; nothing named is null', () => {
  assert.deepEqual(fromStreamTags({ color_transfer: 'arib-std-b67', color_primaries: 'bt2020', color_space: 'bt2020nc', color_range: 'tv' }),
    { transfer: 'hlg', gamut: 'bt2020', matrix: 'bt2020', range: 'tv' });
  assert.deepEqual(fromStreamTags({ color_transfer: 'bt709', color_primaries: 'bt709', color_space: 'bt709' }),
    { transfer: 'display', gamut: 'bt709', matrix: 'bt709', range: null });
  assert.deepEqual(fromStreamTags({}), { transfer: null, gamut: null, matrix: null, range: null });
});

test('the camera record wins over the codec tags, which often call a log recording Rec.709', () => {
  const fact = colourFact(record('s-log3-cine', 'S-Gamut3Cine-SLog3', 'rec709'), { color_transfer: 'bt709', color_primaries: 'bt709', color_range: 'tv' });
  assert.equal(fact.transfer, 's-log3');
  assert.equal(fact.gamut, 's-gamut3.cine');
  assert.equal(fact.range, 'tv');
  assert.equal(fact.from, 'camera metadata');
  assert.equal(fact.confidence, 'high');
});

test('a file is read by its boxes: a camera record in a meta box, tags alone, or nothing said', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'recording-colour-'));
  const sony = clip(folder, 'log.mp4');
  appendFileSync(sony, box('meta', Buffer.concat([Buffer.alloc(4), Buffer.from(record('s-log3', 'S-Gamut3-SLog3', 'rec709'))])));
  const a = await readRecordingColour(sony);
  assert.deepEqual([a.colour.transfer, a.colour.gamut, a.colour.matrix, a.colour.from], ['s-log3', 's-gamut3', 'bt709', 'camera metadata']);
  assert.ok(a.bytes_read > 0 && a.bytes_read < 4096, `only box headers and the record are read (${a.bytes_read} bytes)`);

  const hlg = clip(folder, 'hlg.mp4', ['-x264-params', 'transfer=arib-std-b67:colorprim=bt2020:colormatrix=bt2020nc']);
  const b = await readRecordingColour(hlg);
  assert.deepEqual([b.colour.transfer, b.colour.gamut, b.colour.from, b.colour.confidence], ['hlg', 'bt2020', 'stream tags', 'medium']);

  const bare = clip(folder, 'bare.mp4');
  const c = await readRecordingColour(bare);
  assert.deepEqual([c.colour.transfer, c.colour.from, c.colour.confidence], [null, 'none', 'none']);
});

test('the H.264 parameter set inside moov says what ffprobe says: range, matrix, depth and chroma', async () => {
  const { headerOf, rangeReader, streamFromMoov } = await import('../do-work/recording-colour.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'recording-colour-sps-'));
  const cases = [
    ['full422.mp4', ['-pix_fmt', 'yuv422p10le', '-x264-params', 'fullrange=on:colormatrix=bt709'], { color_range: 'pc', color_space: 'bt709', pix_fmt: 'yuv422p10le' }],
    ['full420.mp4', ['-pix_fmt', 'yuvj420p'], { color_range: 'pc', pix_fmt: 'yuv420p' }],
    ['plain.mp4', ['-pix_fmt', 'yuv420p'], { pix_fmt: 'yuv420p' }],
    ['hlg.mp4', ['-pix_fmt', 'yuv420p10le', '-x264-params', 'transfer=arib-std-b67:colorprim=bt2020:colormatrix=bt2020nc'], { color_transfer: 'arib-std-b67', color_primaries: 'bt2020', color_space: 'bt2020nc', color_range: 'tv' }],
  ];
  for (const [name, args, want] of cases) {
    const path = join(folder, name);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:d=0.2', '-c:v', 'libx264', ...args, path]);
    const reader = await rangeReader(path);
    const got = await streamFromMoov(reader, (await headerOf(reader)).moov);
    for (const [k, v] of Object.entries(want)) assert.equal(got[k], v, `${name} ${k}`);
    if (!want.color_range) assert.equal(got.color_range, undefined, `${name}: no range said, none read`);
  }
});

test('a recording with the camera record and an H.264 parameter set is read without ffprobe', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'recording-colour-noprobe-'));
  const path = join(folder, 'log.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:d=0.2', '-c:v', 'libx264', '-pix_fmt', 'yuvj420p', path]);
  appendFileSync(path, box('meta', Buffer.concat([Buffer.alloc(4), Buffer.from(record('s-log3-cine', 's-gamut3-cine', 'rec709'))])));
  const { colour } = await readRecordingColour(path);
  assert.deepEqual([colour.transfer, colour.gamut, colour.matrix, colour.range, colour.raw.stream.read_from],
    ['s-log3', 's-gamut3.cine', 'bt709', 'pc', 'h264 parameter set']);
});

test('a failed colour probe is an error while a readable camera record can still supply the transfer', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'recording-colour-failed-'));
  const broken = join(folder, 'broken.mp4');
  writeFileSync(broken, 'not a video');
  await assert.rejects(readRecordingColour(broken), /colour could not be read/);

  const withRecord = join(folder, 'camera-record-only.mp4');
  writeFileSync(withRecord, box('meta', Buffer.concat([
    Buffer.alloc(4), Buffer.from(record('s-log3', 'S-Gamut3-SLog3', 'rec709')),
  ])));
  const { colour } = await readRecordingColour(withRecord);
  assert.equal(colour.transfer, 's-log3');
  assert.equal(colour.confidence, 'high');
  assert.ok(colour.raw.probe_error);
});

test('a batch reports failed range requests as errors without opening a whole-response fallback', async t => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push([req.url, req.headers.range]);
    // Advertise a large whole object and do not send its body: a recorder must decline it immediately.
    if (req.url === '/whole') res.writeHead(200, { 'Content-Length': 500_000_000 }).flushHeaders();
    else res.writeHead(502).end();
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const out = [];
  const bytes = await readMany(['whole', 'failed'], `http://127.0.0.1:${server.address().port}/`, '', 1, line => out.push(line));
  assert.equal(bytes, 0);
  assert.deepEqual(seen, [['/whole', 'bytes=0-15'], ['/failed', 'bytes=0-15']]);
  assert.deepEqual(out.map(line => Object.keys(line)), [['identity', 'error'], ['identity', 'error']]);
  assert.match(out[0].error, /partial response \(HTTP 200\)/);
  assert.match(out[1].error, /partial response \(HTTP 502\)/);
});

test('a range must begin at the requested byte and stay within its declared length', async t => {
  const server = createServer((req, res) => {
    if (req.url === '/right') res.writeHead(206, { 'Content-Range': 'bytes 2-3/4' }).end('ok');
    if (req.url === '/wrong-start') res.writeHead(206, { 'Content-Range': 'bytes 0-1/4' }).end('no');
    if (req.url === '/too-long') res.writeHead(206, { 'Content-Range': 'bytes 2-3/7' }).end('too long');
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const right = await rangeReader(`${base}right`);
  assert.equal((await right.read(2, 8)).toString(), 'ok');
  assert.equal(right.size(), 4);
  assert.equal(right.counter.bytes, 2);
  const wrong = await rangeReader(`${base}wrong-start`);
  await assert.rejects(wrong.read(2, 2), /did not receive the requested partial response/);
  const long = await rangeReader(`${base}too-long`);
  await assert.rejects(long.read(2, 2), /exceeds the declared range/);
});
