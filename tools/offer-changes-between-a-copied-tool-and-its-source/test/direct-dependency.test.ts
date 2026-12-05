import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { add, type Direct } from '../../add-a-tool-to-a-project/do-work/add.ts';
import { emptyProject } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { RECORD_FILE } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { apply, plan, realIo } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, PLACE, publish, refsOf, remoteOf, toolFiles } from './fixtures.ts';

const run = 'do-work/run.mjs';
const stable = 'do-work/stable.mjs';
const original = 'export const first = "original";\n';
const address = 'https://example.invalid/direct-dependency-source.git';

async function projectWithDirectRoot(withSecond = false) {
  const upstream = makeUpstream({ ...toolFiles('first', original), ['tools/first/' + stable]: 'export const stable = 1;\n',
    ...(withSecond ? toolFiles('second', 'export const answer = 1;\n') : {}) });
  git(upstream.work, 'remote', 'set-url', 'origin', address);
  const project = emptyProject();
  const clones = [upstream.work];
  for (const tool of withSecond ? ['first', 'second'] : ['first']) {
    const added = await add({ project, tool, from: { repo: address, path: `tools/${tool}`, commit: upstream.commit },
      record_at: PLACE, prepare: false, clones });
    assert.deepEqual(added.refused, []);
  }
  writeFileSync(join(project, PLACE, 'first', stable), 'export const stable = 42;\n');
  git(project, 'add', '-A');
  git(project, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-qm', 'Direct copies and project edit');
  const at = remoteOf(project);
  const io = { ...realIo(clones), remoteHead: (repo: string) => { assert.equal(repo, address); return upstream.commit; } };
  return { upstream, project, clones, at, io };
}

const pointer = (tool: string, commit: string): Direct => ({ repo: address, path: `tools/${tool}`, commit, paths: [run] });

test('a direct root adds exact pinned selections and recursive dependencies in one genuine review', async () => {
  const { upstream, project, clones, at, io } = await projectWithDirectRoot();
  const pinned = commitUpstream(upstream, {
    ...toolFiles('second', "import { stable } from '../../first/do-work/stable.mjs';\nexport { answer } from '../../third/do-work/run.mjs';\nexport const kept = stable;\n"),
    ...toolFiles('third', 'export const answer = 41;\n'),
    'tools/second/do-work/unselected.mjs': "import '../../not-requested/do-work/run.mjs';\n",
  });
  commitUpstream(upstream, {
    ['tools/first/' + run]: "export { answer as first } from '../../second/do-work/run.mjs';\n",
    ['tools/third/' + run]: 'export const answer = 99;\n',
  });
  const source = pointer('second', pinned);
  const before = refsOf(at.repo);
  const withoutSources = await plan({ ...at, clones, only: ['first'], add_dependencies: ['second'] }, io);
  assert.ok(withoutSources.dependencies?.refusal);
  const planned = await plan({ ...at, clones, only: ['first'], add_dependencies: ['second'], dependency_sources: { second: source } }, io);
  assert.deepEqual(planned.dependencies?.sources, { second: source });
  assert.deepEqual(Object.keys(planned.dependencies!.added).sort(), ['second', 'third']);
  assert.deepEqual(planned.dependencies!.added.second.from, source);
  assert.deepEqual(Object.keys(planned.dependencies!.added.second.files!), [run]);
  assert.equal(planned.dependencies!.added.third.copied_at_commit, pinned);
  assert.deepEqual(refsOf(at.repo), before, 'plan writes no remote ref');
  const done = await apply({ ...at, clones, plan: planned }, io);
  assert.deepEqual(done.refused, []);
  assert.deepEqual(done.conflicts, []);
  assert.equal(done.waiting.length, 1);
  assert.deepEqual(done.waiting[0].tools, ['first', 'second', 'third']);
  const commit = done.waiting[0].commit;
  assert.equal(git(at.repo, 'rev-parse', `${commit}^`), before['refs/heads/main']);
  const shown = (path: string) => git(at.repo, 'show', `${commit}:${PLACE}/${path}`);
  assert.equal(shown('third/' + run), 'export const answer = 41;', 'the explicit commit, not the newer source HEAD, supplies the dependency');
  assert.equal(shown('first/' + stable), 'export const stable = 42;');
  const record = JSON.parse(shown(RECORD_FILE));
  assert.deepEqual(record.tools.second.from, planned.dependencies!.added.second.from);
  assert.deepEqual(record.tools.second.files, planned.dependencies!.added.second.files);
  assert.equal(record.tools.first.closure_blake3, record.tools.second.closure_blake3);
  assert.equal(record.tools.first.copied_at_commit, upstream.commit);
  assert.equal(refsOf(at.repo)['refs/heads/main'], before['refs/heads/main']);
  assert.equal(readFileSync(join(project, PLACE, 'first', run), 'utf8'), original);
  const repeated = await apply({ ...at, clones, plan: planned }, io);
  assert.equal(repeated.waiting[0].commit, commit);
  assert.equal(repeated.waiting[0].created, false);
  assert.equal(Object.keys(refsOf(at.repo)).length, Object.keys(before).length + 1);
});

for (const effect of ['stale-project', 'changed-source', 'edited-pin', 'missing-selection', 'unused-dependency', 'conflict', 'existing-other-pin']) {
  test(`a direct dependency update publishes nothing for ${effect}`, async () => {
    const { upstream, project, clones, at, io } = await projectWithDirectRoot(effect === 'existing-other-pin');
    if (effect === 'conflict') {
      writeFileSync(join(project, PLACE, 'first', run), 'export const first = "project edit";\n');
      publish(project);
    }
    commitUpstream(upstream, {
      ['tools/first/' + run]: "export { answer as first } from '../../second/do-work/run.mjs';\n",
      ...toolFiles('second', 'export const answer = 41;\n'),
      ...(effect === 'unused-dependency' ? toolFiles('unrelated', 'export const unrelated = 1;\n') : {}),
    });
    const names = effect === 'unused-dependency' ? ['second', 'unrelated'] : ['second'];
    const sources = Object.fromEntries(names.map(name => [name, pointer(name, upstream.commit)]));
    if (effect === 'missing-selection') sources.second.paths = ['do-work/missing.mjs'];
    const before = refsOf(at.repo);
    const planned = await plan({ ...at, clones, only: ['first'], add_dependencies: names, dependency_sources: sources }, io);
    assert.deepEqual(refsOf(at.repo), before);
    if (effect === 'stale-project') {
      writeFileSync(join(project, 'later.txt'), 'A newer project revision.\n');
      publish(project);
    }
    if (effect === 'changed-source' || effect === 'edited-pin') {
      const changed = commitUpstream(upstream, { ['tools/second/' + run]: 'export const answer = 99;\n' });
      if (effect === 'edited-pin') planned.dependencies!.sources!.second.commit = changed;
    }
    const beforeApply = refsOf(at.repo);
    const done = await apply({ ...at, clones, plan: planned }, io);
    assert.deepEqual(done.waiting, []);
    assert.deepEqual(refsOf(at.repo), beforeApply);
    if (effect === 'conflict') assert.deepEqual(done.conflicts.map(one => [one.tool, one.path]), [['first', run]]);
    else assert.ok(done.refused.length > 0, JSON.stringify(done));
    if (effect === 'unused-dependency') assert.match(done.refused[0].said, /does not reach unrelated/);
    if (effect === 'missing-selection' || effect === 'existing-other-pin') assert.ok(planned.dependencies?.refusal);
  });
}

test('direct dependency source names and selections are validated before opening a project', async () => {
  const source = pointer('second', '1'.repeat(40));
  const base = { state: '/no-project-must-be-opened', repo: address, only: ['first'], add_dependencies: ['second'] };
  const invalid = [
    {}, { unrelated: source }, { second: source, unrelated: source },
    { second: { ...source, extra: true } },
    { second: { ...source, paths: [] } }, { second: { ...source, paths: [run, run] } },
    { second: { ...source, paths: ['../outside.mjs'] } },
    { second: { ...source, commit: 'main' } },
    { second: { ...source, repo: '/a/local/source' } },
    { second: { ...source, repo: 'https://user@example.invalid/source.git' } },
  ];
  for (const dependency_sources of invalid) {
    await assert.rejects(plan({ ...base, dependency_sources } as Parameters<typeof plan>[0]), /dependency_sources/);
  }
  await assert.rejects(plan({ ...base, add_dependencies: undefined, dependency_sources: { second: source } }), /dependency_sources/);
});
