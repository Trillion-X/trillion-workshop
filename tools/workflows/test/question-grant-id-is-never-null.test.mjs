// tools/workflows/test/question-grant-id-is-never-null.test.mjs
// workflow:answer-a-question-before-it-reaches-the-person records the grant that covered a question (a use_grants row) from its
// covered-check step. The row's id was 'grant:auto-setting:' || md5(run_key || purpose), so a caller that gave no run_key made it NULL
// and the insert failed on the id's not-null constraint after the person's own approval setting had already covered the question.
// Known bad (Dec 16 2026, run 1797411594-97766170765000): the whole run failed with a null id in use_grants.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { changeAtPath, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('question-grant-id-is-never-null');
const [part] = record.steps;
const original = JSON.parse(readFileSync(new URL('./fixtures/question-covered-check-step-2026-12-16.json', import.meta.url), 'utf8'));
const corrected = () => { const step = structuredClone(original); part.changes.forEach(change => changeAtPath(step, change)); return step; };

test('the record changes only covered-check, once, and its hashes match the stored step', () => {
  assert.equal(record.recipe, 'workflow:answer-a-question-before-it-reaches-the-person');
  assert.equal(record.steps.length, 1);
  assert.equal(part.step, 'covered-check');
  assert.equal(hash(original), part.original_step_sha256);
  assert.equal(hash(corrected()), part.corrected_step_sha256);
  assert.throws(() => part.changes.forEach(change => changeAtPath(corrected(), change)), /change_text_anchor_changed/, 'a second apply is refused');
});

test('a covered question records exactly one grant, with or without a run key, and an uncovered one records none', async () => {
  const db = new PGlite();
  await db.exec(`create table person_aliases (alias text, person text, added_at timestamptz default now());
    create table approval_setting (person text, id text);
    insert into approval_setting values ('owner-person', 'setting-1');
    create table use_grants (id text primary key, subject text not null, how text not null default '', purpose text not null default '', surface text not null default '',
      effect text not null, evidence text not null, given_at timestamptz not null, withdrawn_at timestamptz, holds_until timestamptz, recorded_by text not null,
      recorded_at timestamptz not null default now(), version bigint not null default 1, covers_below boolean not null default false);
    create function approval_covers(p_person text, p_scope text, p_kind text, p_purpose text)
      returns table(covered boolean, setting_id text, reason text) language sql as $$ select p_scope <> 'not-covered', 'setting-1', 'the setting covers it' $$;`);
  const sql = corrected().config.input.sql;
  // The step's params in order: subject, purpose, pursuit, payment, device, account, run_key, scope.
  const ask = (runKey, over = {}) => db.query(sql, [over.subject ?? 'owner-person', over.purpose ?? 'let a check account watch the review videos', 'a-pursuit', null, null, null, runKey, over.scope ?? 'a-pursuit']);
  const grants = async () => (await db.query('select id, recorded_by from use_grants order by id')).rows;

  const first = await ask(null);
  assert.equal(first.rows[0].verdict, 'covered', 'the owner setting covers it');
  assert.match(first.rows[0].grant_id, /^grant:auto-setting:[0-9a-f]{32}$/, 'no run key still gives a real id');
  assert.deepEqual((await grants()).map(row => row.recorded_by), ['run:no-run-key']);

  await ask(null);
  assert.equal((await grants()).length, 1, 'the same covered question is one grant, however many times it is asked');

  const keyed = await ask('run-key-1');
  assert.match(keyed.rows[0].grant_id, /^grant:auto-setting:[0-9a-f]{32}$/);
  assert.equal((await grants()).length, 2, 'a run key still keys its own grant, as before');
  assert.ok((await grants()).some(row => row.recorded_by === 'run:run-key-1'));

  const other = await ask(null, { purpose: 'a different purpose' });
  assert.equal(other.rows[0].verdict, 'covered');
  assert.equal((await grants()).length, 3, 'another purpose is another grant');

  const uncovered = await ask(null, { scope: 'not-covered', purpose: 'something not covered' });
  assert.equal(uncovered.rows[0].verdict, 'reaches');
  assert.equal(uncovered.rows[0].grant_id, null);
  assert.equal((await grants()).length, 3, 'a question that reaches the person records no grant');
  await db.close();
});
