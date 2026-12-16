import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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

// The first fragment's decode time (tfdt) and its first sample's composition offset (trun), read from the boxes a MediaSource reads.
function firstSampleTimes(bytes) {
  const box = name => { const at = bytes.indexOf(Buffer.from(name)); assert.ok(at > 0, `a ${name} box`); return at + 4; };
  const tfdt = box('tfdt');
  const decoded = bytes[tfdt] === 1 ? Number(bytes.readBigUInt64BE(tfdt + 4)) : bytes.readUInt32BE(tfdt + 4);
  const trun = box('trun');
  const version = bytes[trun], flags = bytes.readUIntBE(trun + 1, 3);
  let at = trun + 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0);
  at += (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0);
  const offset = flags & 0x800 ? (version === 1 ? bytes.readInt32BE(at) : bytes.readUInt32BE(at)) : 0;
  return { version, decoded, shown: decoded + offset };
}

test('a piece is served as a fragment a MediaSource appends: the same frames, stream copied, its first picture shown and decoded at zero', { timeout: 120000 }, async () => {
  const { folder, editFile, cache } = work();
  const prepared = await preparePreview({ editFile, cache, root: folder });
  const file = await prepared.segment(1);
  const fragment = await playableFragment(file);
  assert.equal(await playableFragment(file), fragment, 'made once, the same answer');
  const bytes = readFileSync(fragment);
  assert.ok(bytes.includes(Buffer.from('moof')) && bytes.includes(Buffer.from('mvex')), 'fragmented, with its movie extends');
  const frames = path => probe(path, ['-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets,codec_name']).streams[0];
  assert.deepEqual(frames(fragment), frames(file));
  // Placed at its start with no shift, no picture is decoded before zero; a browser drops a group of pictures that is (Dec 15 2026).
  assert.deepEqual(firstSampleTimes(bytes), { version: 1, decoded: 0, shown: 0 });
});

test('a slice is kept as the fragment a page appends, made in one copy, and the rest of the version waits until it is made', { timeout: 120000 }, async () => {
  const { folder, editFile, cache } = work();
  const prepared = await preparePreview({ editFile, cache, root: folder });
  const part = prepared.slice(1, 6);
  // finish() is asked at once (a sound answered first, Dec 16 2026): it renders nothing until the slice the page waits on is made.
  const finishing = prepared.finish();
  const file = await part.file;
  assert.ok(file.endsWith('.play.mp4'), 'the slice is its fragment');
  const segments = readdirSync(cache).filter(name => name.endsWith('.mp4') && !name.endsWith('.play.mp4') && !name.startsWith('flat-'));
  assert.deepEqual(segments, [], 'no segment was rendered beside the slice');
  const bytes = readFileSync(file);
  assert.ok(bytes.includes(Buffer.from('moof')), 'fragmented');
  assert.deepEqual(firstSampleTimes(bytes), { version: 1, decoded: 0, shown: 0 });
  assert.equal(probe(file, ['-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets']).streams[0].nb_read_packets, '24', 'frames 6 to 29 of the clip');
  const made = await finishing;
  assert.deepEqual(made.rendered.map(item => item.id).sort(), ['p', 'q', 'r'], 'then every whole segment, the sliced one too');
  assert.equal(prepared.slice(1, 6), null, 'once the whole piece is kept, it is the answer');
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
    fetch: async url => { asked.push(url); const name = new TextEncoder().encode(`${' '.repeat(8)}${url}`); const body = new Uint8Array(avcc.length + name.length); body.set(avcc); body.set(name, avcc.length); return { ok: true, headers: new Headers(), arrayBuffer: async () => body.buffer }; },
  };
  vm.runInNewContext(`${script}\nthis.versionPlayer = versionPlayer;`, context);
  const main = { src: '', paused: false };
  let swapped = 0;
  const play = context.versionPlayer({ main, pieceUrl: (head, key) => `piece:${key}?h`, soundUrl: () => 'sound?h' });
  await play({ head: 'h', sound: true, pieces: [{ key: 'a', start: 0, seconds: 10 }, { key: 'b', start: 10, seconds: 10 }, { key: 'c', start: 20, seconds: 5 }] }, () => 12, () => {
    swapped++;
    assert.deepEqual([...asked].sort(), ['piece:b?h', 'sound?h&quiet=1'], 'only the piece under the position and the sound are waited for before the swap');
  });
  assert.equal(swapped, 1);
  assert.equal(main.src, 'blob:version');
  assert.equal(source.duration, 25);
  await new Promise(done => setTimeout(done, 20));
  assert.deepEqual(appended.map(([kind, offset]) => [kind, offset]).sort(), [['audio', 0], ['video', 0], ['video', 10], ['video', 20]], 'each placed at its start');
  assert.deepEqual(appended.filter(([kind]) => kind === 'video').map(([, , name]) => name.slice(name.indexOf('piece:'))), ['piece:b?h', 'piece:c?h', 'piece:a?h'], 'the position first, then forward, then from the start');
  assert.equal(source.ended, true, 'the stream ends once every piece is in');
});

test('a piece that slices is shown from where the position will be, the whole piece laid over it, and silence stands in for a sound being made', async () => {
  const page = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
  const script = page.slice(page.indexOf('const PLAYABLE'), page.indexOf('// One comment keeps the target'));
  const asked = [], appended = [];
  class Buffer extends EventTarget {
    mode = 'sequence'; timestampOffset = 0;
    appendBuffer(bytes) { appended.push([this.kind, this.timestampOffset, new TextDecoder().decode(bytes).slice(16)]); queueMicrotask(() => this.dispatchEvent(new Event('updateend'))); }
  }
  let source = null;
  class Source extends EventTarget {
    readyState = 'open'; ended = false;
    constructor() { super(); source = this; setTimeout(() => this.dispatchEvent(new Event('sourceopen'))); }
    addSourceBuffer(type) { return Object.assign(new Buffer(), { kind: type.split('/')[0], type }); }
    endOfStream() { this.ended = true; }
  }
  const avcc = new Uint8Array([0, 0, 0, 0, 0x61, 0x76, 0x63, 0x43, 1, 0x64, 0x00, 0x1e, 0, 0, 0, 0]);
  const answer = (url, headers) => { const name = new TextEncoder().encode(url); const body = new Uint8Array(avcc.length + name.length); body.set(avcc); body.set(name, avcc.length); return { ok: true, headers: new Headers(headers), arrayBuffer: async () => body.buffer }; };
  const context = {
    window: { MediaSource: Source }, EventTarget, Event, URL: { createObjectURL: () => 'blob:version' }, AbortController, TextDecoder, Uint8Array, queueMicrotask, setTimeout, performance,
    fetch: async url => {
      asked.push(url);
      // The slice asked from frame `at` answers 90 frames from there; the quiet sound is silence for now.
      const at = /&at=(\d+)/.exec(url)?.[1];
      if (at !== undefined) return answer(url, { 'x-piece-slice': '1', 'x-piece-frame': at, 'x-piece-frames': '90' });
      if (url.endsWith('&quiet=1')) return answer(url, { 'x-sound-quiet': '1' });
      return answer(url, {});
    },
  };
  vm.runInNewContext(`${script}\nthis.versionPlayer = versionPlayer;`, context);
  // Paused at 12 s: the slice is asked from the position itself (frame 60 of piece b at 30 fps).
  const main = { src: '', paused: true };
  const play = context.versionPlayer({ main, pieceUrl: (head, key) => `piece:${key}?h`, soundUrl: () => 'sound?h' });
  await play({ head: 'h', sound: true, fps: 30, pieces: [{ key: 'a', start: 0, seconds: 10, slices: true }, { key: 'b', start: 10, seconds: 10, slices: true }] }, () => 12, () => {
    assert.deepEqual([...asked].sort(), ['piece:b?h&at=60', 'sound?h&quiet=1'], 'only the slice and the sound (or its silence) before the swap');
  });
  await new Promise(done => setTimeout(done, 30));
  const video = appended.filter(([kind]) => kind === 'video').map(([, offset, name]) => [offset, name]);
  assert.deepEqual(video, [[12, 'piece:b?h&at=60'], [10, 'piece:b?h'], [0, 'piece:a?h']], 'the slice at its frame, then the whole piece over it at its start, then the rest');
  assert.deepEqual(appended.filter(([kind]) => kind === 'audio').map(([, offset, name]) => [offset, name]), [[0, 'sound?h&quiet=1'], [0, 'sound?h']], 'silence first, the sound over it');
  assert.equal(source.ended, true, 'the stream ends once every piece and the sound are in');
});
