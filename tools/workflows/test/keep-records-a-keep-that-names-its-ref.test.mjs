// tools/workflows/test/keep-records-a-keep-that-names-its-ref.test.mjs
// A keep that names facts.version_ref is recorded even when its thing has no history yet
// (correction keep-a-thing-records-a-keep-that-names-its-ref.json), so the first cut of a new piece starts its main. The
// record it is handed (set, parent null, run) is run against the merge tool on a throwaway PostgreSQL.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runOp } from '../../merge-changes-from-branches/do-work/merge.ts';
import { startThrowaway } from '../../merge-changes-from-branches/test/database.ts';

const OWNER = 'owner_for_who_runs_it';
const record = JSON.parse(fs.readFileSync(new URL('../corrections/keep-a-thing-records-a-keep-that-names-its-ref.json', import.meta.url), 'utf8'));
let db;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });
const op = ask => runOp({ database: OWNER, by: 'actor:tester', ...ask }, { sql: request => db.io.sql(request) });

test('the record route is taken for a keep that names version_ref, beside an accepted keep and a thing that has refs', () => {
  const [keep] = record.steps;
  assert.equal(keep.step, 'keep');
  assert.match(keep.changes[0].text_before, /^when c\.versioned and \(c\.accepted or exists/);
  assert.match(keep.changes[0].text_after, /c\.accepted or c\.x->'facts' \? 'version_ref' or exists/);
});

test('the first keep of a piece with no history records its first version from nothing, and the next is made on top of it', async () => {
  const thing = 'project_folder:a-new-piece';
  const run = '1796000000-1-workflow_make-one-piece-edit';
  const edit = 'files["src/rebuild/timeline/edit.json"]';
  const first = await op({ op: 'record', thing, kind: 'project_folder', ref: 'main', parent: null, set: { [edit]: '1f:' + 'a'.repeat(64) }, run });
  assert.equal(first.status, 'done', JSON.stringify(first));
  const [row] = await db.plain(OWNER, 'select head from public.things where id = $1', [thing]);
  assert.equal(row.head, first.version);
  const [version] = await db.plain(OWNER, 'select content, parents, made_by_run from public.versions where id = $1', [first.version]);
  assert.deepEqual(version.content.files, { 'src/rebuild/timeline/edit.json': '1f:' + 'a'.repeat(64) });
  assert.deepEqual([version.parents, version.made_by_run], [[], run]);
  const second = await op({ op: 'record', thing, ref: 'main', parent: first.version, set: { [edit]: '1f:' + 'b'.repeat(64) }, run });
  assert.deepEqual([second.status, second.parents], ['done', [first.version]]);
});
