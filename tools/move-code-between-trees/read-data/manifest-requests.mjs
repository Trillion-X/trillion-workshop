// The source parser owns reference locations; a package format adapter supplies what those
// references mean. Cargo already states its local dependencies in its manifest. Use the
// established TOML grammar and source spans, not a second dependency list or a regex parser.
import { parseTOML, getStaticTOMLValue } from 'toml-eslint-parser';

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
