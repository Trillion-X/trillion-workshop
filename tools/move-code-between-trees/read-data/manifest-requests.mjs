// The source parser owns reference locations; a package format adapter supplies what those
// references mean. Cargo already states its local dependencies in its manifest. Use the
// established TOML grammar and source spans, not a second dependency list or a regex parser.
import { parseTOML, getStaticTOMLValue } from 'toml-eslint-parser';
import { posix } from 'node:path';

export const isManifest = file => file.split('/').at(-1) === 'Cargo.toml';
const dependencyTables = new Set(['dependencies', 'dev-dependencies', 'build-dependencies']);
const dependencyPath = keys => {
  // Only semantic Cargo dependency locations. Package metadata, examples and arbitrary strings
  // named "path" are not dependencies. Workspace dev/build edges are real manifest requirements.
  if (keys.at(-1) !== 'path') return false;
  const parent = keys.slice(0, -2);
  return (parent.length === 1 && dependencyTables.has(parent[0])) ||
    (parent.length === 2 && parent[0] === 'workspace' && parent[1] === 'dependencies') ||
    (parent.length === 3 && parent[0] === 'target' && dependencyTables.has(parent[2])) ||
    (parent.length === 2 && parent[0] === 'patch') ||
    (parent.length === 1 && parent[0] === 'replace');
};

/** Exact source-local dependency path references. Non-path registry/git constraints are
 *  preserved in the manifest; their own package resolver handles them. The span covers
 *  the full TOML string token, allowing a relocated reference to be written without
 *  changing any other bytes. Workspace inheritance/glob expansion remains an owner
 *  responsibility, not an invented interpretation of arbitrary TOML data. */
export function manifestRequestsIn(file, text, { workspacePatterns = false, buildTargets = false } = {}) {
  if (!isManifest(file)) return [];
  const ast = parseTOML(text, {tomlVersion:'1.0.0'});
  const found = [];
  function read(node, prefix = []) {
    if (node.type === 'TOMLTable') {
      const keys = getStaticTOMLValue(node.key);
      for (const child of node.body) read(child, keys);
    } else if (node.type === 'TOMLKeyValue') {
      const keys = [...prefix, ...getStaticTOMLValue(node.key)];
      const value = node.value;
      if (value.type === 'TOMLInlineTable') {
        for (const child of value.body) read(child, keys);
      } else if (buildTargets && keys.length === 1 && keys[0] === 'bin' && value.type === 'TOMLArray') {
        // Cargo also accepts inline array entries, not just [[bin]] tables.
        for (const entry of value.elements) if (entry.type === 'TOMLInlineTable') {
          for (const child of entry.body) read(child, keys);
        }
      } else if (buildTargets && keys.length === 2 && (
        (keys[0] === 'package' && keys[1] === 'build') ||
        (['lib', 'bin'].includes(keys[0]) && keys[1] === 'path')
      )) {
        // A build script, library or binary can name a source file explicitly.
        // The package.build boolean toggles the conventional script; it is not a path.
        if (keys[0] === 'package' && value.type === 'TOMLValue' && value.kind === 'boolean') return;
        if (value.type !== 'TOMLValue' || value.kind !== 'string' || !value.value)
          throw new Error(`${file}: ${keys.join('.')} is not a nonempty local file path`);
        found.push({specifier:value.value,start:value.range[0],end:value.range[1],how:'manifest-file',whole:node.range});
      } else if (keys.length === 2 && keys[0] === 'workspace' && ['members', 'default-members', 'exclude'].includes(keys[1])) {
        // A selected workspace pointer must retain its explicitly named member manifests.
        // Wildcards require Cargo's workspace expansion; do not guess a folder or add a
        // new source grant for a pattern. Exclude entries are not dependency edges.
        if (value.type !== 'TOMLArray') throw new Error(`${file}: ${keys.join('.')} is not an array`);
        for (const member of value.elements) {
          if (member.type !== 'TOMLValue' || member.kind !== 'string' || !member.value)
            throw new Error(`${file}: ${keys.join('.')} contains an invalid member path`);
          if (keys[1] === 'exclude') {
            if (workspacePatterns) found.push({specifier:member.value,start:member.range[0],end:member.range[1],how:'manifest-member-exclude',whole:member.range});
            continue;
          }
          if (/[*?\[\]]/u.test(member.value)) {
            if (workspacePatterns) found.push({specifier:member.value,start:member.range[0],end:member.range[1],how:'manifest-member-pattern',workspaceKey:keys[1],whole:member.range});
            continue;
          }
          found.push({specifier:member.value,start:member.range[0],end:member.range[1],how:'manifest-path',whole:member.range});
        }
      } else if (dependencyPath(keys) || (keys.length === 2 && keys[0] === 'package' && keys[1] === 'workspace')) {
        if (value.type !== 'TOMLValue' || value.kind !== 'string' || !value.value)
          throw new Error(`${file}: ${keys.join('.')} is not a nonempty local path`);
        found.push({specifier:value.value,start:value.range[0],end:value.range[1],how:'manifest-path',whole:node.range});
      }
    }
  }
  for (const node of ast.body[0].body) read(node);
  return found.sort((a,b)=>a.start-b.start);
}


/** Conventional build inputs have no path token to rewrite. Inspect only the
 *  pinned source names and the manifest's actual configuration, not the host's
 *  filesystem. This covers implicit build.rs, library and modern binary targets.
 *  An inherited edition is read from the selected workspace manifest of the same pinned
 *  source, never the host's workspace. Cross-source inheritance remains unresolved here. */
export function implicitBuildTargetsIn(file, text, sourcePaths, manifestText = () => undefined, sourceManifestText = manifestText) {
  if (!isManifest(file)) return [];
  const ast = parseTOML(text, {tomlVersion:'1.0.0'});
  const config = new Map();
  const bins = [];
  let hasLib = false;
  function read(node, prefix = [], bin = null) {
    if (node.type === 'TOMLTable') {
      const keys = getStaticTOMLValue(node.key);
      if (keys[0] === 'lib') hasLib = true;
      if (keys.length === 1 && keys[0] === 'bin') {
        bin = new Map(); bins.push(bin);
      }
      for (const child of node.body) read(child, keys, bin);
    } else if (node.type === 'TOMLKeyValue') {
      const keys = [...prefix, ...getStaticTOMLValue(node.key)];
      const value = node.value;
      if (keys[0] === 'lib') hasLib = true;
      if (value.type === 'TOMLInlineTable') {
        for (const child of value.body) read(child, keys, bin);
      } else if (keys.length === 1 && keys[0] === 'bin' && value.type === 'TOMLArray') {
        for (const entry of value.elements) if (entry.type === 'TOMLInlineTable') {
          const item = new Map(); bins.push(item);
          for (const child of entry.body) read(child, keys, item);
        }
      } else if (value.type === 'TOMLValue') {
        if (bin && keys.length === 2 && keys[0] === 'bin') bin.set(keys[1], value.value);
        else if (keys.length === 2 && ['package','lib'].includes(keys[0])) config.set(keys.join('.'),value.value);
      }
    }
  }
  for (const node of ast.body[0].body) read(node);
  const directory = file.split('/').slice(0,-1).join('/');
  const prefix = directory ? directory + '/' : '';
  const found = new Set();
  const keep = path => { if (sourcePaths.has(prefix + path)) found.add(prefix + path); };
  const data = getStaticTOMLValue(ast);
  // The pinned root's lock is a build input, not a conventional source target.
  // A virtual workspace has no package.name, but its lock governs every member.
  // Do not require member-local locks: Cargo resolves members using the workspace
  // root lock, and dependency crates do not independently select their versions.
  if (data.workspace !== undefined ||
      (data.package && typeof data.package.workspace !== 'string' &&
       !enclosingWorkspace(file, data, sourcePaths, manifestText, sourceManifestText))) {
    keep('Cargo.lock');
  }
  if (typeof config.get('package.name') !== 'string') return [...found].sort();
  const build = config.get('package.build');
  if (build === undefined || build === true) keep('build.rs');
  if (hasLib ? !config.has('lib.path') : config.get('package.autolib') !== false) keep('src/lib.rs');
  const explicit = bins.filter(bin => typeof bin.get('name') === 'string');
  const packageName = config.get('package.name');
  const inherited = data.package?.edition?.workspace === true;
  const edition = inherited ? inheritedEdition(file, data, sourcePaths, manifestText) : config.get('package.edition');
  // Cargo infers binaries in every edition when no [[bin]] target is supplied.
  // With explicit binary targets the 2015 default disables additional inference;
  // modern editions enable it. An unresolved inherited edition must not make an
  // incomplete selected copy appear complete: retain possible conventional targets
  // until the same-source workspace can prove its actual default.
  const auto = config.get('package.autobins') === true ||
    (config.get('package.autobins') !== false &&
      (bins.length === 0 || ['2018','2021','2024'].includes(edition) || inherited && edition === undefined));
  const candidates = new Map();
  if (sourcePaths.has(prefix + 'src/main.rs')) candidates.set(packageName,['src/main.rs']);
  for (const path of sourcePaths) {
    if (!path.startsWith(prefix + 'src/bin/')) continue;
    const relative = path.slice(prefix.length);
    const parts = relative.split('/');
    const name = parts.length === 3 && parts[2].endsWith('.rs') ? parts[2].slice(0,-3)
      : parts.length === 4 && parts[3] === 'main.rs' ? parts[2] : null;
    if (!name || name.startsWith('.')) continue;
    const paths = candidates.get(name) ?? [];
    paths.push(relative); candidates.set(name,paths);
  }
  const explicitPaths = new Set(explicit.filter(bin => typeof bin.get('path') === 'string').map(bin => bin.get('path').replace(/^\.\//u,'')));
  for (const [name, paths] of candidates) {
    const named = explicit.find(bin=>bin.get('name')===name);
    if (named ? !named.has('path') : auto) {
      for (const path of paths) if (!explicitPaths.has(path)) keep(path);
    }
  }
  return [...found].sort();
}

/** A selected member must not silently become a standalone Cargo package. Even
 *  without workspace=true fields, a workspace owns the resolver, patches, profiles
 *  and lockfile context. Read omitted ancestor manifests only from this exact pinned
 *  source to distinguish a workspace from an unrelated enclosing package. When that
 *  proof is unavailable, do not silently assume the omitted manifest is irrelevant.
 *  Explicit package.workspace is handled by manifestRequestsIn. */
export function omittedWorkspaceManifest(file, text, sourcePaths, manifestText, sourceManifestText = () => undefined) {
  return omittedWorkspace(file, text, sourcePaths, manifestText, sourceManifestText, false);
}

// Retain the earlier reader contract while consumers move to the pinned ancestor
// proof. The same semantic parser and walk own both calls; legacy readers cannot
// prove non-inherited workspace context without their new source read callback.
export function omittedInheritedWorkspace(file, text, sourcePaths, manifestText) {
  return omittedWorkspace(file, text, sourcePaths, manifestText, () => undefined, true);
}

function omittedWorkspace(file, text, sourcePaths, manifestText, sourceManifestText, inheritanceOnly) {
  if (!isManifest(file)) return undefined;
  const data = getStaticTOMLValue(parseTOML(text, {tomlVersion:'1.0.0'}));
  if (!data.package || data.workspace !== undefined || typeof data.package.workspace === 'string') return undefined;
  if (inheritanceOnly && !inheritsWorkspace(data)) return undefined;
  const context = enclosingWorkspace(file, data, sourcePaths, manifestText, sourceManifestText);
  return context && !context.retained ? context.candidate : undefined;
}

function inheritsWorkspace(data) {
  const inherited = value => value !== null && typeof value === 'object' && value.workspace === true;
  const inheritedDependencies = table => [...dependencyTables].some(key =>
    Object.values(table?.[key] ?? {}).some(inherited));
  return Object.entries(data.package ?? {}).some(([key,value]) => key !== 'metadata' && inherited(value)) ||
      inherited(data.lints) || inheritedDependencies(data) ||
      Object.values(data.target ?? {}).some(inheritedDependencies);
}

/** Resolve the nearest enclosing workspace from the same pinned source names
 *  and manifest bytes. A nested standalone crate owns its own Cargo.lock; a
 *  workspace member does not. An unreadable ancestor remains an unresolved
 *  workspace context and the existing missing-manifest check refuses it.
 *  Never use a host ancestor or silently replace the pinned lock. */
function enclosingWorkspace(file, data, sourcePaths, manifestText, sourceManifestText) {
  const directory = posix.dirname(file);
  if (directory === '.') return undefined;
  const inherits = inheritsWorkspace(data);
  for (let at = posix.dirname(directory); ; at = posix.dirname(at)) {
    const candidate = posix.join(at, 'Cargo.toml');
    if (sourcePaths.has(candidate)) {
      const kept = manifestText(candidate);
      const retained = typeof kept === 'string';
      const parent = retained ? kept : sourceManifestText(candidate);
      if (typeof parent !== 'string') return {candidate, retained:false};
      const workspace = getStaticTOMLValue(parseTOML(parent, {tomlVersion:'1.0.0'})).workspace;
      if (workspace !== undefined) {
        const member = posix.relative(at, directory);
        const excluded = !inherits && Array.isArray(workspace.exclude) &&
          workspace.exclude.some(path => typeof path === 'string' &&
            !/[*?\[\]]/u.test(path) && posix.normalize(path).replace(/\/$/u, '') === member);
        return excluded ? undefined : {candidate, retained};
      }
    }
    if (at === '.') return undefined;
  }
}

/** Cargo permits an explicit package.workspace or the nearest enclosing workspace.
 *  Follow only manifests in the already acquired source; do not read arbitrary host
 *  files, choose another source revision, or look beyond a missing nearer manifest. */
function inheritedEdition(file, data, sourcePaths, manifestText) {
  const read = candidate => {
    if (candidate === file) return data;
    const text = manifestText(candidate);
    return typeof text === 'string' ? getStaticTOMLValue(parseTOML(text, {tomlVersion:'1.0.0'})) : undefined;
  };
  const editionOf = value => typeof value?.workspace?.package?.edition === 'string' ? value.workspace.package.edition : undefined;
  const directory = posix.dirname(file);
  if (typeof data.package?.workspace === 'string') {
    const root = data.package.workspace;
    if (posix.isAbsolute(root) || /^[A-Za-z]:/u.test(root) || root.includes('\\')) return undefined;
    const candidate = posix.normalize(posix.join(directory, root, 'Cargo.toml'));
    if (candidate === '..' || candidate.startsWith('../') || !sourcePaths.has(candidate)) return undefined;
    return editionOf(read(candidate));
  }
  for (let at = directory; ; at = posix.dirname(at)) {
    const candidate = posix.join(at, 'Cargo.toml');
    if (sourcePaths.has(candidate)) {
      const value = read(candidate);
      if (value === undefined) return undefined;
      if (value.workspace !== undefined) return editionOf(value);
    }
    if (at === '.') return undefined;
  }
}
