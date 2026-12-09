// test-helpers/vitest-config.mjs
//
// The vitest settings of a tool whose own package.json runs its tests with vitest (test-helpers/run-each-tools-tests.mjs):
// its script runs `vitest run --config ../../test-helpers/vitest-config.mjs` in the tool's folder.
// A name a file imports resolves the way the page builder resolves it:
//   - a `#name`: the importing file's own package.json `imports` first (vite does that itself), else the root
//     package.json `imports` (#tools/*), else the web shell's (tools/workspace-screens/web/package.json:
//     #workspace-records, #workspace/*, #workspace-list-rules);
//   - a package name the page builder answers with the shell's own file (tools/workspace-screens/web/scripts/
//     parts-are-tools.json `client_names`: @bitfield/runtime-kit is the shell's records seam).
// Every name is read from those files, so this file names none.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { clientNames, sharedFileFor } from './page-builder-names.mjs';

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

// The tool is the folder vitest runs in (`npm test` there). Its package.json `vitest` names its test files written for
// vitest (`include`, globs from the tool's folder) and those of them that draw a screen (`document`), which run on a
// document (test-helpers/vitest-document-environment.mjs).
const tool = process.cwd();
const { include, document = [] } = JSON.parse(readFileSync(`${tool}/package.json`, 'utf8')).vitest;

export default {
  root: tool,
  plugins: [pageBuilderNames],
  test: document.length === 0 ? { include } : {
    projects: [
      { extends: true, test: { name: 'node', include, exclude: document } },
      { extends: true, test: { name: 'document', include: document, environment: DOCUMENT } },
    ],
  },
};
