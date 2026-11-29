// A copied file's requests of another tool are written by import name (read-data/project-files.ts), every request form the
// tools use, in every code file kind; requests inside the tool, outside every tool and in comments stay; a fresh copy's
// digests are the written form, so adding it again is `already`; a request of a tool the project has no copy of is
// refused naming that tool, and nothing is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../do-work/add.ts';
import { IMPORT_ROOT, RECORD_FILE } from '../read-data/record.ts';
import { emptyProject, makeRegistry, makeRepo, standInTool } from './fixtures.ts';

const sources: Record<string, string> = {
  'tools/booking/show/Page.tsx': [
    "import { Button } from '../../ui/show/button/Button.tsx';",
    "import type { Look } from \"../../ui/read-data/look.ts\";",
    "export { Text } from '../../ui/show/text/index.ts';",
    "export * from '../../ui/show/cn';",
    "import { steps } from './steps.ts';",
    "// import { gone } from '../../ui/show/gone.tsx';",
    "const later = () => import('../../ui/show/later.tsx');",
    "type Lazy = import('../../ui/show/lazy.ts').Lazy;",
    "export const page = { Button, steps, later };",
    '',
  ].join('\n'),
  'tools/booking/show/steps.ts': "export const steps = 1;\n",
  'tools/booking/do-work/run.mjs': [
    "import { all } from '../../ui';",
    "import helper from '../../../test-helpers/helper.mjs';",
    "const wasm = new URL('../../ui/built/look.wasm', import.meta.url);",
    "export { all, helper, wasm };",
    '',
  ].join('\n'),
  'tools/booking/do-work/old.js': "const ui = require('../../ui/read-data/look.js?raw');\nmodule.exports = ui;\n",
  'tools/booking/README.md': "Reads ../../ui/show/button/Button.tsx.\n",
};

test('requests of another tool are written by import name; the rest stay; adding again is already', async () => {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), ...standInTool('booking'), ...sources });
  const registry = makeRegistry(repo, commit, { ui: [], booking: ['ui'] });
  const project = emptyProject();
  const ui = await add({ project, tool: 'ui', from: registry, into: 'src/components', prepare: false });
  assert.deepEqual(ui.refused, []);
  const booking = await add({ project, tool: 'booking', into: 'lib/tools', clones: [registry], prepare: false });
  assert.deepEqual(booking.refused, []);
  const read = (path: string) => readFileSync(join(project, 'lib/tools/booking', path), 'utf8');
  assert.equal(read('show/Page.tsx'), [
    `import { Button } from '${IMPORT_ROOT}ui/show/button/Button.tsx';`,
    `import type { Look } from "${IMPORT_ROOT}ui/read-data/look.ts";`,
    `export { Text } from '${IMPORT_ROOT}ui/show/text/index.ts';`,
    `export * from '${IMPORT_ROOT}ui/show/cn';`,
    "import { steps } from './steps.ts';",
    "// import { gone } from '../../ui/show/gone.tsx';",
    `const later = () => import('${IMPORT_ROOT}ui/show/later.tsx');`,
    `type Lazy = import('${IMPORT_ROOT}ui/show/lazy.ts').Lazy;`,
    "export const page = { Button, steps, later };",
    '',
  ].join('\n'));
  assert.equal(read('do-work/run.mjs'), [
    `import { all } from '${IMPORT_ROOT}ui';`,
    "import helper from '../../../test-helpers/helper.mjs';",
    "const wasm = new URL('../../../../src/components/ui/built/look.wasm', import.meta.url);",
    "export { all, helper, wasm };",
    '',
  ].join('\n'));
  assert.equal(read('do-work/old.js'), `const ui = require('${IMPORT_ROOT}ui/read-data/look.js?raw');\nmodule.exports = ui;\n`);
  assert.equal(read('README.md'), sources['tools/booking/README.md'], 'a file that is not code is never written');
  assert.equal(read('show/steps.ts'), sources['tools/booking/show/steps.ts']);

  const record = JSON.parse(readFileSync(join(project, RECORD_FILE), 'utf8'));
  assert.deepEqual(Object.keys(record.tools.booking.projected_files).sort(), ['do-work/old.js', 'do-work/run.mjs', 'show/Page.tsx']);
  assert.deepEqual(booking.import_map, {
    [`${IMPORT_ROOT}booking`]: ['./lib/tools/booking'], [`${IMPORT_ROOT}booking/*`]: ['./lib/tools/booking/*'],
    [`${IMPORT_ROOT}ui`]: ['./src/components/ui'], [`${IMPORT_ROOT}ui/*`]: ['./src/components/ui/*'],
  });
  const again = await add({ project, tool: 'booking', clones: [registry], prepare: false });
  assert.deepEqual(again.refused, [], 'a fresh copy is never reported as edited');
  assert.deepEqual(again.already.sort(), ['booking', 'ui']);
});

test('a copy whose file reaches a tool the project has no copy of is refused, naming the tool, and nothing is written', async () => {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), ...standInTool('booking'), ...sources });
  const registry = makeRegistry(repo, commit, { ui: [], booking: [] });
  const project = emptyProject();
  const output = await add({ project, tool: 'booking', from: registry, prepare: false });
  assert.deepEqual(output.added, []);
  assert.deepEqual(output.refused.map(one => [one.tool, one.why, one.missing_tool]), [['booking', 'import-reaches-no-copy', 'ui']]);
  assert.match(output.refused[0].said, /9 requests of booking reach the tool ui, which the project has no copy of/);
  assert.equal(existsSync(join(project, RECORD_FILE)), false);
  assert.equal(existsSync(join(project, 'booking')), false);
  // With ui copied first, the same add is taken.
  assert.deepEqual((await add({ project, tool: 'ui', from: registry, prepare: false })).refused, []);
  assert.deepEqual((await add({ project, tool: 'booking', clones: [registry], prepare: false })).refused, []);
});
