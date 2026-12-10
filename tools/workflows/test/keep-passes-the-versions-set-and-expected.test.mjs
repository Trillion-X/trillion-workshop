// tools/workflows/test/keep-passes-the-versions-set-and-expected.test.mjs
// A piece's project thing holds its timeline as content.files, so a keep of it names the place it changes (version_set) and,
// with the head it was made from (version_parent) and the told number it read (version_expected), reaches the record.
// The record's answers are read from the merge tool on a throwaway PostgreSQL: a keep from the head moves the head, a keep
// from an older version or an older told number is refused, naming the head, and writes nothing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runOp } from '../../merge-changes-from-branches/do-work/merge.ts';
import { startThrowaway } from '../../merge-changes-from-branches/test/database.ts';

const OWNER = 'owner_for_who_runs_it';
const record = JSON.parse(fs.readFileSync(new URL('../corrections/keep-a-thing-passes-the-versions-set-and-expected.json', import.meta.url), 'utf8'));
let db;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });
const op = ask => runOp({ database: OWNER, by: 'actor:tester', ...ask }, { sql: request => db.io.sql(request) });
const head = async thing => (await db.plain(OWNER, 'select head from public.things where id = $1', [thing]))[0].head;
const statements = async thing => Number((await db.plain(OWNER, 'select count(*) as n from public.statements where source like $1', [`ref:${thing}#%`]))[0].n);
const EDIT = 'files["src/rebuild/timeline/edit.json"]';
const identity = letter => `1f:${letter.repeat(64)}`;

test('the keep of a project thing: from the head and its told number the head moves; from an older version or told number it is refused naming the head', async () => {
  const thing = 'project_folder:a-piece';
  const out26 = await op({ op: 'record', thing, kind: 'project_folder', content: { files: { 'README.md': 'a project', 'src/rebuild/timeline/edit.json': identity('a') } }, parent: null });
  const out27 = await op({ op: 'record', thing, ref: 'main', parent: out26.version, expected: out26.sequence, set: { [EDIT]: identity('b') } });
  const out28 = await op({ op: 'record', thing, ref: 'main', parent: out27.version, expected: out27.sequence, set: { [EDIT]: identity('c') } });
  assert.deepEqual([out26.status, out27.status, out28.status], ['done', 'done', 'done']);
  assert.equal(await head(thing), out28.version);

  const out30 = await op({ op: 'record', thing, ref: 'main', parent: out28.version, expected: out28.sequence, set: { [EDIT]: identity('d') } });
  assert.equal(out30.status, 'done', JSON.stringify(out30));
  assert.deepEqual(out30.parents, [out28.version]);
  assert.equal(await head(thing), out30.version);
  const [{ content }] = await db.plain(OWNER, 'select content from public.versions where id = $1 and thing = $2', [out30.version, thing]);
  assert.deepEqual(content.files, { 'README.md': 'a project', 'src/rebuild/timeline/edit.json': identity('d') });

  const before = await statements(thing);
  const staleParent = await op({ op: 'record', thing, ref: 'main', parent: out28.version, set: { [EDIT]: identity('e') } });
  assert.equal(staleParent.status, 'stale');
  assert.equal(staleParent.stale.found_head, out30.version);
  const staleTold = await op({ op: 'record', thing, ref: 'main', expected: out28.sequence, set: { [EDIT]: identity('e') } });
  assert.equal(staleTold.status, 'stale');
  assert.equal(staleTold.stale.found_head, out30.version);
  assert.equal(await statements(thing), before);
  assert.equal(await head(thing), out30.version);
});

test('the keep hands set and expected to the record, beside ref, parent and note', () => {
  const keep = record.steps.find(part => part.step === 'keep');
  const one = keep.changes[0].text_after;
  for (const fact of ['version_note', 'version_set', 'version_expected']) assert.ok(one.includes(`c.x->'facts' ? '${fact}'`), fact);
  assert.ok(one.includes("jsonb_build_object('set'") && one.includes("jsonb_build_object('expected'"));
  const recordStep = record.steps.find(part => part.step === 'record');
  assert.equal(recordStep.inside, 'workflow:keep-a-thing:record-one');
  assert.deepEqual(recordStep.changes.map(change => change.path.at(-1)), ['set', 'expected']);
  for (const change of recordStep.changes) assert.equal(change.value_after.omit_if_missing, true);
});
