// One player for a video by its sources (do-work/play-a-video-from-its-sources.mjs): the host prefers Files, reads a hosted
// video only when no Files source is held, answers a viewer without access only the compact preview's bytes, and refuses a row
// with no source it can read. A recording made here with ffmpeg is served by a stand-in store that answers ranges (as a Files
// share link does), and ffprobe reads what the player is given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { NoPlayableSource, chosenSource, plainAddress, sourcesOf, videoSources } from '../do-work/play-a-video-from-its-sources.mjs';

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const skip = !ffmpeg && 'ffmpeg is not here';
const folder = ffmpeg ? tempFolder(join(tmpdir(), 'video-sources-')) : null;
const ORDER = ['files', 'url', 'vimeo', 'youtube'];

function recording() {
  const file = join(folder, 'lesson.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=60', '-f', 'lavfi', '-i',
    'sine=frequency=330:sample_rate=48000:duration=60', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50',
    '-c:a', 'aac', '-b:a', '64k', file]);
  assert.equal(made.status, 0, String(made.stderr));
  return readFileSync(file);
}

/** A stand-in store answering byte ranges of `bytes` at /<name>; it keeps the ranges each name was asked for. */
async function store(bytes) {
  const asked = new Map();
  const server = createServer((req, res) => {
    asked.set(req.url, [...(asked.get(req.url) ?? []), req.headers.range ?? null]);
    const [, from, to] = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '') ?? [];
    if (from === undefined) { res.writeHead(200, { 'content-length': bytes.length }); return res.end(bytes); }
    const end = to ? Math.min(Number(to), bytes.length - 1) : bytes.length - 1;
    res.writeHead(206, { 'content-range': `bytes ${from}-${end}/${bytes.length}`, 'content-length': end - Number(from) + 1 });
    res.end(bytes.subarray(Number(from), end + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, asked, close: () => new Promise(resolve => server.close(resolve)) };
}

const bodyOf = async answer => Buffer.from(await new Response(answer.body).arrayBuffer());

test('sources are read from the row as {kind, ref}; anything else is left out', () => {
  assert.deepEqual(sourcesOf([{ kind: 'files', ref: '1f:ab' }, { kind: 'youtube' }, null, 'x', { kind: '', ref: 'a' }, { kind: 'url', ref: 'https://a', extra: 1 }]),
    [{ kind: 'files', ref: '1f:ab' }, { kind: 'url', ref: 'https://a' }]);
  assert.deepEqual(sourcesOf(null), []);
  assert.deepEqual(sourcesOf('https://youtu.be/abc'), []);
});

test('the host order chooses: Files before a hosted video, whatever order the row lists them in; a kind with no address is skipped', () => {
  const addresses = { files: async () => ({}), youtube: async () => ({}) };
  assert.deepEqual(chosenSource([{ kind: 'youtube', ref: 'abcdefghijk' }, { kind: 'files', ref: '1f:aa' }], addresses, ORDER), { kind: 'files', ref: '1f:aa' });
  assert.deepEqual(chosenSource([{ kind: 'youtube', ref: 'abcdefghijk' }], addresses, ORDER), { kind: 'youtube', ref: 'abcdefghijk' });
  assert.equal(chosenSource([{ kind: 'vimeo', ref: '123' }], addresses, ORDER), null);
});

test('a url source must be https', async () => {
  await assert.rejects(plainAddress('http://a/b.mp4'), NoPlayableSource);
  assert.deepEqual(await plainAddress('https://a/b.mp4'), { address: 'https://a/b.mp4', expires_at: null });
});

test('a row with no readable source is refused by name', { skip }, async () => {
  const videos = videoSources({ addresses: { files: async () => ({ address: 'http://127.0.0.1:9/x' }) }, order: ORDER });
  await assert.rejects(videos.answer({ sources: [{ kind: 'vimeo', ref: '1' }], access: 'full', from: 0, seconds: 15 }), NoPlayableSource);
  await assert.rejects(videos.answer({ sources: [], access: 'preview', from: 0, seconds: 15 }), NoPlayableSource);
});

test('Files is read, the hosted video is never asked; full access answers every byte, a preview only the compact window', { skip }, async () => {
  const bytes = recording();
  const files = await store(bytes);
  const hostedAsked = [];
  try {
    const videos = videoSources({
      addresses: { files: async ref => ({ address: `${files.base}/${ref}` }), youtube: async ref => { hostedAsked.push(ref); return { address: `${files.base}/hosted` }; } },
      order: ORDER,
    });
    const sources = [{ kind: 'youtube', ref: 'abcdefghijk' }, { kind: 'files', ref: 'f1' }];
    const full = await videos.answer({ sources, access: 'full', from: 20, seconds: 15, range: 'bytes=0-' });
    assert.equal(full.status, 206);
    assert.equal(full.headers['content-range'], `bytes 0-${bytes.length - 1}/${bytes.length}`);
    assert.ok((await bodyOf(full)).equals(bytes), 'full access is the recording itself');
    assert.deepEqual(await videos.start({ sources, access: 'full', from: 20, seconds: 15 }), { media_start_s: 20 });

    const preview = await videos.answer({ sources, access: 'preview', from: 20, seconds: 15, range: 'bytes=0-' });
    assert.equal(preview.status, 206);
    const total = Number(/\/(\d+)$/.exec(preview.headers['content-range'])[1]);
    assert.ok(total < bytes.length * 0.4, `the preview is ${total} of ${bytes.length} bytes`);
    const kept = join(folder, 'preview.mp4');
    writeFileSync(kept, await bodyOf(preview));
    const seconds = Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', kept]).stdout.toString());
    assert.ok(seconds > 14 && seconds < 16.5, `the preview plays ${seconds} s`);
    const { media_start_s } = await videos.start({ sources, access: 'preview', from: 20, seconds: 15 });
    assert.ok(media_start_s >= 0 && media_start_s < 2, `the player starts at ${media_start_s} s of the preview`);
    const past = await videos.answer({ sources, access: 'preview', from: 20, seconds: 15, range: `bytes=${total}-` });
    assert.equal(past.status, 416, 'no byte past the preview');
    assert.deepEqual(hostedAsked, [], 'the hosted video is never asked when Files holds the recording');
  } finally {
    await files.close();
  }
});

test('a hosted-only video is read through its address; an address that expires is asked for again, the index is kept', { skip }, async () => {
  const bytes = recording();
  const host = await store(bytes);
  let clock = 1_000_000;
  const asked = [];
  try {
    const videos = videoSources({
      addresses: { youtube: async ref => { asked.push(ref); return { address: `${host.base}/v${asked.length}`, expires_at: clock + 600_000 }; } },
      order: ORDER, now: () => clock,
    });
    const sources = [{ kind: 'youtube', ref: 'abcdefghijk' }];
    const first = await videos.answer({ sources, access: 'preview', from: 5, seconds: 15, range: 'bytes=0-99' });
    assert.equal(first.status, 206);
    await bodyOf(first);
    await bodyOf(await videos.answer({ sources, access: 'preview', from: 5, seconds: 15, range: 'bytes=0-99' }));
    assert.equal(asked.length, 1, 'one address while it is fresh');
    clock += 400_000;
    await bodyOf(await videos.answer({ sources, access: 'preview', from: 5, seconds: 15, range: 'bytes=0-' }));
    assert.equal(asked.length, 2, 'asked again inside the margin before it expires');
    const read = host.asked.get('/v2') ?? [];
    assert.ok(read.length > 0, 'the preview\'s samples are read from the new address');
    assert.ok(read.every(range => !/^bytes=0-/.test(range ?? '')), `the index is kept, not read again (${read.join(', ')})`);
  } finally {
    await host.close();
  }
});
