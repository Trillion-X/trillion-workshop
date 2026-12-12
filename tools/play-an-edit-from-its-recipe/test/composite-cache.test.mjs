import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { identityOfFileBytes } from '../../content-identity/read-data/made-from.mjs';
import { compositeOfVersion } from '../do-work/version-parts.mjs';

const exec = childProcess.execFileSync;
const ffmpeg = args => exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args]);
const picture = (path, color) => ffmpeg(['-f', 'lavfi', '-i', `color=${color}:s=64x64:r=10:d=0.4`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path]);
const pad = (bytes, length) => {
  const tail = Buffer.alloc(length - bytes.length);
  tail.writeUInt32BE(tail.length, 0); tail.write('free', 4);
  return Buffer.concat([bytes, tail]);
};

test('unchanged composite bytes reuse one encode across runs; changed same-metadata input invalidates and older proof survives cache eviction', { timeout: 30000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'composite-byte-reuse-'));
  try {
    const red = join(folder, 'red.mp4'), blue = join(folder, 'blue.mp4'), flat = join(folder, 'flat.mp4');
    picture(red, 'red'); picture(blue, 'blue');
    const a = readFileSync(red), b = readFileSync(blue), size = Math.max(a.length, b.length) + 16;
    const when = new Date('2026-12-12T00:00:00.000Z');
    const replace = bytes => { writeFileSync(flat, pad(bytes, size)); utimesSync(flat, when, when); };
    replace(a);
    const originalStat = statSync(flat), originalIdentity = identityOfFileBytes(flat);
    const cache = join(folder, 'preview-cache');
    const plan = { width: 64, height: 64, seconds: 0.4, overlays: [], images: [] };
    const make = run => compositeOfVersion({ flat, flatIdentity: identityOfFileBytes(flat), plan,
      media: () => assert.fail('no layer to resolve'), cache, out: join(folder, run), identityOf: identityOfFileBytes });
    let encodes = 0;
    childProcess.execFileSync = (file, args, options) => { if (file === 'ffmpeg') encodes++; return exec(file, args, options); };
    syncBuiltinESMExports();
    try {
      const first = make('run-one'), second = make('run-two');
      assert.equal(encodes, 1, 'the next run observes bytes and copies the same complete composite without encoding again');
      assert.equal(first.identity, second.identity);
      assert.notEqual(first.file, second.file, 'each run owns its own proof path');
      assert.equal(basename(first.file), basename(second.file));
      assert.equal(statSync(first.file).nlink, 1, 'the proof is not an eviction-blocking hard link to the cache');
      replace(b);
      assert.equal(statSync(flat).size, originalStat.size);
      assert.equal(statSync(flat).mtimeMs, originalStat.mtimeMs);
      assert.notEqual(identityOfFileBytes(flat), originalIdentity);
      const changed = make('run-three'), unchanged = make('run-four');
      assert.equal(encodes, 2, 'only the changed recipe causes a second encode');
      assert.notEqual(changed.identity, first.identity);
      assert.equal(unchanged.identity, changed.identity);
      assert.notEqual(basename(changed.file), basename(first.file));
      rmSync(cache, { recursive: true });
      assert.equal(existsSync(first.file), true, 'cache eviction never removes an earlier run proof');
      assert.equal(identityOfFileBytes(first.file), first.identity);
      assert.equal(identityOfFileBytes(changed.file), changed.identity);
    } finally { childProcess.execFileSync = exec; syncBuiltinESMExports(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('composite reuse includes the scale, safe zone and duration that determine the rendered picture', { timeout: 30000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'composite-recipe-inputs-'));
  try {
    const flat = join(folder, 'flat.mp4'), image = join(folder, 'image.png');
    picture(flat, 'black');
    ffmpeg(['-f', 'lavfi', '-i', 'color=white:s=8x8', '-frames:v', '1', image]);
    const plan = { width: 64, height: 64, seconds: 0.4, overlays: [], images: [{ media: 'white', start: 0, end: 0.4, x: 0, y: 0, w: 8 }] };
    const make = (name, changed) => compositeOfVersion({ flat, flatIdentity: identityOfFileBytes(flat), plan: { ...plan, ...changed },
      media: id => id === 'white' ? image : null, out: join(folder, name), cache: join(folder, 'cache'), identityOf: identityOfFileBytes });
    const base = make('base', {}), scaled = make('scaled', { width: 32 }),
      clamped = make('clamped', { zone: { x0: 24, y0: 24, x1: 64, y1: 64 } }), short = make('short', { seconds: 0.2 });
    assert.equal(new Set([base, scaled, clamped, short].map(item => basename(item.file))).size, 4);
    const pixel = (file, x, y) => ffmpeg(['-i', file, '-frames:v', '1', '-vf', `format=gray,crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])[0];
    assert.ok(pixel(base.file, 2, 2) > 200);
    assert.ok(pixel(base.file, 12, 2) < 40);
    assert.ok(pixel(scaled.file, 12, 2) > 200, 'scale changed the rendered image width');
    assert.ok(pixel(clamped.file, 2, 2) < 40);
    assert.ok(pixel(clamped.file, 26, 26) > 200, 'safe-zone clamping changed its rendered position');
    const seconds = file => Number(exec('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], { encoding: 'utf8' }));
    assert.ok(seconds(short.file) < seconds(base.file), 'duration changed the actual output');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
