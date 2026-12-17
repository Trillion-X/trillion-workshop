// tools/read-silently-mouthed-words-from-headphone-motion/test/record-headphone-motion.test.mjs
//
// The command around the motion reader, run with a stand-in reader (a small program that answers like the real one), and a
// Swift type-check of the real reader. Reading live motion needs headphones in the person's ears and their Motion grant,
// so no test does that.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INFO, SOURCE, answerOf, bundleFolder, readerArguments, recordHeadphoneMotion } from '../do-work/record-headphone-motion.mjs';
import { readSilentlyMouthedWords } from '../do-work/read-silently-mouthed-words.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/real-takes.json', import.meta.url), 'utf8'));
const swiftc = process.platform === 'darwin' && spawnSync('/usr/bin/swiftc', ['--version']).status === 0;

function standIn(body) {
  const folder = tempFolder(join(tmpdir(), 'motion-reader-test-'));
  const program = join(folder, 'headphone-motion');
  writeFileSync(program, `#!/bin/sh\n${body}\n`);
  chmodSync(program, 0o755);
  return { program, folder, done: () => rmSync(folder, { recursive: true, force: true }) };
}

test('the reader is asked for the take length and wait the request gives, and refuses lengths out of bounds', () => {
  assert.deepEqual(readerArguments({ seconds: 2, wait_seconds: 4 }), ['--seconds', '2', '--wait', '4']);
  assert.deepEqual(readerArguments({}), ['--seconds', '3', '--wait', '5']);
  assert.deepEqual(readerArguments({ check: true }), ['--check', '--wait', '3']);
  assert.throws(() => readerArguments({ seconds: 0.1 }), /seconds must be from 0.5 to 20/);
  assert.throws(() => readerArguments({ seconds: 2, wait_seconds: 99 }), /wait_seconds must be from 1 to 30/);
});

test("a take comes back with the request's label and session, and with a model it is read at once", async () => {
  const take = fixture.takes.find((t) => t.session === 's3' && t.label === 'volume_up');
  const answer = JSON.stringify({ take: { loc: 'left', hz: 50, samples: take.samples }, status: { available: true, authorization: 'authorized', connected: true, loc: 'left', hz: 50 } });
  const fake = standIn(`cat <<'EOF'\n${answer}\nEOF`);
  try {
    const plain = await recordHeadphoneMotion({ seconds: 2, label: 'volume_up', session: 's9' }, { reader: fake.program });
    assert.equal(plain.take.label, 'volume_up');
    assert.equal(plain.take.session, 's9');
    assert.equal(plain.take.samples.length, take.samples.length);
    assert.equal(plain.reading, undefined);
    const { model } = readSilentlyMouthedWords({ do: 'train', takes: fixture.takes.filter((t) => t.session === 's2'), words: fixture.words });
    const read = await recordHeadphoneMotion({ seconds: 2, model }, { reader: fake.program });
    assert.equal(read.reading.label, 'volume_up');
    assert.equal(read.reading.words, fixture.words.volume_up);
  } finally {
    fake.done();
  }
});

test("the reader's refusal and a check's status come back as they are", async () => {
  const refusal = standIn(`echo '{"error":"no headphone motion arrived in 5.0 s","status":{"available":true,"authorization":"denied","connected":false}}'`);
  const check = standIn(`echo '{"status":{"available":true,"authorization":"not-determined","connected":null,"loc":"unknown","hz":0}}'`);
  try {
    const refused = await recordHeadphoneMotion({ seconds: 1 }, { reader: refusal.program });
    assert.match(refused.error, /no headphone motion arrived/);
    assert.equal(refused.status.authorization, 'denied');
    assert.deepEqual(await recordHeadphoneMotion({ check: true }, { reader: check.program }), { status: { available: true, authorization: 'not-determined', connected: null, loc: 'unknown', hz: 0 } });
  } finally {
    refusal.done();
    check.done();
  }
});

test('a reader that prints nothing is an error that says so', () => {
  assert.throws(() => answerOf('', 'dyld: missing'), /answered nothing: dyld: missing/);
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
