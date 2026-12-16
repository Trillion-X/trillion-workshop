import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { playableFragment, preparePreview } from '../do-work/preview-segments.mjs';

// A version a page plays as its pieces arrive (Dec 15 2026: a recorded edit reached the open page 19.19 s later, because the page
// could play only the whole joined file, made after every changed segment).
const clip = (id, source) => ({ id, kind: 'clip', source, in: 0, out: 1, frames: 30, muted: true });
function work() {
  const folder = mkdtempSync(join(tmpdir(), 'pieces-'));
  for (const name of ['p.mp4', 'q.mp4', 'r.mp4']) {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=270x480:rate=30:duration=2', '-pix_fmt', 'yuv420p', join(folder, name)]);
  }
  const editFile = join(folder, 'edit.json');
  writeFileSync(editFile, JSON.stringify({ encode: { width: 270, height: 480, fps: '30/1' }, spine: { segments: [clip('p', 'p.mp4'), clip('q', 'q.mp4'), clip('r', 'r.mp4')] } }));
  return { folder, editFile, cache: join(folder, 'cache') };
}
const probe = (file, entries) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...entries, '-of', 'json', file], { encoding: 'utf8' }));

test('a version is keyed into pieces with their places on its timeline before anything renders, and the piece asked for renders alone', { timeout: 120000 }, async () => {
  const { folder, editFile, cache } = work();
  const prepared = await preparePreview({ editFile, cache, root: folder });
  assert.deepEqual(prepared.pieces.map(piece => [piece.id, piece.start, piece.seconds]), [['p', 0, 1], ['q', 1, 1], ['r', 2, 1]]);
  assert.equal(prepared.seconds, 3);
  const asked = await Promise.all([prepared.segment(2), prepared.segment(2)]);
  assert.equal(asked[0], asked[1], 'two asks of one segment are one making');
  const made = await prepared.finish();
  assert.deepEqual(made.rendered.map(item => item.id).sort(), ['p', 'q', 'r']);
  // the second version of the same recipe renders nothing and plays at once
  const again = await preparePreview({ editFile, cache, root: folder });
  assert.equal((await again.finish()).segments_rendered, 0);
});

test('a piece is served as a fragment a MediaSource appends: the same frames, stream copied, with the time its first frame is shown', { timeout: 120000 }, async () => {
  const { folder, editFile, cache } = work();
  const prepared = await preparePreview({ editFile, cache, root: folder });
  const file = await prepared.segment(1);
  const fragment = await playableFragment(file);
  assert.deepEqual(await playableFragment(file), fragment, 'made once, the same answer');
  const bytes = readFileSync(fragment.file);
  assert.ok(bytes.includes(Buffer.from('moof')) && bytes.includes(Buffer.from('mvex')), 'fragmented, with its movie extends');
  const frames = path => probe(path, ['-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets,codec_name']).streams[0];
  assert.deepEqual(frames(fragment.file), frames(file));
  const shown = probe(fragment.file, ['-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-read_intervals', '%+#16']).packets.map(packet => Number(packet.pts_time));
  assert.equal(fragment.starts, Math.min(...shown), 'starts is the first shown time, so the page places that frame at the piece start');
});

test('the page plays the piece under its position first, then the rest forward from it and then from the start', async () => {
  const page = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
  const script = page.slice(page.indexOf('const PLAYABLE'), page.indexOf('// One comment keeps the target'));
  const asked = [], appended = [];
  class Buffer extends EventTarget {
    mode = 'sequence'; timestampOffset = 0;
    appendBuffer(bytes) { appended.push([this.kind, this.timestampOffset, new TextDecoder().decode(bytes).slice(8)]); queueMicrotask(() => this.dispatchEvent(new Event('updateend'))); }
  }
  let source = null;
  class Source extends EventTarget {
    readyState = 'open'; ended = false;
    constructor() { super(); source = this; setTimeout(() => this.dispatchEvent(new Event('sourceopen'))); }
    addSourceBuffer(type) { return Object.assign(new Buffer(), { kind: type.split('/')[0], type }); }
    endOfStream() { this.ended = true; }
  }
  const avcc = new Uint8Array([0, 0, 0, 0, 0x61, 0x76, 0x63, 0x43, 1, 0x64, 0x00, 0x1e, 0, 0, 0, 0]);
  const context = {
    window: { MediaSource: Source }, EventTarget, Event, URL: { createObjectURL: () => 'blob:version' }, AbortController, TextDecoder, Uint8Array, queueMicrotask,
    fetch: async url => { asked.push(url); const name = new TextEncoder().encode(`${' '.repeat(8)}${url}`); const body = new Uint8Array(avcc.length + name.length); body.set(avcc); body.set(name, avcc.length); return { ok: true, headers: new Map([['X-Starts-At', url === 'sound' ? '0' : '0.5']]), arrayBuffer: async () => body.buffer }; },
  };
  vm.runInNewContext(`${script}\nthis.versionPlayer = versionPlayer;`, context);
  const main = { src: '' };
  let swapped = 0;
  const play = context.versionPlayer({ main, pieceUrl: (head, key) => `piece:${key}`, soundUrl: () => 'sound' });
  await play({ head: 'h', sound: true, pieces: [{ key: 'a', start: 0, seconds: 10 }, { key: 'b', start: 10, seconds: 10 }, { key: 'c', start: 20, seconds: 5 }] }, () => 12, () => {
    swapped++;
    assert.deepEqual([...asked].sort(), ['piece:b', 'sound'], 'only the piece under the position and the sound are waited for before the swap');
  });
  assert.equal(swapped, 1);
  assert.equal(main.src, 'blob:version');
  assert.equal(source.duration, 25);
  await new Promise(done => setTimeout(done, 20));
  assert.deepEqual(appended.map(([kind, offset]) => [kind, offset]).sort(), [['audio', 0], ['video', -0.5], ['video', 19.5], ['video', 9.5]], 'each placed at its start less the time its first frame is shown');
  assert.deepEqual(appended.filter(([kind]) => kind === 'video').map(([, , name]) => name.slice(name.indexOf('piece:'))), ['piece:b', 'piece:c', 'piece:a'], 'the position first, then forward, then from the start');
  assert.equal(source.ended, true, 'the stream ends once every piece is in');
});
