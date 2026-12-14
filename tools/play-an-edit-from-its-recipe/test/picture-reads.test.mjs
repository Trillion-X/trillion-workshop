// A segment's picture is kept only when the Files stream refused none of its reads and its render holds a picture (Dec 11 2026,
// Ethos Part 4: its segments were rendered after the label's 200 MB were spent, video-compose wrote a sound-only part, and the
// player died on an ffmpeg "Stream map '' matches no streams" that named neither the refusal nor the label).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderSpine } from '../do-work/preview-segments.mjs';
import { pathResolver } from '../do-work/recipe.mjs';

const LABEL = 'play-an-edit-from-its-recipe:part-4:home';
const id = digit => `1f:${digit.repeat(64)}`;

/** A stand-in for live-namespace's files-stream status: `states` is answered in turn, the last one from then on. */
async function fakeStream(states) {
  let asked = 0;
  const server = createServer((request, response) => {
    if (request.url !== '/files/status') return response.writeHead(404).end();
    const state = states[Math.min(asked, states.length - 1)];
    asked += 1;
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { base: `http://127.0.0.1:${server.address().port}/files/`, close: () => server.close() };
}

const clean = { failed: 0, callers: { [LABEL]: { read_cap_reached: false } } };
const spent = { failed: 0, callers: { [LABEL]: { read_cap_reached: true } } };

/** A folder with a 1 s local picture, and the resolver of an edit there whose other recording is served by `stream`. */
function place(stream, source = 'p.mp4') {
  const work = mkdtempSync(join(tmpdir(), 'picture-reads-'));
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=270x480:rate=30:duration=1', '-pix_fmt', 'yuv420p', join(work, 'p.mp4')]);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', join(work, 'sound.m4a')]);
  const remote = new Map([['sources/C0300.MP4', { identity: id('a'), url: `${stream.base}${id('a')}` }]]);
  const resolveFile = pathResolver(join(work, 'edit.json'), work, remote);
  const edl = { encode: { width: 270, height: 480, fps: '30/1' } };
  const segments = [{ id: 'comparison-4-after-reset', kind: 'clip', source, in: 0, out: 1, frames: 30, muted: true }];
  return { work, resolveFile, edl, segments, file: join(work, 'segment.mp4') };
}

const leftovers = work => readdirSync(work).filter(name => name.startsWith('segment.mp4'));

test('a segment whose reads were refused while it rendered fails by name with the label, and leaves no part and no picture', { timeout: 120000 }, async () => {
  const stream = await fakeStream([clean, spent]);
  try {
    const { work, resolveFile, edl, segments, file } = place(stream);
    await assert.rejects(renderSpine(edl, segments, file, work, resolveFile),
      new RegExp(`Segment comparison-4-after-reset was not kept: Files refused the reads of ${LABEL} \\(read_cap_reached\\)`));
    assert.deepEqual(leftovers(work), [], 'no segment file, part or sidecar is left');
  } finally { stream.close(); }
});

test('a segment of a caller whose budget is already spent is refused before anything is rendered', { timeout: 120000 }, async () => {
  const stream = await fakeStream([spent]);
  try {
    const { work, resolveFile, edl, segments, file } = place(stream);
    await assert.rejects(renderSpine(edl, segments, file, work, resolveFile), /was not rendered: Files refused the reads of .*read_cap_reached.* before it began/);
    assert.deepEqual(leftovers(work), []);
  } finally { stream.close(); }
});

test('a render that holds sound and no picture fails by name and is never stripped', { timeout: 120000 }, async () => {
  const stream = await fakeStream([clean]);
  try {
    const { work, resolveFile, edl, segments, file } = place(stream, 'sound.m4a');
    await assert.rejects(renderSpine(edl, segments, file, work, resolveFile), /Segment comparison-4-after-reset (was not kept: its render holds no picture|could not be rendered)/);
    assert.deepEqual(leftovers(work), []);
  } finally { stream.close(); }
});

test('a segment rendered with nothing refused is kept as its picture alone', { timeout: 120000 }, async () => {
  const stream = await fakeStream([clean]);
  try {
    const { work, resolveFile, edl, segments, file } = place(stream);
    const seconds = await renderSpine(edl, segments, file, work, resolveFile);
    assert.ok(seconds >= 0);
    assert.ok(existsSync(file));
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
    assert.equal(streams, 'video');
    assert.deepEqual(leftovers(work), ['segment.mp4', 'segment.mp4.made-from.json'], 'the picture and its made-from record; no part');
  } finally { stream.close(); }
});
