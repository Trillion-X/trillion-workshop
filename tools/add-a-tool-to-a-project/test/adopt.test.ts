// tools/add-a-tool-to-a-project/test/adopt.test.ts
//
// adopt (do-work/adopt.ts): a project becomes the source of a tool it holds. The folder comes by pointer as an add takes it,
// and its line is the project's own (from: made-here) with where it came from kept in the line. Refused: bytes that are not
// the pointer's, a direct pointer with no identity, a name the project already holds as its own, and a folder an add could
// take only in part.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { adopt } from '../do-work/adopt.ts';
import { add } from '../do-work/add.ts';
import { emptyProject, makeRegistry, makeRepo, originAddress, pinOf, standInTool } from './fixtures.ts';

const recordOf = (project: string) => JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8'));
const withTest = (name: string, request: string): Record<string, string> => ({ ...standInTool(name), [`tools/${name}/test/x.test.mjs`]: `import '${request}';\n` });

test('a tool adopted by a registry pointer is the project\'s own, with its pointer and every source digest kept in its line', async () => {
  const { repo, commit } = makeRepo({ ...withTest('moving', '../do-work/x.mjs') });
  const registry = makeRegistry(repo, commit, ['moving']);
  const project = emptyProject();
  const done = await adopt({ project, tool: 'moving', from: registry, prepare: false });
  assert.deepEqual(done.refused, [], JSON.stringify(done));
  assert.deepEqual([done.adopted?.tool, done.adopted?.commit, done.adopted?.files, done.adopted?.files_blake3], ['moving', commit, 3, pinOf(repo, commit, 'tools/moving')]);
  const line = recordOf(project).tools.moving;
  assert.equal(line.from, 'made-here');
  assert.deepEqual(line.adopted_from.from, { registry: originAddress(registry), tool: 'moving' });
  assert.equal(line.adopted_from.commit, commit);
  assert.deepEqual(Object.keys(line.adopted_from.files).sort(), ['do-work/x.mjs', 'test/x.test.mjs', 'what-this-tool-does-and-how-to-run-it.json']);
  assert.equal(readFileSync(join(project, 'moving', 'do-work', 'x.mjs'), 'utf8'), 'export const name = "moving";\n');
});

test('a direct pointer is adopted only with the identity of its folder, and bytes that are not that identity write nothing', async () => {
  const { repo, commit } = makeRepo(standInTool('moving'));
  const from = { repo, path: 'tools/moving', commit };
  const none = emptyProject();
  assert.deepEqual((await adopt({ project: none, tool: 'moving', from, prepare: false })).refused.map(one => one.why), ['no-identity']);
  const wrong = emptyProject();
  const refused = await adopt({ project: wrong, tool: 'moving', from, files_blake3: '0'.repeat(64), prepare: false });
  assert.deepEqual(refused.refused.map(one => one.why), ['identity-mismatch']);
  assert.equal(existsSync(join(wrong, 'moving')), false, 'no folder written');
  assert.equal(existsSync(join(wrong, 'where-each-tool-comes-from.json')), false, 'no record written');
  const right = emptyProject();
  const done = await adopt({ project: right, tool: 'moving', from, files_blake3: pinOf(repo, commit, 'tools/moving'), prepare: false });
  assert.deepEqual(done.refused, [], JSON.stringify(done));
  assert.equal(recordOf(right).tools.moving.from, 'made-here');
});

test('a name the project already holds as its own is refused, and nothing changes', async () => {
  const { repo, commit } = makeRepo(standInTool('moving'));
  const registry = makeRegistry(repo, commit, ['moving']);
  const project = emptyProject();
  assert.deepEqual((await adopt({ project, tool: 'moving', from: registry, prepare: false })).refused, []);
  const before = readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8');
  const again = await adopt({ project, tool: 'moving', from: registry, prepare: false });
  assert.deepEqual(again.refused.map(one => one.why), ['already-made-here']);
  assert.equal(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8'), before);
});

test('a copy the project already holds unedited at the pointer becomes its own without any file moving; an edited one is refused', async () => {
  const { repo, commit } = makeRepo(standInTool('moving'));
  const registry = makeRegistry(repo, commit, ['moving']);
  const project = emptyProject();
  assert.deepEqual((await add({ project, tool: 'moving', from: registry, prepare: false })).refused, []);
  const copied = readFileSync(join(project, 'moving', 'do-work', 'x.mjs'), 'utf8');
  const done = await adopt({ project, tool: 'moving', from: registry, prepare: false });
  assert.deepEqual([done.refused, done.add?.already], [[], ['moving']]);
  assert.equal(recordOf(project).tools.moving.from, 'made-here');
  assert.equal(readFileSync(join(project, 'moving', 'do-work', 'x.mjs'), 'utf8'), copied);

  const edited = emptyProject();
  assert.deepEqual((await add({ project: edited, tool: 'moving', from: registry, prepare: false })).refused, []);
  writeFileSync(join(edited, 'moving', 'do-work', 'x.mjs'), 'export const name = "edited";\n');
  assert.deepEqual((await adopt({ project: edited, tool: 'moving', from: registry, prepare: false })).refused.map(one => one.why), ['edited-copy']);
  assert.notEqual(recordOf(edited).tools.moving.from, 'made-here');
});

test('a folder an add could take only in part (a test reaching a tool the project lacks) is refused and stays a copy', async () => {
  const { repo, commit } = makeRepo({ ...withTest('moving', '../../other/do-work/x.mjs'), ...standInTool('other') });
  const registry = makeRegistry(repo, commit, ['moving', 'other']);
  const project = emptyProject();
  const done = await adopt({ project, tool: 'moving', from: registry, prepare: false });
  assert.deepEqual(done.refused.map(one => one.why), ['partial-folder']);
  assert.deepEqual(recordOf(project).tools.moving.from, { registry: originAddress(registry), tool: 'moving' });
});
