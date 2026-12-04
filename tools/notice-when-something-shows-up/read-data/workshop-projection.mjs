import { posix } from 'node:path';

const manifestFile = 'workshop-imports.json';
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
export function projectSourceFile(path, source, manifest, distribution, published, folder = distribution) {
  if (!asPath(path)) throw new Error('Invalid package-relative source path: ' + path);
  return projectFile(path, source, dependencies(manifest), distribution, published,
    published.tools.find(tool => tool.folder === folder));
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

