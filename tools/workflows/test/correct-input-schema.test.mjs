// tools/workflows/test/correct-input-schema.test.mjs
// A correction record may change a recipe's input_schema column (Dec 9 2026, dec8-e1b): workflow:change-a-computer-row refused
// the work_place wf hands in every start's input, so the workflow could not start at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCorrection, correctedDefinition, correctedInputSchema, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

// The recipe's input_schema as its owner's workflow_recipes row kept it on Dec 9 2026, field for field.
const original = () => ({
  type: 'object', required: ['computer', 'wanted', 'window_owner'], additionalProperties: false,
  properties: {
    wanted: {
      type: 'object', required: ['edits', 'for'], additionalProperties: false,
      description: "The change: the row edits as apply-a-computer-row takes them (at, and to, add or remove; `from` may be left out and is filled from the row), the Workshop commit to render from when the caller needs one, and what the change is for.",
      properties: {
        for: { type: 'string', minLength: 3, description: 'What the change is meant to do, in plain words; the read-back proves it.' },
        edits: { type: 'array', items: { type: 'object', required: ['at'], properties: { at: { type: 'string', minLength: 1 } } }, minItems: 1 },
        workshop_commit: { type: ['string', 'null'], description: "A commit of origin/main that contains the row's rendered_from_workshop; the newest when left out." },
      },
    },
    computer: { type: 'string', minLength: 1, description: "The computer row's name (computer.name) the change is made to." },
    window_owner: { type: 'string', minLength: 1, description: 'Who opened the window this change runs in (a lead or a person): the apply waits for their go and tells them its start and end.' },
  },
});
const definition = () => ({ steps: [{ id: 's', kind: 'ask', config: { name: 'ai', input: {} } }], edges: [] });
const record = () => correction('change-a-computer-row-takes-its-work-place');

test('the reviewed record is made against the kept schema and adds only work_place', () => {
  const rule = record();
  assert.equal(rule.input_schema.original_sha256, hash(original()));
  const answer = correctedInputSchema(original(), rule);
  assert.equal(answer.changed, true);
  const expected = original();
  expected.properties.work_place = rule.input_schema.changes[0].value_after;
  assert.deepEqual(answer.input_schema, expected);
  assert.equal(answer.input_schema.additionalProperties, false, 'the schema stays closed to every other field');
  assert.deepEqual(correctedDefinition(definition(), rule), { changed: false, definition: definition() }, 'no step is touched');
});

test('a corrected schema is left alone, and a changed one is refused', () => {
  const rule = record();
  const fixed = correctedInputSchema(original(), rule).input_schema;
  assert.equal(correctedInputSchema(fixed, rule).changed, false);
  const drifted = original(); drifted.required.push('extra');
  assert.throws(() => correctedInputSchema(drifted, rule), /input_schema_changed/);
  assert.throws(() => correctedInputSchema(null, rule), /input_schema_shape_changed/);
  assert.throws(() => correctedInputSchema(original(), { input_schema: { ...rule.input_schema, changes: [] } }), /input_schema_changes_required/);
  assert.throws(() => correctedInputSchema(original(), { input_schema: { ...rule.input_schema, corrected_sha256: 'f'.repeat(64) } }), /corrected_input_schema_differs/);
});

test('a record with no input_schema part leaves the column as it is', () => {
  assert.deepEqual(correctedInputSchema(original(), { step: 's' }), { changed: false, input_schema: original() });
});

// The row store as applyCorrection asks it: one select, one compare-and-set update, one read back.
function store(row) {
  const asked = [];
  const sqlRows = (sql, params) => {
    asked.push({ sql, params });
    if (sql.startsWith('select recipe,definition,input_schema,source,source is null')) return [{ ...structuredClone(row), source_is_sql_null: row.source == null, read_kept_at: '2001-01-01 00:00:00.123456+00' }];
    if (sql.startsWith('update')) {
      const [definition, source, , definitionBefore, sourceBefore, schemaAfter, schemaBefore] = params;
      if (definitionBefore !== JSON.stringify(row.definition) || schemaBefore !== (row.input_schema == null ? null : JSON.stringify(row.input_schema))
        || sourceBefore !== (row.source == null ? null : JSON.stringify(row.source))) return [];
      Object.assign(row, { definition: JSON.parse(definition), source: JSON.parse(source), ...(schemaAfter === null ? {} : { input_schema: JSON.parse(schemaAfter) }) });
      return [{ recipe: row.recipe }];
    }
    if (sql.startsWith('select recipe,definition,input_schema,source from')) return [structuredClone(row)];
    throw new Error('unexpected ' + sql);
  };
  return { asked, sqlRows };
}

test('applying the record writes the schema once, records where it came from, and a second apply changes nothing', async () => {
  const row = { recipe: 'workflow:change-a-computer-row', definition: definition(), input_schema: original(), source: { made_by: 'lane' } };
  const { asked, sqlRows } = store(row);
  const first = await applyCorrection({ database: 'd', by: 'builder dec8-e1b', rule: record() }, { sqlRows });
  assert.equal(first.changed, true); assert.equal(first.read_back, true);
  assert.equal(first.input_schema_sha256, record().input_schema.corrected_sha256);
  assert.ok(row.input_schema.properties.work_place);
  assert.equal(row.source.change_a_computer_row_takes_its_work_place.original_input_schema_sha256, hash(original()));
  assert.equal(row.source.made_by, 'lane');
  const again = await applyCorrection({ database: 'd', by: 'builder dec8-e1b', rule: record() }, { sqlRows });
  assert.equal(again.changed, false);
  assert.equal(asked.filter(ask => ask.sql.startsWith('update')).length, 1);
});

test('a step record never writes the input_schema column, even when it is null', async () => {
  const step = { id: 's', kind: 'ask', config: { name: 'tool:t', context: {}, input: { sql: 'select 1', do: 'x' } } };
  const fixed = structuredClone(step); fixed.config.context.do = 'x'; delete fixed.config.input.do;
  const rule = { name: 'n', source_key: 'k', recipe: 'r', step: 's', tool: 'tool:t', input_keys_moved_to_context: ['do'], original_step_sha256: hash(step), corrected_step_sha256: hash(fixed) };
  const row = { recipe: 'r', definition: { steps: [step], edges: [] }, input_schema: null, source: null };
  const { asked, sqlRows } = store(row);
  const answer = await applyCorrection({ database: 'd', by: 'b', rule }, { sqlRows });
  assert.equal(answer.changed, true); assert.equal(answer.input_schema_sha256, undefined);
  assert.equal(row.input_schema, null);
  assert.equal(asked.find(ask => ask.sql.startsWith('update')).params[5], null);
});

test('a record that removes steps names each removal in its one write, and a record that removes none names nothing', async () => {
  const gone = { id: 'publish', kind: 'ask', config: { name: 'anyone' } };
  const row = { recipe: 'r', definition: { steps: [{ id: 'made', kind: 'ask' }, gone], edges: [{ from: 'made', kind: 'always', to: 'publish' }] }, input_schema: null, source: null };
  const rule = { name: 'n', source_key: 'k', recipe: 'r', why: 'w', steps: [
    { edges_changed: [{ before: { from: 'made', kind: 'always', to: 'publish' } }] },
    { step: 'publish', removed_step: true, original_step_sha256: hash(gone) }] };
  const asked = [];
  const sqlRows = (sql, params) => {
    asked.push({ sql, params });
    if (sql.startsWith('select recipe,definition,input_schema,source,source is null')) return [{ ...structuredClone(row), source_is_sql_null: true, read_kept_at: '2001-01-01 00:00:00.123456+00' }];
    if (sql.includes('update public.workflow_recipes')) { Object.assign(row, { definition: JSON.parse(params[0]), source: JSON.parse(params[1]) }); return [{ recipe: 'r' }]; }
    if (sql.startsWith('select recipe,definition,input_schema,source from')) return [structuredClone(row)];
    throw new Error('unexpected ' + sql);
  };
  const answer = await applyCorrection({ database: 'd', by: 'b', rule }, { sqlRows });
  assert.equal(answer.changed, true);
  const write = asked.find(ask => ask.sql.includes('update public.workflow_recipes'));
  assert.match(write.sql, /^with named as \(select set_config\('recipes\.removes_steps', \$8::text, true\)/);
  assert.match(write.sql, /\(select removes from named\) is not null returning recipe$/);
  assert.equal(write.params[7], 'publish');
  assert.deepEqual(row.definition, { steps: [{ id: 'made', kind: 'ask' }], edges: [] });
  const { asked: plain, sqlRows: plainRows } = store({ recipe: 'workflow:change-a-computer-row', definition: definition(), input_schema: original(), source: null });
  await applyCorrection({ database: 'd', by: 'b', rule: record() }, { sqlRows: plainRows });
  const plainWrite = plain.find(ask => ask.sql.startsWith('update'));
  assert.equal(plainWrite.params.length, 8, 'the original read token is carried without naming a removal');
});

