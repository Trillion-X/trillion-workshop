// tools/workflows/test/keep-a-thing-keeps-each-fact-once.test.mjs
// workflow:keep-a-thing stores each fact once (standing_rule:one-writable-store-per-fact): the file identity lives in
// things.identity and the version's identity, the version facts on versions and ref_heads, so the facts the keep step stores
// (a new row, a row kept again, and a version's content) leave out identity and the version_* keys its input carries, and drop a
// copy an earlier keep left. The three corrected expressions of the record are run as they are on a throwaway PostgreSQL.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startThrowaway } from '../../merge-changes-from-branches/test/database.ts';

const OWNER = 'owner_for_who_runs_it';
const record = JSON.parse(fs.readFileSync(new URL('../corrections/keep-a-thing-keeps-each-fact-once.json', import.meta.url), 'utf8'));
const [newRow, versionContent, keptAgain] = record.steps[0].changes;
const COPIES = ['identity', 'version_parent', 'version_ref', 'version_expected', 'version_set', 'version_note', 'version_run'];
const given = {
  identity: '1f:' + 'a'.repeat(64), version_parent: '1f:' + 'b'.repeat(64), version_ref: 'main', version_expected: 3,
  version_set: { files: ['edit.json'] }, version_note: { why: 'a test' }, version_run: { run: 'r1' }, file_name: 'plan.md', group: 'g',
};
const stored = { identity: '1f:' + 'c'.repeat(64), version_parent: '1f:' + 'd'.repeat(64), version_pending: { ref: 'main' }, tasks: 'record:calendar-task:x:*' };

let db;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });
const one = async (sql, params) => (await db.plain(OWNER, sql, params))[0];

test('every change strips the same facts, each anchor is the text it replaces, and nothing else in the step changes', () => {
  assert.equal(record.recipe, 'workflow:keep-a-thing');
  assert.equal(record.steps.length, 1);
  assert.equal(record.steps[0].step, 'keep');
  const list = `array[${COPIES.map(key => `'${key}'`).join(', ')}]`;
  for (const change of [newRow, versionContent, keptAgain]) {
    assert.deepEqual(change.path, ['config', 'input', 'statements', '0', 'sql']);
    assert.ok(change.text_after.includes(list), change.text_before);
  }
  assert.ok(versionContent.text_after.includes("- 'version_pending' -"));
});

test('a new row stores the given facts without the identity and version facts its keep still reads', async () => {
  const expression = newRow.text_after.replace(/ as new_facts$/, '');
  const row = await one(`select ${expression} as facts from (select $1::jsonb as x, $2::jsonb as facts_add) f`, [JSON.stringify({ facts: given }), JSON.stringify({ former_name: 'old.md' })]);
  assert.deepEqual(row.facts, { file_name: 'plan.md', group: 'g', former_name: 'old.md' });
});

test('a version content drops the copies the thing kept before and the ones this keep was given', async () => {
  const expression = versionContent.text_after.slice("jsonb_build_object('facts', ".length);
  const row = await one(`with cur as (select $1::jsonb as facts) select ${expression} as facts from (select $2::jsonb as x, '{}'::jsonb as facts_add) f`, [JSON.stringify(stored), JSON.stringify({ facts: given })]);
  assert.deepEqual(row.facts, { tasks: 'record:calendar-task:x:*', file_name: 'plan.md', group: 'g' });
});

test('a row kept again loses the copies an earlier keep left and keeps every other fact', async () => {
  await db.plain(OWNER, 'create table if not exists kept_things (id text primary key, facts jsonb not null)');
  await db.plain(OWNER, 'insert into kept_things values ($1, $2::jsonb)', ['thing:a', JSON.stringify(stored)]);
  const set = keptAgain.text_after.replace(/ \|\|$/, '').replaceAll('things.facts', 'kept_things.facts');
  await db.plain(OWNER, `insert into kept_things values ($1, $2::jsonb) on conflict (id) do update set ${set}`, ['thing:a', JSON.stringify({ file_name: 'plan.md' })]);
  const row = await one('select facts from kept_things where id = $1', ['thing:a']);
  assert.deepEqual(row.facts, { version_pending: { ref: 'main' }, tasks: 'record:calendar-task:x:*', file_name: 'plan.md' });
});
