// Every tool folder's rows, checked the way Trillion reads them before it offers a tool: each tools/<name>/what-this-tool-does-and-how-to-run-it.json
// is { records: [{ payload }] }; a row's files (invoke.files.package_files) name a tool folder here and paths that are
// in it; a tool-row-source's list.records names a records file (or a folder of them) here holding rows of its kind; every licence class a
// row names is in licence-classes.json; no two rows share an id; and a folder with no row is a library some row
// packs. A registered library may instead expose its capability entry through part.json's public list.
// Nothing here names a tool.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, posix, resolve } from 'node:path';
import { CARD, folders, json, programOf, root, rows as readRows, tools } from '../test-helpers/tool-rows.mjs';
import { laidSpecs } from '../test-helpers/run-a-row.mjs';

const classes = new Set(json(resolve(root, 'licence-classes.json')).records.map(record => record.payload.id));
const rows = readRows();

// A folder with no row of its own is a library: some row is laid out with files from it (the items the engine lays it out
// with, package-files.json, else its card's invoke.files.package_files: run-a-row laidSpecs).
const packed = new Set(rows.flatMap(({ payload }) => (payload.invoke ? laidSpecs(payload) : []).map(item => item.package)));

// Or it is a part another code tree imports from this package (moved here by tools/move-code-between-trees): its
// part.json names that tree in imported_by, and its moved-from.json names where each file came from.
const importedPart = folder => {
  const part = join(tools, folder, 'part.json');
  if (!existsSync(part)) return false;
  const named = json(part).imported_by;
  return Array.isArray(named) && named.length > 0 && named.every(name => typeof name === 'string' && name) && existsSync(join(tools, folder, 'moved-from.json'));
};

// A capability's declared public library is a real owner even before an app installs it. Its entry must be
// both explicitly exported and present; a public list alone or an unrelated capability grants no exemption.
const capabilityRows = json(join(root, 'capabilities.json')).capabilities;
const registeredLibraryEntry = (folder, part, capabilities, present) => {
  const prefix = `tools/${folder}/`;
  const owners = capabilities.filter(row => Array.isArray(row.owner) && row.owner.includes(prefix));
  if (!owners.length || !Array.isArray(part?.public)) return false;
  return owners.some(row => typeof row.capability === 'string' && row.capability.length > 0
    && capabilities.filter(other => other.capability === row.capability)
      .every(other => Array.isArray(other.owner) && typeof other.entry === 'string')
    && new Set(capabilities.filter(other => other.capability === row.capability)
      .map(other => JSON.stringify([other.entry, [...(other.owner ?? [])].sort()]))).size === 1
    && typeof row.entry === 'string' && row.entry.startsWith(prefix)
    && part.public.some(path => typeof path === 'string' && !path.startsWith('/') && !path.includes('\\')
      && !path.split('/').some(part => !part || part === '.' || part === '..') && prefix + path === row.entry)
    && present(row.entry));
};
const registeredLibrary = folder => {
  const path = join(tools, folder, 'part.json');
  return existsSync(path) && lstatSync(path).isFile() && registeredLibraryEntry(folder, json(path), capabilityRows, entry => {
    const source = join(root, entry);
    return existsSync(source) && lstatSync(source).isFile() && realpathSync(source) === join(realpathSync(root), entry);
  });
};

test('every tool folder offers at least one row, or is a library a row packs, or a part another tree imports', t => {
  const represented = folder => rows.some(row => row.folder === folder) || packed.has(folder) || importedPart(folder) || registeredLibrary(folder);
  const missing = folders.filter(folder => !represented(folder));
  if (missing.length) t.diagnostic(`Unrepresented tool folders: ${missing.join(', ')}`);
  for (const folder of folders) {
    assert.ok(represented(folder),
      `tools/${folder} offers no row, no row packs it, no tree imports it, and no declared capability entry is exported by its part.json`);
  }
});

test('a declared library requires its exact owner, exported entry and real source file', () => {
  const part = { public: ['read-data/owner.mjs'] };
  const row = { capability: 'read the synthetic owner', owner: ['tools/synthetic/'], entry: 'tools/synthetic/read-data/owner.mjs' };
  const present = entry => entry === row.entry;
  assert.equal(registeredLibraryEntry('synthetic', part, [row], present), true);
  assert.equal(registeredLibraryEntry('synthetic', part, [], present), false);
  assert.equal(registeredLibraryEntry('synthetic', part, [row, { ...row }], present), true, 'identical declarations do not create a second owner');
  assert.equal(registeredLibraryEntry('synthetic', part, [row, { ...row, owner: ['tools/another/'] }], present), false, 'one job cannot name conflicting owners');
  assert.equal(registeredLibraryEntry('synthetic', part, [row, { ...row, owner: {} }], present), false, 'a malformed competing claim fails closed');
  const another = { capability: 'apply a synthetic notice', owner: row.owner, entry: 'tools/synthetic/read-data/another.mjs' };
  assert.equal(registeredLibraryEntry('synthetic', { public: [...part.public, 'read-data/another.mjs'] }, [row, another], () => true), true, 'one library can expose distinct jobs');
  assert.equal(registeredLibraryEntry('synthetic', part, [row, { ...row, capability: 'write the synthetic owner' }], present), true, 'one module can expose distinct jobs');
  assert.equal(registeredLibraryEntry('synthetic', { public: ['read-data/./owner.mjs'] }, [{ ...row, entry: 'tools/synthetic/read-data/./owner.mjs' }], () => true), false);
  assert.equal(registeredLibraryEntry('synthetic', { public: ['read-data\\owner.mjs'] }, [{ ...row, entry: 'tools/synthetic/read-data\\owner.mjs' }], () => true), false);
  assert.equal(registeredLibraryEntry('synthetic', part, [{ ...row, owner: ['tools/another/'] }], present), false);
  assert.equal(registeredLibraryEntry('synthetic', { public: ['read-data/unrelated.mjs'] }, [row], present), false);
  assert.equal(registeredLibraryEntry('synthetic', part, [row], () => false), false);
  assert.equal(registeredLibraryEntry('synthetic', { public: ['../other.mjs'] }, [{ ...row, entry: 'tools/synthetic/../other.mjs' }], () => true), false);
});

test('no two rows share an id', () => {
  const seen = new Map();
  for (const { folder, payload } of rows) {
    assert.ok(!seen.has(payload.id), `${payload.id} is in both ${seen.get(payload.id)} and ${folder}`);
    seen.set(payload.id, folder);
  }
});

// The engine admits a run's records rights only when most_writes is a whole number from 1 to its write cap
// (trillion-rust account_rights/run_capability.rs); a row that writes nothing still says 1, else every run is refused as
// tools_tool_not_runnable_here (tool:choose-the-workflows-that-fire said 0 on 2026-11-13).
test('a row\'s most_writes, when it gives one, is a whole number of at least 1', () => {
  for (const { payload } of rows) {
    const most = payload.invoke?.records?.most_writes;
    if (most === undefined || most === null) continue;
    assert.ok(Number.isInteger(most) && most >= 1, `${payload.id} gives most_writes ${JSON.stringify(most)}`);
  }
});

// A by_input variant replaces its own fields over the base invoke before admission. Check those effective invokes,
// including source-listed rows, rather than assuming that each variant repeats its kind and capabilities.
const effectiveInvokes = rows.flatMap(({ payload }) => {
  const base = payload.invoke;
  if (!base || typeof base !== 'object') return [];
  return [
    { payload, where: 'invoke', invoke: base },
    ...Object.entries(base.by_input?.variants ?? {}).map(([name, variant]) => ({
      payload, where: `invoke.by_input.variants.${name}`, invoke: { ...base, ...variant },
    })),
  ];
});

test('native network work does not install a deny-all proxy over its existing full-computer grant', () => {
  const broken = effectiveInvokes.filter(({ payload, invoke }) => payload.needs?.network_egress === true
    && invoke.kind === 'computer' && invoke.capabilities?.includes('use-this-computer-as-you')
    && Array.isArray(invoke.may_reach) && invoke.may_reach.length === 0 && invoke.public_read !== true);
  assert.deepEqual(broken.map(({ payload, where }) => `${payload.id} ${where}`), [],
    'An empty may_reach list starts a proxy that denies every host. Preserve the already-admitted native capability, or declare the intended proxy reach.');
});

test('a process declaring public reads activates the proxy with an empty host list', () => {
  const broken = effectiveInvokes.filter(({ invoke }) => ['computer', 'container'].includes(invoke.kind)
    && invoke.public_read === true && (!Array.isArray(invoke.may_reach) || invoke.may_reach.length !== 0));
  assert.deepEqual(broken.map(({ payload, where }) => `${payload.id} ${where}`), [],
    'public_read selects the public-address policy; may_reach: [] activates the process proxy without naming a conflicting host restriction.');
});

test('a row\'s files are in the tool folder it names, and its licence class is a listed one', () => {
  for (const { payload } of rows) {
    if (payload.licence_class) assert.ok(classes.has(payload.licence_class), `${payload.id}: ${payload.licence_class} is in licence-classes.json`);
    const specs = payload.invoke?.files?.package_files;
    if (!specs) continue;
    for (const spec of [specs].flat().filter(item => item.package !== undefined)) {
      assert.ok(folders.includes(spec.package), `${payload.id} takes files from ${spec.package}, which is not a folder in tools/`);
      for (const path of spec.paths) assert.ok(existsSync(join(tools, spec.package, path)), `${payload.id}: tools/${spec.package}/${path} exists`);
    }
  }
});

// Where each packed file lands when a row runs: { place in the run → the file here }. A path that is a folder packs
// every file under it.
function packedFiles(specs) {
  const placed = new Map();
  const lay = (here, there) => {
    if (!existsSync(here)) return;
    if (!statSync(here).isDirectory()) { placed.set(there, here); return; }
    for (const entry of readdirSync(here)) lay(join(here, entry), posix.join(there, entry));
  };
  for (const spec of specs) {
    // A pinned package's files (`packages`, the one form the engine reads) are fetched by its pin, which a fresh checkout may
    // not have: its places count as packed, the whole folder when the item names no paths.
    if (spec.packages !== undefined) {
      for (const path of spec.paths ?? ['.']) placed.set(posix.join(spec.at, path), null);
      continue;
    }
    for (const path of spec.paths ?? []) lay(join(tools, spec.package, path), posix.join(spec.at, path));
  }
  return placed;
}

// The modules a file asks for: static imports and re-exports, imports for effect, and dynamic imports of a literal.
// Comments are left out, so an example in a header is not taken for an import; a static import or re-export starts its
// line, and `import` must be a word of its own (not `x.import`).
function importsOf(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
  const asked = [...code.matchAll(/^\s*(?:import|export)\s[^'"`;()]*?\bfrom\s*['"]([^'"]+)['"]/gm),
    ...code.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm), ...code.matchAll(/(?<![.\w$])import\(\s*['"]([^'"]+)['"]\s*\)/g)];
  return [...new Set(asked.map(match => match[1]))];
}

// The package a bare import names: `@scope/name/file.js` → `@scope/name`, `name/file.js` → `name`.
const packageOf = name => name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/');

// The file a subpath of a module names: through its package.json `exports` (`./x` → its import or default target),
// else the subpath itself. A checkout without the install cannot read the map, so there the package.json stands in.
function moduleFile(owner, subpath) {
  const manifest = join(root, 'node_modules', owner, 'package.json');
  if (!existsSync(manifest)) return 'package.json';
  const target = json(manifest).exports?.[`./${subpath}`];
  const chosen = typeof target === 'string' ? target : target?.import ?? target?.default;
  return typeof chosen === 'string' ? posix.normalize(chosen) : subpath;
}

// Whether a run has `place`: packed itself, or under a module folder a row packs whole.
function packedAt(placed, place) {
  for (let at = place; at !== '/' && at !== '.'; at = posix.dirname(at)) if (placed.has(at) && (at === place || placed.get(at) === null)) return true;
  return false;
}

test('every import a row\'s run loads is packed by that row: its relative imports and its modules', () => {
  const missing = [];
  for (const { payload } of rows) {
    // The layout the engine lays the row out with: its items in package-files.json, else its card's (run-a-row laidSpecs).
    const specs = payload.invoke ? laidSpecs(payload) : [];
    if (!specs.length) continue;
    const placed = packedFiles(specs);
    // A run loads the packed files its run names, then every file those import, and so on.
    const loaded = new Set();
    const load = there => {
      if (loaded.has(there) || !/\.(m?js|cjs)$/.test(there) || placed.get(there) === null) return;
      loaded.add(there);
      for (const name of importsOf(readFileSync(placed.get(there), 'utf8'))) {
        if (!name.startsWith('.')) {
          // A run has only what its row packs: Node finds a bare import in a node_modules folder beside the importing file
          // or in a folder above it, as the file the import names (a subpath) or the package's package.json.
          if (/^[a-z][a-z0-9+.-]*:/.test(name) || builtinModules.includes(name)) continue;
          const owner = packageOf(name);
          const file = name === owner ? 'package.json' : moduleFile(owner, name.slice(owner.length + 1));
          const folders = posix.dirname(there).split('/').map((_, at, parts) => parts.slice(0, at + 1).join('/') || '/');
          if (!folders.some(folder => packedAt(placed, posix.join(folder, 'node_modules', owner, file)))) {
            missing.push(`${payload.id}: ${there} imports ${name}, and no node_modules above it holds ${owner}/${file}`);
          }
          continue;
        }
        const wanted = posix.join(posix.dirname(there), name);
        if (placed.has(wanted)) load(wanted);
        else missing.push(`${payload.id}: ${there} imports ${name}, and ${wanted} is not packed`);
      }
    };
    for (const word of programOf(payload.invoke)) if (typeof word === 'string' && placed.has(word)) load(word);
  }
  assert.deepEqual(missing, [], `a run would stop at a missing module:\n${missing.join('\n')}`);
});

// The capability list (capabilities.json at the root) names each job's owner folder and its entry: the what-this-tool-does-and-how-to-run-it.json
// in that folder. An entry that names a code or data file, a folder with no row, or a retired place fails here, so the
// list cannot drift from the tree it describes. A folder that is a part (a part.json and no what-this-tool-does-and-how-to-run-it.json: screen code and
// the files it needs) has no run to declare, so its part.json is its declaration: the entry may name that.
test('every capability names a what-this-tool-does-and-how-to-run-it.json that exists in its owner folder, or the part.json of a part with no row', () => {
  const { capabilities } = json(resolve(root, 'capabilities.json'));
  const broken = capabilities.flatMap(({ capability, owner, entry, lives_at: livesAt, moves_to: movesTo }) => {
    // A row whose code still lives elsewhere (capabilities.json "about") names where it is now and the folder here that will own it:
    // its owner is that folder, which exists, and its entry is one of the files it lives in.
    if (livesAt !== undefined) {
      const sound = Array.isArray(owner) && owner.length > 0 && owner.every(glob => typeof glob === 'string')
        && typeof movesTo === 'string' && existsSync(join(root, movesTo)) && owner.some(glob => movesTo === glob || movesTo.startsWith(glob.replace(/\/$/, '') + '/'))
        && Array.isArray(livesAt) && livesAt.includes(entry);
      return sound ? [] : [`${capability}: lives at ${[livesAt].flat().join(', ')} and moves to ${movesTo}, which is not an existing folder its owner ${[owner].flat().join(', ')} covers, or its entry ${entry} is not one of those files`];
    }
    // A job a workflow does names that workflow as its entry, owned by it: the workflow's definition is kept by the workflow owner, not in this tree.
    if (/^workflow:/.test(entry)) return [owner].flat().includes(entry) ? [] : [`${capability}: the workflow ${entry} is not an owner of its own row (${[owner].flat().join(', ')})`];
    const [, folder, inside] = entry.match(/^tools\/([^/]+)\/(.+)$/) ?? [];
    // The entry is the folder's row, the part.json of a part with no row, or a file that part.json names public (a registered library:
    // the one form every-tool-row's first test reads, so a library's capability keeps the file that does the job).
    const partFile = join(root, 'tools', folder ?? '', 'part.json');
    const published = existsSync(partFile) && Array.isArray(json(partFile).public) && json(partFile).public.includes(inside);
    const named = existsSync(join(root, entry)) && (inside === CARD || inside === 'part.json' && !existsSync(join(root, 'tools', folder, CARD)) || published);
    const covered = [owner].flat().some(glob => entry === glob || entry.startsWith(glob.replace(/\/$/, '') + '/'));
    return named && covered ? [] : [`${capability}: ${entry} is not a tool row (or the part.json of a part with no row) in ${[owner].flat().join(', ')}`];
  });
  assert.deepEqual(broken, [], `capabilities that name no tool row in their owner:\n${broken.join('\n')}`);
});
