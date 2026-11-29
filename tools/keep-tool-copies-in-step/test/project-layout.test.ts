import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { add } from '../../add-a-tool-to-a-project/do-work/add.ts';
import { emptyProject, scratch, withOrigin } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { apply, plan, syncRef } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, publish, remoteOf, toolFiles, writeRegistry } from './fixtures.ts';

test('add and sync preserve native imports and project edits across independently placed copies', async () => {
  const sourceFile = 'tools/display/do-work/run.mjs';
  const dependency = "import { label } from '../../labels/do-work/run.mjs';";
  const original = [dependency, '// require("../../labels/comment.mjs")', '', '',
    'export const shown = label + " v1";', '', '', 'export const custom = "default";', ''].join('\n');
  const upstream = makeUpstream({
    ...toolFiles('display', original),
    ...toolFiles('labels', 'export const label = "label";\n'),
  });
  const registry = scratch('layout-registry');
  writeRegistry(registry, upstream, ['display', 'labels']);
  withOrigin(registry);
  const project = emptyProject();
  for (const [tool, into] of [['labels', 'src/content/data'], ['display', 'features']]) {
    const result = await add({ project, tool, from: registry, into, record_at: 'metadata', prepare: false });
    assert.deepEqual(result.refused, []);
  }
  const placed = 'features/display/do-work/run.mjs';
  const file = join(project, placed);
  const actual = readFileSync(file, 'utf8');
  assert.match(actual, /from '\.\.\/\.\.\/\.\.\/src\/content\/data\/labels\/do-work\/run\.mjs'/);
  assert.match(actual, /require\("\.\.\/\.\.\/labels\/comment\.mjs"\)/);
  assert.equal((await import(pathToFileURL(file).href)).shown, 'label v1');
  assert.equal(readFileSync(join(upstream.work, sourceFile), 'utf8'), original);

  git(project, 'add', '-A');
  git(project, '-c', 'user.name=Reader', '-c', 'user.email=reader@example.com', 'commit', '-qm', 'Place copies');
  const remote = remoteOf(project);
  writeFileSync(file, actual.replace('"default"', '"project edit"'));
  publish(project);
  const commit = commitUpstream(upstream, { [sourceFile]: original.replace(' v1', ' v2') });
  writeRegistry(registry, upstream, ['display', 'labels']);
  const input = { ...remote, clones: [registry], only: ['display'] };
  const proposed = await plan(input);
  assert.equal(proposed.tools.display.state, 'both-clean');
  const result = await apply({ ...input, plan: proposed });
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.waiting.length, 1);
  assert.equal(result.waiting[0].created, true);
  const ref = syncRef('display', commit);
  const merged = git(remote.repo, 'show', `${ref}:${placed}`);
  assert.match(merged, /label \+ " v2"/);
  assert.match(merged, /custom = "project edit"/);
  assert.match(merged, /src\/content\/data\/labels\/do-work\/run.mjs/);
  assert.equal((await apply({ ...input, plan: proposed })).waiting[0].created, false);
});
