// Exercise the row's actual argv with only its declared production files present.
// No Workshop checkout, workflow runner, records door, or npm package is available in this package.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';

const source = fileURLToPath(new URL('..', import.meta.url));
const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records.map(row => row.payload);
const rowFor = id => rows.find(row => row.id === `tool:${id}`);
const env = { ...process.env, GIT_AUTHOR_NAME: 'Sample Person', GIT_AUTHOR_EMAIL: 'sample@example.invalid',
  GIT_COMMITTER_NAME: 'Sample Person', GIT_COMMITTER_EMAIL: 'sample@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const commands = JSON.parse(readFileSync(new URL('../read-data/git-commands.json', import.meta.url), 'utf8'));
for (const name of commands.drop_env) delete env[name];

function pack() {
  const folder = realpathSync(tempFolder(join(tmpdir(), 'independent-git-package-')));
  const copied = new Set();
  for (const row of rows) assert.ok(row.invoke.files.package_files.every(group => group.package === 'git-changes'), `${row.id} needs another tool's implementation`);
  for (const row of rows) for (const group of row.invoke.files.package_files) {
    assert.equal(group.package, 'git-changes', `${row.id} unnecessarily depends on ${group.package ?? group.packages}`);
    assert.equal(group.at, '/opt/git-changes');
    for (const file of group.paths) {
      const target = join(folder, 'opt/git-changes', file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(source, file), target);
      copied.add(file);
    }
  }
  assert.deepEqual([...copied].sort(), ['read-data/git-changes.mjs', 'read-data/git-commands.json']);
  return folder;
}

function project() {
  const folder = realpathSync(tempFolder(join(tmpdir(), 'git consumer with spaces-')));
  execFileSync('git', ['-C', folder, 'init', '-q', '-b', 'main'], { env });
  writeFileSync(join(folder, 'notes.txt'), 'first line\n');
  execFileSync('git', ['-C', folder, 'add', '--', 'notes.txt'], { env });
  execFileSync('git', ['-C', folder, 'commit', '-q', '-m', 'Start'], { env });
  return folder;
}

function invoke(folder, id, input, { raw, operation } = {}) {
  const row = rowFor(id);
  const argv = row.invoke.run.slice(1).map(arg => typeof arg === 'string' && arg.startsWith('/opt/') ? join(folder, arg.slice(1)) : arg);
  if (operation !== undefined) argv[argv.length - 1] = operation;
  const run = spawnSync(process.execPath, argv, { cwd: folder, env, input: raw ?? JSON.stringify(input), encoding: 'utf8' });
  assert.equal(run.error, undefined);
  assert.equal(run.stderr, '', 'a refusal is the same JSON result channel as success');
  return { status: run.status, value: JSON.parse(run.stdout) };
}

test('the five Git rows declare their actual independent program and file dependencies', () => {
  for (const row of rows) {
    // uses_tools is the generated closure of every file in the folder (test-helpers/tool-closures.mjs): only the panel in
    // show/ reaches another tool (the shared ui parts); what each row runs is proven independent by pack() below.
    assert.deepEqual(row.uses_tools, ['trillion-workshop/ui']);
    assert.equal(row.invoke.programs.node.fetch['macos-aarch64'].executable, 'bin/node');
    assert.equal(row.invoke.programs.git.search, 'git');
    assert.deepEqual(row.invoke.capabilities, ['use-git-in-a-folder']);
    assert.equal(row.invoke.run.length, 3);
  }
  pack();
});

test('all five packed commands work in an independently supplied real Git project', () => {
  const packed = pack(), folder = project();
  assert.deepEqual(invoke(packed, 'see-changes-in-a-project', { folder }), { status: 0, value: { result: { folder, branch: 'main', ahead: 0, behind: 0, changes: [] } } });
  writeFileSync(join(folder, 'notes.txt'), 'first line\nsecond line\n');
  writeFileSync(join(folder, '-plan.txt'), 'plan\n');
  const diff = invoke(packed, 'see-a-files-change', { folder, file_path: 'notes.txt' });
  assert.equal(diff.status, 0); assert.match(diff.value.result.diff, /\+second line/);
  const staged = invoke(packed, 'stage-changes', { folder, paths: ['notes.txt', '-plan.txt'] });
  assert.equal(staged.status, 0); assert.deepEqual(staged.value.result.changes.map(row => row.bucket), ['staged', 'staged']);
  const unstaged = invoke(packed, 'unstage-changes', { folder, paths: ['-plan.txt'] });
  assert.equal(unstaged.status, 0); assert.equal(readFileSync(join(folder, '-plan.txt'), 'utf8'), 'plan\n');
  const committed = invoke(packed, 'commit-changes', { folder, message: '--amend remains a message' });
  assert.equal(committed.status, 0); assert.deepEqual(committed.value.result.changes.map(row => [row.bucket, row.file_path]), [['untracked', '-plan.txt']]);
  assert.equal(execFileSync('git', ['-C', folder, 'log', '-1', '--format=%s'], { env, encoding: 'utf8' }).trim(), '--amend remains a message');
});

test('packed commands preserve input and Git refusals and do not admit an arbitrary export', () => {
  const packed = pack(), folder = project();
  const before = execFileSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' });
  const cases = [
    ['see-changes-in-a-project', { folder: 'relative' }, {}, /full path of the project/],
    ['stage-changes', { folder, paths: [] }, {}, /Give paths/],
    ['commit-changes', { folder, message: 'Nothing staged' }, {}, /nothing to commit|nothing added|no changes added/],
    ['see-changes-in-a-project', { folder }, { raw: '{' }, /JSON/],
    ['see-changes-in-a-project', { folder }, { operation: 'startGit' }, /Give one of the five Git operations/],
    ['see-changes-in-a-project', { folder }, { operation: '__proto__' }, /Give one of the five Git operations/],
  ];
  for (const [id, input, options, error] of cases) {
    const answer = invoke(packed, id, input, options);
    assert.equal(answer.status, 1); assert.match(answer.value.error, error); assert.equal('result' in answer.value, false);
  }
  assert.equal(execFileSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }), before);
});

test('a path-scoped packed commit uses selected current contents and preserves unrelated staged and unstaged bytes', () => {
  const packed = pack(), folder = project();
  const git = args => execFileSync('git', ['-C', folder, ...args], { env, encoding: 'utf8' });
  writeFileSync(join(folder, 'notes.txt'), 'selected staged contents\n');
  writeFileSync(join(folder, 'other.txt'), 'unrelated staged contents\n');
  git(['add', '--', 'notes.txt', 'other.txt']);
  const otherIndex = git(['show', ':other.txt']);
  writeFileSync(join(folder, 'notes.txt'), 'selected current contents\n');
  writeFileSync(join(folder, 'other.txt'), 'unrelated unstaged contents\n');
  const answer = invoke(packed, 'commit-changes', { folder, message: 'Only the selected file', paths: ['notes.txt'] });
  assert.equal(answer.status, 0);
  assert.equal(git(['show', 'HEAD:notes.txt']), 'selected current contents\n');
  assert.equal(spawnSync('git', ['-C', folder, 'cat-file', '-e', 'HEAD:other.txt'], { env }).status, 128);
  assert.equal(git(['show', ':other.txt']), otherIndex);
  assert.equal(readFileSync(join(folder, 'other.txt'), 'utf8'), 'unrelated unstaged contents\n');
  assert.deepEqual(answer.value.result.changes.map(row => [row.bucket, row.file_path]), [['staged', 'other.txt'], ['unstaged', 'other.txt']]);
});

test('path selection is literal and an empty or missing selection changes no commit or index', () => {
  const packed = pack(), folder = project();
  const git = args => execFileSync('git', ['-C', folder, ...args], { env, encoding: 'utf8' });
  writeFileSync(join(folder, '[one].txt'), 'literal bracket name\n');
  writeFileSync(join(folder, 'o.txt'), 'keep this staged\n');
  git(['add', '--', '[one].txt', 'o.txt']);
  for (const paths of [[], ['missing.txt']]) {
    const head = git(['rev-parse', 'HEAD']), index = git(['write-tree']);
    const answer = invoke(packed, 'commit-changes', { folder, message: 'Refuse this selection', paths });
    assert.equal(answer.status, 1);
    assert.match(answer.value.error, /Give paths|did not match/);
    assert.equal(git(['rev-parse', 'HEAD']), head);
    assert.equal(git(['write-tree']), index);
  }
  const answer = invoke(packed, 'commit-changes', { folder, message: 'Keep literal paths literal', paths: ['[one].txt'] });
  assert.equal(answer.status, 0);
  assert.equal(git(['show', 'HEAD:[one].txt']), 'literal bracket name\n');
  assert.equal(spawnSync('git', ['-C', folder, 'cat-file', '-e', 'HEAD:o.txt'], { env }).status, 128);
  assert.equal(git(['show', ':o.txt']), 'keep this staged\n');
});
