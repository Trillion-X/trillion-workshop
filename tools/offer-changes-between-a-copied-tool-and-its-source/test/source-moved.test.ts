// A source move changes no import line: a project's copies are named by where they sit (the record's folder + the line,
// tools/add-a-tool-to-a-project/read-data/import-names.mjs), and each copy is placed by where its pointer names its source
// now. So when every pointer moves to another repository holding the same files (the Workshop to the outside registry),
// the plan says none-changed for each copy that reaches another, and a tool the new source refuses blocks no other.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply, plan } from '../do-work/sync.ts';
import { PLACE, makeUpstream, projectWith, writeRegistry } from './fixtures.ts';

// The request text sits in a value, not after a `from` a landing check would read as this test's own import.
const LABELS = "'../../labels/do-work/run.mjs'";
const MISSING = "'../../missing/do-work/run.mjs'";
const display = `import { label } from ${LABELS};\nexport const shown = label;\n`;
const files = (extra: string) => ({
  'tools/labels/what-this-tool-does-and-how-to-run-it.json': '{"records":[]}\n',
  'tools/labels/do-work/run.mjs': 'export const label = "label";\n',
  'tools/display/what-this-tool-does-and-how-to-run-it.json': '{"records":[]}\n',
  'tools/display/do-work/run.mjs': display,
  'tools/extra/what-this-tool-does-and-how-to-run-it.json': '{"records":[]}\n',
  'tools/extra/do-work/run.mjs': extra,
});

test('every pointer moving to another repository with the same files changes no import line, and a refused tool blocks no other', async () => {
  const workshop = makeUpstream(files('export const extra = 1;\n'));
  const { project, registry, clones, at } = await projectWith(workshop, ['labels', 'display', 'extra']);
  const copied = readFileSync(join(project, PLACE, 'display', 'do-work', 'run.mjs'), 'utf8');
  assert.equal(copied, `import { label } from '${PLACE}/labels/do-work/run.mjs';\nexport const shown = label;\n`);

  // The outside registry holds the same labels and display; its extra now reaches a tool the project has no copy of.
  const outside = makeUpstream(files(`import { gone } from ${MISSING};\nexport const extra = gone;\n`));
  writeRegistry(registry, outside, ['labels', 'display', 'extra']);
  const planned = await plan({ ...at, clones });
  assert.deepEqual(Object.fromEntries(Object.entries(planned.tools).map(([name, tool]) => [name, [tool.state, tool.why ?? null]])), {
    display: ['none-changed', null], extra: ['refused', 'import-reaches-no-copy'], labels: ['none-changed', null] });
  assert.deepEqual(planned.tools.display.files, { 'do-work/run.mjs': 'same', 'what-this-tool-does-and-how-to-run-it.json': 'same' });
  const applied = await apply({ ...at, clones, plan: planned });
  assert.deepEqual([applied.waiting, applied.unchanged.sort()], [[], ['display', 'labels']]);
});
