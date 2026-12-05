import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { add } from '../../add-a-tool-to-a-project/do-work/add.ts';
import { emptyProject } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { RECORD_FILE } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { apply, plan, realIo } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, PLACE, projectWith, publish, refsOf, remoteOf, toolFiles, writeRegistry } from './fixtures.ts';

const run = 'do-work/run.mjs';
const stable = 'do-work/stable.mjs';
const fresh = 'do-work/fresh.mjs';
const firstRun = 'export const first = "original";\n';
const secondRun = 'export const second = "original";\n';
const files = () => ({
  ...toolFiles('first', firstRun), ...toolFiles('second', secondRun),
  ['tools/first/' + stable]: 'export const stable = 1;\n',
});
const incoming = () => ({
  ['tools/first/' + run]: "export { second as first } from '../../second/do-work/fresh.mjs';\n",
  ['tools/second/' + run]: "export { first as second } from '../../first/do-work/fresh.mjs';\n",
  ['tools/first/' + fresh]: 'export const first = "new first";\n',
  ['tools/second/' + fresh]: 'export const second = "new second";\n',
});

for (const mode of ['names', 'relative'] as const) {
  test(`a reciprocal existing-copy update is one reviewed commit with ${mode} requests`, async () => {
    const upstream = makeUpstream(files());
    const address = 'https://example.invalid/reciprocal-source.git';
    git(upstream.work, 'remote', 'set-url', 'origin', address);
    const project = emptyProject();
    for (const tool of ['first', 'second']) {
      const added = await add({ project, tool, from: { repo: address, path: `tools/${tool}`, commit: upstream.commit },
        record_at: PLACE, prepare: false, module_requests: mode, clones: [upstream.work] });
      assert.deepEqual(added.refused, []);
    }
    writeFileSync(join(project, PLACE, 'first', stable), 'export const stable = 42;\n');
    writeFileSync(join(project, 'project-note.txt'), 'The project keeps this unrelated work.\n');
    git(project, 'add', '-A');
    git(project, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-qm', 'Direct copies and project edits');
    const at = remoteOf(project);
    const before = refsOf(at.repo);
    commitUpstream(upstream, incoming());
    let heads = 0;
    const io = { ...realIo([upstream.work]), remoteHead: (repo: string) => { assert.equal(repo, address); heads++; return upstream.commit; } };
    const ordinary = await plan({ ...at, only: ['first', 'second'] }, io);
    assert.deepEqual(Object.values(ordinary.tools).map(one => one.why), ['import-target-missing', 'import-target-missing']);
    assert.equal(ordinary.together, undefined);
    heads = 0;
    const planned = await plan({ ...at, only: ['first', 'second'], together: true }, io);
    assert.equal(heads, 1, 'one observed source HEAD supplies the entire direct-copy group');
    assert.equal(planned.together, true);
    assert.match(planned.review_commit!, /^[0-9a-f]{40}$/);
    assert.deepEqual(refsOf(at.repo), before, 'planning publishes nothing');
    const done = await apply({ ...at, plan: planned }, io);
    assert.deepEqual(done.refused, []);
    assert.deepEqual(done.conflicts, []);
    assert.equal(done.waiting.length, 1);
    assert.deepEqual(done.waiting[0].tools, ['first', 'second']);
    assert.equal(done.waiting[0].commit, planned.review_commit);
    assert.equal(git(at.repo, 'rev-parse', `${planned.review_commit}^`), before['refs/heads/main']);
    assert.equal(refsOf(at.repo)['refs/heads/main'], before['refs/heads/main']);
    const shown = (path: string) => git(at.repo, 'show', `${planned.review_commit}:${path}`);
    assert.equal(shown(`${PLACE}/first/${stable}`), 'export const stable = 42;');
    assert.equal(shown('project-note.txt'), 'The project keeps this unrelated work.');
    assert.equal(shown(`${PLACE}/first/${fresh}`), 'export const first = "new first";');
    assert.equal(shown(`${PLACE}/second/${fresh}`), 'export const second = "new second";');
    assert.match(shown(`${PLACE}/first/${run}`), mode === 'relative' ? /\.\.\/\.\.\/second/ : /lib\/copies\/second/);
    const record = JSON.parse(shown(`${PLACE}/${RECORD_FILE}`));
    for (const name of ['first', 'second']) assert.equal(record.tools[name].copied_at_commit, upstream.commit);
    assert.equal(record.tools.first.closure_blake3, record.tools.second.closure_blake3);
    assert.equal(readFileSync(join(project, PLACE, 'first', run), 'utf8'), firstRun, 'the working copy is never changed');
    const repeat = await apply({ ...at, plan: planned }, io);
    assert.equal(repeat.waiting[0].commit, planned.review_commit);
    assert.equal(repeat.waiting[0].created, false);
    assert.equal(Object.keys(refsOf(at.repo)).length, Object.keys(before).length + 1);
  });
}

for (const effect of ['conflict', 'deleted-project-target', 'unselected-target', 'bad-pointer', 'stale-project', 'changed-source', 'changed-record', 'edited-plan', 'edited-review-commit']) {
  test(`a together update publishes no partial branch for ${effect}`, async () => {
    const upstream = makeUpstream({ ...files(), ...(effect === 'unselected-target' ? toolFiles('third', 'export const third = 1;\n') : {}) });
    const names = effect === 'unselected-target' ? ['first', 'second', 'third'] : ['first', 'second'];
    const { project, registry, clones, at } = await projectWith(upstream, names);
    if (effect === 'conflict') writeFileSync(join(project, PLACE, 'first', run), 'export const first = "project edit";\n');
    if (effect === 'deleted-project-target') rmSync(join(project, PLACE, 'first', stable));
    publish(project);
    commitUpstream(upstream, {
      ...incoming(),
      ...(effect === 'deleted-project-target' ? { ['tools/second/' + run]: "export { stable as second } from '../../first/do-work/stable.mjs';\n" } : {}),
      ...(effect === 'unselected-target' ? {
        ['tools/first/' + run]: "export { third as first } from '../../third/do-work/fresh.mjs';\n",
        ['tools/third/' + fresh]: 'export const third = 3;\n',
      } : {}),
    });
    writeRegistry(registry, upstream, names);
    if (effect === 'bad-pointer') {
      const path = join(registry, 'tools-in-this-registry.json');
      const registryRecord = JSON.parse(readFileSync(path, 'utf8'));
      registryRecord.tools.second.files_blake3 = '0'.repeat(64);
      writeFileSync(path, JSON.stringify(registryRecord));
    }
    const before = refsOf(at.repo);
    const planned = await plan({ ...at, clones, only: ['first', 'second'], together: true });
    assert.deepEqual(refsOf(at.repo), before);
    if (effect === 'conflict') {
      assert.equal(planned.tools.first.state, 'both-conflict');
      assert.ok(planned.tools.first.conflict_files?.[run], 'conflict identities remain available for review');
      assert.equal(planned.review_commit, undefined);
    }
    if (effect === 'deleted-project-target') {
      assert.equal(planned.tools.second.why, 'import-target-missing');
      assert.match(planned.tools.second.said!, /stable\.mjs/);
      assert.equal(planned.review_commit, undefined);
    }
    if (effect === 'unselected-target') assert.equal(planned.tools.first.why, 'import-target-missing');
    if (effect === 'bad-pointer') assert.equal(planned.tools.second.why, 'identity-mismatch');
    if (effect === 'stale-project') {
      writeFileSync(join(project, 'later.txt'), 'A newer project revision.\n');
      publish(project);
    }
    if (effect === 'changed-record') {
      const path = join(project, PLACE, RECORD_FILE);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      record.tools.second.synced = false;
      writeFileSync(path, JSON.stringify(record));
      publish(project);
    }
    if (effect === 'changed-source') {
      commitUpstream(upstream, { ['tools/second/' + fresh]: 'export const second = "a later source revision";\n' });
      writeRegistry(registry, upstream, names);
    }
    if (effect === 'edited-plan') planned.tools.second.files[fresh] = 'same';
    if (effect === 'edited-review-commit') planned.review_commit = '0'.repeat(40);
    const beforeApply = refsOf(at.repo);
    const done = await apply({ ...at, clones, plan: planned });
    assert.deepEqual(done.waiting, []);
    assert.deepEqual(refsOf(at.repo), beforeApply, 'no member gets an independent review branch');
    if (effect === 'conflict') assert.deepEqual(done.conflicts.map(one => [one.tool, one.path]), [['first', run]]);
    else assert.ok(done.refused.length > 0, JSON.stringify(done));
  });
}

test('a preserved project addition can satisfy a request in a together update', async () => {
  const upstream = makeUpstream(files());
  const { project, registry, clones, at } = await projectWith(upstream, ['first', 'second']);
  writeFileSync(join(project, PLACE, 'first', fresh), 'export const first = "project addition";\n');
  publish(project);
  const changes = incoming();
  delete changes['tools/first/' + fresh];
  commitUpstream(upstream, changes);
  writeRegistry(registry, upstream, ['first', 'second']);
  const planned = await plan({ ...at, clones, only: ['first', 'second'], together: true });
  assert.equal(planned.tools.first.files[fresh], 'project-only');
  const done = await apply({ ...at, clones, plan: planned });
  assert.deepEqual(done.refused, []);
  assert.equal(done.waiting.length, 1);
  assert.equal(git(at.repo, 'show', `${done.waiting[0].commit}:${PLACE}/first/${fresh}`), 'export const first = "project addition";');
});

test('a together plan requires an explicit existing group and cannot use a one-tool conflict override', async () => {
  const upstream = makeUpstream(files());
  const { clones, at } = await projectWith(upstream, ['first', 'second']);
  for (const only of [undefined, ['first'], ['first', 'first'], ['first', 'absent']]) {
    await assert.rejects(plan({ ...at, clones, only, together: true }), /together group|together needs/);
  }
  const planned = await plan({ ...at, clones, only: ['first', 'second'], together: true });
  const before = refsOf(at.repo);
  const done = await apply({ ...at, clones, plan: planned });
  assert.deepEqual(done.waiting, []);
  await assert.rejects(apply({ ...at, clones, plan: planned, take_upstream: {} }), /without dependency additions, share, or one-tool conflict overrides/);
  assert.deepEqual(refsOf(at.repo), before);
});
