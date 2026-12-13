// The plan keeper's name-plan hands byte_length to tool:your-files write_file_start, which needs a JSON number.
// Dec 12 2026 11:40 PM CST: after keep-plan-bytes-inside-the-workflow was applied, name-plan cast it with ::bigint, the SQL
// tool handed it back as the string "4734580", and both plan runs stopped at write-start ("byte_length is required").
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {correctedDefinition, correction} from '../do-work/correct-checks-read-bindings.mjs';

const original = JSON.parse(fs.readFileSync(new URL('./fixtures/plan-keeper-before-bounded-input.json', import.meta.url), 'utf8'));
const bounded = correctedDefinition(original.definition, correction('keep-plan-bytes-inside-the-workflow')).definition;
const rule = correction('plan-byte-length-is-a-number');
const fixed = correctedDefinition(bounded, rule).definition;
const step = (definition, id) => definition.steps.find(s => s.id === id);

test('the correction changes only the cast of name-plan, after the bounded-input correction', () => {
  assert.equal(rule.steps.length, 1);
  assert.deepEqual(fixed.edges, bounded.edges);
  for (const old of bounded.steps) if (old.id !== 'name-plan') assert.deepEqual(step(fixed, old.id), old);
  const before = step(bounded, 'name-plan').config.input.sql, after = step(fixed, 'name-plan').config.input.sql;
  assert.equal(after, before.replaceAll('$4::bigint', '$4::integer'));
  assert.equal(correctedDefinition(fixed, rule).changed, false);
});

test('actual naming SQL hands byte_length back as a number, and still refuses a size of zero or less', async () => {
  const db = new PGlite();
  try {
    const sql = step(fixed, 'name-plan').config.input.sql;
    const identity = '1f:6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85';
    const args = ['2026-12-12', 'full-plan.md', identity, 4_734_580];
    const answer = await db.query(sql, args);
    const result = answer.rows[0];
    // PGlite hands int8 back as a number too, so the column type is checked: the SQL tool hands int8 (20) back as a string
    // and int4 (23) as a number.
    assert.equal(answer.fields.find(field => field.name === 'byte_length').dataTypeID, 23);
    const before = await db.query(step(bounded, 'name-plan').config.input.sql, args);
    assert.equal(before.fields.find(field => field.name === 'byte_length').dataTypeID, 20);
    assert.equal(result.byte_length, args[3]);
    assert.equal(result.name, '/2026-12-12/full-plan-6437b3ac.md');
    for (const size of [0, -1]) assert.equal((await db.query(sql, [...args.slice(0, 3), size])).rows.length, 0);
  } finally { await db.close(); }
});
