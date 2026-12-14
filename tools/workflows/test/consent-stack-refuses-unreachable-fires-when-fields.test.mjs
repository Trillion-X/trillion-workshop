// A fires_when condition that reads a routed row change and also reads a field no routed row-change part carries can
// never fire: tool:choose-the-workflows-that-fire counts it unfinished for every part. workflow:write-camera-prompts-from-crossings
// read path [kind] from Dec 13 2026 and never started (the part carries the row as after, so after.kind). The consent stack
// every pursuit database is made with refuses a write that adds such a field; this case is the known bad.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

const file = readFileSync(new URL('../sql/consent-stack.sql', import.meta.url), 'utf8');
const [{ changes }] = correction('consent-stack-refuses-unreachable-fires-when-fields').steps;
const DEFINITION = { id: 'workflow:test', kind: 'workflow', name: 'test', edges: [], steps: [{ id: 'a', kind: 'return', config: { value: 1 } }] };
const condition = fields => [{ label: 'a script changed', state: 'On', made_by: 'test',
  condition: { fields, tree: { kind: 'group', combinator: 'and', negate: false, rules: fields.map(field => ({ kind: 'rule', field: field.id, operator: 'is_any_of', params: { values: ['x'] } })) } } }];
const PLACE = { id: 'place', kind: 'choice', path: ['place'] };
const KNOWN_BAD = condition([PLACE, { id: 'kind', kind: 'choice', path: ['kind'] }]);
const CORRECTED = condition([PLACE, { id: 'kind', kind: 'choice', path: ['after', 'kind'] }]);
const A_SEED = condition([{ id: 'own_words', kind: 'choice', path: ['own_words'] }, { id: 'kinds', kind: 'choice', path: ['kinds'] }]);

async function workflowsDatabase(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('CREATE TABLE workflow_recipes (recipe text PRIMARY KEY, definition jsonb, fires_when jsonb, input_schema jsonb)');
  await db.exec(file);
  return db;
}
const keep = (db, recipe, firesWhen) => db.query('INSERT INTO workflow_recipes (recipe, definition, fires_when) VALUES ($1, $2, $3)', [recipe, DEFINITION, JSON.stringify(firesWhen)]);

test('a workflows database refuses a condition that reads a field no routed row change carries, and keeps every other', async (t) => {
  const db = await workflowsDatabase(t);
  await assert.rejects(keep(db, 'workflow:known-bad', KNOWN_BAD), /reads kind \(path \["kind"\]\), which no routed row-change part carries/);
  await keep(db, 'workflow:corrected', CORRECTED);
  await keep(db, 'workflow:a-seed', A_SEED);
  await assert.rejects(db.query('UPDATE workflow_recipes SET fires_when = $1 WHERE recipe = $2', [JSON.stringify(KNOWN_BAD), 'workflow:corrected']), /never fire/);
  const { rows } = await db.query('SELECT r.recipe, u.field FROM workflow_recipes r, fires_when_unreachable_fields(r.fires_when) u');
  assert.deepEqual(rows, [], 'the sweep function finds nothing in what was kept');
  assert.deepEqual((await db.query('SELECT field FROM fires_when_unreachable_fields($1)', [JSON.stringify(KNOWN_BAD)])).rows, [{ field: 'kind (path ["kind"])' }]);
});

test('a condition kept before the check may still be edited, as long as the edit adds no unreachable field', async (t) => {
  const db = await workflowsDatabase(t);
  await db.exec('ALTER TABLE workflow_recipes DISABLE TRIGGER workflow_recipes_fires_when_reads_what_parts_carry');
  await keep(db, 'workflow:old', KNOWN_BAD);
  await db.exec('ALTER TABLE workflow_recipes ENABLE TRIGGER workflow_recipes_fires_when_reads_what_parts_carry');
  const relabelled = structuredClone(KNOWN_BAD);
  relabelled[0].state = 'Off';
  await db.query('UPDATE workflow_recipes SET fires_when = $1 WHERE recipe = $2', [JSON.stringify(relabelled), 'workflow:old']);
});

test('the correction record makes exactly the change the consent stack holds', () => {
  const [change] = changes;
  const before = file.replace(change.text_after, change.text_before);
  assert.notEqual(before, file);
  const step = { config: { input: { sql: before } } };
  changeAtPath(step, change);
  assert.equal(step.config.input.sql, file);
});
