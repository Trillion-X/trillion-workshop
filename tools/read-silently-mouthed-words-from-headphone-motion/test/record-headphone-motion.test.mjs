// tools/read-silently-mouthed-words-from-headphone-motion/test/record-headphone-motion.test.mjs
//
// The command around the motion reader, run with a stand-in reader (a small program that answers like the real one), and a
// Swift type-check of the real reader. Reading live motion needs headphones in the person's ears and their Motion grant,
// so no test does that.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INFO, SOURCE, answerOf, bundleFolder, readerArguments, recordHeadphoneMotion } from '../do-work/record-headphone-motion.mjs';
import { readSilentlyMouthedWords } from '../do-work/read-silently-mouthed-words.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/real-takes.json', import.meta.url), 'utf8'));
const swiftc = process.platform === 'darwin' && spawnSync('/usr/bin/swiftc', ['--version']).status === 0;

// A cache that already holds the built bundle (so nothing is compiled) and a stand-in for execFile that answers like
// `open -n -W <bundle> --args ... --out PATH`: it checks the call's shape, notes it, and writes the answer to PATH.
function standIn(answer) {
  const cache = tempFolder(join(tmpdir(), 'motion-reader-test-'));
  const executable = join(bundleFolder(cache), 'Contents', 'MacOS', 'headphone-motion');
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, '');
  const calls = [];
  const execFile = (program, args, options, done) => {
    calls.push({ program, args, options });
    const out = args[args.indexOf('--out') + 1];
    const stop = args.includes('--stop-file') ? args[args.indexOf('--stop-file') + 1] : null;
    const finish = () => {
      if (answer !== undefined) writeFileSync(out, `${typeof answer === 'string' ? answer : JSON.stringify(answer)}\n`);
      done(null, '', '');
    };
    // Like the app, a take ended by a stop file ends only when that file appears.
    if (!stop) return finish();
    const watch = setInterval(() => { if (existsSync(stop)) { clearInterval(watch); calls.at(-1).stopSeen = true; finish(); } }, 5);
  };
  return { cache, calls, execFile, done: () => rmSync(cache, { recursive: true, force: true }) };
}

test('the reader is asked for the take length and wait the request gives, and refuses lengths out of bounds', () => {
  assert.deepEqual(readerArguments({ seconds: 2, wait_seconds: 4 }), ['--seconds', '2', '--wait', '4']);
  assert.deepEqual(readerArguments({}), ['--seconds', '3', '--wait', '5']);
  assert.deepEqual(readerArguments({ check: true }), ['--check', '--wait', '3']);
  assert.throws(() => readerArguments({ seconds: 0.1 }), /seconds must be from 0.5 to 20/);
  assert.throws(() => readerArguments({ seconds: 2, wait_seconds: 99 }), /wait_seconds must be from 1 to 30/);
});

test('the reader app is opened as its own app with the request, and its answer file is read and then removed', async () => {
  const take = fixture.takes.find((t) => t.session === 's3' && t.label === 'volume_up');
  const answer = { take: { loc: 'left', hz: 50, samples: take.samples }, status: { available: true, authorization: 'authorized', connected: true, loc: 'left', hz: 50 } };
  const fake = standIn(answer);
  try {
    const plain = await recordHeadphoneMotion({ seconds: 2, label: 'volume_up', session: 's9' }, { cache: fake.cache, execFile: fake.execFile });
    const [call] = fake.calls;
    assert.equal(call.program, '/usr/bin/open');
    assert.deepEqual(call.args.slice(0, 4), ['-n', '-W', bundleFolder(fake.cache), '--args']);
    assert.deepEqual(call.args.slice(4, 8), ['--seconds', '2', '--wait', '5']);
    assert.equal(call.args[8], '--out');
    assert.ok(call.args[9].startsWith(join(fake.cache, 'requests')), 'the answer file lives under the cache folder');
    assert.equal(existsSync(call.args[9]), false, 'the answer file is removed once read');
    assert.equal(plain.take.label, 'volume_up');
    assert.equal(plain.take.session, 's9');
    assert.equal(plain.take.samples.length, take.samples.length);
    assert.equal(plain.reading, undefined);
    const { model } = readSilentlyMouthedWords({ do: 'train', takes: fixture.takes.filter((t) => t.session === 's2'), words: fixture.words });
    const read = await recordHeadphoneMotion({ seconds: 2, model }, { cache: fake.cache, execFile: fake.execFile });
    assert.equal(read.reading.label, 'volume_up');
    assert.equal(read.reading.words, fixture.words.volume_up);
  } finally {
    fake.done();
  }
});

test("the reader's refusal and a check's status come back as they are", async () => {
  const refusal = standIn({ error: 'no headphone motion arrived in 5.0 s', status: { available: true, authorization: 'denied', connected: false } });
  const check = standIn({ status: { available: true, authorization: 'not-determined', connected: null, loc: 'unknown', hz: 0 } });
  try {
    const refused = await recordHeadphoneMotion({ seconds: 1 }, { cache: refusal.cache, execFile: refusal.execFile });
    assert.match(refused.error, /no headphone motion arrived/);
    assert.equal(refused.status.authorization, 'denied');
    assert.deepEqual(await recordHeadphoneMotion({ check: true }, { cache: check.cache, execFile: check.execFile }), { status: { available: true, authorization: 'not-determined', connected: null, loc: 'unknown', hz: 0 } });
    assert.deepEqual(check.calls[0].args.slice(4, 7), ['--check', '--wait', '3']);
  } finally {
    refusal.done();
    check.done();
  }
});

test('a push-to-talk take ends when its caller writes the stop file on release', async () => {
  const fake = standIn({ take: { loc: 'right', hz: 50, samples: [] }, status: { available: true, authorization: 'authorized', connected: true } });
  try {
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    const taking = recordHeadphoneMotion({ until_released: true }, { cache: fake.cache, execFile: fake.execFile, released });
    setTimeout(release, 30);
    const result = await taking;
    const args = fake.calls[0].args;
    assert.deepEqual(args.slice(4, 6), ['--until-stdin-closes', '--stop-file']);
    assert.ok(args[6].startsWith(join(fake.cache, 'requests')) && args[6].endsWith('.stop'));
    assert.equal(fake.calls[0].stopSeen, true, 'the app waited for the stop file');
    assert.equal(result.take.loc, 'right');
    assert.deepEqual(readdirSync(join(fake.cache, 'requests')), [], 'the stop file and the answer file are both removed');
  } finally {
    fake.done();
  }
});

test('a reader that wrote no answer is an error that says so', async () => {
  const fake = standIn(undefined);
  try {
    await assert.rejects(recordHeadphoneMotion({ seconds: 1 }, { cache: fake.cache, execFile: fake.execFile }), /answered nothing/);
  } finally {
    fake.done();
  }
  assert.throws(() => answerOf(''), /answered nothing/);
});

test('the built reader is kept under the BLAKE3 of its source and Info.plist', () => {
  const folder = bundleFolder('/cache');
  assert.match(folder, /^\/cache\/1f:[0-9a-f]{64}\/headphone-motion\.app$/);
  assert.equal(bundleFolder('/cache'), folder);
  assert.match(readFileSync(INFO, 'utf8'), /<key>NSMotionUsageDescription<\/key>/);
});

test('the Swift reader type-checks', { skip: !swiftc && 'needs swiftc on a Mac' }, () => {
  const done = spawnSync('/usr/bin/swiftc', ['-typecheck', SOURCE], { encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
});

test('the bundle is a working app: its Info.plist names the executable, the package type and no Dock icon', () => {
  const plist = readFileSync(INFO, 'utf8');
  assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>headphone-motion<\/string>/);
  assert.match(plist, /<key>CFBundlePackageType<\/key>\s*<string>APPL<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/);
});
