import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { historyVersions, keepCurrent, workingFingerprint } from '../do-work/keep-the-shared-checkout-current.mjs';

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@localhost'];
const git = (cwd, args) => execFileSync('git', [...IDENTITY, '-C', cwd, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } }).trim();
const OLD = new Date(Date.now() - 10 * 60_000);
const LATER = () => new Date(Date.now() + 10 * 60_000);

// A bare origin, a publisher that pushes to it, and the shared checkout that follows it.
function setup() {
  const base = tempFolder(join(tmpdir(), 'keep-current-'));
  const origin = join(base, 'origin.git');
  const publisher = join(base, 'publisher');
  const shared = join(base, 'shared');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, publisher], { stdio: 'pipe' });
  git(publisher, ['checkout', '-q', '-b', 'main']);
  const files = { 'a.txt': 'a one\n', 'b.txt': 'b one\n', 'gone.txt': 'gone\n', 'clean-gone.txt': 'clean gone\n', 'dirty-gone.txt': 'dirty gone\n' };
  write(publisher, files);
  git(publisher, ['add', '-A']);
  git(publisher, ['commit', '-q', '-m', 'first']);
  git(publisher, ['push', '-q', 'origin', 'main']);
  execFileSync('git', ['clone', '-q', origin, shared], { stdio: 'pipe' });
  git(shared, ['checkout', '-q', 'main']);
  for (const p of Object.keys(files)) age(join(shared, p));
  return { base, origin, publisher, shared };
}

function write(root, files) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    if (text === null) continue;
    writeFileSync(join(root, p), text);
  }
}

function age(path) {
  utimesSync(path, OLD, OLD);
}

function publish(env, changes, message) {
  for (const [p, text] of Object.entries(changes)) {
    if (text === null) git(env.publisher, ['rm', '-q', p]);
    else write(env.publisher, { [p]: text });
  }
  git(env.publisher, ['add', '-A']);
  git(env.publisher, ['commit', '-q', '-m', message]);
  git(env.publisher, ['push', '-q', 'origin', 'main']);
  return git(env.publisher, ['rev-parse', 'HEAD']);
}

const read = (env, p) => readFileSync(join(env.shared, p), 'utf8');

test('a dirty file that origin also changes is kept, and the rest moves to origin', () => {
  const env = setup();
  publish(env, { 'a.txt': 'a origin\n', 'b.txt': 'b origin\n' }, 'change a and b');
  write(env.shared, { 'a.txt': 'a mine\n' });
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.equal(result.outcome, 'ran');
  assert.equal(read(env, 'a.txt'), 'a mine\n');
  assert.equal(read(env, 'b.txt'), 'b origin\n');
  assert.deepEqual(result.updated, ['b.txt']);
  assert.equal(result.kept.find((k) => k.path === 'a.txt').why, 'changed here; origin changed it too');
  assert.equal(result.behind_after, 0);
  assert.equal(result.rescue_ref !== null, true);
  assert.equal(git(env.shared, ['rev-parse', 'HEAD']), git(env.shared, ['rev-parse', 'origin/main']));
});

test('an untracked file that origin now adds is kept and origin version is not written over it', () => {
  const env = setup();
  publish(env, { 'new.txt': 'origin new\n' }, 'add new');
  write(env.shared, { 'new.txt': 'my new\n' });
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.equal(read(env, 'new.txt'), 'my new\n');
  const kept = result.kept.find((k) => k.path === 'new.txt');
  assert.match(kept.why, /origin adds this path too/);
  assert.equal(result.behind_after, 0);
});

test('a dirty file that origin deletes is kept', () => {
  const env = setup();
  publish(env, { 'dirty-gone.txt': null }, 'delete dirty-gone');
  write(env.shared, { 'dirty-gone.txt': 'my edit\n' });
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.equal(read(env, 'dirty-gone.txt'), 'my edit\n');
  assert.equal(result.kept.find((k) => k.path === 'dirty-gone.txt').why, 'changed here; origin deleted it');
  assert.equal(result.removal_entries.length, 0);
});

test('a clean file that origin deletes is named with its removal proof and left on disk', () => {
  const env = setup();
  publish(env, { 'clean-gone.txt': null }, 'delete clean-gone');
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.equal(readFileSync(join(env.shared, 'clean-gone.txt'), 'utf8'), 'clean gone\n');
  assert.equal(result.removal_entries.length, 1);
  const entry = result.removal_entries[0];
  assert.equal(entry.path, join(env.shared, 'clean-gone.txt'));
  assert.equal(entry.size, 'clean gone\n'.length);
  assert.equal(entry.origin.repo, env.shared);
  assert.equal(entry.origin.path, 'clean-gone.txt');
  // The commit holds the file's bytes: disk-guard reads this blob itself and compares it with the file.
  assert.equal(execFileSync('git', ['-C', env.shared, 'show', `${entry.origin.commit}:clean-gone.txt`], { encoding: 'utf8' }), 'clean gone\n');
  assert.deepEqual(JSON.parse(readFileSync(join(env.shared, '.git', 'keep-the-shared-checkout-current.removal.json'), 'utf8')), result.removal_entries);
});

for (const where of ['lane-clone', 'lane/work/deeper/clone']) test(`a repository nested in an untracked folder (${where}) costs the pass no git status inside it`, () => {
  const env = setup();
  const nested = join(env.shared, where);
  mkdirSync(nested, { recursive: true });
  execFileSync('git', ['-C', nested, 'init', '-q', '-b', 'main']);
  writeFileSync(join(nested, 'a.txt'), 'in the nested repository\n');
  execFileSync('git', ['-C', nested, 'add', '.']);
  execFileSync('git', ['-C', nested, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'nested']);
  // The first pass puts the nested repository into the pass's private index as one entry; git asks it for its state on every
  // later pass that adds the working tree.
  publish(env, { 'first.txt': 'first\n' }, 'a first commit');
  keepCurrent(env.shared, { now: LATER() });
  // git's own trace of every process it starts, written by a pass run as its own process (the tool strips GIT_* variables from the
  // environment it gives git, so the trace is switched on in the home folder's git config): `git add` asks a nested repository for
  // its state by starting `git status` itself, which a `git` put first on PATH never sees (Dec 9 2026: four nested clones kept a
  // pass inside `add -A` for 19 minutes).
  const home = join(env.base, 'home');
  const trace = join(home, 'git-trace.json');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.gitconfig'), `[trace2]\n\teventTarget = ${trace}\n[user]\n\tname = t\n\temail = t@t\n`);
  publish(env, { 'later.txt': 'later\n' }, 'a later commit');
  const tool = new URL('../do-work/keep-the-shared-checkout-current.mjs', import.meta.url).pathname;
  execFileSync(process.execPath, ['--no-warnings', tool, '--root', env.shared], { env: { PATH: process.env.PATH, HOME: home }, stdio: 'pipe' });
  const calls = existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter((line) => line.includes('"status","--porcelain=2"') && line.includes('"-uno"')) : [];
  assert.deepEqual(calls, []);
});

test('HEAD moving during the pass stops it, and the rescue ref keeps the working state', () => {
  const env = setup();
  publish(env, { 'b.txt': 'b origin\n' }, 'change b');
  write(env.shared, { 'a.txt': 'a mine\n' });
  const result = keepCurrent(env.shared, {
    now: LATER(),
    beforeReset: () => git(env.shared, ['commit', '-q', '--allow-empty', '-m', 'someone else']),
  });
  assert.equal(result.outcome, 'stopped');
  assert.equal(read(env, 'a.txt'), 'a mine\n');
  assert.equal(read(env, 'b.txt'), 'b one\n');
  assert.notEqual(git(env.shared, ['rev-parse', 'HEAD']), git(env.shared, ['rev-parse', 'origin/main']));
  assert.equal(git(env.shared, ['show', `${result.rescue_ref}:a.txt`]), 'a mine');
});

test('a fetch by another process during the pass does not carry HEAD past the commit the pass classified', () => {
  // Dec 9 2026: a pass takes minutes, and other processes fetch while it reads files. `reset --mixed origin/main` took the name at
  // reset time, so a path origin added in between was in the index and written by nobody.
  const env = setup();
  const first = publish(env, { 'first-new.txt': 'first\n' }, 'add first');
  const second = [];
  const result = keepCurrent(env.shared, {
    now: LATER(),
    beforeReset: () => {
      second.push(publish(env, { 'second-new.txt': 'second\n' }, 'add second'));
      git(env.shared, ['fetch', '-q', 'origin']);
    },
  });
  assert.equal(result.outcome, 'ran');
  assert.equal(result.origin, first);
  assert.equal(git(env.shared, ['rev-parse', 'HEAD']), first);
  assert.equal(read(env, 'first-new.txt'), 'first\n');
  assert.equal(git(env.shared, ['status', '--porcelain']), '');
  assert.equal(result.behind_after, 1);
  keepCurrent(env.shared, { now: LATER() });
  assert.equal(git(env.shared, ['rev-parse', 'HEAD']), second[0]);
  assert.equal(read(env, 'second-new.txt'), 'second\n');
  assert.equal(git(env.shared, ['status', '--porcelain']), '');
});

test('a new file on origin with a loose identical copy on disk is on disk and clean after the move', () => {
  const env = setup();
  publish(env, { 'tools/new/part.json': '{"loose":"copy"}\n' }, 'add new tool');
  write(env.shared, { 'tools/new/part.json': '{"loose":"copy"}\n' });
  age(join(env.shared, 'tools/new/part.json'));
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.equal(result.outcome, 'ran');
  assert.equal(read(env, 'tools/new/part.json'), '{"loose":"copy"}\n');
  assert.deepEqual(result.removal_entries, []);
  assert.equal(git(env.shared, ['status', '--porcelain']), '');
});

test('a tracked path missing from disk, with the bytes HEAD and origin share, is written by the next pass', () => {
  // The state a skewed move left: the index holds the path, nothing wrote it, and it read as "deleted here" for ever.
  const env = setup();
  publish(env, { 'tools/new/part.json': 'new\n' }, 'add new tool');
  git(env.shared, ['fetch', '-q', 'origin']);
  git(env.shared, ['reset', '-q', '--mixed', 'origin/main']);
  assert.equal(existsSync(join(env.shared, 'tools/new/part.json')), false);
  assert.equal(git(env.shared, ['status', '--porcelain']), 'D tools/new/part.json');
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.deepEqual(result.updated, ['tools/new/part.json']);
  assert.equal(read(env, 'tools/new/part.json'), 'new\n');
  assert.equal(git(env.shared, ['status', '--porcelain']), '');
});

const asPlain = (versions) => JSON.stringify([...versions].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, blobs]) => [p, [...blobs].sort(([a], [b]) => (a < b ? -1 : 1))]));

test('the history a pass kept is extended by the commits after it and equals a full read', () => {
  // Dec 9 2026: reading all 6,655 commits with --raw took 3 min 33 s at load 26 for 20 new ones.
  const env = setup();
  const file = join(env.base, 'history.json');
  publish(env, { 'a.txt': 'a two\n', 'new.txt': 'n one\n' }, 'second');
  git(env.shared, ['fetch', '-q', 'origin']);
  const first = historyVersions(env.shared, 'origin/main', file);
  assert.equal(readFileSync(file, 'utf8').includes(git(env.shared, ['rev-parse', 'origin/main'])), true);
  // A path only the kept map holds survives the extension: the old commits were not read again.
  const kept = JSON.parse(readFileSync(file, 'utf8'));
  kept.versions['only-in-the-kept-map'] = [['1'.repeat(40), 'a'.repeat(40)]];
  writeFileSync(file, JSON.stringify(kept));
  publish(env, { 'a.txt': 'a three\n', 'gone.txt': null, 'new.txt': 'n two\n' }, 'third');
  git(env.shared, ['fetch', '-q', 'origin']);
  const extended = historyVersions(env.shared, 'origin/main', file);
  assert.equal(extended.has('only-in-the-kept-map'), true);
  extended.delete('only-in-the-kept-map');
  const full = historyVersions(env.shared, 'origin/main', join(env.base, 'no-history-yet.json'));
  assert.equal(asPlain(extended), asPlain(full));
  assert.equal(asPlain(first) === asPlain(full), false);
  const again = historyVersions(env.shared, 'origin/main', file);
  again.delete('only-in-the-kept-map');
  assert.equal(asPlain(again), asPlain(full));
});

test('a kept history built to a commit that is not an ancestor is read again in full', () => {
  const env = setup();
  const file = join(env.base, 'history.json');
  publish(env, { 'a.txt': 'a two\n' }, 'second');
  git(env.shared, ['fetch', '-q', 'origin']);
  historyVersions(env.shared, 'origin/main', file);
  git(env.publisher, ['reset', '-q', '--hard', 'HEAD~1']);
  write(env.publisher, { 'a.txt': 'a other\n' });
  git(env.publisher, ['add', '-A']);
  git(env.publisher, ['commit', '-q', '-m', 'rewritten second']);
  git(env.publisher, ['push', '-q', '-f', 'origin', 'main']);
  git(env.shared, ['fetch', '-q', 'origin']);
  const rebuilt = historyVersions(env.shared, 'origin/main', file);
  const full = historyVersions(env.shared, 'origin/main', join(env.base, 'no-history-yet.json'));
  assert.equal(asPlain(rebuilt), asPlain(full));
});

test('the timing record names the reset and the write-back, and how the process ended', () => {
  // Dec 9 2026: a pass left no line after its reset and nothing said how it ended.
  const env = setup();
  const head = publish(env, { 'timed.txt': 'timed\n' }, 'add timed');
  const root = dirname(new URL('../do-work/keep-the-shared-checkout-current.mjs', import.meta.url).pathname);
  execFileSync(process.execPath, ['--no-warnings', join(root, 'keep-the-shared-checkout-current.mjs'), '--root', env.shared], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const lines = readFileSync(join(env.shared, '.git', 'keep-the-shared-checkout-current.timing'), 'utf8').trim().split('\n');
  const stages = lines.map((line) => line.replace(/^\d+ ms: /, ''));
  assert.deepEqual(stages.filter((line) => /^(index|write-back|paths written)/.test(line)), [
    `index moving to ${head.slice(0, 9)}`, 'index moved', 'write-back of 1 paths starting', 'write-back done: 1 written, 0 kept', 'paths written',
  ]);
  assert.match(lines.at(-1), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d node exit code 0$/);
});

test('an untracked file holding bytes origin keeps at another path is named stale; held, empty, edited and unrelated ones are kept', () => {
  const env = setup();
  write(env.shared, { 'dup/a.txt': 'a one\n', 'old/keep.txt': 'a one\n', 'blank.txt': '', 'mine.txt': 'a mine\n' });
  for (const p of ['dup/a.txt', 'old/keep.txt', 'blank.txt', 'mine.txt']) age(join(env.shared, p));
  writeFileSync(join(env.shared, '.git', 'keep-the-shared-checkout-current.hold.json'), '["old/"]\n');
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.deepEqual(result.removal_entries.map((e) => e.path), [join(env.shared, 'dup/a.txt')]);
  const entry = result.removal_entries[0];
  assert.equal(entry.origin.path, 'a.txt');
  assert.equal(execFileSync('git', ['-C', env.shared, 'show', `${entry.origin.commit}:${entry.origin.path}`], { encoding: 'utf8' }), 'a one\n');
  assert.equal(read(env, 'dup/a.txt'), 'a one\n');
  assert.equal(result.kept.map((k) => k.path).sort().join(), 'blank.txt,mine.txt,old/keep.txt');
});

test('an untracked file edited in the last 120 seconds is not named stale', () => {
  const env = setup();
  write(env.shared, { 'dup/a.txt': 'a one\n' });
  const result = keepCurrent(env.shared, { now: new Date() });
  assert.deepEqual(result.removal_entries, []);
});

test('a tracked path missing from disk that origin changed since is written with origin\'s version', () => {
  // Dec 9 2026: 7 stranded files that later commits had changed read as "deleted here" and stayed missing after the pass.
  const env = setup();
  publish(env, { 'tools/new/part.json': 'new one\n' }, 'add new tool');
  git(env.shared, ['fetch', '-q', 'origin']);
  git(env.shared, ['reset', '-q', '--mixed', 'origin/main']);
  publish(env, { 'tools/new/part.json': 'new two\n' }, 'change new tool');
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.deepEqual(result.updated, ['tools/new/part.json']);
  assert.equal(read(env, 'tools/new/part.json'), 'new two\n');
  assert.equal(git(env.shared, ['status', '--porcelain']), '');
});

test('a reader that stops reading the output line does not make the finished pass exit with an error', () => {
  const env = setup();
  publish(env, { 'late.txt': 'late\n' }, 'add late');
  const tool = new URL('../do-work/keep-the-shared-checkout-current.mjs', import.meta.url).pathname;
  const run = spawnSync('sh', ['-c', `("$1" --no-warnings "$2" --root "$3"; echo "status=$?" >&2) | true`, 'sh', process.execPath, tool, env.shared], { encoding: 'utf8' });
  assert.match(run.stderr, /status=0/);
  assert.equal(read(env, 'late.txt'), 'late\n');
});

test('a pass whose working state is the one the last pass saw still writes a tracked path missing from disk', () => {
  const env = setup();
  const first = keepCurrent(env.shared, { now: LATER() });
  assert.equal(first.outcome, 'ran');
  rmSync(join(env.shared, 'b.txt'));
  // The last pass's record now says what the working state is with b.txt missing: the pass must not call that current.
  const stateFile = join(env.shared, '.git', 'keep-the-shared-checkout-current.json');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  state.seen.working = workingFingerprint(env.shared);
  writeFileSync(stateFile, JSON.stringify(state));
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.notEqual(result.outcome, 'current');
  assert.equal(read(env, 'b.txt'), 'b one\n');
  assert.equal(git(env.shared, ['status', '--porcelain']), '');
});

test('paths that need no history are written before the history is read', () => {
  // Dec 9 2026: the first full history read ran 18 minutes at load 44 while 35 paths that needed none of it waited.
  const env = setup();
  publish(env, { 'a.txt': 'a origin\n', 'fresh.txt': 'fresh\n' }, 'change a and add fresh');
  git(env.shared, ['fetch', '-q', 'origin']);
  git(env.shared, ['reset', '-q', '--mixed', 'origin/main']);
  // a.txt on disk holds HEAD's old bytes after the move (only the history tells it from an edit); fresh.txt is missing.
  assert.equal(read(env, 'a.txt'), 'a one\n');
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.deepEqual(result.updated, ['fresh.txt', 'a.txt']);
  assert.equal(read(env, 'a.txt'), 'a origin\n');
  assert.equal(read(env, 'fresh.txt'), 'fresh\n');
  const stages = readFileSync(join(env.shared, '.git', 'keep-the-shared-checkout-current.timing'), 'utf8').split('\n').map((line) => line.replace(/^\d+ ms: /, ''));
  const at = (prefix) => stages.findIndex((line) => line.startsWith(prefix));
  assert.ok(at('write-back done: 1 written') > at('index moved'), stages.join(' | '));
  assert.ok(at('history read') > at('write-back done: 1 written'), stages.join(' | '));
  assert.ok(at('write-back of 1 more paths done: 2 written') > at('history read'), stages.join(' | '));
  assert.equal(git(env.shared, ['status', '--porcelain']), '');
});

test('commits not on origin are saved in the rescue ref and reported', () => {
  const env = setup();
  write(env.shared, { 'local.txt': 'local\n' });
  git(env.shared, ['add', 'local.txt']);
  git(env.shared, ['commit', '-q', '-m', 'local only']);
  const local = git(env.shared, ['rev-parse', 'HEAD']);
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.deepEqual(result.local_commits, [local]);
  assert.equal(result.outcome, 'ran');
  git(env.shared, ['merge-base', '--is-ancestor', local, result.rescue_ref]);
  assert.equal(git(env.shared, ['rev-parse', 'origin/main']), git(env.shared, ['rev-parse', 'HEAD']));
});

test('a file edited in the last 120 seconds is skipped, then written by the next pass', () => {
  const env = setup();
  publish(env, { 'b.txt': 'b origin\n' }, 'change b');
  write(env.shared, { 'b.txt': 'b one\n' });
  const first = keepCurrent(env.shared, { });
  assert.deepEqual(first.skipped.map((s) => s.path), ['b.txt']);
  assert.equal(read(env, 'b.txt'), 'b one\n');
  const second = keepCurrent(env.shared, { now: LATER() });
  assert.deepEqual(second.updated, ['b.txt']);
  assert.equal(read(env, 'b.txt'), 'b origin\n');
  assert.equal(second.behind_after, 0);
});

test('an index.lock present makes the pass a no-op', () => {
  const env = setup();
  publish(env, { 'b.txt': 'b origin\n' }, 'change b');
  writeFileSync(join(env.shared, '.git', 'index.lock'), '');
  const head = git(env.shared, ['rev-parse', 'HEAD']);
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.equal(result.outcome, 'refused');
  assert.equal(git(env.shared, ['rev-parse', 'HEAD']), head);
  assert.equal(read(env, 'b.txt'), 'b one\n');
});

const rescueRefs = (env) => git(env.shared, ['for-each-ref', '--format=%(refname)', 'refs/rescue/']).split('\n').filter(Boolean);

test('the same dirty state makes one rescue ref, not one per pass', () => {
  const env = setup();
  write(env.shared, { 'a.txt': 'a mine\n' });
  const first = keepCurrent(env.shared, { });
  const second = keepCurrent(env.shared, { });
  assert.ok(first.rescue_ref);
  assert.equal(second.outcome, 'current', 'the working state is the one the first pass finished with: nothing to do');
  assert.equal(rescueRefs(env).length, 1);
});

test('a changed dirty state makes a new rescue ref, and a ref with bytes of its own is kept', () => {
  const env = setup();
  write(env.shared, { 'a.txt': 'a mine\n' });
  const first = keepCurrent(env.shared, { });
  write(env.shared, { 'a.txt': 'a mine again\n' });
  const second = keepCurrent(env.shared, { now: LATER() });
  assert.notEqual(second.rescue_ref, first.rescue_ref);
  assert.equal(rescueRefs(env).length, 2);
  assert.equal(git(env.shared, ['show', `${first.rescue_ref}:a.txt`]), 'a mine');
});

test('an older rescue ref whose files a newer one holds is removed; the newest is kept', () => {
  const env = setup();
  write(env.shared, { 'a.txt': 'a mine\n' });
  const first = keepCurrent(env.shared, { });
  write(env.shared, { 'b.txt': 'b mine\n' });
  const second = keepCurrent(env.shared, { now: LATER() });
  assert.deepEqual(rescueRefs(env), [second.rescue_ref]);
  assert.notEqual(second.rescue_ref, first.rescue_ref);
  assert.equal(git(env.shared, ['show', `${second.rescue_ref}:a.txt`]), 'a mine');
});

test('an origin-deleted file a pass kept, later back at its old bytes, is named for removal', () => {
  const env = setup();
  publish(env, { 'dirty-gone.txt': null }, 'delete dirty-gone');
  write(env.shared, { 'dirty-gone.txt': 'my edit\n' });
  keepCurrent(env.shared, { now: LATER() });
  assert.equal(read(env, 'dirty-gone.txt'), 'my edit\n');
  write(env.shared, { 'dirty-gone.txt': 'dirty gone\n' });
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.equal(read(env, 'dirty-gone.txt'), 'dirty gone\n');
  assert.deepEqual(result.removal_entries.map((e) => e.path), [join(env.shared, 'dirty-gone.txt')]);
});

test('a dirty file holding old HEAD bytes after an origin move gets origin version; a new edit stays', () => {
  const env = setup();
  publish(env, { 'a.txt': 'a origin\n' }, 'change a');
  git(env.shared, ['fetch', '-q', 'origin']);
  git(env.shared, ['reset', '-q', '--mixed', 'origin/main']);
  assert.equal(read(env, 'a.txt'), 'a one\n');
  const stale = keepCurrent(env.shared, { now: LATER() });
  assert.equal(read(env, 'a.txt'), 'a origin\n');
  assert.deepEqual(stale.updated, ['a.txt']);
  assert.ok(stale.rescue_ref, 'the stale bytes are saved in the rescue ref first');
  assert.equal(git(env.shared, ['show', `${stale.rescue_ref}:a.txt`]), 'a one');
  write(env.shared, { 'a.txt': 'a brand new edit\n' });
  const edit = keepCurrent(env.shared, { now: LATER() });
  assert.equal(read(env, 'a.txt'), 'a brand new edit\n');
  assert.equal(edit.kept.find((k) => k.path === 'a.txt').why, 'changed here');
});

test('an unreadable file is kept and reported, and the rest of the pass still runs', () => {
  const env = setup();
  publish(env, { 'b.txt': 'b origin\n' }, 'change b');
  write(env.shared, { 'secret.txt': 'hidden\n' });
  chmodSync(join(env.shared, 'secret.txt'), 0o000);
  try {
    const result = keepCurrent(env.shared, { now: LATER() });
    assert.equal(result.outcome, 'ran');
    assert.deepEqual(result.updated, ['b.txt']);
    assert.match(result.kept.find((k) => k.path === 'secret.txt').why, /untracked/);
  } finally {
    chmodSync(join(env.shared, 'secret.txt'), 0o600);
  }
});

test('a pass with origin at HEAD and the working state as the last full pass left it does nothing, until an edit or an origin move', () => {
  const env = setup();
  publish(env, { 'a.txt': 'a origin\n' }, 'change a');
  write(env.shared, { 'b.txt': 'my edit\n' });
  const first = keepCurrent(env.shared, { now: LATER() });
  assert.equal(first.outcome, 'ran');
  const refs = git(env.shared, ['for-each-ref', 'refs/rescue/']);
  const second = keepCurrent(env.shared, { now: LATER() });
  assert.equal(second.outcome, 'current');
  assert.equal(git(env.shared, ['for-each-ref', 'refs/rescue/']), refs, 'a pass that does nothing makes no rescue ref');
  write(env.shared, { 'b.txt': 'my second edit\n' });
  assert.equal(keepCurrent(env.shared, { now: LATER() }).outcome, 'ran');
  publish(env, { 'a.txt': 'a origin two\n' }, 'change a again');
  assert.equal(keepCurrent(env.shared, { now: LATER() }).outcome, 'ran');
  assert.equal(read(env, 'a.txt'), 'a origin two\n');
});

test('with many rescue refs the judging runs at most once an hour, so a pass keeps its state', () => {
  const env = setup();
  const head = git(env.shared, ['rev-parse', 'HEAD']);
  const rescueOf = (name, extra) => {
    const index = join(env.base, `index-${name}`);
    const run = (args) => execFileSync('git', [...IDENTITY, '-C', env.shared, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_INDEX_FILE: index } }).trim();
    run(['read-tree', head]);
    if (extra !== null) {
      const blob = execFileSync('git', ['-C', env.shared, 'hash-object', '-w', '--stdin'], { encoding: 'utf8', input: extra }).trim();
      run(['update-index', '--add', '--cacheinfo', `100644,${blob},unique-${name}.txt`]);
    }
    const commit = execFileSync('git', [...IDENTITY, '-C', env.shared, 'commit-tree', run(['write-tree']), '-p', head, '-m', 'rescue'], { encoding: 'utf8' }).trim();
    git(env.shared, ['update-ref', `refs/rescue/workshop-shared-2026010${name.startsWith('dup') ? '2' : '1'}-${name}`, commit]);
  };
  for (let n = 0; n < 30; n += 1) rescueOf(`u${String(n).padStart(2, '0')}`, `unique bytes ${n}\n`);
  rescueOf('dup-first', null);
  write(env.shared, { 'a.txt': 'a mine\n' });
  const first = keepCurrent(env.shared, { now: LATER() });
  assert.equal(first.outcome, 'ran');
  assert.ok(!rescueRefs(env).some((ref) => ref.includes('dup-first')), 'the first pass judged the refs: a ref that holds nothing new is removed');
  rescueOf('dup-second', null);
  write(env.shared, { 'b.txt': 'b mine\n' });
  const second = keepCurrent(env.shared, { now: LATER() });
  assert.equal(second.outcome, 'ran');
  assert.ok(rescueRefs(env).some((ref) => ref.includes('dup-second')), 'a second pass inside the hour does not judge 30 or more refs again');
  assert.equal(rescueRefs(env).filter((ref) => ref.includes('-u')).length, 30, 'refs holding bytes of their own are never removed');
});

// The control plane's git-level guard refuses a branch or HEAD move that is not a plain commit, unless the mover names itself. The pass moves
// HEAD by name, so it still works in a checkout that has the guard installed. (Skipped where the control plane's hook is not on this computer.)
const GUARD = join(homedir(), 'dev', 'ai-command-center', '.claude', 'hooks', 'git-ref-guard', 'reference-transaction');
test('a pass still moves HEAD in a shared checkout that has the git-level ref guard installed', { skip: !existsSync(GUARD) }, async () => {
  const { symlinkSync } = await import('node:fs');
  const env = setup();
  symlinkSync(GUARD, join(env.shared, '.git', 'hooks', 'reference-transaction'));
  publish(env, { 'a.txt': 'a origin\n' }, 'change a');
  const result = keepCurrent(env.shared, { now: LATER() });
  assert.equal(result.outcome, 'ran');
  assert.equal(result.behind_after, 0);
  assert.equal(read(env, 'a.txt'), 'a origin\n');
  assert.throws(() => git(env.shared, ['reset', '-q', '--mixed', 'HEAD~1']), /refused/);
});

test('a pass past its time limit stops with the outcome stopped, and the next pass moves the checkout', () => {
  const env = setup();
  publish(env, { 'b.txt': 'b origin\n' }, 'change b');
  const stopped = keepCurrent(env.shared, { now: LATER(), limitMs: 0 });
  assert.equal(stopped.outcome, 'stopped');
  assert.match(stopped.why, /pass limit of 600 s passed/);
  assert.equal(read(env, 'b.txt'), 'b one\n');
  const next = keepCurrent(env.shared, { now: LATER() });
  assert.equal(next.outcome, 'ran');
  assert.equal(read(env, 'b.txt'), 'b origin\n');
});

test('a git that never answers ends the process inside its limit, with exit code 0 and the outcome stopped', () => {
  const env = setup();
  publish(env, { 'b.txt': 'b origin\n' }, 'change b');
  // A git that sleeps when asked for origin's main and is the real git for everything else.
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const fakes = join(env.base, 'fakes');
  mkdirSync(fakes, { recursive: true });
  writeFileSync(join(fakes, 'git'), `#!/bin/sh\ncase "$*" in *ls-remote*) exec sleep 60;; esac\nexec ${realGit} "$@"\n`);
  chmodSync(join(fakes, 'git'), 0o755);
  const tool = new URL('../do-work/keep-the-shared-checkout-current.mjs', import.meta.url).pathname;
  const started = Date.now();
  const run = spawnSync(process.execPath, ['--no-warnings', tool, '--root', env.shared, '--limit-seconds', '2'], { env: { PATH: `${fakes}:${process.env.PATH}`, HOME: process.env.HOME }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Date.now() - started < 20_000, 'the process ended inside its limit');
  const answer = JSON.parse(run.stdout.split('\n')[0]);
  assert.equal(answer.outcome, 'stopped');
  assert.match(answer.why, /pass limit/);
  assert.equal(read(env, 'b.txt'), 'b one\n');
});
