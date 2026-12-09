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
import { makeHashCodeHexFromBytes } from '../tools/content-identity/read-data/identity.mjs';
import { join, posix, resolve } from 'node:path';
import { CARD, folders, json, programOf, root, rows as readRows, tools } from '../test-helpers/tool-rows.mjs';

const classes = new Set(json(resolve(root, 'licence-classes.json')).records.map(record => record.payload.id));
const rows = readRows();

// A folder with no row of its own is a library: some row packs files from it (invoke.files.package_files).
const packed = new Set(rows.flatMap(({ payload }) => [payload.invoke?.files?.package_files ?? []].flat().map(item => item.package)));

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
// The native runner stages named pinned archives at their declared mount, rather than treating
// them as Workshop source folders. Use the lockfile-installed npm tree for this static path
// check; the actual archive identity and contents remain the native runner's responsibility.
const pinnedPackages = json(join(root, 'pinned-files.json')).packages;
const insidePath = value => typeof value === 'string' && value.length > 0 && !value.startsWith('/') &&
  !value.includes('\\') && !value.includes('\0') && value.split('/').every(part => part && part !== '.' && part !== '..');
const checkedMount = value => typeof value === 'string' && value.startsWith('/') &&
  (value === '/' || insidePath(value.slice(1).replace(/\/$/, '')));
function pinnedPackageFiles(spec, payload, placed) {
  assert.ok(checkedMount(spec.at), `${payload.id}: invalid pinned package mount`);
  assert.ok(Array.isArray(spec.packages) && spec.packages.length > 0 && spec.packages.length <= 64 &&
    new Set(spec.packages).size === spec.packages.length &&
    spec.packages.every(name => typeof name === 'string' && name.length > 0), `${payload.id}: invalid pinned package names`);
  const selected = spec.paths == null ? null : spec.paths;
  assert.ok(selected === null || Array.isArray(selected) && selected.every(path => path === '.' || insidePath(path)),
    `${payload.id}: invalid pinned package selection`);
  const seen = new Set();
  const files = new Set();
  const offer = relative => {
    const matches = selected === null ? [] : selected.map((wanted, i) =>
      wanted === '.' || relative === wanted || relative.startsWith(wanted + '/') ? i : -1).filter(i => i >= 0);
    if (selected !== null && !matches.length) return;
    if (files.has(relative)) assert.fail(`${payload.id}: pinned packages both hold ${relative}`);
    files.add(relative);
    for (const i of matches) seen.add(i);
    const at = posix.join(spec.at, relative);
    assert.ok(!placed.has(at), `${payload.id}: pinned package would replace ${at}`);
    placed.set(at, null);
  };
  let uninspectedArchive = false;
  for (const name of spec.packages) {
    const pin = payload.invoke?.packages?.[name] ?? pinnedPackages[name];
    assert.ok(pin && typeof pin.version === 'string' && ['zip', 'tgz', 'file'].includes(pin.archive) &&
      Object.values(pin.fetch ?? {}).some(fetch => /^https:\/\//.test(fetch.url ?? '') &&
        /^[0-9a-f]{64}$/.test(fetch.blake3 ?? '') && /^https:\/\//.test(fetch.checked_against ?? '')),
      `${payload.id}: no verified pin for package ${name}`);
    if (name.startsWith('node_modules/') && insidePath(name)) {
      const source = join(root, name);
      assert.ok(existsSync(source) && statSync(source).isDirectory(), `${payload.id}: install locked npm dependency ${name} before checking its packed files`);
      const walk = (folder, prefix = '') => {
        for (const entry of readdirSync(folder)) {
          // npm's nested dependency directories are not evidence of files in the publisher tarball.
          if (entry === 'node_modules') continue;
          const from = join(folder, entry), relative = prefix ? prefix + '/' + entry : entry;
          const stat = lstatSync(from);
          if (stat.isDirectory()) walk(from, relative);
          else if (stat.isFile()) offer(relative);
        }
      };
      walk(source);
    } else if (pin.archive === 'file' && insidePath(pin.file_name) && !pin.file_name.includes('/')) {
      offer(pin.file_name);
    } else {
      // A wheel or other archive is not available as installed npm files. Do not claim its
      // paths satisfy a JavaScript import. Its exact file selection is validated on native unpack.
      uninspectedArchive = true;
    }
  }
  if (selected !== null && !uninspectedArchive)
    assert.equal(seen.size, selected.length, `${payload.id}: selected paths absent from the installed pinned npm packages`);
}

function packedFiles(specs, payload) {
  const placed = new Map();
  const lay = (here, there) => {
    if (!existsSync(here)) return;
    if (!statSync(here).isDirectory()) { placed.set(there, here); return; }
    for (const entry of readdirSync(here)) lay(join(here, entry), posix.join(there, entry));
  };
  for (const spec of specs) {
    if (spec.packages !== undefined) {
      pinnedPackageFiles(spec, payload, placed);
      continue;
    }
    // A module's files come from the install, which a fresh checkout may not have yet: its places count as packed.
    if (spec.module !== undefined) {
      for (const path of spec.paths ?? []) placed.set(posix.join(spec.at, path), null);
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
    const specs = [payload.invoke?.files?.package_files ?? []].flat();
    if (!specs.length) continue;
    const placed = packedFiles(specs, payload);
    // A run loads the packed files its run names, then every file those import, and so on.
    const loaded = new Set();
    const load = there => {
      if (loaded.has(there) || !/\.(m?js|cjs)$/.test(there) || placed.get(there) === null) return;
      loaded.add(there);
      for (const name of importsOf(readFileSync(placed.get(there), 'utf8'))) {
        if (!name.startsWith('.')) {
          // A run has only what its row packs: Node finds a bare import in a node_modules folder beside the importing file
          // or in a folder above it, as the file the import names (a subpath) or the package's package.json.
          if (name.startsWith('node:') || builtinModules.includes(name)) continue;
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

// A declared migration reservation is not an active capability. capabilities.json explicitly
// permits lives_at/moves_to while the original executable still lives elsewhere. Require the
// actual admitted capture and refuse an active claim until adaptation; never waive an active row.
function migrationReservation(row, base) {
  if (row.lives_at === undefined && row.moves_to === undefined) return null;
  const destination = typeof row.moves_to === 'string' ? row.moves_to.replace(/\/$/, '') : '';
  const safe = relative => insidePath(relative) && existsSync(join(base, relative)) &&
    realpathSync(join(base, relative)) === join(realpathSync(base), relative);
  if (row.owner !== undefined || !Array.isArray(row.lives_at) || !row.lives_at.length ||
      new Set(row.lives_at).size !== row.lives_at.length || !row.lives_at.every(insidePath) ||
      !row.lives_at.includes(row.entry) || !/^tools\/[^/]+\/.+/.test(destination) || !safe(destination))
    return false;
  const rootOwner = destination.split('/').slice(0, 2).join('/');
  const receipt = destination + '/source-inputs.json', part = destination + '/part.json';
  if (!safe(rootOwner + '/' + CARD) || !safe(receipt) || !safe(part) || existsSync(join(base, destination, CARD))) return false;
  const capture = json(join(base, receipt)), declaration = json(join(base, part));
  if (capture.stage !== 'ADMITTED' || !Array.isArray(capture.files) ||
      declaration.public?.length !== 0 || declaration.imported_by?.length !== 0 ||
      capture.qualification?.public_admission !== 'not established') return false;
  if (capture.files.length !== row.lives_at.length || new Set(capture.files.map(file => file.original?.path)).size !== row.lives_at.length) return false;
  return capture.files.every(file => {
    const original = file.original, path = file.captured_path;
    if (!original || !row.lives_at.includes(original.path) || !insidePath(path) ||
        !path.startsWith('ports/source-baselines/') || file.copied_before_adaptation !== true ||
        !/^1f:[0-9a-f]{64}$/.test(original.identity ?? '') || !safe(destination + '/' + path)) return false;
    const bytes = readFileSync(join(base, destination, path));
    return bytes.length === original.bytes && makeHashCodeHexFromBytes(bytes) === original.identity;
  });
}

test('pinned npm selections are checked at their actual mount, not as nonexistent Workshop folders', () => {
  const payload = { id: 'synthetic-pinned-package', invoke: {} };
  const places = packedFiles([{ packages: ['node_modules/tldts'], at: '/opt/node_modules/tldts', paths: ['package.json'] }], payload);
  assert.equal(places.has('/opt/node_modules/tldts/package.json'), true);
  assert.equal(places.has('/opt/node_modules/tldts/LICENSE'), false);
  assert.throws(() => packedFiles([{ packages: ['unknown-package'], at: '/opt' }], payload), /no verified pin/);
  assert.throws(() => packedFiles([{ packages: ['node_modules/tldts'], at: '/opt', paths: ['../escape'] }], payload), /invalid pinned package selection/);
  assert.throws(() => packedFiles([{ packages: ['node_modules/tldts'], at: '/opt', paths: ['missing-not-a-package-file'] }], payload), /selected paths absent/);
});

test('a migration reservation requires exact admitted captures and cannot claim an active owner', () => {
  const reservations = capabilityRows.filter(row => row.lives_at !== undefined || row.moves_to !== undefined);
  for (const row of reservations) {
    assert.equal(migrationReservation(row, root), true, row.capability);
    assert.equal(migrationReservation({ ...row, owner: ['tools/search-everything-with-one-question/'] }, root), false);
    assert.equal(migrationReservation({ ...row, lives_at: [...row.lives_at, 'absent-source.mjs'] }, root), false);
    assert.equal(migrationReservation({ ...row, moves_to: '../outside/' }, root), false);
  }
});

// Active entries retain the original exact row/part requirements, including a public library
// whose exact source is exported from its part. Malformed rows are named, not hidden by TypeError.
test('every active capability has its actual owner and entry; reservations prove their admitted capture', () => {
  const broken = capabilityRows.flatMap(row => {
    const { capability, owner, entry } = row;
    const migration = migrationReservation(row, root);
    if (migration !== null) return migration ? [] : [`${capability}: invalid or unproved migration reservation`];
    if (typeof entry !== 'string' || !insidePath(entry) || ![owner].flat().every(glob => typeof glob === 'string' && glob.length))
      return [`${capability}: missing or malformed owner/entry`];
    const [, folder, file] = entry.match(/^tools\/([^/]+)\/([^/]+)$/) ?? [];
    const [, libraryFolder] = entry.match(/^tools\/([^/]+)\//) ?? [];
    const named = existsSync(join(root, entry)) && (file === CARD || file === 'part.json' && !existsSync(join(root, 'tools', folder, CARD)) ||
      Boolean(libraryFolder && existsSync(join(tools, libraryFolder, 'part.json')) && registeredLibraryEntry(libraryFolder, json(join(tools, libraryFolder, 'part.json')), capabilityRows, source => source === entry && lstatSync(join(root, source)).isFile() && realpathSync(join(root, source)) === join(realpathSync(root), source))));
    const covered = [owner].flat().some(glob => entry === glob || entry.startsWith(glob.replace(/\/$/, '') + '/'));
    return named && covered ? [] : [`${capability}: ${entry} is not an admitted entry in ${[owner].flat().join(', ')}`];
  });
  assert.deepEqual(broken, [], `capabilities that name no admitted entry in their owner:\n${broken.join('\n')}`);
});
