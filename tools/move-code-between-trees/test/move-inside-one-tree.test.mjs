// A move inside one tree (read-data/move-inside-one-tree.mjs): each moved file and each file that asked for one asks for
// the same file at its new place, written the way it was written; a name the root package.json now points at the new
// place stays; a name that no longer reaches the file from where it is becomes a relative path; a file that names a
// moved path as text names the new one.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openTreeAt } from '../read-data/code-tree.mjs';
import { movedLayouts, movedText, planInsideOneTree } from '../read-data/move-inside-one-tree.mjs';

const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8' });
const made = [];
after(() => { for (const folder of made) rmSync(folder, { recursive: true, force: true }); });

function repository(files) {
  const folder = mkdtempSync(join(tmpdir(), 'move-inside-'));
  made.push(folder);
  git(folder, 'init', '-q', '-b', 'main');
  git(folder, 'config', 'user.email', 'maker@example.invalid');
  git(folder, 'config', 'user.name', 'Maker');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  git(folder, 'add', '-A');
  git(folder, 'commit', '-q', '-m', 'start');
  return folder;
}

// The case's import paths are made from their parts: written out whole, they would be paths that leave this test's owner.
const up = (...parts) => parts.join('/');
const files = {
  'package.json': JSON.stringify({ name: 'tree', type: 'module', imports: { '#tools/*': './tools/*' } }),
  'tools/old-app/web/package.json': JSON.stringify({ name: 'old-app', imports: { '#records': './src/records.ts', '#app/*': './src/*' } }),
  'tools/old-app/web/src/records.ts': `import { words } from './words.json';\nimport { card } from '${up('..', '..', '..', 'ui', 'show', 'card.ts')}';\nexport const records = [words, card];\n`,
  'tools/old-app/web/src/words.json': '{"words":"kept"}\n',
  'tools/old-app/web/src/menu.ts': "import { records } from '#records';\nimport { words } from '#app/words.json';\nimport { records as again } from './records';\nexport const menu = [records, words, again];\n",
  'tools/ui/show/card.ts': 'export const card = 1;\n',
  'tools/ui/show/list.tsx': "import { records } from '#records';\nexport const list = records;\n",
  'tools/find/show/screen.ts': `import { records } from '${up('..', '..', 'old-app', 'web', 'src', 'records.ts')}';\nimport type { R } from '${up('..', '..', 'old-app', 'web', 'src', 'records')}';\nexport const screen = records;\n`,
  'tools/old-app/moved-from.json': JSON.stringify({ files: [{ to: 'tools/old-app/web/src/records.ts' }] }),
};
const row = {
  moves: [
    { from: 'tools/old-app/web/src/records.ts', to: 'tools/screens/show/what-every-screen-uses/records.ts' },
    { from: 'tools/old-app/web/src/words.json', to: 'tools/screens/show/what-every-screen-uses/words.json' },
  ],
  names: { '#records': 'tools/screens/show/what-every-screen-uses/records.ts' },
};

test('each moved file and each file that asked for one asks for the same file at its new place', () => {
  const folder = repository(files);
  const tree = openTreeAt(folder, 'HEAD');
  const read = path => tree.read(path).toString('utf8');
  const moved = movedText({ tree, row, path: 'tools/screens/show/what-every-screen-uses/records.ts', text: read('tools/old-app/web/src/records.ts') });
  assert.equal(moved, `import { words } from './words.json';\nimport { card } from '${up('..', '..', '..', 'ui', 'show', 'card.ts')}';\nexport const records = [words, card];\n`);
  const screen = movedText({ tree, row, path: 'tools/find/show/screen.ts', text: read('tools/find/show/screen.ts') });
  const fromFind = up('..', '..', 'screens', 'show', 'what-every-screen-uses');
  assert.equal(screen, `import { records } from '${fromFind}/records.ts';\nimport type { R } from '${fromFind}/records';\nexport const screen = records;\n`);
  // The old app's own names no longer reach the moved files from inside the old app: each becomes a relative path.
  const menu = movedText({ tree, row, path: 'tools/old-app/web/src/menu.ts', text: read('tools/old-app/web/src/menu.ts') });
  const toNew = up('..', '..', '..', 'screens', 'show', 'what-every-screen-uses');
  assert.equal(menu, `import { records } from '${toNew}/records.ts';\nimport { words } from '${toNew}/words.json';\nimport { records as again } from '${toNew}/records';\nexport const menu = [records, words, again];\n`);
  // A file under the root package keeps the name the root now points at the new place.
  assert.equal(movedText({ tree, row, path: 'tools/ui/show/list.tsx', text: read('tools/ui/show/list.tsx') }), read('tools/ui/show/list.tsx'));
  // A file that names a moved path as text names the new one.
  assert.match(movedText({ tree, row, path: 'tools/old-app/moved-from.json', text: read('tools/old-app/moved-from.json') }), /tools\/screens\/show\/what-every-screen-uses\/records\.ts/);
});

test('the plan writes every new place and every file the move changes, and removes every old place', () => {
  const folder = repository(files);
  const plan = planInsideOneTree({ tree: openTreeAt(folder, 'HEAD'), row });
  assert.deepEqual(plan.remove, ['tools/old-app/web/src/records.ts', 'tools/old-app/web/src/words.json']);
  assert.deepEqual(plan.write, [
    'tools/find/show/screen.ts',
    'tools/old-app/moved-from.json',
    'tools/old-app/web/src/menu.ts',
    'tools/screens/show/what-every-screen-uses/records.ts',
    'tools/screens/show/what-every-screen-uses/words.json',
  ]);
  assert.deepEqual(plan.unread, []);
});

test('a move onto a file the tree holds, or of a file it does not hold, is refused', () => {
  const folder = repository(files);
  const tree = openTreeAt(folder, 'HEAD');
  assert.throws(() => planInsideOneTree({ tree, row: { moves: [{ from: 'tools/ui/show/card.ts', to: 'tools/ui/show/list.tsx' }] } }), { code: 'place_taken' });
  assert.throws(() => planInsideOneTree({ tree, row: { moves: [{ from: 'tools/ui/show/none.ts', to: 'tools/ui/show/x.ts' }] } }), { code: 'file_missing' });
  assert.throws(() => planInsideOneTree({ tree, row: { moves: [] } }), { code: 'moves_missing' });
});

test('apply makes the move in the folder it runs from: new places and importers written, old places gone', () => {
  const folder = repository(files);
  const rowFile = join(folder, 'row.json');
  writeFileSync(rowFile, JSON.stringify(row));
  const run = execFileSync('node', [join(import.meta.dirname, '..', 'do-work', 'move-inside-one-tree.mjs'), rowFile, 'apply', 'HEAD'], { cwd: folder, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(run), { written: 5, removed: 2, unread: [] });
  assert.equal(existsSync(join(folder, 'tools/old-app/web/src/records.ts')), false);
  assert.equal(readFileSync(join(folder, 'tools/screens/show/what-every-screen-uses/words.json'), 'utf8'), '{"words":"kept"}\n');
  assert.match(readFileSync(join(folder, 'tools/find/show/screen.ts'), 'utf8'), /screens\/show\/what-every-screen-uses\/records\.ts/);
});

test('a file the row names in replaces is written over by the moved file, and write needs no bytes for it', () => {
  const folder = repository({ ...files, 'tools/screens/show/what-every-screen-uses/words.json': '{"words":"shim"}\n' });
  assert.throws(() => planInsideOneTree({ tree: openTreeAt(folder, 'HEAD'), row }), { code: 'place_taken' });
  const over = { ...row, replaces: ['tools/screens/show/what-every-screen-uses/words.json'] };
  const plan = planInsideOneTree({ tree: openTreeAt(folder, 'HEAD'), row: over });
  assert.equal(plan.write.filter(path => path.endsWith('words.json')).length, 1);
  const rowFile = join(folder, 'row.json');
  writeFileSync(rowFile, JSON.stringify(over));
  const bytes = execFileSync('node', [join(import.meta.dirname, '..', 'do-work', 'move-inside-one-tree.mjs'), rowFile, 'write', 'tools/screens/show/what-every-screen-uses/words.json', 'HEAD'], { cwd: folder, input: '', encoding: 'utf8' });
  assert.equal(bytes, '{"words":"kept"}\n');
});

test('a list of laid-out files (package-files.json, a card) lays a moved file out from the tool that now holds it', () => {
  const text = `${JSON.stringify({
    'tool:a': [{ package: 'old-app', paths: ['web/src/words.json', 'web/src/menu.ts'], at: '/opt/old-app' }, { package: 'screens', paths: ['show/x.ts'], at: '/opt/screens' }],
    'tool:b': [{ package: 'old-app', paths: ['web/src/words.json'], at: '/opt/old-app' }],
    'tool:c': [{ package: 'old-app', paths: ['web/src/menu.ts'], at: '/opt/old-app' }],
    'tool:e': [{ package: 'react', version: '19' }, { package: 'old-app', paths: ['web/src/words.json'], at: '/opt/old-app' }],
  }, null, 1)}\n`;
  const out = JSON.parse(movedLayouts(text, new Map([['tools/old-app/web/src/words.json', 'tools/screens/show/words.json']])));
  assert.deepEqual(out['tool:a'], [{ package: 'old-app', paths: ['web/src/menu.ts'], at: '/opt/old-app' }, { package: 'screens', paths: ['show/x.ts', 'show/words.json'], at: '/opt/screens' }]);
  assert.deepEqual(out['tool:b'], [{ package: 'screens', paths: ['show/words.json'], at: '/opt/screens' }]);
  assert.deepEqual(out['tool:c'], JSON.parse(text)['tool:c']);
  assert.deepEqual(out['tool:e'], [{ package: 'react', version: '19' }, { package: 'screens', paths: ['show/words.json'], at: '/opt/screens' }]);
  assert.equal(movedLayouts(text, new Map([['tools/old-app/web/src/none.ts', 'tools/screens/show/none.ts']])), text);
  const card = `${JSON.stringify({ invoke: { files: { package_files: [{ package: 'old-app', paths: ['web/src/words.json'], at: '/opt/old-app' }] } } }, null, 1)}\n`;
  assert.deepEqual(JSON.parse(movedLayouts(card, new Map([['tools/old-app/web/src/words.json', 'tools/screens/show/words.json']]))).invoke.files.package_files, [{ package: 'screens', paths: ['show/words.json'], at: '/opt/screens' }]);
  const folder = JSON.stringify({ 'tool:d': [{ package: 'old-app', paths: ['web/src'], at: '/opt/old-app' }] }, null, 1);
  assert.throws(() => movedLayouts(folder, new Map([['tools/old-app/web/src/words.json', 'tools/screens/show/words.json']])), { code: 'folder_laid_out' });
});

test('a tool page file that asks for a moved file its own folder lacks (the page answers with the shell\'s) asks for the real place', () => {
  const folder = repository({
    ...files,
    'tools/old-app/part.json': JSON.stringify({ workspace_pages: { shell: { folder: 'web' } } }),
    'tools/old-app/web/src/workspace/records.ts': 'export const records = 1;\n',
    'tools/find/web/src/workspace/list-screen.tsx': "import { records } from './records';\nimport { local } from './local';\nexport const x = [records, local];\n",
    'tools/find/web/src/workspace/local.ts': 'export const local = 1;\n',
  });
  const over = { moves: [{ from: 'tools/old-app/web/src/workspace/records.ts', to: 'tools/screens/show/records.ts' }] };
  const tree = openTreeAt(folder, 'HEAD');
  const text = tree.read('tools/find/web/src/workspace/list-screen.tsx').toString('utf8');
  assert.equal(movedText({ tree, row: over, path: 'tools/find/web/src/workspace/list-screen.tsx', text }),
    `import { records } from '${up('..', '..', '..', '..', 'screens', 'show', 'records')}';\nimport { local } from './local';\nexport const x = [records, local];\n`);
});

test('a name the page answers for every tool (the shell package.json) follows a moved file, a name the row re-points stays, and the move row is not rewritten', () => {
  const folder = repository({
    'package.json': JSON.stringify({ name: 'tree', type: 'module', imports: { '#tools/*': './tools/*' } }),
    'tools/old-app/part.json': JSON.stringify({ workspace_pages: { shell: { folder: 'web' } } }),
    'tools/old-app/web/package.json': JSON.stringify({ imports: { '#records': './src/workspace/records.ts', '#workspace/*': './src/workspace/*' } }),
    'tools/old-app/web/src/workspace/records.ts': 'export const records = 1;\n',
    'tools/old-app/web/src/workspace/filter.ts': 'export const filter = 1;\n',
    'tools/find/show/screen.ts': "import { records } from '#records';\nimport { filter } from '#workspace/filter.ts';\nexport const x = [records, filter];\n",
    'tools/old-app/move-rows/row.json': JSON.stringify({ moves: [{ from: 'tools/old-app/web/src/workspace/records.ts', to: 'tools/screens/show/records.ts' }] }),
  });
  const row = {
    moves: [{ from: 'tools/old-app/web/src/workspace/records.ts', to: 'tools/screens/show/records.ts' }, { from: 'tools/old-app/web/src/workspace/filter.ts', to: 'tools/screens/show/filter.ts' }],
    names: { '#records': 'tools/screens/show/records.ts' },
  };
  const tree = openTreeAt(folder, 'HEAD');
  const text = tree.read('tools/find/show/screen.ts').toString('utf8');
  assert.equal(movedText({ tree, row, path: 'tools/find/show/screen.ts', text }),
    `import { records } from '#records';\nimport { filter } from '${up('..', '..', 'screens', 'show', 'filter.ts')}';\nexport const x = [records, filter];\n`);
  assert.equal(planInsideOneTree({ tree, row }).write.includes('tools/old-app/move-rows/row.json'), false);
});
