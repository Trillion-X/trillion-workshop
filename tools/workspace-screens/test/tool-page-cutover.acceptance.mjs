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
