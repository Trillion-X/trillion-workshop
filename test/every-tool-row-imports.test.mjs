// Every tool row packs the files its entry program reaches through relative imports (test-helpers/tool-row-imports.mjs).
// A gap is a file the engine would start without: ERR_MODULE_NOT_FOUND on the installed snapshot. Read from HEAD, so the
// check judges the tree under test.
import { tempFolder } from '../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { dirname, join, posix, resolve } from 'node:path';
import { packageFilesByRow, toolRowFindings } from '../test-helpers/tool-row-imports.mjs';
import { MODULES, PINNED_FILES, npmPlace } from '../test-helpers/pinned-files.mjs';
import { judgedTree, withEnv } from '../test-helpers/judged-tree.mjs';
import { rows } from '../test-helpers/tool-rows.mjs';

const repo = resolve(import.meta.dirname, '..');

// The layout judged is the one the engine lays each row out with: the row's items in package-files.json (packageFilesByRow,
// written by test-helpers/write-package-files.mjs), not the card's own invoke.files.package_files. Since Nov 19 2026 the
// generated file adds every file the walk reaches; the card lists are not kept whole, so judging them reported the lazily
// loaded host-actions chain of tools/workflows/do-work/run-a-function.mjs as 12,176 gaps the engine never had (Nov 29 2026).
// Judged as the engine runs it: an import resolves from each place its importer is laid, and is met when some item lays the
// file at the path it resolves to. An entry program is met when an item lays its own path.
const roots = items => (items || []).filter(item => item.package && item.at)
  .flatMap(item => (item.paths || []).map(path => ({ pkg: item.package, rel: path.replace(/\/$/, ''), at: item.at })));
const lays = (items, installed) => roots(items).some(({ rel, at }) => {
  const root = rel === '.' ? at : `${at}/${rel}`;
  return installed === root || installed.startsWith(`${root}/`);
});
const placesOf = (items, ws) => {
  const [, pkg, ...rest] = ws.split('/');
  const rel = rest.join('/');
  return roots(items).filter(r => r.pkg === pkg && (r.rel === '.' || rel === r.rel || rel.startsWith(`${r.rel}/`))).map(r => `${r.at}/${rel}`);
};
const met = (items, f) => f.kind === 'argv-not-declared'
  ? typeof f.target === 'string' && lays(items, f.target)
  : Boolean(f.from && f.spec) && placesOf(items, f.from).some(place => {
    // The same names the walker tries for an import written without its extension.
    const target = posix.resolve(posix.dirname(place), f.spec);
    return ['', '.mjs', '.js', '.ts', '.py', '/index.mjs', '/index.js'].some(end => lays(items, target + end));
  });

test('every tool row packs every file its entry program reaches through a relative import, and names its entry program', () => {
  const { env, ref } = judgedTree(repo);
  const { results } = withEnv(env, () => toolRowFindings({ repo, ref }));
  const gaps = results.flatMap(row => (row.findings || [])
    .filter(f => f.kind === 'missing-relative-import' || f.kind === 'argv-not-declared')
    .filter(f => !met(row.items, f))
    .map(f => `${row.row_file} ${row.id}: ${f.kind} ${f.spec ?? f.target ?? ''} ${f.needs ?? ''}`.trim()));
  assert.deepEqual(gaps, [], `\n${gaps.join('\n')}\n\nThe engine lays these rows out without each file named. Regenerate package-files.json (node test-helpers/write-package-files.mjs, after committing the code change) so the walk lays it; a file it still cannot lay is one the tree does not hold or the row's program does not name.`);
});

// Every tool row of every row source (test-helpers/tool-rows.mjs: cards and the files a tool-row-source lists): what it pins
// itself (invoke.packages) and what it lays (invoke.files.package_files).
const toolRows = () => rows().map(({ payload }) => payload).filter(payload => payload?.kind === 'ai-tool-descriptor');

// An npm package (a tgz pin) is laid where Node finds it (npmPlace); any other pin (a wheel, a program) is laid where its row says.
const npmPin = (name, pin) => pin?.archive === 'tgz' || name.startsWith(MODULES);

test('every package a tool row\'s package_files names is one the Workshop\'s pinned files or the row itself pin, and each is placed once under its lockfile folder', () => {
  const { env, ref } = judgedTree(repo);
  const byRow = withEnv(env, () => packageFilesByRow({ repo, ref }));
  const pinned = JSON.parse(readFileSync(join(repo, PINNED_FILES), 'utf8')).packages;
  const ownPins = new Map(toolRows().map(row => [row.id, row.invoke?.packages ?? {}]));
  const unpinned = [];
  for (const [id, items] of Object.entries(byRow)) {
    const placed = new Set();
    const pins = { ...pinned, ...ownPins.get(id) };
    for (const item of items.filter(item => item.packages)) {
      for (const name of item.packages) {
        if (!pins[name]) unpinned.push(`${id}: ${name}`);
        if (npmPin(name, pins[name]) && item.at !== npmPlace(name)) unpinned.push(`${id}: ${name} is placed at ${item.at}`);
        if (placed.has(item.at + name)) unpinned.push(`${id}: ${name} is placed twice`);
        placed.add(item.at + name);
      }
    }
    assert.ok(items.every(item => !item.module && !item.module_tree), `${id} names an npm module item, which the engine does not read`);
  }
  assert.deepEqual(unpinned, [], `\n${unpinned.join('\n')}\n\nRun test-helpers/write-pinned-files.mjs after changing the lockfile, and name a package by its lockfile key.`);
});

test('a folder that is not the top of a git repository is refused, not judged by the repository around it', () => {
  const folder = tempFolder(join(tmpdir(), 'tool-row-imports-'));
  assert.throws(() => toolRowFindings({ repo: folder, ref: 'HEAD' }), /is not the top of a git repository/);
});

test('reading the imports of a long file takes time in proportion to its size', async () => {
  const { specsOf } = await import('../test-helpers/tool-row-imports.mjs');
  const word = 'export a b c d e f g h i j ';
  // The fastest of five reads: on a loaded computer one read can be paused by other work, which says nothing about the scan,
  // and the fastest is the time the scan itself takes.
  const once = text => { const start = process.hrtime.bigint(); specsOf(text); return Number(process.hrtime.bigint() - start) / 1e6; };
  const clock = reps => { const text = word.repeat(reps) + "import x from './x.mjs';"; return Math.min(...Array.from({ length: 5 }, () => once(text))); };
  clock(200);
  const small = Math.max(clock(2000), 1);
  const large = clock(8000);
  assert.ok(large < small * 10, `4x the text took ${(large / small).toFixed(1)}x the time`);
  assert.deepEqual(specsOf("import { a,\n b } from './y.mjs';\nexport * from './z.mjs';\nconst m = await import('./w.mjs');"), ['./y.mjs', './z.mjs', './w.mjs']);
});

test('reading file literals stays linear on a minified line', async () => {
  const { loadsOf } = await import('../test-helpers/tool-row-imports.mjs');
  assert.deepEqual(loadsOf("'alone'; x=\t'a.py'; f(\u00a0'b.js', 'c.mjs'); x + 'name'\n// f('ignored')"), [
    { literal: 'alone', call: false }, { literal: 'a.py', call: true },
    { literal: 'b.js', call: true }, { literal: 'c.mjs', call: true }, { literal: 'name', call: false },
  ]);
  const clock = count => {
    const src = "f('named-file.mjs');".repeat(count);
    const times = Array.from({ length: 3 }, () => {
      const start = process.hrtime.bigint();
      assert.equal(loadsOf(src).length, count);
      return Number(process.hrtime.bigint() - start) / 1e6;
    });
    return Math.min(...times);
  };
  clock(200);
  const small = Math.max(clock(2000), 1);
  const large = clock(8000);
  assert.ok(large < small * 10, `4x the line took ${(large / small).toFixed(1)}x the time`);
});

test('type-only imports are not followed, because they are erased before the program runs', async () => {
  const { specsOf } = await import('../test-helpers/tool-row-imports.mjs');
  assert.deepEqual(specsOf("import type { A } from './types.ts';\nexport type { B } from './more.ts';\nimport { c } from './real.ts';"), ['./real.ts']);
});

// A tree of two tools committed into a throwaway repository: `user` reaches `shared` through a .ts program and a relative import.
function fixtureFindings(sharedEntry, viaTail = '') {
  const folder = tempFolder(join(tmpdir(), 'tool-row-imports-fixture-'));
  const write = (file, text) => { mkdirSync(dirname(join(folder, file)), { recursive: true }); writeFileSync(join(folder, file), text); };
  const row = { kind: 'ai-tool-descriptor', id: 'tool:user', status: 'live', invoke: { run: ['node', '/opt/user/do-work/run.mjs'], files: { package_files: [{ package: 'user', paths: ['do-work'], at: '/opt/user' }, sharedEntry] } } };
  write('tools/user/what-this-tool-does-and-how-to-run-it.json', JSON.stringify({ records: [{ payload: row }] }));
  write('tools/user/do-work/run.mjs', "import { go } from './via.ts';\ngo();\n");
  write('tools/user/do-work/via.ts', "import type { T } from './types.ts';\nexport { go } from '../../shared/read-data/go.mjs';\n" + viaTail);
  write('tools/shared/read-data/go.mjs', 'export const go = () => 1;\n');
  write('test-helpers/tool-row-imports.json', JSON.stringify({ provided_by_the_system: [] }));
  write('package-lock.json', JSON.stringify({ packages: {} }));
  const git = args => execFileSync('git', ['-C', folder, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 'check', GIT_AUTHOR_EMAIL: 'check@example.test', GIT_COMMITTER_NAME: 'check', GIT_COMMITTER_EMAIL: 'check@example.test' } }).toString().trim();
  git(['init', '-q']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'fixture']);
  return toolRowFindings({ repo: folder, ref: 'HEAD' }).results.flatMap(r => r.findings).map(f => `${f.kind} ${f.needs ?? ''}`.trim());
}

test('a file reached through a .ts program is packed, and only where a relative import finds it', () => {
  assert.deepEqual(fixtureFindings({ package: 'shared', paths: ['read-data'], at: '/opt/shared' }), []);
  assert.deepEqual(fixtureFindings({ package: 'shared', paths: ['read-data'], at: '/opt/node_modules/trillion-workshop/tools/shared' }), ['missing-relative-import tools/shared/read-data/go.mjs']);
  assert.deepEqual(fixtureFindings({ package: 'other', paths: ['read-data'], at: '/opt/other' }), ['missing-relative-import tools/shared/read-data/go.mjs']);
});

// A tool imports the Workshop by its own package name (trillion-workshop/tools/<package>/<path>): the file it names is followed like
// any file a program reaches, so a file it imports that is not packed is a gap, and an import of the Workshop outside the tools is
// named, not silently passed.
test('a bare import of the Workshop by its own name is followed into the tree, and the file it names is walked for its own imports', () => {
  const folder = tempFolder(join(tmpdir(), 'tool-row-imports-own-name-'));
  const write = (file, text) => { mkdirSync(dirname(join(folder, file)), { recursive: true }); writeFileSync(join(folder, file), text); };
  const row = { kind: 'ai-tool-descriptor', id: 'tool:user', status: 'live', invoke: { run: ['node', '/opt/user/do-work/run.mjs'], files: { package_files: [{ package: 'user', paths: ['do-work'], at: '/opt/user' }] } } };
  write('tools/user/what-this-tool-does-and-how-to-run-it.json', JSON.stringify({ records: [{ payload: row }] }));
  write('tools/user/do-work/run.mjs', "import { identify } from 'trillion-workshop/tools/content-identity/read-data/identity.mjs';\nimport { x } from 'trillion-workshop/test-helpers/outside.mjs';\nidentify(x);\n");
  write('tools/content-identity/read-data/identity.mjs', "import { hash } from '" + ['.', 'hash.mjs'].join('/') + "';\nexport const identify = () => hash();\nexport const words = () => import('" + ['..', '..', 'shared-words', 'say.mjs'].join('/') + "');\n");
  write('tools/content-identity/read-data/hash.mjs', 'export const hash = () => 1;\n');
  write('tools/shared-words/say.mjs', 'export const say = () => 1;\n');
  write('test-helpers/outside.mjs', 'export const x = 1;\n');
  write('package.json', JSON.stringify({ name: 'trillion-workshop' }));
  write('tools/user/what-this-tool-does-and-how-to-run-it.json.unused', '');
  write('test-helpers/tool-row-imports.json', JSON.stringify({ provided_by_the_system: [] }));
  write('package-lock.json', JSON.stringify({ packages: {} }));
  const git = args => execFileSync('git', ['-C', folder, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 'check', GIT_AUTHOR_EMAIL: 'check@example.test', GIT_COMMITTER_NAME: 'check', GIT_COMMITTER_EMAIL: 'check@example.test' } }).toString();
  git(['init', '-q']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'fixture']);
  const { results } = toolRowFindings({ repo: folder, ref: 'HEAD' });
  const found = results.flatMap(r => r.findings).map(f => `${f.kind} ${f.needs ?? f.spec ?? ''}`.trim());
  // hash.mjs is in the folder laid whole under the Workshop's name, so it is there; the lazy import of another tool resolves
  // from where identity.mjs is laid, so it is laid under that name too, never at /opt/shared-words.
  assert.deepEqual(found.sort(), ['missing-relative-import tools/shared-words/say.mjs', 'workshop-import-outside-tools trillion-workshop/test-helpers/outside.mjs']);
  assert.deepEqual(results.find(r => r.id === 'tool:user').items.filter(item => item.package !== 'user'), [
    { package: 'content-identity', paths: ['read-data'], at: '/opt/node_modules/trillion-workshop/tools/content-identity' },
    { package: 'shared-words', paths: ['say.mjs'], at: '/opt/node_modules/trillion-workshop/tools/shared-words' },
  ]);
});

// The engine copies each path a row lays from the row's package into the run's folder before the program starts, and refuses the
// run when one is gone (container.rs copy_tree: NotRunnableHere). A file moved, renamed or kept once in another tool leaves the
// rows that laid it unable to start anything, so every laid path is one the tree holds.
test('every path a tool row lays is a file or folder of its package', () => {
  const gone = [];
  for (const tool of readdirSync(join(repo, 'tools'), { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const file = join(repo, 'tools', tool.name, 'what-this-tool-does-and-how-to-run-it.json');
    if (!existsSync(file)) continue;
    for (const { payload } of JSON.parse(readFileSync(file, 'utf8')).records ?? []) {
      for (const entry of [payload?.invoke?.files?.package_files ?? []].flat()) {
        if (typeof entry?.package !== 'string') continue;
        for (const laid of entry.paths ?? []) if (!existsSync(join(repo, 'tools', entry.package, laid))) gone.push(`${payload.id}: tools/${entry.package}/${laid}`);
      }
    }
  }
  assert.deepEqual(gone, [], `\n${gone.join('\n')}\n\nLay the file where it is now (its kept copy, or its new folder), or take the path out of the row.`);
});

// A row may pin a package itself (invoke.packages: name, version and fetched archive). The engine fetches it, but a bare import
// finds it only where a package_files entry lays it, where Node looks (npmPlace: /opt/node_modules/<name>, or /opt/<key> for a
// lockfile key); a pinned package laid nowhere is a program that starts and then fails "Cannot find package" the first time it
// imports it. A pin that is not an npm package (a wheel) is laid where the row's entry says.
test('every package a tool row pins in invoke.packages is laid, an npm package where Node finds it', () => {
  const unlaid = [];
  for (const row of toolRows()) {
    const invoke = row.invoke ?? {};
    const entries = [invoke.files?.package_files ?? []].flat();
    for (const [name, pin] of Object.entries(invoke.packages ?? {})) {
      const laid = entries.filter(entry => (entry.packages ?? []).includes(name));
      if (!laid.some(entry => !npmPin(name, pin) || entry.at === npmPlace(name))) unlaid.push(`${row.id}: ${name}`);
    }
  }
  assert.deepEqual(unlaid, [], `\n${unlaid.join('\n')}\n\nAdd { packages: [name], at } to the row's invoke.files.package_files, at where Node finds an npm package (/opt/node_modules/<name>).`);
});

test('a bare import of a package the row pins counts as declared only where the row lays it', () => {
  const findings = laid => {
    const folder = tempFolder(join(tmpdir(), 'tool-row-imports-pinned-'));
    const write = (file, text) => { mkdirSync(dirname(join(folder, file)), { recursive: true }); writeFileSync(join(folder, file), text); };
    const files = [{ package: 'user', paths: ['do-work'], at: '/opt/user' }, ...(laid ? [{ packages: ['pg'], at: '/opt/node_modules/pg' }] : [])];
    const row = { kind: 'ai-tool-descriptor', id: 'tool:user', status: 'live', invoke: { run: ['node', '/opt/user/do-work/run.mjs'], packages: { pg: { version: '8.23.1' } }, files: { package_files: files } } };
    write('tools/user/what-this-tool-does-and-how-to-run-it.json', JSON.stringify({ records: [{ payload: row }] }));
    write('tools/user/do-work/run.mjs', "const { default: pg } = await import('pg');\nexport { pg };\n");
    write('test-helpers/tool-row-imports.json', JSON.stringify({ provided_by_the_system: [] }));
    write('package-lock.json', JSON.stringify({ packages: {} }));
    const git = args => execFileSync('git', ['-C', folder, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 'check', GIT_AUTHOR_EMAIL: 'check@example.test', GIT_COMMITTER_NAME: 'check', GIT_COMMITTER_EMAIL: 'check@example.test' } }).toString().trim();
    git(['init', '-q']);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'fixture']);
    return toolRowFindings({ repo: folder, ref: 'HEAD' }).results.flatMap(r => r.findings).filter(f => f.kind === 'bare-import-not-declared').map(f => f.spec);
  };
  assert.deepEqual(findings(true), []);
  assert.deepEqual(findings(false), ['pg']);
});

// The same shape one place over: a tool's part.json names the files other code reaches, `exports` by name and `public` as a list, and
// an entry whose file is gone names something that loads nothing. Every entry names a file (or, for `<name>/*`, a folder) the tool holds.
test('every part.json export and public entry names a file or folder its tool holds', () => {
  const gone = [];
  // A target is a path in the tool's own folder, or, when it starts with tools/, a file of another tool named from the repository's top (a
  // part that exports another tool's file as its own).
  const holds = (tool, target) => existsSync(join(repo, 'tools', tool, target.replace(/\/\*$/, ''))) || target.startsWith('tools/') && existsSync(join(repo, target.replace(/\/\*$/, '')));
  for (const tool of readdirSync(join(repo, 'tools'), { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const file = join(repo, 'tools', tool.name, 'part.json');
    if (!existsSync(file)) continue;
    const part = JSON.parse(readFileSync(file, 'utf8'));
    for (const [name, target] of Object.entries(part.exports ?? {})) if (!holds(tool.name, target)) gone.push(`tools/${tool.name}/part.json exports ${name}: ${target}`);
    for (const target of part.public ?? []) if (typeof target === 'string' && !target.includes('*') && !holds(tool.name, target)) gone.push(`tools/${tool.name}/part.json public: ${target}`);
  }
  assert.deepEqual(gone, [], `\n${gone.join('\n')}\n\nPoint each entry at a file the tool holds, or remove it.`);
});

// A package a row lays imports, at run time, the packages its lockfile entry depends on; each of those its laid files import is
// laid beside it, or the program stops at module load ("Cannot find package 'tldts-core' imported from /opt/node_modules/tldts").
// tool:walk-a-new-person-through-first-setup failed every live run this way (Nov 18 2026). Only dependencies the package's laid
// code names count: a dependency kept for types (@babel/parser's @babel/types) is never loaded.
test('every package a tool row lays has each dependency its laid code imports laid beside it', () => {
  const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8')).packages;
  const named = /(?:\brequire\(\s*|\bfrom\s*|\bimport\(\s*|^\s*import\s+)['"]((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/[\w./-]*)?)['"]/gm;
  const top = spec => spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  const read = new Map();
  const importsOf = (name, laid) => {
    const key = `${name}|${laid}`;
    if (!read.has(key)) {
      const found = new Set();
      const walk = path => {
        if (!existsSync(path)) return;
        if (statSync(path).isDirectory()) { for (const entry of readdirSync(path)) walk(join(path, entry)); return; }
        if (/\.(c|m)?js$/.test(path)) for (const match of readFileSync(path, 'utf8').matchAll(named)) found.add(top(match[1]));
      };
      walk(join(repo, 'node_modules', name, laid));
      read.set(key, found);
    }
    return read.get(key);
  };
  const unlaid = [];
  for (const tool of readdirSync(join(repo, 'tools'), { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const file = join(repo, 'tools', tool.name, 'what-this-tool-does-and-how-to-run-it.json');
    if (!existsSync(file)) continue;
    for (const { payload } of JSON.parse(readFileSync(file, 'utf8')).records ?? []) {
      const items = [payload?.invoke?.files?.package_files ?? []].flat().filter(item => item && typeof item === 'object');
      const laid = new Set(items.flatMap(item => item.packages ?? []));
      for (const item of items) for (const key of item.packages ?? []) {
        if (!key.startsWith('node_modules/')) continue;
        const name = key.slice('node_modules/'.length);
        const used = new Set((item.paths ?? ['.']).flatMap(path => [...importsOf(name, path)]));
        for (const dependency of Object.keys(lock[key]?.dependencies ?? {})) {
          if (used.has(dependency) && !laid.has(`node_modules/${dependency}`)) unlaid.push(`${payload.id}: ${name} needs ${dependency}`);
        }
      }
    }
  }
  assert.deepEqual(unlaid, [], `\n${unlaid.join('\n')}\n\nAdd { packages: ["node_modules/<dependency>"], paths, at: "/opt/node_modules/<dependency>" } to the row's invoke.files.package_files.`);
});

// Lays one row out as the engine does (container.rs: each item copied at its own `at`, a folder standing for `/`), from the tree's
// files, and answers the folder.
function layOut(items, folder) {
  for (const item of items) {
    if (!item.package) continue;
    for (const path of item.paths || []) {
      const from = join(repo, 'tools', item.package, path === '.' ? '' : path);
      if (!existsSync(from)) continue;
      cpSync(from, join(folder, item.at, path === '.' ? '' : path), { recursive: true, dereference: true });
    }
  }
  return folder;
}

// A lazy import resolves from where its importer is laid. tool:read-form-results reaches
// query-and-change-list-rows/src/list-aggregates.mjs by its relative path (since Dec 1 2026, 0ece28fff8 and fecc15976e, no file
// reaches the Workshop by its package name); its aggregateRows loads ./list-refusals.mjs only when called, and that reaches
// ../../shared-code and ../../keep-lists-of-rows from there. Before Nov 29 2026 a lazily reached file was not laid beside its
// importer, so the first refusal stopped with ERR_MODULE_NOT_FOUND instead of refusing.
test('a row laid out by its generated items can call a lazily loaded refusal from where the file is laid', () => {
  const { env, ref } = judgedTree(repo);
  const items = withEnv(env, () => packageFilesByRow({ repo, ref }))['tool:read-form-results'];
  assert.ok(items, 'tool:read-form-results has a layout');
  const root = layOut(items, tempFolder(join(tmpdir(), 'tool-row-lazy-refusal-')));
  const file = join(root, 'opt/query-and-change-list-rows/src/list-aggregates.mjs');
  assert.ok(existsSync(file), 'list-aggregates.mjs is laid at /opt/query-and-change-list-rows');
  const probe = `const { aggregateRows } = await import(${JSON.stringify(pathToFileURL(file).href)});
try { await aggregateRows({ find: async () => null }, 'list:none', {}); console.log(JSON.stringify({ answered: true })); }
catch (error) { console.log(JSON.stringify({ code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) })); }`;
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: root }).toString().trim().split('\n').at(-1));
  assert.notEqual(out.code, 'ERR_MODULE_NOT_FOUND', `the refusal path stopped on a module the layout lacks: ${out.message}`);
});

// A specifier that opens with a scheme and a colon names a module the engine provides to a run (as node: names Node's own); no npm package
// name holds a colon, so an import of one, even a dynamic one, is not a package the row must lay.
test('an import of a module named with a scheme and a colon is provided by the engine, not a package the row lays', () => {
  const shared = { package: 'shared', paths: ['read-data'], at: '/opt/shared' };
  assert.deepEqual(fixtureFindings(shared, "const { found } = process.env.X ? await import('engine:provided-module') : {};\n"), []);
});
