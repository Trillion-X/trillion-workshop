// tools/workflows/test/keep-passes-the-version-run.test.mjs
// A keep that gives facts.version_run hands it to the record as run (correction keep-a-thing-passes-the-version-run.json),
// so the version names the run that made it and a render's review note, whose run must be the record's, is kept with it.
// The record's answers are read from the merge tool on a throwaway PostgreSQL.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runOp } from '../../merge-changes-from-branches/do-work/merge.ts';
import { startThrowaway } from '../../merge-changes-from-branches/test/database.ts';

const OWNER = 'owner_for_who_runs_it';
const record = JSON.parse(fs.readFileSync(new URL('../corrections/keep-a-thing-passes-the-version-run.json', import.meta.url), 'utf8'));
let db;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });
const op = ask => runOp({ database: OWNER, by: 'actor:tester', ...ask }, { sql: request => db.io.sql(request) });
const CUT = 'files["src/rebuild/timeline/cut.mp4"]';
const cut = '1f:' + 'a'.repeat(64);
const review = run => ({ identity: cut, bytes: 4096, media_type: 'video/mp4', run, step: 'edit#keep', ready: false });

test('the keep hands version_run to the record as run, beside ref, parent, note, set and expected', () => {
  const [keep, recordStep] = record.steps;
  assert.equal(keep.step, 'keep');
  assert.match(keep.changes[0].text_after, /c\.x->'facts' \? 'version_run' then jsonb_build_object\('run', c\.x->'facts'->'version_run'\)/);
  assert.equal(recordStep.inside, 'workflow:keep-a-thing:record-one');
  assert.deepEqual(recordStep.changes[0].value_after.select, { from: 'loop', path: 'rec.run' });
});

test('a version with the run passed keeps its review note and names its run; without the run the note is refused and nothing is written', async () => {
  const thing = 'project_folder:a-piece';
  const first = await op({ op: 'record', thing, kind: 'project_folder', content: { files: { 'README.md': 'a project' } }, parent: null });
  const run = '1796000000-1-workflow_make-one-piece-edit';
  const refused = await op({ op: 'record', thing, ref: 'main', parent: first.version, set: { [CUT]: cut }, note: { review: review(run) } });
  assert.equal(refused.status, 'refused', 'no run reached the record');
  const kept = await op({ op: 'record', thing, ref: 'main', parent: first.version, set: { [CUT]: cut }, note: { review: review(run) }, run });
  assert.equal(kept.status, 'done', JSON.stringify(kept));
  const [row] = await db.plain(OWNER, 'select made_by_run, note from public.versions where id = $1', [kept.version]);
  assert.equal(row.made_by_run, run);
  assert.deepEqual(row.note.review, review(run));
});
