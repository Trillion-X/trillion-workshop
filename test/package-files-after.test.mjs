// packageFilesAfter (test-helpers/write-package-files.mjs) is the package-files.json a commit holds when it lands on a base:
// the base's file changed by exactly what the generator finds different between the two commits. A sync of copied tools lands
// it with the tools it changes, so a tool row never arrives without its layout and a removed tool leaves no row behind.
import { tempFolder } from '../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PACKAGE_FILES, packageFilesAfter } from '../test-helpers/write-package-files.mjs';

const repo = resolve(import.meta.dirname, '..');
const moving = 'keep-package-files-current';
const moved = 'keep-package-files-current-moved';
const card = 'what-this-tool-does-and-how-to-run-it.json';
const handRow = 'tool:kept-by-hand';

/** Commits made only in git objects: a base (this tree) whose package-files.json also holds a row the generator never finds,
 *  and that base with one tool moved to a new folder under a new id, its card naming its new folder (one tool removed, one
 *  added). */
function commits() {
  const env = { GIT_INDEX_FILE: join(tempFolder(join(tmpdir(), 'package-files-after-')), 'index'),
    GIT_AUTHOR_NAME: 'check', GIT_AUTHOR_EMAIL: 'check@example.test', GIT_COMMITTER_NAME: 'check', GIT_COMMITTER_EMAIL: 'check@example.test' };
  if (!existsSync(join(repo, '.git'))) Object.assign(env, { GIT_DIR: tempFolder(join(tmpdir(), 'package-files-after-git-')), GIT_WORK_TREE: repo });
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, env: { ...process.env, ...env }, maxBuffer: 2 ** 30 }).toString().trim();
  let head = 'HEAD';
  if (env.GIT_DIR) {
    git(['init', '-q']); git(['add', '-A', '-f', '.']);
    head = git(['commit-tree', git(['write-tree']), '-m', 'check tree']);
  }
  git(['read-tree', head]);
  const blob = text => git(['hash-object', '-w', '--stdin'], text);
  const rows = { ...JSON.parse(git(['show', `${head}:${PACKAGE_FILES}`])), [handRow]: [] };
  const held = `${JSON.stringify(Object.fromEntries(Object.keys(rows).sort().map(id => [id, rows[id]])), null, 1)}\n`;
  git(['update-index', '--cacheinfo', `100644,${blob(held)},${PACKAGE_FILES}`]);
  const base = git(['commit-tree', git(['write-tree']), '-p', head, '-m', 'base with a row kept by hand']);
  for (const entry of git(['ls-files', '-s', '--', `tools/${moving}`]).split('\n').filter(Boolean)) {
    const [info, path] = entry.split('\t');
    const [mode, object] = info.split(' ');
    const bytes = path.endsWith(`/${card}`) ? blob(git(['cat-file', 'blob', object]).replaceAll(moving, moved)) : object;
    git(['update-index', '--add', '--cacheinfo', `${mode},${bytes},${path.replace(`tools/${moving}/`, `tools/${moved}/`)}`]);
    git(['update-index', '--force-remove', path]);
  }
  const ref = git(['commit-tree', git(['write-tree']), '-p', base, '-m', `${moving} moved to ${moved}`]);
  return { base, ref, held, env };
}

test('a landing that moves a tool lands its new row and drops its old one, and changes nothing else in the file', () => {
  const { base, ref, held, env } = commits();
  const saved = { ...process.env };
  Object.assign(process.env, env);
  let same;
  let after;
  try {
    same = packageFilesAfter({ repo, base, ref: base });
    after = packageFilesAfter({ repo, base, ref });
  } finally {
    for (const key of Object.keys(env)) { if (key in saved) process.env[key] = saved[key]; else delete process.env[key]; }
  }
  assert.equal(same, held, 'a landing that changes no tool leaves the file as it is, byte for byte');
  const [before, rows] = [JSON.parse(held), JSON.parse(after)];
  assert.ok(!(`tool:${moving}` in rows), 'the removed tool leaves no row');
  assert.ok(rows[`tool:${moved}`].some(item => item.package === moved), 'the added tool arrives with its own layout');
  assert.deepEqual(rows[handRow], [], 'a row the generator never finds stays');
  const others = id => id !== `tool:${moving}` && id !== `tool:${moved}`;
  assert.deepEqual(Object.keys(rows).filter(others), Object.keys(before).filter(others));
  for (const id of Object.keys(before).filter(others)) assert.deepEqual(rows[id], before[id], `${id} is not this landing's change`);
});
