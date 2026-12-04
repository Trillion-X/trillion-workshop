import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../do-work/add.ts';
import { emptyProject, makeRepo } from './fixtures.ts';

function source() {
  return makeRepo({
    'tools/helper/read.mjs': "export const value = 'kept';\n",
    'tools/helper/unrelated.mjs': "export const unrelated = true;\n",
    'tools/client/read.mjs': "import { value } from '../helper/read.mjs';\nexport { value };\n",
    'tools/outside/read.mjs': "import { unrelated } from '../helper/unrelated.mjs';\nexport { unrelated };\n",
  });
}

test('a later direct add reuses the selected dependency the project already maintains', async () => {
  const { repo, commit } = source(), project = emptyProject();
  const selected = await add({ project, tool: 'helper', from: { repo, path: 'tools/helper', commit, paths: ['read.mjs'] }, into: 'tools', prepare: false });
  assert.deepEqual(selected.refused, []);
  const before = JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8')).tools.helper;
  const added = await add({ project, tool: 'client', from: { repo, path: 'tools/client', commit }, into: 'tools', prepare: false });
  assert.deepEqual(added.refused, []);
  assert.deepEqual(added.added.map(row => row.tool), ['client']);
  assert.deepEqual(added.already, ['helper']);
  assert.equal(existsSync(join(project, 'tools/helper/unrelated.mjs')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8')).tools.helper, before);
});

test('a new tool cannot broaden an existing selected dependency to an unselected file', async () => {
  const { repo, commit } = source(), project = emptyProject();
  const selected = await add({ project, tool: 'helper', from: { repo, path: 'tools/helper', commit, paths: ['read.mjs'] }, into: 'tools', prepare: false });
  assert.deepEqual(selected.refused, []);
  const record = join(project, 'where-each-tool-comes-from.json'), before = readFileSync(record, 'utf8');
  const refused = await add({ project, tool: 'outside', from: { repo, path: 'tools/outside', commit }, into: 'tools', prepare: false });
  assert.equal(refused.refused[0]?.why, 'import-target-missing', JSON.stringify(refused));
  assert.equal(existsSync(join(project, 'tools/outside')), false);
  assert.equal(existsSync(join(project, 'tools/helper/unrelated.mjs')), false);
  assert.equal(readFileSync(record, 'utf8'), before);
});

test('an existing selected dependency from another source still refuses by name', async () => {
  const first = source(), second = source(), project = emptyProject();
  const selected = await add({ project, tool: 'helper', from: { repo: first.repo, path: 'tools/helper', commit: first.commit, paths: ['read.mjs'] }, into: 'tools', prepare: false });
  assert.deepEqual(selected.refused, []);
  const record = join(project, 'where-each-tool-comes-from.json'), before = readFileSync(record, 'utf8');
  const refused = await add({ project, tool: 'client', from: { repo: second.repo, path: 'tools/client', commit: second.commit }, into: 'tools', prepare: false });
  assert.equal(refused.refused[0]?.why, 'name-clash');
  assert.equal(existsSync(join(project, 'tools/client')), false);
  assert.equal(readFileSync(record, 'utf8'), before);
});
