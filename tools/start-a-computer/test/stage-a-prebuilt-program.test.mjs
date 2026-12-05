// Staging may add verified immutable bytes, but it must not select a slot. These tests run the actual remote shell words
// against isolated local folders: a fake filesystem would not establish no-clobber publication or concurrent-copy safety.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { blake3 } from '@noble/hashes/blake3.js';
import { sourceOf, stagePrebuilt } from '../do-work/start-a-computer.mjs';

const commit = 'c'.repeat(40);
const incumbent = 'a'.repeat(40);
const previousStandby = 'b'.repeat(40);
const bytes = Buffer.from('a complete program built elsewhere\n'.repeat(64));
const digest = value => Buffer.from(blake3(value)).toString('hex');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const shellOptions = { skip: process.platform !== 'linux' && 'the remote commands require GNU/Linux file utilities', timeout: 15000 };
const failure = code => Object.assign(new Error(`remote shell exit ${code}`), { code });

function fixture(t, { raw = false } = {}) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'stage-prebuilt-')));
  const store = join(folder, 'store'), builds = join(folder, 'builds');
  mkdirSync(store);
  mkdirSync(builds);
  const unit = { unit: 'engine-b.service', user: userInfo().username, builds, program: 'engine', current: 'current-b',
    source: { commit, prebuilt: { blake3: digest(bytes) } } };
  writeFileSync(join(store, digest(bytes)), bytes);
  for (const [current, release] of [['current-a', incumbent], ['current-b', previousStandby]]) {
    mkdirSync(join(builds, release));
    writeFileSync(join(builds, release, 'engine'), `old ${release}\n`, { mode: 0o755 });
    symlinkSync(release, join(builds, current));
  }
  const unitFile = join(folder, 'engine-b.service');
  writeFileSync(unitFile, '[Service]\nExecStart=existing-slot-command\n');
  const children = new Set(), said = [];
  t.after(() => {
    for (const child of children) { child.stdin.destroy(); child.kill('SIGTERM'); }
    rmSync(folder, { recursive: true, force: true });
  });
  const snapshot = () => ({
    selections: ['current-a', 'current-b'].map(name => {
      const path = join(builds, name);
      try {
        const stat = lstatSync(path);
        return { name, target: readlinkSync(path), ino: stat.ino, mtimeMs: stat.mtimeMs };
      } catch (error) { if (error.code === 'ENOENT') return { name, absent: true }; throw error; }
    }),
    service: readFileSync(unitFile, 'utf8'),
    incumbent: readFileSync(join(builds, incumbent, 'engine'), 'utf8'),
    standby: readFileSync(join(builds, previousStandby, 'engine'), 'utf8'),
  });
  const before = snapshot();
  const machine = { address: 'local-isolated-test-only' };
  const f = { folder, store, builds, unit, source: sourceOf(unit), machine, said, children, before, snapshot,
    at: join(builds, commit), path: join(builds, commit, 'engine'), onTransfer: null };
  f.temps = () => existsSync(f.at) ? readdirSync(f.at).filter(name => name.startsWith('.engine.stage.')).sort() : [];
  f.unchanged = () => assert.deepEqual(snapshot(), before, 'staging leaves both selections, prior programs and service file unchanged');
  f.run = async (target, command, input) => {
    assert.equal(target, machine);
    said.push({ command, input });
    if (raw && command === 'command -v zstd >/dev/null || exit 3') throw failure(3);
    return new Promise((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'], env: f.env ?? process.env });
      children.add(child);
      const out = [], err = [];
      child.stdout.on('data', data => out.push(data));
      child.stderr.on('data', data => err.push(data));
      // Refusals may close stdin before the whole offered program is consumed. The process exit is the result to check.
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        children.delete(child);
        const stdout = Buffer.concat(out).toString(), stderr = Buffer.concat(err).toString();
        if (code === 0) resolve(stdout);
        else reject(Object.assign(new Error(`remote shell exited ${code ?? signal}: ${stderr}`), { code, signal, stdout, stderr }));
      });
      if (input !== undefined && f.onTransfer) f.onTransfer(child, Buffer.from(input));
      else child.stdin.end(input);
    });
  };
  f.stage = (source = f.source) => stagePrebuilt(machine, source, f.run, store);
  return f;
}

async function until(check) {
  for (let attempts = 0; attempts < 400; attempts++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('the local copy did not reach the expected staging boundary');
}

test('missing or misnamed local bytes refuse before contacting the computer', async t => {
  const f = fixture(t);
  const missing = '0'.repeat(64);
  await assert.rejects(f.stage({ ...f.source, prebuilt: missing }), /has no such file/);
  writeFileSync(join(f.store, missing), bytes);
  await assert.rejects(f.stage({ ...f.source, prebuilt: missing }), /not the row's/);
  assert.equal(f.said.length, 0);
  assert.equal(existsSync(f.at), false);
  f.unchanged();
});

for (const raw of [false, true]) {
  test(`a ${raw ? 'raw' : 'compressed when available'} transfer publishes exact executable bytes without selecting a slot`, shellOptions, async t => {
    const f = fixture(t, { raw });
    const result = await f.stage();
    assert.deepEqual(result, { commit, blake3: digest(bytes), sha256: sha256(bytes), placed: true });
    assert.deepEqual(readFileSync(f.path), bytes);
    assert.equal(statSync(f.path).mode & 0o777, 0o755);
    assert.equal(statSync(f.path).uid, userInfo().uid);
    assert.equal(realpathSync(f.path), f.path);
    assert.deepEqual(f.temps(), [], 'the unique transfer file is removed after publication');
    assert.equal(f.said.filter(item => item.input !== undefined).length, 1);
    f.unchanged();
  });
}

test('a resident exact executable is reused without transfer, chmod, replacement or selection', shellOptions, async t => {
  const f = fixture(t);
  mkdirSync(f.at);
  writeFileSync(f.path, bytes, { mode: 0o751 });
  const before = statSync(f.path);
  assert.deepEqual(await f.stage(), { commit, blake3: digest(bytes), sha256: sha256(bytes), placed: false });
  const after = statSync(f.path);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.mode, before.mode, 'an exact executable is inspected, not repaired');
  assert.equal(f.said.length, 1);
  assert.equal(f.said[0].input, undefined);
  assert.deepEqual(f.temps(), []);
  f.unchanged();
});

test('staging also leaves a previously absent current link absent', shellOptions, async t => {
  const f = fixture(t, { raw: true });
  rmSync(join(f.builds, 'current-b'));
  const before = f.snapshot();
  await f.stage();
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(readFileSync(f.path), bytes);
});

test('an occupied immutable path must be a canonical regular executable with these exact bytes', shellOptions, async t => {
  for (const kind of ['different bytes', 'nonexecutable bytes', 'directory', 'symlink to correct bytes', 'dangling symlink']) {
    await t.test(kind, async sub => {
      const f = fixture(sub, { raw: true });
      mkdirSync(f.at);
      const other = join(f.folder, 'other-program');
      writeFileSync(other, bytes, { mode: 0o755 });
      if (kind === 'different bytes') writeFileSync(f.path, 'another release\n', { mode: 0o755 });
      if (kind === 'nonexecutable bytes') writeFileSync(f.path, bytes, { mode: 0o644 });
      if (kind === 'directory') mkdirSync(f.path);
      if (kind === 'symlink to correct bytes') symlinkSync(other, f.path);
      if (kind === 'dangling symlink') symlinkSync(join(f.folder, 'missing'), f.path);
      const prior = lstatSync(f.path);
      await assert.rejects(f.stage(), error => error.code === 2);
      assert.equal(lstatSync(f.path).ino, prior.ino, 'the occupied destination is not replaced');
      assert.equal(lstatSync(f.path).mode, prior.mode, 'the destination is not chmodded into acceptance');
      if (kind === 'different bytes') assert.equal(readFileSync(f.path, 'utf8'), 'another release\n');
      if (kind === 'symlink to correct bytes') assert.equal(readlinkSync(f.path), other);
      if (kind === 'dangling symlink') assert.equal(readlinkSync(f.path), join(f.folder, 'missing'));
      assert.deepEqual(readFileSync(other), bytes);
      assert.equal(f.said.length, 1, 'refusal precedes transfer and destination creation');
      assert.deepEqual(f.temps(), []);
      f.unchanged();
    });
  }
});

test('a symlinked or noncanonical builds path is refused before artifact writes', shellOptions, async t => {
  for (const kind of ['builds symlink', 'ancestor symlink', 'noncanonical path', 'missing builds']) {
    await t.test(kind, async sub => {
      const f = fixture(sub, { raw: true });
      let builds;
      if (kind === 'builds symlink') {
        builds = join(f.folder, 'alias');
        symlinkSync(f.builds, builds);
      } else if (kind === 'ancestor symlink') {
        const alias = join(f.folder, 'parent-alias');
        symlinkSync(f.folder, alias);
        builds = join(alias, 'builds');
      } else if (kind === 'noncanonical path') builds = `${f.builds}/../builds`;
      else builds = join(f.folder, 'absent-builds');
      await assert.rejects(f.stage({ ...f.source, builds }), error => error.code === 2);
      assert.equal(existsSync(f.at), false);
      assert.equal(f.said.length, 1);
      f.unchanged();
    });
  }
});

test('a commit directory cannot redirect publication through a symlink or regular file', shellOptions, async t => {
  for (const kind of ['directory symlink', 'dangling symlink', 'regular file']) {
    await t.test(kind, async sub => {
      const f = fixture(sub, { raw: true });
      const destination = join(f.folder, 'other-destination');
      mkdirSync(destination);
      if (kind === 'directory symlink') symlinkSync(destination, f.at);
      if (kind === 'dangling symlink') symlinkSync(join(f.folder, 'absent-directory'), f.at);
      if (kind === 'regular file') writeFileSync(f.at, 'keep this file\n');
      const prior = lstatSync(f.at);
      await assert.rejects(f.stage(), error => error.code === 2);
      assert.equal(lstatSync(f.at).ino, prior.ino);
      assert.deepEqual(readdirSync(destination), []);
      assert.equal(f.said.length, 1);
      f.unchanged();
    });
  }
});

for (const raw of [false, true]) {
  test(`a cut-off ${raw ? 'raw' : 'compressed when available'} transfer is cleaned up without publishing`, shellOptions, async t => {
    const f = fixture(t, { raw });
    f.onTransfer = (child, input) => child.stdin.end(input.subarray(0, Math.floor(input.length / 2)));
    await assert.rejects(f.stage(), error => error.code === 1);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(f.temps(), [], 'the EXIT trap removes the unfinished unique file');
    f.unchanged();
    f.onTransfer = null;
    assert.equal((await f.stage()).placed, true, 'the refused transfer leaves no poisoned immutable destination');
    assert.deepEqual(readFileSync(f.path), bytes);
    f.unchanged();
  });
}

test('two copies have distinct temporary files and the second cannot replace the first publication', shellOptions, async t => {
  const f = fixture(t, { raw: true });
  mkdirSync(f.at);
  const transfers = [];
  f.onTransfer = (child, input) => transfers.push({ child, input });
  const first = f.stage(), second = f.stage();
  const outcomes = Promise.allSettled([first, second]);
  await until(() => transfers.length === 2 && f.temps().length === 2);
  const temporary = f.temps();
  assert.notEqual(temporary[0], temporary[1]);
  assert.notEqual(statSync(join(f.at, temporary[0])).ino, statSync(join(f.at, temporary[1])).ino);
  assert.equal(existsSync(f.path), false, 'neither partial file is a published program');
  transfers[0].child.stdin.end(transfers[0].input);
  await until(() => existsSync(f.path) && f.temps().length === 1);
  const published = statSync(f.path).ino;
  assert.deepEqual(readFileSync(f.path), bytes);
  transfers[1].child.stdin.end(transfers[1].input);
  const settled = await outcomes;
  assert.deepEqual(settled.map(result => result.status), ['fulfilled', 'fulfilled']);
  assert.equal(statSync(f.path).ino, published, 'the second ln is no-clobber, even for equal bytes');
  assert.deepEqual(readFileSync(f.path), bytes);
  assert.deepEqual(f.temps(), []);
  f.unchanged();
  f.onTransfer = null;
  assert.equal((await f.stage()).placed, false);
});

test('a concurrent different program for the same commit cannot overwrite the first verified publication', shellOptions, async t => {
  const f = fixture(t, { raw: true });
  mkdirSync(f.at);
  const otherBytes = Buffer.from('a different program for the same source commit\n'.repeat(64));
  const otherDigest = digest(otherBytes);
  writeFileSync(join(f.store, otherDigest), otherBytes);
  const transfers = [];
  f.onTransfer = (child, input) => transfers.push({ child, input });
  const first = f.stage(), second = f.stage({ ...f.source, prebuilt: otherDigest });
  const outcomes = Promise.allSettled([first, second]);
  await until(() => transfers.length === 2 && f.temps().length === 2);
  const winner = transfers.find(transfer => transfer.input.equals(bytes));
  const loser = transfers.find(transfer => transfer.input.equals(otherBytes));
  assert.ok(winner && loser);
  winner.child.stdin.end(winner.input);
  await first;
  const published = statSync(f.path).ino;
  loser.child.stdin.end(loser.input);
  const settled = await outcomes;
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[1].reason.code, 2);
  assert.equal(statSync(f.path).ino, published);
  assert.deepEqual(readFileSync(f.path), bytes);
  assert.deepEqual(f.temps(), []);
  f.unchanged();
});

test('simultaneous creation of an absent commit directory admits both identical publishers without replacing either publication', shellOptions, async t => {
  const f = fixture(t, { raw: true }), bin = join(f.folder, 'bin'), gate = join(f.folder, 'mkdir-gate');
  mkdirSync(bin); mkdirSync(gate);
  // Hold both actual mkdir calls before either reaches the filesystem. Both shells have already observed absence, so one
  // must lose mkdir and then admit the canonical directory created by the other, without changing its existing metadata.
  const realMkdir = existsSync('/usr/bin/mkdir') ? '/usr/bin/mkdir' : '/bin/mkdir';
  writeFileSync(join(bin, 'mkdir'), `#!/bin/sh\nset -e\nmarker=$(mktemp '${gate}/entered.XXXXXX')\nn=0\nwhile :; do\n set -- '${gate}'/entered.*\n [ "$#" -eq 2 ] && break\n n=$((n + 1)); [ "$n" -lt 1000 ] || exit 1\n sleep 0.005\ndone\nexec '${realMkdir}' -- '${f.at}'\n`, { mode: 0o755 });
  f.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const transfers = [];
  f.onTransfer = (child, input) => transfers.push({ child, input });
  const outcomes = Promise.allSettled([f.stage(), f.stage()]);
  await until(() => transfers.length === 2 && f.temps().length === 2);
  assert.equal(readdirSync(gate).length, 2, 'both real mkdir calls were forced through the absence race');
  transfers[0].child.stdin.end(transfers[0].input);
  await until(() => existsSync(f.path) && f.temps().length === 1);
  const published = statSync(f.path).ino;
  transfers[1].child.stdin.end(transfers[1].input);
  const settled = await outcomes;
  assert.deepEqual(settled.map(result => result.status), ['fulfilled', 'fulfilled']);
  assert.equal(statSync(f.path).ino, published);
  assert.deepEqual(readFileSync(f.path), bytes);
  assert.deepEqual(f.temps(), []);
  f.unchanged();
});

test('a destination inserted after inspection is not followed or replaced at publication', shellOptions, async t => {
  for (const kind of ['symlink', 'directory', 'different bytes']) {
    await t.test(kind, async sub => {
      const f = fixture(sub, { raw: true });
      const other = join(f.folder, 'other-program');
      writeFileSync(other, 'keep the external bytes\n', { mode: 0o755 });
      let stream;
      f.onTransfer = (child, input) => { stream = { child, input }; };
      const pending = f.stage();
      const outcome = Promise.allSettled([pending]);
      await until(() => stream && f.temps().length === 1);
      if (kind === 'symlink') symlinkSync(other, f.path);
      if (kind === 'directory') mkdirSync(f.path);
      if (kind === 'different bytes') writeFileSync(f.path, 'race winner\n', { mode: 0o755 });
      const inserted = lstatSync(f.path);
      stream.child.stdin.end(stream.input);
      const [result] = await outcome;
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.code, 2);
      assert.equal(lstatSync(f.path).ino, inserted.ino);
      if (kind === 'symlink') assert.equal(readlinkSync(f.path), other);
      if (kind === 'directory') assert.deepEqual(readdirSync(f.path), []);
      if (kind === 'different bytes') assert.equal(readFileSync(f.path, 'utf8'), 'race winner\n');
      assert.equal(readFileSync(other, 'utf8'), 'keep the external bytes\n');
      assert.deepEqual(f.temps(), []);
      f.unchanged();
    });
  }
});
