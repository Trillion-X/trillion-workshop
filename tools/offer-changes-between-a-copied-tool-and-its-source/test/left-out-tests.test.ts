// A sync brings what tool:add-a-tool-to-a-project brings (project-files.ts invariant 2b, testReach): a test file that imports a
// test helper of the source repository (outside every tool folder), or a tool the project holds no copy of, is left out of
// the copy, and the rest of the change comes. Dec 4 2026: run-sql-in-my-database's tests began importing the Workshop's
// test-helpers/temp-folder.mjs, the registry's landing refused the file the copy did not hold, and nothing of the tool came.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, plan } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, projectWith, writeRegistry } from './fixtures.ts';

// Each request text sits in a value, not after a `from` the landing check would read as this test's own import.
const HELPER = "'../../../test-helpers/temp-folder.mjs'";
const ABSENT = "'../../absent/do-work/run.mjs'";
const start = {
  'test-helpers/temp-folder.mjs': 'export const tempFolder = () => "/tmp/x";\n',
  'tools/display/what-this-tool-does-and-how-to-run-it.json': '{"records":[]}\n',
  'tools/display/do-work/run.mjs': 'export const shown = 1;\n',
  'tools/display/test/run.test.mjs': "import { shown } from '../do-work/run.mjs';\nexport const checked = shown;\n",
  'tools/absent/what-this-tool-does-and-how-to-run-it.json': '{"records":[]}\n',
  'tools/absent/do-work/run.mjs': 'export const away = 1;\n',
};

test('a test that reaches a source helper or an uncopied tool is left out, and the tool\'s own change still comes', async () => {
  const workshop = makeUpstream(start);
  const { registry, clones, at } = await projectWith(workshop, ['display']);
  const next = commitUpstream(workshop, {
    'tools/display/do-work/run.mjs': 'export const shown = 2;\n',
    'tools/display/test/helper.test.mjs': `import { tempFolder } from ${HELPER};\nexport const where = tempFolder();\n`,
    'tools/display/test/away.test.mjs': `import { away } from ${ABSENT};\nexport const there = away;\n`,
    'tools/display/test/chained.test.mjs': "import { where } from './helper.test.mjs';\nexport const again = where;\n",
  });
  writeRegistry(registry, workshop, ['display'], next);
  const planned = await plan({ ...at, clones });
  assert.equal(planned.tools.display.state, 'upstream-only', JSON.stringify(planned.tools.display));
  assert.deepEqual(planned.tools.display.files, { 'do-work/run.mjs': 'upstream-only', 'test/run.test.mjs': 'same',
    'what-this-tool-does-and-how-to-run-it.json': 'same' });
  const applied = await apply({ ...at, clones, plan: planned });
  assert.equal(applied.waiting.length, 1, JSON.stringify(applied));
  const tree = git(at.repo, 'ls-tree', '-r', '--name-only', applied.waiting[0].commit).split('\n');
  assert.ok(tree.some(path => path.endsWith('display/do-work/run.mjs')));
  assert.deepEqual(tree.filter(path => /(helper|away|chained)\.test\.mjs$/u.test(path)), []);
});
