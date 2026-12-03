import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RECORD_FILE } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { apply, plan } from '../do-work/sync.ts';
import { commitUpstream, makeUpstream, PLACE, projectWith, publish, refsOf, toolFiles, writeRegistry } from './fixtures.ts';

const run = 'do-work/run.mjs';
const stable = 'do-work/stable.mjs';
const original = 'export const value = "starting value";\n';
const upstreamStable = 'export const stable = 41;\n';
const request = (tool: string, path: string) => JSON.stringify(['..', '..', tool, path].join('/'));

for (const effect of ['merge', 'conflict', 'remove-target', 'stale-project', 'changed-pointer', 'unused-dependency']) {
  test(`add a verified reciprocal dependency when the existing copy will ${effect}`, async () => {
    const upstream = makeUpstream({
      ...toolFiles('first'),
      ['tools/first/' + run]: original,
      ['tools/first/' + stable]: upstreamStable,
    });
    const { project, registry, at, clones } = await projectWith(upstream, ['first']);
    if (effect === 'merge') writeFileSync(join(project, PLACE, 'first', stable), 'export const stable = 42;\n');
    if (effect === 'conflict') writeFileSync(join(project, PLACE, 'first', run), 'export const value = "project value";\n');
    publish(project);
    commitUpstream(upstream, {
      ...toolFiles('second'),
      ...(effect === 'unused-dependency' ? toolFiles('unrelated') : {}),
      ['tools/first/' + run]: `export { answer as value } from ${request('second', run)};\n`,
      ['tools/second/' + run]: `import { stable } from ${request('first', stable)};\nexport const answer = stable;\n`,
      ...(effect === 'remove-target' ? { ['tools/first/' + stable]: null } : {}),
    });
    const names = effect === 'unused-dependency' ? ['first', 'second', 'unrelated'] : ['first', 'second'];
    writeRegistry(registry, upstream, names);
    const before = refsOf(at.repo);
    const ordinary = await plan({ ...at, clones, only: ['first'] });
    assert.equal(ordinary.tools.first.why, 'import-reaches-no-copy');
    const planned = await plan({ ...at, clones, only: ['first'], add_dependencies: names.slice(1) });
    assert.equal(planned.dependencies?.added.second.copied_at_commit, upstream.commit);
    assert.deepEqual(refsOf(at.repo), before);
    if (effect === 'stale-project') {
      writeFileSync(join(project, 'note.txt'), 'A later project revision.\n');
      publish(project);
    }
    if (effect === 'changed-pointer') {
      commitUpstream(upstream, { 'tools/second/do-work/run.mjs': 'export const answer = 99;\n' });
      writeRegistry(registry, upstream, names);
    }
    const beforeApply = refsOf(at.repo);
    const done = await apply({ ...at, clones, plan: planned });
    if (effect === 'stale-project' || effect === 'changed-pointer' || effect === 'unused-dependency') {
      assert.deepEqual(done.waiting, []);
      assert.equal(done.refused[0].why, effect === 'unused-dependency' ? 'dependency-refused' : 'changed-since-plan');
      assert.deepEqual(refsOf(at.repo), beforeApply);
      return;
    }
    if (effect === 'conflict') {
      assert.deepEqual(done.waiting, []);
      assert.deepEqual(done.conflicts.map(one => [one.tool, one.path]), [['first', run]]);
      assert.deepEqual(refsOf(at.repo), before);
      const identities = planned.tools.first.conflict_files![run];
      const wrong = await apply({ ...at, clones, plan: planned, take_upstream: { [run]: { ...identities, upstream: '0'.repeat(64) } } });
      assert.equal(wrong.refused[0].why, 'resolution-refused');
      assert.deepEqual(refsOf(at.repo), before);
      const offered = await apply({ ...at, clones, plan: planned, take_upstream: { [run]: identities } });
      assert.deepEqual(offered.refused, []);
      assert.deepEqual(offered.waiting[0].tools, ['first', 'second']);
      const shown = execFileSync('git', ['-C', at.repo, 'show', `${offered.waiting[0].commit}:${PLACE}/first/${run}`], { encoding: 'utf8' });
      assert.match(shown, /lib\/copies\/second\/do-work\/run.mjs/);
      assert.equal(readFileSync(join(project, PLACE, 'first', run), 'utf8'), 'export const value = "project value";\n');
      return;
    }
    if (effect === 'remove-target') {
      assert.deepEqual(done.waiting, []);
      assert.match(done.refused[0].said, /stable\.mjs/);
      assert.deepEqual(refsOf(at.repo), before);
      return;
    }
    assert.deepEqual(done.refused, []);
    assert.deepEqual(done.conflicts, []);
    assert.equal(done.waiting.length, 1);
    assert.deepEqual(done.waiting[0].tools, ['first', 'second']);
    const shown = (path: string) => execFileSync('git', ['-C', at.repo, 'show', `${done.waiting[0].commit}:${PLACE}/${path}`], { encoding: 'utf8' });
    assert.match(shown('first/' + run), /lib\/copies\/second\/do-work\/run.mjs/);
    assert.match(shown('second/' + run), /lib\/copies\/first\/do-work\/stable.mjs/);
    assert.equal(shown('first/' + stable), 'export const stable = 42;\n');
    const record = JSON.parse(shown(RECORD_FILE));
    assert.deepEqual(record.tools.second.files, planned.dependencies?.added.second.files);
    assert.equal(record.tools.first.closure_blake3, record.tools.second.closure_blake3);
    assert.equal(readFileSync(join(project, PLACE, 'first', run), 'utf8'), original);
    const repeat = await apply({ ...at, clones, plan: planned });
    assert.equal(repeat.waiting[0].commit, done.waiting[0].commit);
    assert.equal(repeat.waiting[0].created, false);
  });
}
