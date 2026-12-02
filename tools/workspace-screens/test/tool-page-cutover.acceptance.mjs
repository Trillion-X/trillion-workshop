import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const workshop = fileURLToPath(new URL('../../../', import.meta.url));
const read = name => {
  try {
    return readFileSync(join(workshop, 'tools/workspace-screens/web', name), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
};

test('C1: a page build does not gather screen offers or other tools’ screen modules', () => {
  const gathering = {
    'scripts/build-workspace.mjs': /\b(?:offeredRows|screensToolsOffer|screenModuleSpecs|buildScreenModules)\(/,
    'scripts/screen-modules.mjs': /\b(?:screenModuleSpecs|buildScreenModules)\b/,
    'scripts/workspace-pages.mjs': /\b(?:toolScreenSurfaces|readScreenModules)\(/,
    'members-page/build.mjs': /\bregistryTextOf\(screenModulesOf\(/,
    'examples/standalone-workspace/entry.ts': /\bimport .*?-screen-mount/,
  };
  const violations = Object.entries(gathering)
    .filter(([file, pattern]) => pattern.test(read(file)))
    .map(([file]) => file);
  assert.deepEqual(violations, [], 'Remove the build paths that combine screens across tool folders');
});

test('C1: no computer row or tool card references a removed Workspace build file', () => {
  const rowsPath = process.env.SCREEN_CUTOVER_COMPUTER_ROWS;
  assert.ok(rowsPath, 'Supply the current computer rows, with any proposed edits applied to the input for a preflight');
  const rows = JSON.parse(readFileSync(rowsPath, 'utf8'));
  assert.ok(Array.isArray(rows) && rows.length && rows.every(row => row.name && row.runs));

  const git = (...args) => execFileSync('git', args, { cwd: workshop, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const main = process.env.SCREEN_CUTOVER_WORKSHOP_COMMIT ?? 'origin/main';
  const removed = new Set(git('diff', '--diff-filter=D', '--name-only', '2b5593984^', main, '--', 'tools/workspace-screens/web')
    .trim().split('\n').filter(Boolean));
  assert.ok(removed.has('tools/workspace-screens/web/scripts/workspace-pages.mjs'));

  function references(value, owner, missing) {
    if (typeof value === 'string') {
      const paths = value.match(/[\w@./-]+/g) ?? [];
      for (const path of paths) {
        const fromRoot = path.replace(/^.*\/trillion-workshop\//, '').replace(/^\.\//, '');
        const fromTool = owner.startsWith('tools/') ? join(owner, path) : '';
        const absent = [fromRoot, fromTool].find(name => removed.has(name));
        if (absent) missing.add(absent);
      }
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value)) references(item, owner, missing);
    }
  }

  const missing = [];
  const check = (label, value, owner = '') => {
    const paths = new Set();
    references(value, owner, paths);
    for (const path of paths) missing.push(`${label}: ${path}`);
  };
  for (const row of rows) check(row.name, typeof row.runs === 'string' ? JSON.parse(row.runs) : row.runs);
  const cards = git('ls-tree', '-r', '--name-only', main, '--', 'tools').trim().split('\n')
    .filter(path => /^tools\/[^/]+\/what-this-tool-does-and-how-to-run-it\.json$/.test(path));
  for (const card of cards) check(card, JSON.parse(git('show', `${main}:${card}`)), card.slice(0, card.lastIndexOf('/')));
  assert.deepEqual(missing, [], 'Update row and card references before retiring Workshop files');
});

test('C6: the scoped landed change removes more lines than it adds', () => {
  assert.ok(process.env.SCREEN_CUTOVER_LANDINGS, 'Supply the scoped land_paths commit receipts');
  const landings = JSON.parse(readFileSync(process.env.SCREEN_CUTOVER_LANDINGS, 'utf8'));
  const landingTips = new Map([
    ['trillion-workshop', 'origin/main'],
    ['trillion-apps', 'origin/main'],
    ['trillion-rust', 'origin/main'],
    ['trillion-site', 'origin/main'],
    ['registry-of-tools-we-use-from-trillion', 'origin/main'],
    ['ai-command-center', 'HEAD'], // The local landing guard has no remote.
  ]);
  assert.ok(Array.isArray(landings) && landings.length > 0);
  const seen = new Set();
  let added = 0;
  let removed = 0;
  for (const { repository, commit } of landings) {
    const tip = landingTips.get(repository);
    assert.ok(tip, repository);
    assert.match(commit, /^[a-f0-9]{40}$/);
    assert.ok(!seen.has(commit), 'Count each scoped landing once');
    seen.add(commit);
    const cwd = join(workshop, '..', repository);
    execFileSync('git', ['merge-base', '--is-ancestor', commit, tip], { cwd });
    const stats = execFileSync('git', ['diff', '--numstat', `${commit}^`, commit], { cwd, encoding: 'utf8' });
    for (const line of stats.trim().split('\n').filter(Boolean)) {
      const [insertions, deletions] = line.split('\t');
      if (insertions === '-' && deletions === '-') continue;
      added += Number(insertions);
      removed += Number(deletions);
    }
  }
  assert.ok(removed > added, `${removed} lines removed and ${added} added`);
});
