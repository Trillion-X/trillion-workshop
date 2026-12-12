// A trimmed narration placement is opened at its `in` (`-ss` before `-i`): a streamed file is read from the span it plays, never
// from its start, and the samples are the same as trimming from the start (Dec 12 2026: Ethos Part 1's 34 short pieces of one
// camera recording's sound, `in` up to 188 s, each read it from 0 to their `in`: 459 MB from Files for 45 stems).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const ff = args => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const samples = (file, filter) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, ...(filter ? ['-af', filter] : []), '-ar', '48000', '-ac', '2', '-f', 's16le', '-'], { maxBuffer: 1 << 28 });

/** A file server that counts the bytes it sends, answering byte ranges. */
async function countingServer(file) {
  const size = statSync(file).size;
  const served = { bytes: 0, asks: [] };
  const server = createServer((request, response) => {
    const asked = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '');
    const from = asked ? Number(asked[1]) : 0;
    const to = asked && asked[2] ? Number(asked[2]) : size - 1;
    const ask = { method: request.method, range: request.headers.range ?? null, bytes: 0 };
    served.asks.push(ask);
    response.writeHead(asked ? 206 : 200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': to - from + 1, ...(asked ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}) });
    if (request.method === 'HEAD') return response.end();
    const read = createReadStream(file, { start: from, end: to });
    response.on('close', () => read.destroy());
    read.on('data', chunk => { if (!response.write(chunk)) read.pause(); served.bytes += chunk.length; ask.bytes += chunk.length; });
    response.on('drain', () => read.resume());
    read.on('end', () => response.end());
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { address: `http://127.0.0.1:${server.address().port}/recording.wav`, served, close: () => server.close() };
}

function composeSound(work, placement, seconds) {
  const edl = join(work, 'stem.edl.json');
  writeFileSync(edl, JSON.stringify({ encode: { width: 64, height: 112, fps: '30/1' }, sound_only: true, sound_seconds: seconds, spine: { segments: [] }, audio_graph: { narration: [placement] } }));
  mkdirSync(join(work, 'pieces'), { recursive: true });
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(root, 'do-work/video-compose.mjs'), '--edl', edl, '--out', join(work, 'stem.flac'), '--workdir', join(work, 'pieces')], { cwd: work, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.on('data', chunk => { said += chunk; });
    child.on('close', code => (code === 0 ? done() : fail(new Error(said.slice(-800)))));
  });
}

test('a trimmed placement late in a long streamed recording reads its span, and its samples match a trim from the start', { timeout: 240000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'narration-span-'));
  const source = join(work, 'recording.wav');
  // 600 s of a rising tone, 48 kHz stereo PCM (115 MB): every second sounds different, so a stretch taken from the wrong place
  // differs. The server's socket sends up to about a megabyte past what each reader takes before it closes, so the bound is a
  // tenth of the file: reading from the start to 500 s is 96 MB.
  ff(['-f', 'lavfi', '-i', "aevalsrc='0.4*sin(2*PI*(200+(t/3))*t)|0.4*sin(2*PI*(300+(t/3))*t)':s=48000:d=600", '-c:a', 'pcm_s16le', source]);
  const size = statSync(source).size;
  const server = await countingServer(source);
  try {
    await composeSound(work, { artifact: server.address, start: 0, in: 500.217, out: 500.9 }, 1);
    assert.ok(server.served.bytes < size / 10, `read ${server.served.bytes} bytes of a ${size} byte recording for a 0.683 s stretch: ${JSON.stringify(server.served.asks)}`);
  } finally { server.close(); }
  const made = samples(join(work, 'stem.flac'));
  const expected = samples(source, 'atrim=500.217:500.9,asetpts=PTS-STARTPTS');
  const frames = Math.min(made.length, expected.length) / 4;
  assert.ok(frames >= 0.68 * 48000, `the stem holds the stretch (${frames} frames)`);
  let worst = 0;
  for (let at = 0; at < frames * 2; at += 1) worst = Math.max(worst, Math.abs(made.readInt16LE(at * 2) - expected.readInt16LE(at * 2)));
  assert.ok(worst <= 2, `the stretch's samples match a trim from the start (largest difference ${worst} of 32767)`);
});
