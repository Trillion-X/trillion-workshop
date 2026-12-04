import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { add } from '../../add-a-tool-to-a-project/do-work/add.ts';
import { emptyProject, makeRepo } from '../../add-a-tool-to-a-project/test/fixtures.ts';

test('the merge algebra is an ordinary independent copy without the copier implementation', async () => {
  const body = readFileSync(new URL('../read-data/three-way.ts', import.meta.url), 'utf8');
  const { repo, commit } = makeRepo({ 'tools/algebra/read-data/three-way.ts': body });
  const project = emptyProject();
  const copied = await add({ project, tool: 'algebra', from: { repo, path: 'tools/algebra', commit }, into: 'tools', prepare: false });
  assert.deepEqual(copied.refused, []);
  assert.deepEqual(copied.added.map(row => row.tool), ['algebra']);
  const { classifyTool } = await import(pathToFileURL(join(project, 'tools/algebra/read-data/three-way.ts')).href);
  assert.equal(classifyTool({ a: 'base', b: 'base' }, { a: 'ours', b: 'base' }, { a: 'base', b: 'theirs' }).tool, 'both-clean');
  assert.equal(classifyTool({ a: 'base' }, { a: 'ours' }, { a: 'theirs' }).tool, 'both-conflict');
  assert.deepEqual(classifyTool({ old: 'kept' }, { renamed: 'kept' }, { old: 'kept' }).renames, [{ from: 'old', to: 'renamed', side: 'project' }]);
});
