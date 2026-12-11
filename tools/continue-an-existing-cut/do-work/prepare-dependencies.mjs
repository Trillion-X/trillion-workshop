// Reuse one already installed Node dependency tree for an isolated, source-reviewed cutter checkout.
// This never installs packages or runs package code. It verifies package files, resolves the required modules
// inside the held tree, and creates only the target checkout's node_modules symlink when explicitly asked.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, resolve } from 'node:path';

const fail = message => { throw new Error(message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
};
const absolute = (path, label) => {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\0\r\n]/.test(path) || path.split('/').includes('..')) fail(`${label} must be an absolute path without parent traversal.`);
  return resolve(path);
};
const metadata = path => {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};

/** Validate immutable owner settings without reading or modifying an installation. */
export function dependencySettings(runtime) {
  const settings = runtime.node_dependencies;
  if (settings === undefined) return null;
  if (!object(settings) || Object.keys(settings).some(key => !['source_workshop', 'specifiers'].includes(key))) fail('runtime.node_dependencies accepts only source_workshop and specifiers.');
  const source = absolute(settings.source_workshop, 'runtime.node_dependencies.source_workshop');
  if (!Array.isArray(settings.specifiers) || settings.specifiers.length < 1 || settings.specifiers.length > 64
      || settings.specifiers.some(value => typeof value !== 'string' || value.length > 200
        || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(value)
        || value.split('/').some(part => part === '.' || part === '..'))
      || new Set(settings.specifiers).size !== settings.specifiers.length) fail('runtime.node_dependencies.specifiers must list 1 to 64 distinct package imports without paths or traversal.');
  return { source_workshop: source, specifiers: [...settings.specifiers] };
}

function packageFiles(source, target) {
  const files = {};
  for (const name of ['package.json', 'package-lock.json']) {
    const from = join(source, name), to = join(target, name);
    if (!inside(source, realpathSync(from)) || !inside(target, realpathSync(to))) fail(`${name} must stay inside each Workshop checkout.`);
    const bytes = readFileSync(from), other = readFileSync(to);
    if (!bytes.equals(other)) fail(`The existing installation and cutter checkout have different ${name}; dependencies cannot be reused.`);
    files[name] = { sha256: sha256(bytes), bytes: bytes.length };
  }
  const lock = JSON.parse(readFileSync(join(source, 'package-lock.json'), 'utf8'));
  if (!object(lock.packages)) fail('The existing package lock must name its installed packages.');
  return { files, lock };
}

function resolvedModules(workshop, dependencies, specifiers, lock) {
  const require = createRequire(join(workshop, 'package.json'));
  return specifiers.map(specifier => {
    const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
    const packageRoot = realpathSync(join(dependencies, name));
    if (!inside(dependencies, packageRoot)) fail(`Required package ${name} leaves the held dependency tree.`);
    const packageFile = join(packageRoot, 'package.json');
    if (!inside(packageRoot, realpathSync(packageFile))) fail(`Required package ${name} has an external package manifest.`);
    const packageBytes = readFileSync(packageFile);
    const pkg = JSON.parse(packageBytes);
    const expected = lock.packages[`node_modules/${name}`]?.version;
    if (pkg.name !== name || typeof expected !== 'string' || pkg.version !== expected) fail(`Required package ${name} does not match its locked name and version.`);
    let path;
    try { path = realpathSync(require.resolve(specifier)); }
    catch (error) { fail(`Required module ${specifier} cannot be resolved from the held installation: ${error.message}`); }
    if (!inside(packageRoot, path) || !statSync(path).isFile()) fail(`Required module ${specifier} resolves outside its held package.`);
    return { specifier, package: name, version: pkg.version, path, sha256: sha256(readFileSync(path)), package_sha256: sha256(packageBytes) };
  });
}

/** linkIfMissing is used only by the declared prepare-runtime phase. Every later phase uses verification only. */
export function prepareNodeDependencies(runtime, { linkIfMissing = false } = {}) {
  const settings = dependencySettings(runtime);
  if (!settings) fail('prepare-runtime needs runtime.node_dependencies in the reviewed owner job.');
  const sourceLogical = settings.source_workshop;
  const targetLogical = absolute(runtime.workshop, 'runtime.workshop');
  const source = realpathSync(sourceLogical), target = realpathSync(targetLogical);
  if (!statSync(source).isDirectory() || !statSync(target).isDirectory() || source === target) fail('Dependency reuse needs distinct existing Workshop directories.');
  const heldPath = join(source, 'node_modules');
  const dependencies = realpathSync(heldPath);
  if (!statSync(dependencies).isDirectory()) fail('The existing installation has no held node_modules directory.');
  const before = packageFiles(source, target);
  const modules = resolvedModules(source, dependencies, settings.specifiers, before.lock);
  const targetPath = join(target, 'node_modules');
  let existing = metadata(targetPath), linked = false;
  if (!existing) {
    if (!linkIfMissing) fail('The isolated cutter has no verified node_modules; run prepare-runtime before this phase.');
    // symlinkSync refuses a concurrent creator. It never replaces an existing entry or changes the held installation.
    symlinkSync(dependencies, targetPath, 'dir');
    linked = true;
    existing = lstatSync(targetPath);
  }
  if (!existing.isSymbolicLink() || realpathSync(targetPath) !== dependencies) fail('The cutter node_modules is not the exact held dependency-tree symlink; existing contents were preserved.');
  const targetModules = resolvedModules(target, dependencies, settings.specifiers, before.lock);
  if (JSON.stringify(targetModules) !== JSON.stringify(modules)) fail('The cutter resolves a different dependency module than the held installation.');
  const after = packageFiles(source, target);
  if (JSON.stringify(after.files) !== JSON.stringify(before.files)
      || realpathSync(sourceLogical) !== source || realpathSync(targetLogical) !== target
      || realpathSync(heldPath) !== dependencies || realpathSync(targetPath) !== dependencies) fail('An installation changed while its dependency tree was being verified.');
  return { source_workshop: sourceLogical, resolved_source_workshop: source, target_workshop: target,
    held_node_modules: dependencies, target_node_modules: targetPath, symlink: readlinkSync(targetPath), linked,
    package_files: before.files, modules };
}
