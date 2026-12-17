// tools/look-at-screen/test/resident-masker.test.mjs
//
// The resident masker on this Mac: one loaded masker answers many pictures over its socket, a picture it cannot read is
// an error (no picture is ever returned unmasked), and it ends by itself when no picture comes for its idle time.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { answerWaitMs, maskerIdentity, maskPictures, serve, socketPath } from '../do-work/resident-masker.mjs';

const rulesOf = () => JSON.parse(readFileSync(new URL('../read-data/rules.json', import.meta.url), 'utf8'));

// A 1x1 PNG with no text on it, made 64x64 by sips before use (Vision reads nothing smaller than a few pixels).
const BLANK = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const until = async (done, ms = 5000) => { const end = Date.now() + ms; while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20)); };

const blank = (folder, name) => { const file = join(folder, name); writeFileSync(file, BLANK); execFileSync('/usr/bin/sips', ['-z', '64', '64', file], { stdio: 'ignore' }); return file; };

test('a copy of the masker with other code or rules has its own socket, and both answer only their own callers at once', { skip: process.platform !== 'darwin' }, async () => {
  const folder = tempFolder('rm-c-');
  try {
    const tools = new URL('../../', import.meta.url).pathname;
    const copy = join(folder, 'tools');
    mkdirSync(join(copy, 'look-at-screen'), { recursive: true });
    for (const part of ['do-work', 'read-data']) cpSync(join(tools, 'look-at-screen', part), join(copy, 'look-at-screen', part), { recursive: true });
    for (const owner of ['content-identity', 'read-what-is-on-screen']) symlinkSync(join(tools, owner), join(copy, owner));
    const rulesFile = join(copy, 'look-at-screen', 'read-data', 'rules.json');
    writeFileSync(rulesFile, readFileSync(rulesFile, 'utf8').replace('"pad": 2', '"pad": 3'));
    const other = await import(pathToFileURL(join(copy, 'look-at-screen', 'do-work', 'resident-masker.mjs')).href);
    assert.notEqual(socketPath('/t'), other.socketPath('/t'));
    assert.notEqual(maskerIdentity, other.maskerIdentity);
    // A socket's path may hold at most 104 bytes, so these two live under short names in the test's own folder.
    const sockets = { ours: join(folder, 'o.sock'), theirs: join(folder, 't.sock') };
    serve({ socket: sockets.ours, idleMs: 1500 });
    other.serve({ socket: sockets.theirs, idleMs: 1500 });
    await until(() => existsSync(sockets.ours) && existsSync(sockets.theirs));
    const [mine, theirs] = await Promise.all([maskPictures([blank(folder, 'a.png')], { socket: sockets.ours }), other.maskPictures([blank(folder, 'b.png')], { socket: sockets.theirs })]);
    assert.deepEqual([mine[0].boxes, theirs[0].boxes], [[], []]);
    await until(() => !existsSync(sockets.ours) && !existsSync(sockets.theirs));
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('a masker that holds its socket and never answers is replaced within the measured wait, and a stuck request ends its own masker', { skip: process.platform !== 'darwin' }, async () => {
  const folder = tempFolder('rm-h-');
  const socket = join(folder, 'h.sock');
  const silent = createServer(() => {});  // accepts every caller and never answers: a hung masker
  try {
    await new Promise(done => silent.listen(socket, done));
    const started = Date.now();
    const [masked] = await maskPictures([blank(folder, 'c.png')], { socket });
    assert.deepEqual(masked.boxes, []);
    assert.ok(Date.now() - started < answerWaitMs(1) + rulesOf().mask.resident.start_wait_ms, `answered after ${Date.now() - started} ms`);
    // The masker that answered was started by the caller on the same path; a request it cannot finish in time ends it.
    execFileSync('/usr/bin/pkill', ['-f', socket]);
    await until(() => !existsSync(socket));
    const stuck = join(folder, 's.sock');
    serve({ socket: stuck, idleMs: 60_000, waitMs: () => 1 });
    await until(() => existsSync(stuck));
    const said = await new Promise(done => { const connection = createConnection(stuck); let text = ''; connection.on('connect', () => connection.write(JSON.stringify({ pictures: [blank(folder, 'd.png')], patterns: ['x'], level: 'fast', pad: 2 }) + '\n')); connection.on('data', chunk => { text += chunk; }); connection.on('close', () => done(text)); });
    assert.equal(said, '');  // cut off, never answered late
    await until(() => !existsSync(stuck));
    assert.equal(existsSync(stuck), false);
  } finally { silent.close(); try { execFileSync('/usr/bin/pkill', ['-f', folder]); } catch {} rmSync(folder, { recursive: true, force: true }); }
});

test('every caller of this user finds the same masker socket, short enough to bind, whatever TMPDIR its process has', { skip: process.platform !== 'darwin' }, () => {
  const where = env => JSON.parse(execFileSync(process.execPath, [new URL('../do-work/resident-masker.mjs', import.meta.url).pathname, 'where'], { env: { ...process.env, ...env }, encoding: 'utf8' }));
  // An engine run's TMPDIR is its own run folder, about 200 bytes long (Dec 17 2026 9:23 AM CST: connect EINVAL).
  const long = `${tmpdir()}/an-engine/computer/persons/${'p'.repeat(56)}/tool-runs/${'r'.repeat(64)}`;
  const plain = where({});
  assert.equal(where({ TMPDIR: long }).socket, plain.socket);
  assert.ok(Buffer.byteLength(plain.socket) <= 104, plain.socket);
});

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
