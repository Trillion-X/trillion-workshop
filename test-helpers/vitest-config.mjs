// test-helpers/vitest-config.mjs
//
// The vitest settings of a tool whose own package.json runs its tests with vitest (test-helpers/run-each-tools-tests.mjs).
// A name a file imports resolves the way the page builder resolves it:
//   - a `#name`: the importing file's own package.json `imports` first (vite does that itself), else the root
//     package.json `imports` (#tools/*), else the web shell's (tools/workspace-screens/web/package.json:
//     #workspace-records, #workspace/*, #workspace-list-rules);
//   - a package name the page builder answers with the shell's own file (tools/workspace-screens/web/scripts/
//     parts-are-tools.json `client_names`: @bitfield/runtime-kit is the shell's records seam).
// Every name is read from those files, so this file names none. A tool passes the globs of its test files written for
// vitest, and the globs of those that draw a screen.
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
const clientNames = new Map(Object.entries(json(`${SHELL}scripts/parts-are-tools.json`).client_names).map(([name, file]) => [name, at(file, SHELL)]));

const sharedFileFor = source => {
  for (const [name, file] of sharedNames) {
    if (name === source) return file;
    const [head, tail] = name.split('*');
    if (tail !== undefined && source.startsWith(head) && source.endsWith(tail)) return file.replace('*', source.slice(head.length, source.length - tail.length));
  }
  return null;
};

const pageBuilderNames = {
  name: 'page-builder-names',
  enforce: 'pre',
  async resolveId(source, importer, options) {
    if (clientNames.has(source)) return clientNames.get(source);
    if (!source.startsWith('#')) return null;
    try {
      const own = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (own) return own;
    } catch {
      // The importer's own package.json does not name it: the root's and the web shell's names answer below.
    }
    return sharedFileFor(source);
  },
};

const DOCUMENT = fileURLToPath(new URL('vitest-document-environment.mjs', import.meta.url));

/** The vitest config of a tool: its vitest test files are `include` (globs from the tool's folder); those of them that
 * draw a screen are `document`, and run on a document (test-helpers/vitest-document-environment.mjs). */
export const vitestConfig = (include, document = []) => ({
  plugins: [pageBuilderNames],
  test: document.length === 0 ? { include } : {
    projects: [
      { extends: true, test: { name: 'node', include, exclude: document } },
      { extends: true, test: { name: 'document', include: document, environment: DOCUMENT } },
    ],
  },
});
