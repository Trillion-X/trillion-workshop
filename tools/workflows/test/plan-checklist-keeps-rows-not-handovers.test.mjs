// The plan keeper's checklist keeps rows, statuses, task ids and short notes only. Dec 13 2026: one run rewrote a 4.7 MB file in
// 1,423 s because the read SQL copied every task's whole handover into it (89% of the bytes), then sent 396 pieces one by one.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {correctedDefinition, correction} from '../do-work/correct-checks-read-bindings.mjs';

const original = JSON.parse(fs.readFileSync(new URL('./fixtures/plan-keeper-before-bounded-input.json', import.meta.url), 'utf8'));
const earlier = ['keep-plan-bytes-inside-the-workflow', 'plan-byte-length-is-a-number']
  .reduce((definition, name) => correctedDefinition(definition, correction(name)).definition, original.definition);
const rule = correction('plan-checklist-keeps-rows-not-handovers');
const fixed = correctedDefinition(earlier, rule).definition;
const step = (definition, id) => definition.steps.find(s => s.id === id);

test('the correction changes only the read step', () => {
  assert.equal(rule.steps.length, 1);
  assert.deepEqual(fixed.edges, earlier.edges);
  for (const old of earlier.steps) if (old.id !== 'read') assert.deepEqual(step(fixed, old.id), old);
  assert.equal(correctedDefinition(fixed, rule).changed, false);
});

test("today's read SQL copies whole handovers; the corrected one keeps rows and short notes only", async () => {
  const db = new PGlite();
  try {
    await db.exec(`create table things(id text, kind text, title text, head text, facts jsonb);
      create table calendar_tasks(id text, title text, status text, changed_at timestamptz, notes text, handover text, evidence text, blocked_by jsonb, waiting_on text, taken_by text, manual_order int);
      insert into things values ('plan:p','plan','A plan','h1','{"tasks":"task:p-*"}');`);
    const handover = 'HANDOVER-LINE '.repeat(60_000);
    await db.query(`insert into calendar_tasks values ('task:p-1','One','Done',now(),$1,$2,'EVIDENCE',null,null,null,1),('task:p-2','Two','To do',now(),'short note',null,null,null,null,null,2)`, ['n'.repeat(500), handover]);
    const run = async definition => (await db.query(step(definition, 'read').config.input.sql, ['plan:p'])).rows[0];
    const before = await run(earlier), after = await run(fixed);
    assert.ok(before.byte_length > 800_000 && before.text.includes('## Full task evidence') && before.pieces.length > 60);
    assert.ok(after.byte_length < 2_000);
    for (const gone of ['HANDOVER-LINE', 'EVIDENCE', 'Full task evidence']) assert.ok(!after.text.includes(gone), gone);
    assert.ok(after.text.includes('| task:p-1') && after.text.includes('| task:p-2') && after.text.includes('short note') && after.text.includes('Counts:'));
    assert.ok(after.pieces.length <= 3);
    assert.equal(after.pieces.reduce((sum, piece) => sum + piece.length, 0), after.byte_length);
  } finally { await db.close(); }
});
