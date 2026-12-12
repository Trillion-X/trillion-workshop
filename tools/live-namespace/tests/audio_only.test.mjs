// A recording's sound alone (do-work/audio-only.mjs through the stream's `<identity>/audio`): made from its index, it decodes to the
// same samples as `ffmpeg -vn` on the recording, and a sound reader reads only the sound's bytes. Needs ffmpeg; skipped without it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { streamServer } from '../do-work/files-stream.mjs';
import { audioOnly, boxesOf, indexOf } from '../do-work/audio-only.mjs';
import { released } from './released-callers.mjs';
released(['unnamed']);

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const folder = ffmpeg ? mkdtempSync(join(tmpdir(), 'audio-only-')) : null;

/** A recording with a picture and a sound, interleaved, its index at the end (or at the start with `faststart`). The picture is
 *  40 Mbit/s, as a 4K camera's, so the picture's bytes between two sound chunks are more than the stream reads across. */
function recording(name, { faststart = false, seconds = 8, codec = 'aac', soundLate = 0 } = {}) {
  const file = join(folder, name);
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=30:duration=${seconds}`,
    ...(soundLate ? ['-itsoffset', String(soundLate)] : []), '-f', 'lavfi', '-i', `sine=frequency=330:sample_rate=48000:duration=${seconds}`, '-f', 'lavfi', '-i',
    `anoisesrc=color=pink:sample_rate=48000:duration=${seconds}:seed=7`, '-filter_complex', '[1][2]amix=inputs=2[a]',
    '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '40M', '-maxrate', '40M', '-bufsize', '80M', '-c:a', codec,
    ...(codec === 'aac' ? ['-b:a', '128k'] : []), ...(faststart ? ['-movflags', '+faststart'] : []), file]);
  assert.equal(made.status, 0, String(made.stderr));
  return readFileSync(file);
}

/** The decoded samples (16-bit) of `input` (a file or an address), `before` given before -i and `after` after it. */
function samples(input, before = [], after = []) {
  return new Promise((resolve, reject) => {
    const { spawn } = process.getBuiltinModule('node:child_process');
    const run = spawn('ffmpeg', ['-v', 'error', ...before, '-i', input, '-vn', '-map', '0:a:0', ...after, '-f', 's16le', '-']);
    const parts = [];
    let said = '';
    run.stdout.on('data', part => parts.push(part));
    run.stderr.on('data', part => { said += part; });
    run.on('close', code => code === 0 ? resolve(Buffer.concat(parts)) : reject(new Error(said)));
  });
}

/** The largest difference between two decodes' samples from sample `from` on, and whether they are the same length. */
function apart(a, b, from = 0) {
  let most = 0;
  for (let at = from * 2; at + 1 < Math.min(a.length, b.length); at += 2) most = Math.max(most, Math.abs(a.readInt16LE(at) - b.readInt16LE(at)));
  return { same_length: a.length === b.length, most };
}

/** A made-up Files over `source`, counting the bytes it sends. */
function files(source, identity, waitMs = 0) {
  const counted = { bytes: 0, calls: 0 };
  const read = async (id, offset, length) => {
    // Files waits before its first byte (about a second from this Mac): a test gives its own wait.
    if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
    if (id !== identity || offset + length > source.length) {
      throw Object.assign(new Error('Files rejected the raw range (original_input_refused)'), { permanent: true });
    }
    counted.bytes += length;
    counted.calls += 1;
    return { total: source.length, bytes: Buffer.from(source.subarray(offset, offset + length)) };
  };
  return { read, counted };
}

async function serving(source, identity, run, waitMs = 0) {
  const { read, counted } = files(source, identity, waitMs);
  const { server, route } = streamServer({ identities: [identity], read, waitSeconds: 5 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try { return await run(base, counted); } finally { server.closeAllConnections(); server.close(); }
}

for (const [name, options] of [['index at the end', {}], ['index at the start', { faststart: true }],
  ['sound starting 40 ms after the picture', { soundLate: 0.04 }]]) {
  test(`the sound alone decodes to the same samples as ffmpeg -vn on the recording (${name}), from a fraction of its bytes`,
    { skip: !ffmpeg && 'ffmpeg is not here' }, async () => {
      const file = name.replaceAll(' ', '-') + '.mp4';
      const source = recording(file, options);
      const identity = '1f:' + createHash('sha256').update(source).digest('hex');
      const recorded = join(folder, file);
      await serving(source, identity, async (base, counted) => {
        const sound = base + identity + '/audio';
        // The whole sound, and a window cut after decoding: the same samples, bit for bit.
        assert.ok((await samples(sound)).equals(await samples(recorded)), 'the whole sound');
        assert.ok((await samples(sound, [], ['-ss', '4', '-t', '3'])).equals(await samples(recorded, [], ['-ss', '4', '-t', '3'])),
          'a window cut after decoding');
        // A window seeked to (-ss before -i, as readers seek): on the recording's timeline, at the same times (the same length),
        // whether the sound starts with the picture or after it. The sound is the file's default stream, so the seek lands on the
        // sound's own packet and a compressed sound's first frame there is decoded without the one before it; a reader that needs
        // that frame exact opens a second earlier and cuts after decoding (video-compose does), and gets the same samples, bit for
        // bit. (The recording seeks by its picture's key frame, a second or more before.)
        const before = counted.bytes;
        for (const at of [4, 4.5, 0.01]) {
          const seeked = await samples(sound, ['-ss', String(at), '-t', '3']);
          const reference = await samples(recorded, ['-ss', String(at), '-t', '3']);
          assert.equal(seeked.length, reference.length, `-ss ${at}: the same length`);
          const early = at >= 1 ? await samples(sound, ['-ss', String(at - 1)], ['-ss', '1', '-t', '3']) : seeked;
          assert.ok(early.equals(reference), `-ss ${at} opened a second early: ${JSON.stringify(apart(early, reference))}`);
        }
        const all = await (await fetch(sound)).arrayBuffer();
        const sizes = audioOnly(await indexOf(async (at, length) => source.subarray(at, at + length), source.length));
        assert.equal(all.byteLength, sizes.size);
        // Only the sound's chunks and the index were read: a small part of the recording.
        assert.ok(counted.bytes < source.length / 10, `read ${counted.bytes} of ${source.length}`);
        assert.ok(counted.bytes - before <= sizes.size, 'a window reads no more than the whole sound');
      });
    });
}

test('a recording with no sound, or one kept in fragments, is refused with 422', { skip: !ffmpeg && 'ffmpeg is not here' }, async () => {
  const file = join(folder, 'fragments.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=2', '-f', 'lavfi',
    '-i', 'sine=duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-movflags', '+frag_keyframe+empty_moov', file]);
  assert.equal(made.status, 0, String(made.stderr));
  const source = readFileSync(file);
  // An empty moov holds tracks with no samples: its chunk table is empty or it is fragments; either way no sound-only file.
  const identity = '1f:' + createHash('sha256').update(source).digest('hex');
  await serving(source, identity, async base => {
    const answer = await fetch(base + identity + '/audio');
    assert.equal(answer.status, 422, await answer.text());
  });
  assert.ok(boxesOf(source).some(box => box.type === 'moof'));
});

test('a short cut seeked into a long sound reads little more than the cut: an open range is read as its reader takes it',
  { skip: !ffmpeg && 'ffmpeg is not here' }, async () => {
    // A sound file of 5 minutes at 320 kbit/s (12 MB), its sound chunks one after another: every read of it is merged up to the
    // longest read, so an open range asked all at once would read many MiB ahead.
    const file = join(folder, 'long-sound.m4a');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:sample_rate=48000:duration=300:seed=3',
      '-c:a', 'aac', '-b:a', '320k', file]);
    assert.equal(made.status, 0, String(made.stderr));
    const source = readFileSync(file);
    const identity = '1f:' + createHash('sha256').update(source).digest('hex');
    await serving(source, identity, async (base, counted) => {
      const sound = base + identity + '/audio';
      // The index first (the layout), so what follows counts only the cut's reads.
      await (await fetch(sound, { headers: { range: 'bytes=0-0' } })).arrayBuffer();
      const before = counted.bytes;
      const cut = await samples(sound, ['-ss', '53', '-t', '6']);
      assert.ok(cut.equals(await samples(file, ['-ss', '53', '-t', '6'])), 'the same samples as the file');
      const read = counted.bytes - before;
      // 6 s at 320 kbit/s is 240 KB; ffmpeg's opening read from the start and its seek each take a little.
      assert.ok(read < 2 * 1024 * 1024, `read ${read} of ${source.length} for a 6 s cut`);
      // A reader that takes it all is served it all.
      const all = await (await fetch(sound)).arrayBuffer();
      assert.equal(all.byteLength, audioOnly(await indexOf(async (at, length) => source.subarray(at, at + length), source.length)).size);
    // Files waiting 300 ms a read, as it does from this Mac: an allowance counted from the request had grown past the whole sound
    // before the first byte came (12.7 MB for this cut at 800 ms).
    }, 300);
  });

test('a short cut seeked late into the sound of a recording with a picture reads about the cut, not the sound before it',
  { skip: !ffmpeg && 'ffmpeg is not here' }, async () => {
    // A recording with a picture keeps a picture placeholder in its sound-only file. With a width and height the placeholder was the
    // file's default stream: `-ss T` seeked it (its one sample, at 0) and put the sound at 0, so the decoder read all the sound
    // before T (Dec 12 2026: 459 MB from Files for Ethos Part 1's 34 short stretches of one recording, up to 188 s in).
    const file = join(folder, 'long-picture-and-sound.mov');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=200',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=200', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart', file]);
    assert.equal(made.status, 0, String(made.stderr));
    const source = readFileSync(file);
    const identity = '1f:' + createHash('sha256').update(source).digest('hex');
    await serving(source, identity, async (base, counted) => {
      const sound = base + identity + '/audio';
      await (await fetch(sound, { headers: { range: 'bytes=0-0' } })).arrayBuffer();
      const before = counted.bytes;
      const cut = await samples(sound, ['-ss', '188.19', '-t', '0.66']);
      assert.ok(cut.equals(await samples(file, ['-ss', '188.19', '-t', '0.66'])), 'the same samples as the recording');
      const read = counted.bytes - before;
      // the sound before 188 s is 36 MB of PCM; 0.66 s is 127 KB, and the index and the seek take a little
      assert.ok(read < 4 * 1024 * 1024, `read ${read} of ${source.length} for a 0.66 s cut at 188 s`);
    });
  });
