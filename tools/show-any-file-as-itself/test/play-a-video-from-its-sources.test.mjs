// One player for a video by its sources (do-work/play-a-video-from-its-sources.mjs): the row's own order decides which source
// plays (the first that answers), a viewer without access gets only the window's bytes (the compact preview of a recording, or
// a kept window whole), a member may get the host's embed when no bytes answer, and a row with nothing that answers is refused. A recording made here with ffmpeg is served by a stand-in store that answers ranges (as a Files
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
import { NoPlayableSource, sourcesOf, videoSources } from '../do-work/play-a-video-from-its-sources.mjs';

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const skip = !ffmpeg && 'ffmpeg is not here';
const folder = ffmpeg ? tempFolder(join(tmpdir(), 'video-sources-')) : null;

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

test('sources are read from the row as {kind, ref}, in its order; anything else is left out', () => {
  assert.deepEqual(sourcesOf([{ kind: 'files', ref: '1f:ab' }, { kind: 'youtube' }, null, 'x', { kind: '', ref: 'a' }, { kind: 'url', ref: 'https://a', extra: 1 }]),
    [{ kind: 'files', ref: '1f:ab' }, { kind: 'url', ref: 'https://a' }]);
  assert.deepEqual(sourcesOf(null), []);
  assert.deepEqual(sourcesOf('https://youtu.be/abc'), []);
});

test('nothing answers: no bytes, no media; an embed only for a member, never for a preview', async () => {
  const videos = videoSources({ addresses: { youtube: async () => null }, embeds: { youtube: (ref, from) => `https://embed.example/${ref}?start=${from}` } });
  const sources = [{ kind: 'youtube', ref: 'abcdefghijk' }];
  assert.deepEqual(await videos.playable({ sources, access: 'preview', from: 20, seconds: 15 }), {});
  assert.deepEqual(await videos.playable({ sources, access: 'full', from: 20, seconds: 15 }), { embed: 'https://embed.example/abcdefghijk?start=20' });
  assert.deepEqual(await videos.playable({ sources: [{ kind: 'vimeo', ref: '1' }], access: 'full', from: 0, seconds: 15 }), {});
  await assert.rejects(videos.answer({ sources, access: 'preview', from: 20, seconds: 15 }), NoPlayableSource);
  await assert.rejects(videos.answer({ sources: [], access: 'full', from: 0, seconds: 15 }), NoPlayableSource);
});

test('the row\'s order decides: the first source that answers plays, whichever kind it is', { skip }, async () => {
  const bytes = recording();
  const files = await store(bytes);
  const asked = [];
  try {
    const addresses = {
      files: async ref => { asked.push(`files:${ref}`); return { address: `${files.base}/${ref}` }; },
      youtube: async (ref, play) => { asked.push(`youtube:${ref}:${play.from}:${play.seconds}`); return ref === 'kept' ? { address: `${files.base}/w-${ref}`, window: { start_s: 20 } } : null; },
    };
    const videos = videoSources({ addresses });
    const keptFirst = [{ kind: 'youtube', ref: 'kept' }, { kind: 'files', ref: 'f1' }];
    assert.deepEqual(await videos.playable({ sources: keptFirst, access: 'preview', from: 23, seconds: 32 }), { media: true, media_start_s: 3 });
    assert.deepEqual(asked, ['youtube:kept:23:32'], 'the files source after it is never asked');
    asked.length = 0;
    const filesFirst = [{ kind: 'files', ref: 'f1' }, { kind: 'youtube', ref: 'kept' }];
    const play = await videos.playable({ sources: filesFirst, access: 'preview', from: 23, seconds: 8 });
    assert.equal(play.media, true);
    assert.deepEqual(asked, ['files:f1']);
    asked.length = 0;
    const missingWindow = [{ kind: 'youtube', ref: 'none' }, { kind: 'files', ref: 'f1' }];
    assert.equal((await videos.playable({ sources: missingWindow, access: 'preview', from: 23, seconds: 8 })).media, true);
    assert.deepEqual(asked, ['youtube:none:23:8', 'files:f1'], 'a source that does not answer passes to the next on the row');
    const window = await videos.answer({ sources: keptFirst, access: 'preview', from: 23, seconds: 32, range: 'bytes=0-' });
    assert.equal(window.headers['content-range'], `bytes 0-${bytes.length - 1}/${bytes.length}`, 'a kept window is served whole');
    await bodyOf(window);
  } finally {
    await files.close();
  }
});

test('a recording: full access answers every byte; a preview only the compact window of the asked length, 416 past it', { skip }, async () => {
  const bytes = recording();
  const files = await store(bytes);
  try {
    const videos = videoSources({ addresses: { files: async ref => ({ address: `${files.base}/${ref}` }) } });
    const sources = [{ kind: 'files', ref: 'f1' }];
    const full = await videos.answer({ sources, access: 'full', from: 20, seconds: 15, range: 'bytes=0-' });
    assert.equal(full.status, 206);
    assert.ok((await bodyOf(full)).equals(bytes), 'full access is the recording itself');
    assert.deepEqual(await videos.playable({ sources, access: 'full', from: 20, seconds: 15 }), { media: true, media_start_s: 20 });
    for (const seconds of [8, 15, 32]) {
      const preview = await videos.answer({ sources, access: 'preview', from: 20, seconds, range: 'bytes=0-' });
      assert.equal(preview.status, 206);
      const total = Number(/\/(\d+)$/.exec(preview.headers['content-range'])[1]);
      const kept = join(folder, `preview-${seconds}.mp4`);
      writeFileSync(kept, await bodyOf(preview));
      const played = Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', kept]).stdout.toString());
      assert.ok(played > seconds - 1 && played < seconds + 1.5, `a ${seconds} s preview plays ${played} s`);
      assert.equal((await videos.answer({ sources, access: 'preview', from: 20, seconds, range: `bytes=${total}-` })).status, 416, 'no byte past the preview');
    }
  } finally {
    await files.close();
  }
});

test('an address that expires is asked for again; the index is kept', { skip }, async () => {
  const bytes = recording();
  const host = await store(bytes);
  let clock = 1_000_000;
  const asked = [];
  try {
    const videos = videoSources({
      addresses: { url: async ref => { asked.push(ref); return { address: `${host.base}/v${asked.length}`, expires_at: clock + 600_000 }; } },
      now: () => clock,
    });
    const sources = [{ kind: 'url', ref: 'https://store.example/a.mp4' }];
    await bodyOf(await videos.answer({ sources, access: 'preview', from: 5, seconds: 15, range: 'bytes=0-99' }));
    await bodyOf(await videos.answer({ sources, access: 'preview', from: 5, seconds: 15, range: 'bytes=0-99' }));
    assert.equal(asked.length, 2, 'the address function is asked each time; the same address keeps its reads');
    clock += 400_000;
    await bodyOf(await videos.answer({ sources, access: 'preview', from: 5, seconds: 15, range: 'bytes=0-' }));
    const read = host.asked.get('/v3') ?? [];
    assert.ok(read.length > 0, 'the preview\'s samples are read from the new address');
    assert.ok(read.every(range => !/^bytes=0-/.test(range ?? '')), `the index is kept, not read again (${read.join(', ')})`);
  } finally {
    await host.close();
  }
});
