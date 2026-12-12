// The preview's sound reads a recording's sound and none of its picture, and never keeps a sound made from a read that was
// refused or never arrived (Dec 11 2026, Ethos Part 3: a 61.3 s voice stem read 1.5 GB of 4K picture through the recording's
// own address, the label's budget ran out part way, and the stem was kept as 19,686 bytes of digital silence).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { soundAddress, streamState } from '../do-work/files-road.mjs';
import { peakDbOf, previewSegments, refusedWhileMade, stemIsHeard, withSoundAddresses } from '../do-work/preview-segments.mjs';
import { namedFileFingerprints, pathResolver } from '../do-work/recipe.mjs';

const id = digit => `1f:${digit.repeat(64)}`;

/** A stand-in for live-namespace's files-stream: `answers` says how each identity's sound-only file is answered. */
async function fakeStream(answers, status = { failed: 0, callers: {} }) {
  const server = createServer((request, response) => {
    if (request.url === '/files/status') return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(status));
    const asked = /^\/files\/(1f:[0-9a-f]{64})\/audio$/.exec(request.url ?? '');
    const answer = asked && answers[asked[1]];
    if (answer === 'sound') return response.writeHead(206, { 'content-type': 'audio/mp4', 'content-range': 'bytes 0-0/100' }).end('x');
    if (answer === 'no-index') return response.writeHead(422, { 'content-type': 'text/plain' }).end('No sound-only file: no moov');
    if (answer === 'spent') return response.writeHead(403, { 'x-files-refusal': 'read_cap_reached' }).end();
    return response.writeHead(404).end();
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}/files/`;
  return { base, close: () => server.close() };
}

test('a recording the stream holds a sound-only file of is read at <address>/audio; an mp3 at its own address; a spent budget is refused', async () => {
  const stream = await fakeStream({ [id('a')]: 'sound', [id('b')]: 'no-index', [id('c')]: 'spent' });
  try {
    assert.equal(await soundAddress(`${stream.base}${id('a')}`), `${stream.base}${id('a')}/audio`);
    assert.equal(await soundAddress(`${stream.base}${id('b')}`), `${stream.base}${id('b')}`);
    await assert.rejects(soundAddress(`${stream.base}${id('c')}`), /read_cap_reached/);
    assert.equal(await soundAddress('/a/local/file.wav'), '/a/local/file.wav');
  } finally { stream.close(); }
});

test('the audio graph names each streamed file by its sound address and leaves local files as they are', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'sound-graph-'));
  writeFileSync(join(folder, 'local.wav'), 'bytes');
  const remote = new Map([['sources/C0221.MP4', { identity: id('a'), url: `http://127.0.0.1:1/files/${id('a')}` }]]);
  const resolveFile = pathResolver(join(folder, 'edit.json'), folder, remote);
  const graph = { narration: [{ artifact: 'sources/C0221.MP4', in: 98.9, out: 160.2 }, { artifact: 'local.wav', start: 3 }] };
  const addressed = await withSoundAddresses(graph, resolveFile, async address => `${address}/audio`);
  assert.equal(addressed.narration[0].artifact, `http://127.0.0.1:1/files/${id('a')}/audio`);
  assert.equal(addressed.narration[1].artifact, 'local.wav');
  assert.equal(addressed.narration[0].in, 98.9);
});

test('a sound made while a read budget ran out or a recording failed is named as refused; one made with nothing refused is not', async () => {
  const clean = { capped: [], failed: 0 };
  assert.equal(refusedWhileMade(clean, clean), null);
  assert.match(refusedWhileMade(clean, { capped: ['play-an-edit-from-its-recipe:part-3:sm2'], failed: 0 }), /read_cap_reached/);
  assert.match(refusedWhileMade(clean, { capped: [], failed: 1 }), /failed 1 recording/);
  const stream = await fakeStream({}, { failed: 2, callers: { spent: { read_cap_reached: true }, fine: { read_cap_reached: false } } });
  try {
    assert.deepEqual(await streamState(`${stream.base}${id('a')}`), { capped: ['spent'], failed: 2 });
  } finally { stream.close(); }
});

const tone = (file, seconds) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-ar', '48000', file]);
const silence = (file, seconds) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', String(seconds), file]);

test('a stem is heard only where its placement plays, and the answer is kept beside it', () => {
  const folder = mkdtempSync(join(tmpdir(), 'stem-heard-'));
  const quiet = join(folder, 'quiet.flac');
  silence(quiet, 5);
  assert.equal(stemIsHeard(quiet, { start: 1, in: 0, out: 2 }, 5), false);
  assert.equal(existsSync(`${quiet}.heard.json`), false, 'a silent stem keeps no answer, so it is made again');
  assert.equal(stemIsHeard(quiet, { start: 1, in: 0, out: 2, volume: 0 }, 5), true, 'a placement at volume 0 is silent on purpose');
  const sounding = join(folder, 'sounding.flac');
  tone(sounding, 5);
  assert.equal(stemIsHeard(sounding, { start: 0 }, 5), true);
  assert.equal(JSON.parse(readFileSync(`${sounding}.heard.json`, 'utf8')).heard, true);
});

test('a placement silent on purpose is heard as meant; a silent stem whose source sounds is still refused', () => {
  const folder = mkdtempSync(join(tmpdir(), 'stem-meant-'));
  const stem = name => { const file = join(folder, `${name}.flac`); silence(file, 5); return file; };
  const pictureOnly = join(folder, 'original-comparison.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x112:rate=30:duration=3', '-pix_fmt', 'yuv420p', pictureOnly]);
  const quietSource = join(folder, 'quiet-source.wav');
  silence(quietSource, 3);
  const voice = join(folder, 'voice.wav');
  tone(voice, 3);
  const row = { start: 1, in: 0, out: 2 };
  const meant = file => JSON.parse(readFileSync(`${file}.heard.json`, 'utf8')).silent_on_purpose;

  const muted = stem('muted');
  assert.equal(stemIsHeard(muted, { ...row, muted: true }, 5), true, 'a muted placement is silent on purpose');
  assert.equal(meant(muted), 'muted');

  const noSound = stem('no-sound');
  assert.equal(stemIsHeard(noSound, row, 5, pictureOnly), true, 'a source with no sound stream (Part 1 original-comparison.mp4) plays as it is');
  assert.equal(meant(noSound), 'source-has-no-sound');

  const silentSource = stem('silent-source');
  assert.equal(stemIsHeard(silentSource, row, 5, quietSource), true, 'a source whose own sound is silence over its span plays as it is');
  assert.equal(meant(silentSource), 'source-is-silent');

  const lost = stem('lost-voice');
  assert.equal(stemIsHeard(lost, row, 5, voice), false, 'a silent stem of a source that sounds is a read that never arrived');
  assert.equal(existsSync(`${lost}.heard.json`), false);

  const unreadable = stem('unreadable');
  assert.equal(stemIsHeard(unreadable, row, 5, join(folder, 'never-kept.wav')), false, 'a source that can not be read is never called silent');
  assert.equal(stemIsHeard(stem('no-source'), row, 5), false, 'with no source named, a silent stem stays refused');
});

test('a preview plays a head whose comparison placement takes its sound from a picture with no sound (Ethos Part 1)', { timeout: 180000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'no-sound-placement-'));
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=270x480:rate=30:duration=2', '-pix_fmt', 'yuv420p', join(work, 'p.mp4')]);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=270x480:rate=30:duration=2', '-pix_fmt', 'yuv420p', join(work, 'original-comparison.mp4')]);
  tone(join(work, 'voice.wav'), 2);
  const file = join(work, 'edit.json');
  writeFileSync(file, JSON.stringify({
    encode: { width: 270, height: 480, fps: '30/1' },
    spine: { segments: [{ id: 'p', kind: 'clip', source: 'p.mp4', in: 0, out: 2, frames: 60, muted: true }] },
    audio_graph: { narration: [{ artifact: 'voice.wav', start: 0 }, { artifact: 'original-comparison.mp4', start: 0.5, in: 0, out: 1, audio_filters: "volume=volume=0.1259:enable='between(t,0,1)'" }] },
  }));
  await previewSegments({ editFile: file, cache: join(work, 'cache'), out: null, root: work });
});

test('a preview plays a placement whose source is silence of itself, and makes a kept silent stem of a sounding source again', { timeout: 180000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'silent-stem-'));
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=270x480:rate=30:duration=2', '-pix_fmt', 'yuv420p', join(work, 'p.mp4')]);
  tone(join(work, 'voice.wav'), 2);
  tone(join(work, 'hit.wav'), 0.5);
  silence(join(work, 'never-read.wav'), 2);
  const file = join(work, 'edit.json');
  const write = second => writeFileSync(file, JSON.stringify({
    encode: { width: 270, height: 480, fps: '30/1' },
    spine: { segments: [{ id: 'p', kind: 'clip', source: 'p.mp4', in: 0, out: 2, frames: 60, muted: true }] },
    audio_graph: { narration: [{ artifact: 'voice.wav', start: 0 }, { artifact: second, start: 1, role: 'effect' }] },
  }));
  const cache = join(work, 'cache');

  // A placement whose source is itself silence plays as it is (it was refused as a read that never arrived before Dec 12 2026).
  write('never-read.wav');
  await previewSegments({ editFile: file, cache, out: null, root: work });
  const silentRow = { artifact: 'never-read.wav', start: 1, role: 'effect' };
  const silentKey = makeHashCodeHexFromJson({ protocol: 'stem/1', row: silentRow, seconds: 5, files: namedFileFingerprints({ narration: [silentRow] }, pathResolver(file, work)) });
  assert.equal(JSON.parse(readFileSync(join(cache, `stem-${silentKey.replace(':', '-')}.flac.heard.json`), 'utf8')).silent_on_purpose, 'source-is-silent');

  // A silent stem kept before this check, under the key of a placement that does sound: it is measured, found silent, made again.
  write('hit.wav');
  const row = { artifact: 'voice.wav', start: 0 };
  const key = makeHashCodeHexFromJson({ protocol: 'stem/1', row, seconds: 5, files: namedFileFingerprints({ narration: [row] }, pathResolver(file, work)) });
  mkdirSync(cache, { recursive: true });
  const kept = join(cache, `stem-${key.replace(':', '-')}.flac`);
  silence(kept, 5);
  rmSync(`${kept}.heard.json`, { force: true });
  await previewSegments({ editFile: file, cache, out: null, root: work });
  assert.equal(JSON.parse(readFileSync(`${kept}.heard.json`, 'utf8')).heard, true, 'the kept silent stem was made again and now sounds');
  assert.ok(stemIsHeard(kept, row, 5) && peakDbOf(kept, 0, 2) > -Infinity, 'the stem kept now holds the voice');
});
