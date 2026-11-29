// A copied file's requests of another tool are written by import name (read-data/project-files.ts), every request form the
// tools use, in every code file kind; requests inside the tool, outside every tool and in comments stay; a fresh copy's
// digests are the written form, so adding it again is `already`. A copy's needs are the tools its files import: every one
// comes in the same add (two tools that import each other included), only what a `paths` copy's files reach is a need,
// and a reached tool the registry holds no pointer for is refused, naming it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { manifestIdentity } from '../../content-identity/read-data/manifest.mjs';
import { join } from 'node:path';
import { add } from '../do-work/add.ts';
import { RECORD_FILE } from '../read-data/record.ts';
import { emptyProject, makeRegistry, makeRepo, rootOfRepo, standInTool } from './fixtures.ts';

/** A relative request as a file's text spells it: built here, so no relative request is spelled out beside from, import() or require() in this test. */
const q = (specifier: string): string => `'${specifier}'`;

const sources: Record<string, string> = {
  'tools/booking/show/Page.tsx': [
    `import { Button } from ${q('../../ui/show/button/Button.tsx')};`,
    "import type { Look } from \"../../ui/read-data/look.ts\";",
    `export { Text } from ${q('../../ui/show/text/index.ts')};`,
    `export * from ${q('../../ui/show/cn')};`,
    `import { steps } from ${q('./steps.ts')};`,
    `// import { gone } from ${q('../../ui/show/gone.tsx')};`,
    `const later = () => import(${q('../../ui/show/later.tsx')});`,
    `type Lazy = import(${q('../../ui/show/lazy.ts')}).Lazy;`,
    "export const page = { Button, steps, later };",
    '',
  ].join('\n'),
  'tools/booking/show/steps.ts': "export const steps = 1;\n",
  'tools/booking/do-work/run.mjs': [
    `import { all } from ${q('../../ui')};`,
    `import helper from ${q('../../../test-helpers/helper.mjs')};`,
    "const wasm = new URL('../../ui/built/look.wasm', import.meta.url);",
    "export { all, helper, wasm };",
    '',
  ].join('\n'),
  'tools/booking/do-work/old.js': `const ui = require(${q('../../ui/read-data/look.js?raw')});\nmodule.exports = ui;\n`,
  'tools/booking/README.md': "Reads ../../ui/show/button/Button.tsx.\n",
};

/** The ui files the requests above name, each where a bundler finds it (an ending, an index file, a folder of a URL). */
const uiFiles: Record<string, string> = Object.fromEntries(['show/button/Button.tsx', 'read-data/look.ts', 'show/text/index.ts',
  'show/cn/index.ts', 'show/later.tsx', 'show/lazy.ts', 'index.ts', 'built/look.wasm'].map(path => [`tools/ui/${path}`, 'export {};\n']));

test('requests of another tool are written by import name; the rest stay; adding again is already', async () => {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), ...uiFiles, ...standInTool('booking'), ...sources });
  const IMPORT_ROOT = rootOfRepo(repo);
  const registry = makeRegistry(repo, commit, ['ui', 'booking']);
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
    `import { steps } from ${q('./steps.ts')};`,
    `// import { gone } from ${q('../../ui/show/gone.tsx')};`,
    `const later = () => import('${IMPORT_ROOT}ui/show/later.tsx');`,
    `type Lazy = import('${IMPORT_ROOT}ui/show/lazy.ts').Lazy;`,
    "export const page = { Button, steps, later };",
    '',
  ].join('\n'));
  assert.equal(read('do-work/run.mjs'), [
    `import { all } from '${IMPORT_ROOT}ui';`,
    `import helper from ${q('../../../test-helpers/helper.mjs')};`,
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

test('a request of a file the reached tool does not hold is refused, naming the file, and nothing is written', async () => {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), 'tools/ui/show/Button.tsx': 'export const Button = 1;\n', ...standInTool('booking'),
    'tools/booking/show/Page.tsx': `import { Button } from ${q('../../ui/show/Button')};\nimport { Gone } from ${q('../../ui/show/Gone.tsx')};\nexport const p = [Button, Gone];\n` });
  const registry = makeRegistry(repo, commit, ['ui', 'booking']);
  const project = emptyProject();
  const output = await add({ project, tool: 'booking', from: registry, prepare: false });
  assert.deepEqual(output.added, []);
  assert.deepEqual(output.refused.map(one => [one.tool, one.why, one.missing_files]), [['booking', 'import-target-missing', ['tools/ui/show/Gone.tsx']]]);
  assert.match(output.refused[0].said, /show\/Page\.tsx imports \.\.\/\.\.\/ui\/show\/Gone\.tsx/);
  assert.equal(existsSync(join(project, RECORD_FILE)), false);
  assert.equal(existsSync(join(project, 'ui')), false);
});

test('a tool the files import that the registry holds no pointer for is refused, naming it, and nothing is written', async () => {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), ...standInTool('booking'), ...sources });
  const registry = makeRegistry(repo, commit, ['booking']);
  const project = emptyProject();
  const output = await add({ project, tool: 'booking', from: registry, prepare: false });
  assert.deepEqual(output.added, []);
  assert.deepEqual(output.refused.map(one => [one.tool, one.why]), [['booking', 'not-in-registry']]);
  assert.match(output.refused[0].said, /booking's files import tools\/ui, which .* holds no pointer to/);
  assert.equal(existsSync(join(project, RECORD_FILE)), false);
  assert.equal(existsSync(join(project, 'booking')), false);
});

test('two tools that import each other come in one add into an empty project', async () => {
  const { repo, commit } = makeRepo({
    ...standInTool('ui'), 'tools/ui/show/ContactCard.tsx': `import { FormSteps } from ${q('../../ask/show/FormSteps.tsx')};\nexport const Card = FormSteps;\n`,
    ...standInTool('ask'), 'tools/ask/show/FormSteps.tsx': `import { Button } from ${q('../../ui/show/Button.tsx')};\nexport const FormSteps = Button;\n`,
    'tools/ui/show/Button.tsx': 'export const Button = 1;\n',
  });
  const registry = makeRegistry(repo, commit, ['ui', 'ask']);
  const IMPORT_ROOT = rootOfRepo(repo);
  const project = emptyProject();
  const output = await add({ project, tool: 'ui', from: registry, into: 'src/components', prepare: false });
  assert.deepEqual(output.refused, []);
  assert.deepEqual(output.added.map(one => one.tool).sort(), ['ask', 'ui']);
  const record = JSON.parse(readFileSync(join(project, RECORD_FILE), 'utf8'));
  assert.deepEqual([record.tools.ui.needs_tools, record.tools.ask.needs_tools], [['ask'], ['ui']]);
  assert.equal(record.tools.ask.at, 'src/components/ask');
  assert.equal(readFileSync(join(project, 'src/components/ask/show/FormSteps.tsx'), 'utf8').split('\n')[0],
    `import { Button } from '${IMPORT_ROOT}ui/show/Button.tsx';`);
});

test('a copy that takes only some files (a pointer\'s paths) brings only the tools those files import', async () => {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), ...standInTool('extra'), ...standInTool('ask'),
    'tools/ui/show/Taken.tsx': `import { a } from ${q('../../ask/do-work/x.mjs')};\nexport const t = a;\n`,
    'tools/ui/show/Left.tsx': `import { e } from ${q('../../extra/do-work/x.mjs')};\nexport const l = e;\n` });
  const registry = makeRegistry(repo, commit, ['ui', 'ask', 'extra']);
  const pointers = join(registry, 'tools-in-this-registry.json');
  const held = JSON.parse(readFileSync(pointers, 'utf8'));
  const paths = ['do-work/x.mjs', 'show/Taken.tsx', 'what-this-tool-does-and-how-to-run-it.json'];
  const files = paths.map(path => [path, execFileSync('git', ['-C', repo, 'show', `${commit}:tools/ui/${path}`])] as [string, Buffer]);
  held.tools.ui = { ...held.tools.ui, paths, files_blake3: manifestIdentity(files) };
  writeFileSync(pointers, `${JSON.stringify(held, null, 2)}\n`);
  const project = emptyProject();
  const output = await add({ project, tool: 'ui', from: registry, prepare: false });
  assert.deepEqual(output.refused, []);
  assert.deepEqual(output.added.map(one => one.tool).sort(), ['ask', 'ui']);
  assert.equal(existsSync(join(project, 'extra')), false, 'a tool only a file outside the paths imports is not a need');
});
