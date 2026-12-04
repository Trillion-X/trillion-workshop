import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const manifestFile = 'workshop-imports.json';
const publishedFile = new URL('../../published-tools.json', import.meta.url);
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The one list of published tools (tools/published-tools.json): which file kinds are projected, which top-level names stay
 *  at the source, which top-level folders hold tests, the folder each tool is published at, its own rewrites and its copies
 *  (a file of a source-only folder published at another path of the tool), and the source-only folders it publishes as they are
 *  (`publishes`). The push gate and the Workshop's build read the
 *  same list, so a new published tool is one entry, never code. */
export function loadPublished(file = publishedFile) {
  return checkPublished(JSON.parse(readFileSync(file, 'utf8')));
}

/** The list of published tools as a source commit holds it (read from a git object by a sync of a copy), checked as
 *  loadPublished checks the file beside this script. */
export function checkPublished(list) {
  const words = value => Array.isArray(value) && value.every(word => typeof word === 'string' && word);
  const folders = Array.isArray(list.tools) ? list.tools.map(tool => tool?.folder) : [];
  if (typeof list.projection !== 'string' || !words(list.kinds) || !list.kinds.every(kind => /^\.[a-z0-9]+$/.test(kind)) ||
      !words(list.source_only) || !words(list.test_folders) || !folders.length || !folders.every(folder => /^tools\/[a-z0-9-]+$/.test(folder)) ||
      new Set(folders).size !== folders.length ||
      !list.tools.every(tool => (tool.rewrites ?? []).every(row => typeof row?.from === 'string' && asPath(row.to)) &&
        (tool.copies ?? []).every(row => asPath(row?.from) && asPath(row?.to) && !list.source_only.includes(row.to.split('/')[0])) &&
        (tool.publishes === undefined || (words(tool.publishes) && tool.publishes.every(name => list.source_only.includes(name)))))) {
    throw new Error('Invalid list of published tools.');
  }
  return list;
}
const externalAsset = /new URL\(import\.meta\.resolve\((['"])trillion-workshop\/([^'"\n]+)\1\)\)/g;
const externalModule = /(\b(?:from\s+|import\s*(?:\(\s*)?))(['"])trillion-workshop\/([^'"\n]+)\2/g;
// Files no source holds: the Finder's folder metadata and Python's compiled caches, written beside the files they belong to.
const notSource = new Set(['.DS_Store', '__pycache__']);
const asPath = name => typeof name === 'string' && name.split('/').every(part =>
  /^[a-zA-Z0-9_@.-]+$/.test(part) && part !== '..' && part !== '.');

function dependencies({ repository, revision, package: packageName, paths, test_paths: testPaths, mounted_paths: mounts = {} }) {
  if (typeof repository !== 'string' || !repository.startsWith('https://') ||
      !/^[0-9a-f]{40}$/.test(revision ?? '') || packageName !== 'trillion-workshop' ||
      !Array.isArray(paths) || !Array.isArray(testPaths) || ![...paths, ...testPaths].every(asPath)) {
    throw new Error('Invalid Workshop source dependency declaration.');
  }
  const declared = new Set([...paths, ...testPaths]);
  if (declared.size !== paths.length + testPaths.length) {
    throw new Error('A Workshop source dependency is declared more than once.');
  }
  for (const [file, aliases] of Object.entries(mounts)) {
    if (!asPath(file) || Object.entries(aliases).some(([target, mount]) =>
      !declared.has(target) || !asPath(mount) || mount.includes('/'))) {
      throw new Error('A Workshop process mount must name a declared source and a sibling file.');
    }
  }
  return { runtime: new Set(paths), test: declared, mounts };
}

function projectFile(path, source, { runtime, test, mounts }, distribution, published, entry = published.tools.find(tool => tool.folder === distribution)) {
  const allowed = published.test_folders.includes(path.split('/')[0]) ? test : runtime;
  const folder = posix.dirname(posix.join(distribution, path));
  function relativeToFile(specifier) {
    if (!allowed.has(specifier)) {
      throw new Error(path + ' refers to an undeclared Workshop source path: ' + specifier);
    }
    // The existing process recipe mounts this source by its blob identity.
    const mount = mounts[path]?.[specifier];
    if (mount) return './' + mount;
    const relative = posix.relative(folder, specifier);
    return relative.startsWith('.') ? relative : './' + relative;
  }
  const rewrites = entry?.rewrites ?? [];
  return rewrites.reduce((text, { from, to }) => text.replace(new RegExp(`(\\bfrom\\s+)(['"])${escaped(from)}\\2`, 'g'),
    (_, prefix, quote) => prefix + quote + relativeToFile(to) + quote), source)
    .replace(externalAsset, (_, quote, target) =>
      'new URL(' + quote + relativeToFile(target) + quote + ', import.meta.url)')
    .replace(externalModule, (_, prefix, quote, target) =>
      prefix + quote + relativeToFile(target) + quote);
}

/** `distribution` is the tool's folder in the Workshop (tools/<tool>); `published` is the list of published tools as the
 *  engine commit holds it (a sync reads it from a git object; a run in a checkout reads the file beside it); `folder` is the
 *  tool's entry in it, when its copy lives at another place than its entry's name. */
export function projectSourceFile(path, source, manifest, distribution, published = loadPublished(), folder = distribution) {
  if (!asPath(path)) throw new Error('Invalid package-relative source path: ' + path);
  return projectFile(path, source, dependencies(manifest), distribution, published,
    published.tools.find(tool => tool.folder === folder));
}

function filesUnder(root, omitRoot = new Set()) {
  const files = new Map();
  function read(folder, prefix = '') {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (notSource.has(entry.name) || (!prefix && omitRoot.has(entry.name))) continue;
      const path = prefix + entry.name;
      const absolute = join(folder, entry.name);
      if (entry.isDirectory()) read(absolute, path + '/');
      else if (entry.isFile()) files.set(path, readFileSync(absolute));
      else throw new Error('Expected a regular source file: ' + absolute);
    }
  }
  read(root);
  return files;
}

/** The Workshop files of one published tool. `files` maps each path of the source folder (relative to it) to its bytes,
 *  `folder` is the tool's entry in `published` (tools/<tool>) and `distribution` the folder its copy lives at (the same name
 *  in the Workshop; a copy kept elsewhere names its own place, which every request is made relative to). Source-only
 *  folders stay behind (unless the entry `publishes` them), the import manifest stays behind, each file of a projected kind
 *  has its Workshop requests written relative to its place, and each of the entry's `copies` is the bytes of its `from`. */
export function projectFolder(files, folder, published, distribution = folder) {
  // A folder the list does not name has no rewrites, copies or published source-only folders of its own.
  const entry = published.tools.find(tool => tool.folder === folder) ?? { folder };
  const manifest = files.get(manifestFile);
  if (!manifest) throw new Error(folder + ' holds no ' + manifestFile + '.');
  const declared = dependencies(JSON.parse(manifest.toString('utf8')));
  const projected = new RegExp(`(${published.kinds.map(escaped).join('|')})$`);
  // A tool's `publishes` names source-only folders it publishes as they are: a folder a tool brought from the Workshop
  // (browse-and-upload-my-files/crates, which the Workshop builds) is its own source, not an engine crate.
  const own = new Set(entry.publishes ?? []);
  const behind = new Set([manifestFile, ...published.source_only.filter(name => !own.has(name))]);
  const result = new Map();
  for (const [path, content] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (behind.has(path.split('/')[0]) || path.split('/').some(part => notSource.has(part))) continue;
    result.set(path, projected.test(path)
      ? Buffer.from(projectFile(path, content.toString('utf8'), declared, distribution, published, entry)) : content);
  }
  for (const { from, to } of entry.copies ?? []) {
    if (result.has(to)) throw new Error('A copy would replace a source file of the same path: ' + to);
    const bytes = files.get(from);
    if (!bytes) throw new Error(folder + ' copies ' + from + ', which it does not hold.');
    result.set(to, bytes);
  }
  return result;
}

export function projectPackage(sourceFolder, published = loadPublished()) {
  const folder = posix.join('tools', basename(resolve(sourceFolder)));
  const entry = published.tools.find(tool => tool.folder === folder);
  // A checkout's source-only folders (an engine crate and its build output) are never read; a copy's `from` is read alone.
  const files = filesUnder(sourceFolder, new Set(published.source_only.filter(name => !(entry?.publishes ?? []).includes(name))));
  for (const { from } of entry?.copies ?? []) files.set(from, readFileSync(join(sourceFolder, from)));
  return projectFolder(files, folder, published);
}

export function checkDistribution(sourceFolder, distributionFolder) {
  const expected = projectPackage(sourceFolder);
  const actual = filesUnder(distributionFolder);
  const paths = new Set([...expected.keys(), ...actual.keys()]);
  const differences = [...paths].filter(path => {
    const projected = expected.get(path);
    const distributed = actual.get(path);
    return !projected || !distributed || !projected.equals(distributed);
  });
  if (differences.length) throw new Error('Workshop distribution differs: ' + differences.sort().join(', '));
  return expected.size;
}

export function writeDistribution(sourceFolder, distributionFolder) {
  const expected = projectPackage(sourceFolder);
  const target = resolve(distributionFolder);
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new Error('Expected a Workshop package directory: ' + target);
  const actual = info ? filesUnder(target) : new Map();
  const extra = [...actual.keys()].filter(path => !expected.has(path));
  if (extra.length) throw new Error('Remove extra Workshop distribution files before regenerating: ' + extra.sort().join(', '));

  const changes = [...expected].filter(([path, content]) => !actual.get(path)?.equals(content));
  if (!changes.length) return expected.size;
  for (const [path] of changes) {
    const existing = lstatSync(join(target, path), { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error('Expected a Workshop distribution file: ' + path);
  }

  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const staged = mkdtempSync(join(parent, '.notice-projection-'));
  try {
    for (const [path, content] of changes) {
      const stagedFile = join(staged, path);
      mkdirSync(dirname(stagedFile), { recursive: true });
      writeFileSync(stagedFile, content);
    }
    for (const [path] of changes) {
      const targetFile = join(target, path);
      mkdirSync(dirname(targetFile), { recursive: true });
      renameSync(join(staged, path), targetFile);
    }
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return checkDistribution(sourceFolder, target);
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const [flag, target, ...extra] = process.argv.slice(2);
  const named = extra[0] === '--source' && extra.length === 2;
  if (!['--check', '--write'].includes(flag) || !target || (extra.length && !named)) {
    console.error('Usage: node workshop.mjs (--check | --write) <Workshop package folder> [--source <source folder>]');
    process.exitCode = 2;
  } else {
    try {
      const source = named ? resolve(extra[1]) : fileURLToPath(new URL('..', import.meta.url));
      const count = (flag === '--write' ? writeDistribution : checkDistribution)(source, target);
      console.log(count + ' Workshop files match the source projection.');
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
