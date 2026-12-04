import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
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

