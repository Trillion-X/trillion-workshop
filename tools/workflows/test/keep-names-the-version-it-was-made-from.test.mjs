// tools/workflows/test/keep-names-the-version-it-was-made-from.test.mjs
// workflow:keep-a-thing refuses a keep whose facts.version_parent is not the head of its ref (facts.version_ref, main when not
// given) and names that head. The refusal's own SQL, as the correction puts it in the `keep` step, is run on a throwaway
// PostgreSQL holding the owner tables (the merge tool's test database), with real versions recorded by the merge tool.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runOp } from '../../merge-changes-from-branches/do-work/merge.ts';
import { startThrowaway } from '../../merge-changes-from-branches/test/database.ts';

const OWNER = 'owner_for_who_runs_it';
const record = JSON.parse(fs.readFileSync(new URL('../corrections/keep-a-thing-names-the-version-it-was-made-from.json', import.meta.url), 'utf8'));
const keep = record.steps.find(part => part.step === 'keep');
const route = keep.changes[0];
const guard = route.text_after.slice(0, route.text_after.length - route.text_before.length).trim();
assert.match(guard, /^when .* then 'refuse'$/);

let db;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });
const op = ask => runOp({ database: OWNER, by: 'actor:tester', ...ask }, { sql: request => db.io.sql(request) });
// The route the step would take for these facts on this thing: refuse by the version guard, or pass it.
const verdict = async (thing, facts) => (await db.plain(OWNER,
  `select case ${guard.replaceAll('$8::text', '$1::text')} else 'passes' end as v from (select $2::text::jsonb as x) f`, [thing, JSON.stringify({ facts })]))[0].v;

test('a keep made from the head passes, one made from an older version or from nothing is refused, one with no version facts is untouched', async () => {
  const thing = 'cut:a-piece';
  const first = await op({ op: 'record', thing, kind: 'cut', content: { title: 'v1' } });
  assert.equal(await verdict(thing, { version_parent: first.version }), 'passes');
  const second = await op({ op: 'record', thing, content: { title: 'v2' }, parent: first.version });
  assert.equal(second.status, 'done');
  assert.equal(await verdict(thing, { version_parent: second.version }), 'passes');
  assert.equal(await verdict(thing, { version_parent: first.version }), 'refuse');
  assert.equal(await verdict(thing, { version_parent: null }), 'refuse');
  assert.equal(await verdict(thing, { version_parent: second.version, version_ref: 'review/x' }), 'refuse');
  assert.equal(await verdict(thing, {}), 'passes');
  assert.equal(await verdict('cut:never-kept', { version_parent: null }), 'passes');
  assert.equal(await verdict('cut:never-kept', { version_parent: first.version }), 'refuse');
});

test('the record passes ref, parent and note on, and the version it makes keeps them', () => {
  const recordStep = record.steps.find(part => part.step === 'record');
  assert.deepEqual(recordStep.changes.map(change => change.path.at(-1)), ['ref', 'parent', 'note']);
  assert.equal(recordStep.inside, 'workflow:keep-a-thing:record-one');
  const one = keep.changes[2].text_after;
  for (const fact of ['version_ref', 'version_parent', 'version_note']) assert.ok(one.includes(`'${fact}'`), fact);
});
