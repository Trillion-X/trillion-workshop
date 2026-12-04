import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeText } from '../read-data/merge-text.ts';

const bytes = (text: string) => Buffer.from(text);
const base = '<html>\n<h1>One</h1>\n<p>a</p>\n<p>b</p>\n<p>c</p>\n<p>d</p>\n<footer>end</footer>\n</html>\n';

test('independent project edits merge through the actual Git command', () => {
  const answer = mergeText(bytes(base.replace('One', 'Alpha')), bytes(base), bytes(base.replace('end', 'beta')), 'index.html');
  assert.equal(answer.ok, true);
  if (answer.ok) assert.equal(Buffer.from(answer.bytes).toString(), base.replace('One', 'Alpha').replace('end', 'beta'));
});

test('overlapping edits remain a conflict and never return marker bytes', () => {
  const answer = mergeText(bytes(base.replace('One', 'Alpha')), bytes(base), bytes(base.replace('One', 'Beta')), 'index.html');
  assert.equal(answer.ok, false);
  if (!answer.ok) {
    assert.match(answer.diff, /Alpha/);
    assert.match(answer.diff, /Beta/);
    assert.equal('bytes' in answer, false);
  }
});

test('binary input remains atomic even when its changed bytes differ', () => {
  const answer = mergeText(bytes('a\0b'), bytes('a\0a'), bytes('b\0a'), 'clip.bin');
  assert.equal(answer.ok, false);
  assert.equal('bytes' in answer, false);
});

function withAmbientGitConfiguration(config: string, body: string) {
  const folder = mkdtempSync(join(tmpdir(), 'merge-git-configuration-'));
  try {
    const repository = join(folder, 'repository');
    mkdirSync(join(repository, '.git'), { recursive: true });
    // A real repository with a malformed local config must not govern this operation's three supplied byte strings.
    const init = spawnSync('git', ['init', '--quiet', repository], { encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    writeFileSync(join(repository, '.git', 'config'), '[invalid local configuration\n');
    const system = join(folder, 'system.gitconfig');
    const global = join(folder, 'global.gitconfig');
    writeFileSync(system, config);
    writeFileSync(global, config);
    const source = new URL('../read-data/merge-text.ts', import.meta.url).href;
    const child = join(folder, 'call.mjs');
    writeFileSync(child, `import assert from 'node:assert/strict';
      import { mergeText, threeWayDiff } from ${JSON.stringify(source)};
      const bytes = text => Buffer.from(text);
      const base = ${JSON.stringify(base)};
      ${body}`);
    const done = spawnSync(process.execPath, [child], {
      cwd: repository,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_SYSTEM: system,
        GIT_CONFIG_GLOBAL: global,
        GIT_DIR: join(repository, '.git'),
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'merge.conflictStyle',
        GIT_CONFIG_VALUE_0: 'not-a-conflict-style',
        GIT_CONFIG_PARAMETERS: "'merge.conflictStyle=not-a-conflict-style'",
        GIT_EXTERNAL_DIFF: 'a-program-this-merge-did-not-request',
        // Its temporary folder may be inside a repository too; it is still not a repository operation.
        TMPDIR: repository,
        TMP: repository,
        TEMP: repository,
      },
    });
    // The person's actual configuration, even invalid configuration, is never edited or removed by a merge.
    assert.equal(readFileSync(system, 'utf8'), config);
    assert.equal(readFileSync(global, 'utf8'), config);
    assert.equal(readFileSync(join(repository, '.git', 'config'), 'utf8'), '[invalid local configuration\n');
    return done;
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

test('a pure merge does not need machine, user or current-repository Git configuration', () => {
  const child = withAmbientGitConfiguration('[invalid ambient configuration\n', `
    const answer = mergeText(bytes(base.replace('One', 'Alpha')), bytes(base), bytes(base.replace('end', 'beta')), 'index.html');
    assert.equal(answer.ok, true);
    assert.equal(Buffer.from(answer.bytes).toString(), base.replace('One', 'Alpha').replace('end', 'beta'));
  `);
  assert.equal(child.status, 0, child.stderr);
});

test('ambient conflict style and diff programs cannot change a conflict or its explicit side labels', () => {
  const child = withAmbientGitConfiguration('[merge]\nconflictStyle = diff3\n[diff]\nexternal = a-program-this-merge-did-not-request\n', `
    const answer = mergeText(bytes(base.replace('One', 'Alpha')), bytes(base), bytes(base.replace('One', 'Beta')), 'folder/index.html');
    assert.equal(answer.ok, false);
    assert.equal('bytes' in answer, false);
    assert.match(answer.diff, /--- base\\/folder\\/index.html/);
    assert.match(answer.diff, /\\+\\+\\+ project\\/folder\\/index.html/);
    assert.match(answer.diff, /\\+\\+\\+ upstream\\/folder\\/index.html/);
    assert.match(answer.diff, /Alpha/);
    assert.match(answer.diff, /Beta/);
    assert.doesNotMatch(answer.diff, /^<<<<<<<|^=======|^>>>>>>>/m);
    const removed = threeWayDiff('removed.txt', bytes('old\\n'), null, bytes('changed\\n'));
    assert.match(removed, /--- base\\/removed.txt/);
    assert.match(removed, /\\+\\+\\+ \\/dev\\/null/);
  `);
  assert.equal(child.status, 0, child.stderr);
});

function withGitFailure(body: string) {
  const folder = mkdtempSync(join(tmpdir(), 'merge-git-failure-'));
  try {
    const git = join(folder, 'git');
    writeFileSync(git, '#!' + process.execPath + '\n' + "if (process.argv[2] === 'diff') process.exit(0);\n" + body + '\n');
    chmodSync(git, 0o755);
    const source = fileURLToPath(new URL('../read-data/merge-text.ts', import.meta.url));
    const child = join(folder, 'call.mjs');
    writeFileSync(child, `import { mergeText } from ${JSON.stringify('file://' + source)}; try {
      mergeText(Buffer.from('A\\nb\\n'),Buffer.from('a\\nb\\n'),Buffer.from('a\\nB\\n'));
      console.error('incorrectly returned a merge result'); process.exitCode=2;
    } catch (error) { console.log(error.message); }`);
    return spawnSync(process.execPath, [child], { encoding: 'utf8', env: { ...process.env, PATH: folder + delimiter + process.env.PATH } });
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

test('a fatal Git error retains the failure instead of inventing a conflict', () => {
  const child = withGitFailure("process.stderr.write('fatal: cannot read declared dependency\\n'); process.exit(255)");
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /git merge-file failed \(exit 255\): fatal: cannot read declared dependency/);
});

test('a launcher exit 1 without conflict output is an operational failure', () => {
  const child = withGitFailure("process.stderr.write('xcrun: could not start Git\\n'); process.exit(1)");
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /git merge-file failed \(exit 1\): xcrun: could not start Git/);
});

test('a terminated Git process is an operational failure', () => {
  const child = withGitFailure("process.kill(process.pid, 'SIGTERM')");
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /git merge-file failed \(signal SIGTERM\)/);
});

test('the packaged tool declares Git without changing its container authority', () => {
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const invoke = card.records[0].payload.invoke;
  assert.equal(invoke.kind, 'container');
  assert.deepEqual(invoke.may_reach, []);
  assert.equal(invoke.programs.git.search, 'git');
  assert.ok(invoke.programs.git.search_path.indexOf('/Library/Developer/CommandLineTools/usr/bin') < invoke.programs.git.search_path.indexOf('/usr/bin'));
  assert.equal(invoke.capabilities, undefined);
});


