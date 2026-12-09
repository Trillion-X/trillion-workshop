import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keepThePlace } from '../do-work/keep-the-place-at-the-checkout.mjs';

const PASS = join(dirname(fileURLToPath(import.meta.url)), '../do-work/keep-the-shared-checkout-current.mjs');
const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@localhost'];
const git = (cwd, args) => execFileSync('git', [...IDENTITY, '-C', cwd, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } }).trim();

function write(root, files) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
}

// A bare origin, a publisher, the shared checkout, and a stand-in for the engine's command: it prints the entry it "kept" for the
// checkout's HEAD, writes that entry to `entry`, and appends one line to `calls`. `HOLD_EDIT` names a file it edits while keeping.
function setup() {
  const base = tempFolder(join(tmpdir(), 'keep-place-'));
  const origin = join(base, 'origin.git');
  const publisher = join(base, 'publisher');
  const shared = join(base, 'shared');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, publisher], { stdio: 'pipe' });
  git(publisher, ['checkout', '-q', '-b', 'main']);
  write(publisher, { 'tools/one/a.txt': 'a\n', 'tools/two/b.txt': 'b\n', 'README.md': 'readme\n' });
  git(publisher, ['add', '-A']);
  git(publisher, ['commit', '-q', '-m', 'first']);
  git(publisher, ['push', '-q', 'origin', 'main']);
  execFileSync('git', ['clone', '-q', origin, shared], { stdio: 'pipe' });
  git(shared, ['checkout', '-q', 'main']);
  const entry = join(base, 'tool-places', 'workshop.json');
  const calls = join(base, 'calls.log');
  const command = join(base, 'engine.mjs');
  writeFileSync(command, `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
const input = JSON.parse(process.argv[4]);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const folder = input.place.at;
if (process.env.HOLD_EDIT) writeFileSync(folder + '/' + process.env.HOLD_EDIT, 'edited while keeping\\n');
const commit = process.env.ENGINE_COMMIT || execFileSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const digests_blake3 = createHash('sha256').update(commit + (process.env.DIGEST_SALT || '')).digest('hex');
mkdirSync(dirname(${JSON.stringify(entry)}), { recursive: true });
writeFileSync(${JSON.stringify(entry)}, JSON.stringify({ label: input.source, place: input.place, commit, digests_blake3 }));
process.stdout.write('kept\\n' + JSON.stringify({ source: input.source, place: input.place, commit, digests_blake3, sealed: process.env.ENGINE_UNSEALED ? false : true }) + '\\n');
`);
  chmodSync(command, 0o755);
  return { base, origin, publisher, shared, entry, calls, command };
}

const publish = (env, files, message) => {
  write(env.publisher, files);
  git(env.publisher, ['add', '-A']);
  git(env.publisher, ['commit', '-q', '-m', message]);
  git(env.publisher, ['push', '-q', 'origin', 'main']);
  git(env.shared, ['pull', '-q', '--ff-only', 'origin', 'main']);
};
const head = (env) => git(env.shared, ['rev-parse', 'HEAD']);
const callCount = (env) => (existsSync(env.calls) ? readFileSync(env.calls, 'utf8').split('\n').filter(Boolean).length : 0);
const options = (env, more = {}) => ({ command: env.command, entry: env.entry, origin: head(env), ...more });
const record = (env) => JSON.parse(readFileSync(join(env.shared, '.git', 'keep-the-shared-checkout-current.place.json'), 'utf8'));

test('a clean checkout at origin/main is kept: the engine is asked once, with the declared folder and the name the entry gives', () => {
  const env = setup();
  const result = keepThePlace(env.shared, options(env));
  assert.equal(result.outcome, 'kept');
  assert.equal(result.kept.commit, head(env));
  assert.equal(callCount(env), 1);
  const [operation, name, input] = JSON.parse(readFileSync(env.calls, 'utf8').split('\n')[0]);
  assert.deepEqual([operation, name], ['run-an-engine-operation', 'tools:place']);
  assert.deepEqual(JSON.parse(input), { source: 'workshop', place: { at: env.shared } });
  assert.equal(record(env).outcome, 'kept');
  assert.equal(record(env).kept.digest, JSON.parse(readFileSync(env.entry, 'utf8')).digests_blake3);
});

test('a checkout already kept at this commit is not kept again', () => {
  const env = setup();
  keepThePlace(env.shared, options(env));
  const again = keepThePlace(env.shared, options(env));
  assert.equal(again.outcome, 'already-kept');
  assert.equal(callCount(env), 1);
});

test('an entry the engine changed since (another digest) is kept again', () => {
  const env = setup();
  keepThePlace(env.shared, options(env));
  writeFileSync(env.entry, JSON.stringify({ label: 'workshop', place: { at: env.shared }, commit: head(env), digests_blake3: 'f'.repeat(64) }));
  assert.equal(keepThePlace(env.shared, options(env)).outcome, 'kept');
  assert.equal(callCount(env), 2);
});

test('a new commit on a clean checkout is kept at the new commit', () => {
  const env = setup();
  keepThePlace(env.shared, options(env));
  publish(env, { 'tools/one/a.txt': 'a two\n' }, 'second');
  const result = keepThePlace(env.shared, options(env));
  assert.equal(result.outcome, 'kept');
  assert.equal(result.kept.commit, head(env));
  assert.equal(callCount(env), 2);
});

test('a changed, a deleted, a staged and an untracked path under tools hold the checkout back, each named, and nothing is kept', () => {
  const env = setup();
  write(env.shared, { 'tools/one/a.txt': 'mine\n', 'tools/three/new.txt': 'new\n' });
  execFileSync('rm', [join(env.shared, 'tools/two/b.txt')]);
  const result = keepThePlace(env.shared, options(env));
  assert.equal(result.outcome, 'held-back');
  assert.deepEqual(record(env).held_back, { count: 3, paths: ['tools/one/a.txt', 'tools/three/new.txt', 'tools/two/b.txt'] });
  assert.equal(callCount(env), 0);
  git(env.shared, ['checkout', '-q', '--', 'tools']);
  git(env.shared, ['clean', '-fdq', 'tools']);
  write(env.shared, { 'tools/one/a.txt': 'staged\n' });
  git(env.shared, ['add', 'tools/one/a.txt']);
  assert.equal(keepThePlace(env.shared, options(env)).outcome, 'held-back');
  assert.equal(callCount(env), 0);
});

test('an edit outside tools does not hold the checkout back', () => {
  const env = setup();
  write(env.shared, { 'README.md': 'mine\n', 'elsewhere.txt': 'x\n' });
  assert.equal(keepThePlace(env.shared, options(env)).outcome, 'kept');
});

test('only the first 20 held-back paths are recorded, with the whole count', () => {
  const env = setup();
  write(env.shared, Object.fromEntries(Array.from({ length: 25 }, (_, n) => [`tools/many/f${String(n).padStart(2, '0')}.txt`, 'x\n'])));
  keepThePlace(env.shared, options(env));
  assert.equal(record(env).held_back.count, 25);
  assert.equal(record(env).held_back.paths.length, 20);
});

test('a checkout whose HEAD is not origin/main is held back', () => {
  const env = setup();
  const result = keepThePlace(env.shared, options(env, { origin: 'a'.repeat(40) }));
  assert.equal(result.outcome, 'held-back');
  assert.equal(result.why, 'HEAD is not origin/main');
  assert.equal(callCount(env), 0);
});

test('the same held-back paths do not rewrite the record', () => {
  const env = setup();
  write(env.shared, { 'tools/one/a.txt': 'mine\n' });
  keepThePlace(env.shared, options(env, { now: new Date('2026-12-09T15:00:00Z') }));
  keepThePlace(env.shared, options(env, { now: new Date('2026-12-09T15:05:00Z') }));
  assert.equal(record(env).at, '2026-12-09T15:00:00.000Z');
});

test('an entry that names another folder is refused, and the engine is not asked', () => {
  const env = setup();
  mkdirSync(dirname(env.entry), { recursive: true });
  writeFileSync(env.entry, JSON.stringify({ label: 'workshop', place: { at: env.base }, commit: head(env), digests_blake3: 'a'.repeat(64) }));
  const result = keepThePlace(env.shared, options(env));
  assert.equal(result.outcome, 'refused');
  assert.match(result.why, /not at the declared checkout/);
  assert.equal(callCount(env), 0);
});

test('an engine answer for another commit, or unsealed, is refused', () => {
  const env = setup();
  process.env.ENGINE_COMMIT = 'b'.repeat(40);
  try {
    assert.equal(keepThePlace(env.shared, options(env)).outcome, 'refused');
  } finally {
    delete process.env.ENGINE_COMMIT;
  }
  process.env.ENGINE_UNSEALED = '1';
  try {
    assert.match(keepThePlace(env.shared, options(env)).why, /unsealed/);
  } finally {
    delete process.env.ENGINE_UNSEALED;
  }
  assert.notEqual(record(env).outcome, 'kept');
});

test('a path edited while the engine read the code is held back, not recorded as kept', () => {
  const env = setup();
  process.env.HOLD_EDIT = 'tools/one/a.txt';
  try {
    const result = keepThePlace(env.shared, options(env));
    assert.equal(result.outcome, 'held-back');
    assert.deepEqual(record(env).held_back.paths, ['tools/one/a.txt']);
  } finally {
    delete process.env.HOLD_EDIT;
  }
});

test('a pin is passed to the engine as given', () => {
  const env = setup();
  keepThePlace(env.shared, options(env, { pin: 'the-pin', packages: 'tools' }));
  const words = JSON.parse(readFileSync(env.calls, 'utf8').split('\n')[0]);
  assert.equal(words[words.indexOf('--address') + 1], '@tools');
  assert.equal(words[words.indexOf('--pin') + 1], 'the-pin');
});

test('the pass on the command line keeps the place when it ends clean, and only then', () => {
  const env = setup();
  const run = () => JSON.parse(execFileSync(process.execPath, [PASS, '--root', env.shared, '--keep-place-command', env.command, '--keep-place-entry', env.entry], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
  const first = run();
  assert.equal(first.outcome === 'ran' || first.outcome === 'current', true);
  assert.equal(first.place.outcome, 'kept');
  assert.equal(run().place.outcome, 'already-kept');
  write(env.shared, { 'tools/one/a.txt': 'mine\n' });
  const dirty = run();
  assert.equal(dirty.place.outcome, 'held-back');
  assert.deepEqual(dirty.place.held_back.paths, ['tools/one/a.txt']);
  assert.equal(callCount(env), 1);
});

test('the pass on the command line without the keeping arguments keeps nothing', () => {
  const env = setup();
  const result = JSON.parse(execFileSync(process.execPath, [PASS, '--root', env.shared], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
  assert.equal('place' in result, false);
  assert.equal(callCount(env), 0);
});
