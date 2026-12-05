// A registry can have a genuine old named-import baseline and no tsconfig.json. Its author may subsequently have
// restored a relative import. A current sync must recover the exact old baseline to review that conflict, without
// accepting a guessed baseline, a wrong executable mode, or a recorded relative projection as an old named one.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileDigest, identityOfDigests } from '../../content-identity/read-data/manifest.mjs';
import { RECORD_FILE, type RecordFile } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { apply, plan } from '../do-work/sync.ts';
import { git, makeUpstream, PLACE, projectWith, publish, refsOf, toolFiles } from './fixtures.ts';

const run = 'do-work/run.mjs';
const stable = 'do-work/project-note.mjs';
const relative = ['..', '..', 'second', run].join('/');
const raw = `import { value } from '${relative}';\nexport const answer = value;\n`;
const named = `${PLACE}/second/${run}`;

async function historicalCopy() {
  const source = makeUpstream({ ...toolFiles('first'), ...toolFiles('second'),
    [`tools/first/${run}`]: raw, [`tools/first/${stable}`]: 'export const note = "original";\n',
    [`tools/second/${run}`]: 'export const value = 42;\n' });
  const { project, registry, at, clones } = await projectWith(source, ['first', 'second']);
  const recordFile = join(project, PLACE, RECORD_FILE);
  const record = JSON.parse(readFileSync(recordFile, 'utf8')) as RecordFile;
  const old = raw.replace(relative, `${basename(source.bare)}/tools/second/${run}`);
  // Reproduce the bytes and record left by the old owner, then commit the author's later relative-import edit.
  record.tools.first.projected_files = { [run]: fileDigest(Buffer.from(old)) };
  delete record.tools.first.module_requests;
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(join(project, PLACE, 'first', run), old);
  publish(project, 'historical source-based import projection');
  writeFileSync(join(project, PLACE, 'first', run), raw);
  writeFileSync(join(project, PLACE, 'first', stable), 'export const note = "project edit retained";\n');
  publish(project, 'restore relative import and keep project note');
  return { source, project, registry, at, clones, recordFile, old };
}

test('a genuine old projected baseline without TypeScript settings yields a verified, explicitly resolved conflict', async () => {
  const { project, at, clones, old } = await historicalCopy();
  const before = refsOf(at.repo);
  const planned = await plan({ ...at, clones, only: ['first'] });
  assert.equal(planned.tools.first.state, 'both-conflict', JSON.stringify(planned));
  assert.deepEqual(planned.tools.first.conflict_files?.[run], {
    base: fileDigest(Buffer.from(old)), project: fileDigest(Buffer.from(raw)), upstream: fileDigest(Buffer.from(raw.replace(relative, named))),
  });
  const refused = await apply({ ...at, clones, plan: planned });
  assert.deepEqual(refused.waiting, []);
  assert.deepEqual(refsOf(at.repo), before);
  assert.deepEqual(refused.conflicts.map(one => [one.tool, one.path]), [['first', run]]);
  const done = await apply({ ...at, clones, plan: planned, take_upstream: { [run]: planned.tools.first.conflict_files![run] } });
  assert.deepEqual(done.refused, [], JSON.stringify(done));
  assert.equal(done.waiting.length, 1, JSON.stringify(done));
  const commit = done.waiting[0].commit;
  assert.equal(git(at.repo, 'show', `${commit}:${PLACE}/first/${run}`), raw.replace(relative, named).trim());
  assert.equal(git(at.repo, 'show', `${commit}:${PLACE}/first/${stable}`), 'export const note = "project edit retained";');
  assert.equal(readFileSync(join(project, PLACE, 'first', run), 'utf8'), raw);
  assert.equal(refsOf(at.repo)['refs/heads/main'], before['refs/heads/main']);
});

for (const fault of ['projected-hash', 'source-hash', 'source-mode', 'relative-mode'] as const) {
  test(`an old projection cannot supply an unverified baseline with ${fault}`, async () => {
    const { project, at, clones, recordFile } = await historicalCopy();
    const record = JSON.parse(readFileSync(recordFile, 'utf8')) as RecordFile;
    const first = record.tools.first;
    if (fault === 'projected-hash') first.projected_files![run] = '0'.repeat(64);
    if (fault === 'source-hash') {
      first.files![run] = '0'.repeat(64);
      first.copied_at_files_blake3 = identityOfDigests(first.files!);
    }
    if (fault === 'source-mode') first.executable_files = [run];
    if (fault === 'relative-mode') {
      record.module_requests = 'relative';
      for (const line of Object.values(record.tools)) line.module_requests = 'relative';
      // Keep both sides different from the false named baseline so the base recovery must actually be attempted.
      writeFileSync(join(project, PLACE, 'first', run), raw.replace('answer = value', 'answer = value + 1'));
    }
    writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
    publish(project, `invalid baseline: ${fault}`);
    const before = refsOf(at.repo);
    const planned = await plan({ ...at, clones, only: ['first'] });
    assert.equal(planned.tools.first.state, 'both-conflict', JSON.stringify(planned));
    assert.equal(planned.tools.first.conflict_files?.[run], undefined);
    const done = await apply({ ...at, clones, plan: planned });
    assert.deepEqual(done.waiting, []);
    assert.deepEqual(refsOf(at.repo), before);
    assert.match(done.conflicts[0].diff, /base bytes.*could not be read/);
  });
}
