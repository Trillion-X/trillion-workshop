// The names the page builder answers that a tool's own package.json may not: a `#name` from the root package.json
// `imports` (#tools/*) or the web shell's (tools/workspace-screens/web/package.json: #workspace-records, #workspace/*,
// #workspace-list-rules), and a package name the page builder answers with the shell's own file
// (tools/workspace-screens/web/scripts/parts-are-tools.json `client_names`). Every name is read from those files, so this
// file names none. vitest-config.mjs and a test that bundles with esbuild both resolve through it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const SHELL = 'tools/workspace-screens/web/';
const json = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const at = (path, folder) => fileURLToPath(new URL(path, new URL(folder, root)));

// Each `imports` entry of the package.json in `folder` as [name, the file it names]; a `*` in both stands for the rest.
const importsOf = folder => Object.entries(json(`${folder}package.json`).imports ?? {})
  .map(([name, target]) => [name, at(typeof target === 'string' ? target : target.default ?? target.node, folder)]);
const sharedNames = [...importsOf(''), ...importsOf(SHELL)];

/** The shell's own file for each package name the page builder answers. */
export const clientNames = new Map(Object.entries(json(`${SHELL}scripts/parts-are-tools.json`).client_names).map(([name, file]) => [name, at(file, SHELL)]));

/** The file the root's or the web shell's `imports` names for `source`, or null. */
export const sharedFileFor = source => {
  for (const [name, file] of sharedNames) {
    if (name === source) return file;
    const [head, tail] = name.split('*');
    if (tail !== undefined && source.startsWith(head) && source.endsWith(tail)) return file.replace('*', source.slice(head.length, source.length - tail.length));
  }
  return null;
};

/** An esbuild plugin answering the same names: a `#name` the importer's own package.json does not name is answered by
 * the root's or the shell's, and a client name by the shell's file. */
export const esbuildPageBuilderNames = {
  name: 'page-builder-names',
  setup(build) {
    build.onResolve({ filter: /.*/ }, async args => {
      if (args.pluginData?.ownTried) return undefined;
      if (clientNames.has(args.path)) return { path: clientNames.get(args.path) };
      if (!args.path.startsWith('#')) return undefined;
      const own = await build.resolve(args.path, { kind: args.kind, importer: args.importer, resolveDir: args.resolveDir, pluginData: { ownTried: true } });
      if (!own.errors.length) return { path: own.path };
      const file = sharedFileFor(args.path);
      return file ? { path: file } : undefined;
    });
  },
};
