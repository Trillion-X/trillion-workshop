// tools/look-at-screen/test/resident-masker.test.mjs
//
// The resident masker on this Mac: one loaded masker answers many pictures over its socket, a picture it cannot read is
// an error (no picture is ever returned unmasked), and it ends by itself when no picture comes for its idle time.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { maskPictures, serve } from '../do-work/resident-masker.mjs';

// A 1x1 PNG with no text on it, made 64x64 by sips before use (Vision reads nothing smaller than a few pixels).
const BLANK = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const until = async (done, ms = 5000) => { const end = Date.now() + ms; while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20)); };

const DRAW = new URL('./draw-lines.js', import.meta.url).pathname;
const drawn = (file, lines) => { execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', DRAW, file, '1280', '720', JSON.stringify(lines)]); return file; };

test('a stream re-reads only the rows that changed, finds every secret line a whole read finds, and writes an unchanged frame as before', { skip: process.platform !== 'darwin' }, async () => {
  const folder = tempFolder('resident-masker-stream-');
  const socket = join(folder, 'masker.sock');
  try {
    serve({ socket, idleMs: 3000 });
    await until(() => existsSync(socket));
    const plain = [{ text: 'Meeting notes for Thursday', x: 40, y: 80 }, { text: 'password: hunter2-fake-pass', x: 40, y: 400 }];
    const first = drawn(join(folder, 'first.png'), plain);
    const [one] = await maskPictures([first], { socket, stream: 'test-screen' });
    assert.equal(one.rows_read, 720);  // the stream's first frame is read whole
    assert.equal(one.boxes.length, 1);
    const again = drawn(join(folder, 'again.png'), plain);
    const [two] = await maskPictures([again], { socket, stream: 'test-screen' });
    assert.equal(two.rows_read, 0);  // nothing changed: nothing is read, and the same lines are painted
    assert.deepEqual(two.boxes, one.boxes);
    assert.deepEqual(readFileSync(again), readFileSync(first));
    const typed = [...plain, { text: 'OPENAI_API_KEY=sk-proj-Xq7fakeKEYfor0testing9AbCdEfGhIjKl', x: 40, y: 600 }];
    const third = drawn(join(folder, 'third.png'), typed);
    const whole = drawn(join(folder, 'whole.png'), typed);
    const [three] = await maskPictures([third], { socket, stream: 'test-screen' });
    const [read] = await maskPictures([whole], { socket });
    assert.ok(three.rows_read > 0 && three.rows_read < 200, `read ${three.rows_read} rows`);
    assert.equal(three.boxes.length, 2);
    assert.deepEqual(three.boxes.map(box => Math.round(box.y / 8)).sort(), read.boxes.map(box => Math.round(box.y / 8)).sort());
    await until(() => !existsSync(socket), 10_000);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('one loaded masker answers every picture, fails closed on a picture it cannot read, and ends when idle', { skip: process.platform !== 'darwin' }, async () => {
  const folder = tempFolder('resident-masker-');
  const socket = join(folder, 'masker.sock');
  try {
    serve({ socket, idleMs: 1500 });
    await until(() => existsSync(socket));
    const pictures = [1, 2, 3].map(at => { const file = join(folder, `blank-${at}.png`); writeFileSync(file, BLANK); execFileSync('/usr/bin/sips', ['-z', '64', '64', file], { stdio: 'ignore' }); return file; });
    for (const picture of pictures) {
      const before = readFileSync(picture);
      const [masked] = await maskPictures([picture], { socket });
      assert.equal(masked.picture, resolve(picture));
      assert.deepEqual(masked.boxes, []);
      assert.deepEqual(readFileSync(picture), before);  // nothing to paint: the picture is left byte for byte as it was
    }
    const broken = join(folder, 'not-a-picture.png');
    writeFileSync(broken, 'these bytes are not a picture');
    await assert.rejects(() => maskPictures([broken], { socket }), /could not finish.*could not decode/);
    await until(() => !existsSync(socket));
    assert.equal(existsSync(socket), false);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
