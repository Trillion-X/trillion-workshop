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
// The consent-stack changes of the records this file proves, in the order they were applied to the row.
const RECORDS = ['consent-stack-refuses-unreachable-fires-when-fields', 'consent-stack-tells-every-table', 'consent-stack-refuses-recipe-writes-not-from-what-was-read'];
const changes = RECORDS.flatMap(name => correction(name).steps.filter(step => step.step === 'consent-stack').flatMap(step => step.changes));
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

test('the correction records, applied in order, make exactly the changes the consent stack holds', () => {
  const before = [...changes].reverse().reduce((sql, change) => sql.replace(change.text_after, change.text_before), file);
  assert.notEqual(before, file);
  const step = { config: { input: { sql: before } } };
  for (const change of changes) changeAtPath(step, change);
  assert.equal(step.config.input.sql, file);
});

// Every table of a pursuit database tells its changes (Dec 14 2026: make-a-database-for-each-pursuit attaches
// record_row_change to every table it makes; 7 pursuit databases had no change stack at all, so nothing in them could start a
// workflow). The consent stack gives each table without a tell_ trigger of its own one tell_row_change trigger, and
// read-it-back does it again for the tables the later steps make.
test('every table tells its changes, a table with a tell_ trigger keeps its own choice, and the change log and kept places never tell', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('CREATE TABLE notes (id int PRIMARY KEY); CREATE TABLE kept_waiter_places (tool text, kept_as text, place jsonb)');
  await db.exec(file);
  const telling = async () => (await db.query(`SELECT c.relname AS name, array_agg(g.tgname ORDER BY g.tgname) AS triggers FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    WHERE NOT g.tgisinternal AND g.tgname LIKE 'tell%' GROUP BY c.relname ORDER BY c.relname`)).rows;
  const told = Object.fromEntries((await telling()).map(row => [row.name, row.triggers]));
  assert.deepEqual(told.notes, ['tell_row_change'], 'a table made before the stack tells every change');
  assert.deepEqual(told.calendar_tasks, ['tell_row_change', 'tell_row_change_when_finished'], 'calendar_tasks keeps its own choice');
  assert.equal(told.row_changes, undefined, 'the change log never tells');
  assert.equal(told.kept_waiter_places, undefined, 'a kept place never tells');
  await db.query('INSERT INTO notes VALUES (1)');
  assert.deepEqual((await db.query(`SELECT table_name, op FROM row_changes WHERE table_name = 'notes'`)).rows, [{ table_name: 'notes', op: 'INSERT' }]);
  await db.exec('CREATE TABLE made_later (id int PRIMARY KEY)');
  const { rows: [{ tables }] } = await db.query('SELECT coalesce(array_agg(t ORDER BY t), \'{}\') AS tables FROM public.tell_changes_of_every_table() t');
  assert.deepEqual(tables, ['made_later'], 'read-it-back gives a table a later step made its trigger, and no other table a second one');
  await db.exec(file);
  assert.deepEqual((await telling()).find(row => row.name === 'notes').triggers, ['tell_row_change'], 'running the stack again adds nothing');
});
