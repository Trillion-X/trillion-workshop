// Copies placed apart (each at its own line's `at`) reach each other by import name, at add and at sync, by the add tool's
// one rule (tools/add-a-tool-to-a-project/read-data/project-files.ts): a project edit and an upstream change merge in that
// form, an upstream change of a request of another tool comes in rewritten, and the plan after it is taken says
// none-changed, not project-only; an upstream change that reaches a tool the project has no copy of is refused.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { add } from '../../add-a-tool-to-a-project/do-work/add.ts';
import { importRootOf } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { emptyProject, scratch, withOrigin } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { apply, plan, syncRef } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, publish, remoteOf, toolFiles, writeRegistry } from './fixtures.ts';

// The fixture sources name their requests through these constants, so the request text sits in a value, not after a
// `from` a landing check would read as this test's own import.
const LABELS = "'../../labels/do-work/run.mjs'";
const LABELS_V2 = "'../../labels/do-work/run.mjs?v=2'";
const EXTRA = "'../../extra/do-work/run.mjs'";
const sourceFile = 'tools/display/do-work/run.mjs';
const placed = 'features/display/do-work/run.mjs';
const original = [`import { label } from ${LABELS};`, '// require("../../labels/comment.mjs")', '', '',
  'export const shown = label + " v1";', '', '', 'export const custom = "default";', ''].join('\n');

/** labels copied into src/content/data and display into features, committed and published; the project, its remote, the
 *  registry and the upstream. The project's node_modules names labels by its import name, as a workspace package does. */
async function placedApart() {
  const upstream = makeUpstream({ ...toolFiles('display', original), ...toolFiles('labels', 'export const label = "label";\n') });
  const registry = scratch('layout-registry');
  writeRegistry(registry, upstream, ['display', 'labels']);
  withOrigin(registry);
  const project = emptyProject();
  for (const [tool, into] of [['labels', 'src/content/data'], ['display', 'features']]) {
    const result = await add({ project, tool, from: registry, into, record_at: 'metadata', prepare: false });
    assert.deepEqual(result.refused, []);
  }
  writeFileSync(join(project, '.gitignore'), 'node_modules/\n');
  const importRoot = importRootOf({ repo: upstream.bare, path: 'tools/x' });
  const named = join(project, 'node_modules', ...importRoot.split('/').filter(Boolean));
  mkdirSync(named, { recursive: true });
  symlinkSync(join(project, 'src/content/data/labels'), join(named, 'labels'));
  git(project, 'add', '-A');
  git(project, '-c', 'user.name=Reader', '-c', 'user.email=reader@example.com', 'commit', '-qm', 'Place copies');
  return { project, registry, upstream, remote: remoteOf(project), importRoot };
}

test('add and sync write requests of another tool by import name and keep project edits', async () => {
  const { project, registry, upstream, remote, importRoot } = await placedApart();
  const file = join(project, placed);
  const actual = readFileSync(file, 'utf8');
  assert.equal(actual, original.replace(LABELS, `'${importRoot}labels/do-work/run.mjs'`),
    'only the request of the other tool changes; the comment stays');
  // Loaded by a Node of its own (the Workshop test run maps the import name to the Workshop's own folders): the request
  // reaches the project's labels copy through the project's node_modules.
  const shown = spawnSync(process.execPath, ['--input-type=module', '-e', `console.log((await import(${JSON.stringify(pathToFileURL(file).href)})).shown)`],
    { cwd: project, env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' });
  assert.equal(shown.stdout.trim(), 'label v1', shown.stderr);
  assert.equal(readFileSync(join(upstream.work, sourceFile), 'utf8'), original);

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
  const merged = git(remote.repo, 'show', `${syncRef('display', commit)}:${placed}`);
  assert.match(merged, /label \+ " v2"/);
  assert.match(merged, /custom = "project edit"/);
  assert.ok(merged.includes(`'${importRoot}labels/do-work/run.mjs'`));
  assert.equal((await apply({ ...input, plan: proposed })).waiting[0].created, false);
});

test('an upstream change of a request of another tool comes in rewritten, and the next plan is none-changed', async () => {
  const { registry, upstream, remote, importRoot } = await placedApart();
  const changed = original.replace(`import { label } from ${LABELS};`,
    `import { label as words } from ${LABELS_V2};\nconst label = words;`);
  const commit = commitUpstream(upstream, { [sourceFile]: changed });
  writeRegistry(registry, upstream, ['display', 'labels']);
  const input = { ...remote, clones: [registry] };
  const proposed = await plan(input);
  assert.equal(proposed.tools.display.state, 'upstream-only');
  assert.equal(proposed.tools.labels.state, 'none-changed');
  const result = await apply({ ...input, plan: proposed });
  assert.equal(result.waiting.length, 1);
  const branch = syncRef('display', commit);
  const brought = git(remote.repo, 'show', `${branch}:${placed}`);
  assert.equal(brought, changed.replace(LABELS_V2, `'${importRoot}labels/do-work/run.mjs?v=2'`).trimEnd());

  // The project takes the branch: its main moves to the branch commit, and nothing differs from upstream any more.
  git(remote.repo, 'update-ref', 'refs/heads/main', result.waiting[0].commit);
  const after = await plan(input);
  assert.equal(after.tools.display.state, 'none-changed');
  assert.equal(after.tools.labels.state, 'none-changed');
});

test('an upstream change that reaches a tool the project has no copy of is refused, and nothing is pushed', async () => {
  const { registry, upstream, remote } = await placedApart();
  commitUpstream(upstream, { ...toolFiles('extra', 'export const extra = 1;\n'),
    [sourceFile]: `import { extra } from ${EXTRA};\n${original}` });
  writeRegistry(registry, upstream, ['display', 'labels', 'extra']);
  const input = { ...remote, clones: [registry] };
  const before = git(remote.repo, 'for-each-ref', '--format=%(refname)');
  const proposed = await plan(input);
  assert.equal(proposed.tools.display.state, 'refused');
  assert.equal(proposed.tools.display.why, 'import-reaches-no-copy');
  assert.match(proposed.tools.display.said!, /reaches extra, which the project has no copy of/);
  const result = await apply({ ...input, plan: proposed });
  assert.deepEqual(result.waiting, []);
  assert.deepEqual(result.refused.map(one => [one.tool, one.why]), [['display', 'import-reaches-no-copy']]);
  assert.equal(git(remote.repo, 'for-each-ref', '--format=%(refname)'), before);
});
