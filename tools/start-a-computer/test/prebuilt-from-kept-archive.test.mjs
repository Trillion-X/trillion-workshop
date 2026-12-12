// A program the prebuilt store does not hold is taken from the engine archive kept for its commit (the unit's source.archive), and
// kept in the store under its BLAKE3 only when that is the row's pin. These tests pack a real xz tar archive with the system's tar
// and answer the archive address from a stand-in fetch, so no network is reached.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { prebuiltBytes, sourceOf } from '../do-work/start-a-computer.mjs';

const commit = 'd'.repeat(40);
const digest = value => makeHashCodeHexFromBytes(value).slice(3);
const archive = { address: 'https://downloads.example/engine/{commit}/engine-linux.tar.xz', program: 'engine-linux/engine' };
const program = Buffer.from('a complete engine program kept in its archive\n'.repeat(64));

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'kept-archive-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'pack', 'engine-linux'), { recursive: true });
  writeFileSync(join(folder, 'pack', 'engine-linux', 'engine'), program, { mode: 0o755 });
  execFileSync('tar', ['-cJf', join(folder, 'engine.tar.xz'), '-C', join(folder, 'pack'), 'engine-linux'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const asked = [];
  const answers = (status, body = readFileSync(join(folder, 'engine.tar.xz'))) => async url => { asked.push(url); return new Response(status === 200 ? body : null, { status }); };
  return { store: join(folder, 'store'), asked, answers };
}

test('a kept archive whose program is the pinned BLAKE3 is used and kept in the store under that name', async t => {
  const f = fixture(t);
  const pinned = digest(program);
  const { bytes } = await prebuiltBytes({ commit, prebuilt: pinned, archive }, f.store, f.answers(200));
  assert.deepEqual(bytes, program);
  assert.deepEqual(f.asked, [`https://downloads.example/engine/${commit}/engine-linux.tar.xz`]);
  assert.deepEqual(readFileSync(join(f.store, pinned)), program);
  assert.deepEqual(readdirSync(f.store), [pinned], 'no partial file is left beside it');
  const again = await prebuiltBytes({ commit, prebuilt: pinned, archive }, f.store, f.answers(500));
  assert.deepEqual(again.bytes, program);
  assert.equal(f.asked.length, 1, 'a program the store holds is not fetched again');
});

test('a kept archive whose program has another BLAKE3 is refused and nothing is kept', async t => {
  const f = fixture(t);
  const other = 'e'.repeat(64);
  await assert.rejects(prebuiltBytes({ commit, prebuilt: other, archive }, f.store, f.answers(200)),
    error => error.exit === 2 && error.message.includes(`holds a program whose BLAKE3 is ${digest(program)}, not the row's ${other}`));
  assert.ok(!existsSync(f.store), 'nothing is kept');
});

test('a commit with no kept archive is refused in plain words', async t => {
  const f = fixture(t);
  await assert.rejects(prebuiltBytes({ commit, prebuilt: digest(program), archive }, f.store, f.answers(404)),
    error => error.exit === 2 && error.message.startsWith(`No engine archive is kept for commit ${commit}:`) && error.message.includes('answered 404'));
  assert.ok(!existsSync(f.store), 'nothing is kept');
});

test('an archive without the named program, or an address that cannot be read, is refused', async t => {
  const f = fixture(t);
  await assert.rejects(prebuiltBytes({ commit, prebuilt: digest(program), archive: { ...archive, program: 'engine-linux/other' } }, f.store, f.answers(200)),
    /holds no engine-linux\/other/);
  await assert.rejects(prebuiltBytes({ commit, prebuilt: digest(program), archive }, f.store, async () => { throw new Error('offline'); }),
    /could not be read from .* \(offline\)/);
  await assert.rejects(prebuiltBytes({ commit, prebuilt: digest(program), archive }, f.store, f.answers(503)), /answered 503, not 200/);
});

test('a unit with no archive still refuses a program its store lacks, and a malformed archive is refused by sourceOf', async t => {
  const f = fixture(t);
  await assert.rejects(prebuiltBytes({ commit, prebuilt: digest(program) }, f.store, f.answers(200)), /this computer has no such file/);
  assert.equal(f.asked.length, 0);
  const unit = archive => ({ unit: 'engine.service', user: 'engine', builds: '/var/lib/engine/builds', program: 'engine',
    source: { commit, prebuilt: { blake3: digest(program) }, ...(archive && { archive }) } });
  assert.deepEqual(sourceOf(unit(archive)).archive, archive);
  assert.equal(sourceOf(unit()).archive, undefined);
  for (const bad of [{ address: 'http://downloads.example/{commit}.tar.xz', program: 'engine' }, { address: 'https://downloads.example/fixed.tar.xz', program: 'engine' },
    { ...archive, program: '../engine' }, { ...archive, extra: true }, 'https://downloads.example/{commit}']) {
    assert.throws(() => sourceOf(unit(bad)), /archive needs address/);
  }
});
