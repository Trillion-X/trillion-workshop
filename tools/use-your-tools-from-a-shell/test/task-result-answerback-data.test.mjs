// The candidate is a guarded patch of a canonical workflow ROW, never another recipe copy in this repository.
// Set TASK_RESULT_ANSWERBACK_PATCH to that reviewed patch to qualify its real branching/bindings using the existing
// compiled workflow engine, without a database, engine wake, source-run replay, publication or native build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { initSync, run } from '../../build-engine-modules-for-web-hosts/built-stored-bytes/workflow-engine/workflow_engine.js';
import { readTaskResult } from '../do-work/read-task-result.mjs';
import { makeHashCodeHexFromBytes } from '../do-work/packs/read-data/identity.mjs';

const path = process.env.TASK_RESULT_ANSWERBACK_PATCH;
const bundle = path ? JSON.parse(readFileSync(path)) : null;
const name = '/task-results/synthetic-workflow-task/result';
const pointer = bytes => `Kept as file ${name} (${bytes.length} bytes, ${makeHashCodeHexFromBytes(bytes)}). Read it whole: example print-a-tasks-whole-result synthetic`;
const encode = value => new TextEncoder().encode(JSON.stringify(value));
const decode = bytes => JSON.parse(new TextDecoder().decode(bytes));
if (bundle) initSync({ module: readFileSync(new URL('../../build-engine-modules-for-web-hosts/built-stored-bytes/workflow-engine/workflow_engine_bg.wasm', import.meta.url)) });
const tellOf = definition => definition.uses.find(u => u.id === `${definition.id}:tell`);

async function execute(rows, { bytes, page = value => value, noAuthority = false } = {}) {
  const calls = [], facts = [];
  const tell = tellOf(bundle.replacement.definition);
  const entry = { id: 'synthetic:answerback', name: 'Exercise answerback loop', kind: 'workflow', is_active: true, version: 1,
    steps: [{ id: 'each', kind: 'loop', config: { definition_id: tell.id, item_var: 'told', parallel: true,
      source: { $kind: 'binding', select: { from: 'input', path: 'rows' } } } }], edges: [] };
  const host = noAuthority ? undefined : { async files(method, input) {
    calls.push({ method, input });
    assert.equal(method, 'read_file');
    assert.equal(input.name_or_identity, name);
    const part = bytes.subarray(input.offset, input.offset + input.length);
    return page({ identity: makeHashCodeHexFromBytes(bytes), byte_length: bytes.length, offset: input.offset,
      bytes_returned: part.length, content: part.toString('base64'), encoding: 'base64' });
  } };
  const asks = [];
  const answer = await run(JSON.stringify([entry, tell]), entry.id, JSON.stringify({ rows }), 'synthetic', 'example',
    async (name, payload) => {
      const input = decode(payload); asks.push(name);
      if (name === 'tool:read-a-task-result') return encode(await readTaskResult(input, host));
      assert.equal(name, 'wake:arrive'); facts.push(input); return encode({ told: true });
    }, async () => { assert.fail('no record read'); });
  return { result: JSON.parse(answer), calls, facts, asks };
}
const original = { workflow: 'synthetic:original', run: { run: 'synthetic-run', answers: { earlier: { kept: true } } },
  kept: ['synthetic-original-kept-metadata'], keep_for: 'synthetic-original-holder', step: 'read', for: 'anyone', finished_by: 'actor:synthetic' };
const row = (stored_result, overrides = {}) => ({ done: true, stored_result, kind: 'workflow-step-answered', event_id: 'synthetic-original-event', payload: original, ...overrides });

test('answerback DATA qualification requires the exact external guarded patch', { skip: !bundle && 'Set TASK_RESULT_ANSWERBACK_PATCH to qualify canonical row DATA.' }, () => {
  assert.equal(bundle.recipe, bundle.expected.recipe);
  assert.equal(bundle.recipe, bundle.replacement.definition.id);
  assert.match(bundle.sql, /\(to_jsonb\(current\) - 'kept_at'\) = \(\$3::jsonb - 'kept_at'\)/);
  assert.match(bundle.sql, /current.kept_at IS NOT DISTINCT FROM \(\$3::jsonb->>'kept_at'\)::timestamptz/);
  assert.deepEqual(bundle.params, [bundle.recipe, bundle.replacement.definition, bundle.expected]);
  const beforeTell = tellOf(bundle.expected.definition), afterTell = tellOf(bundle.replacement.definition);
  assert.deepEqual(afterTell.steps.find(s => s.id === 'tell'), beforeTell.steps[0], 'error tell remains byte-value identical');
  const sqlOf = definition => definition.uses.find(u => u.id.endsWith(':read-change-for-read')).steps.find(s => s.id === 'read').config.input.sql;
  const beforeSql = sqlOf(bundle.expected.definition), afterSql = sqlOf(bundle.replacement.definition);
  assert.equal(afterSql.slice(afterSql.indexOf('       ELSE')), beforeSql.slice(beforeSql.indexOf('       ELSE')), 'error expression and every source/status/withdrawal guard preserved');
  assert.ok(!afterSql.includes('t.result::jsonb'), 'JSON parsing has exactly one consumer owner');
});
test('actual Postgres-compatible patch guards every current field and is replay-safe', { skip: !bundle }, async () => {
  // Ephemeral local test state only: no connection name, production database, engine operation or source event.
  const db = new PGlite();
  const expected = bundle.expected;
  try {
    await db.exec('CREATE TABLE workflow_recipes (recipe text PRIMARY KEY, kept_at timestamptz, definition jsonb, fires_when jsonb, wakes jsonb)');
    const insert = async () => {
      await db.exec('TRUNCATE workflow_recipes');
      await db.query('INSERT INTO workflow_recipes VALUES ($1,$2::timestamptz,$3::jsonb,$4::jsonb,$5::jsonb)',
        [expected.recipe, expected.kept_at, expected.definition, expected.fires_when, expected.wakes]);
    };
    const apply = () => db.query(bundle.sql, bundle.params);
    await insert();
    const kept = await apply();
    assert.equal(kept.rows.length, 1, 'equivalent Z/+00:00 timestamp serialization does not block a current row');
    assert.deepEqual(kept.rows[0].definition, bundle.replacement.definition);
    assert.equal((await apply()).rows.length, 0, 'same patch cannot overwrite a later row');
    for (const change of [
      "definition = jsonb_set(definition, '{name}', '\"peer edit\"')",
      "kept_at = kept_at + interval '1 second'",
      "fires_when = '{}'::jsonb",
      "wakes = '[]'::jsonb",
      "recipe = 'synthetic-other-recipe'",
    ]) {
      await insert();
      await db.exec(`UPDATE workflow_recipes SET ${change}`);
      const before = (await db.query('SELECT to_jsonb(w) AS value FROM workflow_recipes w')).rows;
      assert.equal((await apply()).rows.length, 0, change);
      assert.deepEqual((await db.query('SELECT to_jsonb(w) AS value FROM workflow_recipes w')).rows, before);
    }
    await insert();
    await db.exec("ALTER TABLE workflow_recipes ADD COLUMN unobserved text DEFAULT 'preserve me'");
    assert.equal((await apply()).rows.length, 0, 'unobserved current fields refuse instead of being silently ignored');
  } finally { await db.close(); }
});
for (const value of [{ source: 'inline words' }, [1, null], null, true, 7, 'quoted words']) {
  test(`actual workflow engine tells inline JSON ${JSON.stringify(value)}`, { skip: !bundle }, async () => {
    const out = await execute([row(JSON.stringify(value))]);
    assert.equal(out.result.status, 'completed', out.result.error_message);
    assert.deepEqual(out.asks, ['tool:read-a-task-result', 'wake:arrive']);
    assert.equal(out.calls.length, 0);
    assert.deepEqual(out.facts, [{ kind: 'workflow-step-answered', event_id: 'synthetic-original-event', payload: { ...original, result: value } }]);
  });
}
test('actual workflow engine hydrates kept JSON and preserves all original provenance', { skip: !bundle }, async () => {
  const value = { words: 'π😀'.repeat(50000) }, bytes = Buffer.from(JSON.stringify(value));
  const out = await execute([row(pointer(bytes))], { bytes });
  assert.equal(out.result.status, 'completed', out.result.error_message);
  assert.ok(out.calls.length > 1);
  assert.deepEqual(out.facts, [{ kind: 'workflow-step-answered', event_id: 'synthetic-original-event', payload: { ...original, result: value } }]);
});
test('actual workflow engine preserves plain text', { skip: !bundle }, async () => {
  const out = await execute([row('plain source words')]);
  assert.equal(out.result.status, 'completed', out.result.error_message);
  assert.equal(out.facts[0].payload.result, 'plain source words');
});
for (const status of ['Broken', 'Not needed']) {
  test(`actual workflow engine leaves ${status} unchanged and never reads/decode results`, { skip: !bundle }, async () => {
    const payload = { ...original, error: status, said: 'original failure words' };
    const out = await execute([row('Kept as file malformed', { done: false, payload })], { noAuthority: true });
    assert.equal(out.result.status, 'completed', out.result.error_message);
    assert.deepEqual(out.asks, ['wake:arrive']);
    assert.deepEqual(out.calls, []);
    assert.deepEqual(out.facts, [{ kind: 'workflow-step-answered', event_id: 'synthetic-original-event', payload }]);
  });
}
for (const [label, options] of Object.entries({
  changed_identity: { page: p => ({ ...p, identity: `1f:${'0'.repeat(64)}` }) },
  changed_length: { page: p => ({ ...p, byte_length: p.byte_length + 1 }) },
  missing_authority: { noAuthority: true },
  invalid_utf8: { bytes: Buffer.from([0xff]) },
})) {
  test(`actual workflow engine refuses ${label} before any tell`, { skip: !bundle }, async () => {
    const bytes = options.bytes ?? Buffer.from('{"whole":true}');
    const out = await execute([row(pointer(bytes))], { bytes, ...options });
    assert.equal(out.result.status, 'failed');
    assert.deepEqual(out.asks, ['tool:read-a-task-result']);
    assert.deepEqual(out.facts, []);
  });
}
test('actual workflow engine refuses malformed managed data before IO or tell', { skip: !bundle }, async () => {
  const out = await execute([row('Kept as file malformed')]);
  assert.equal(out.result.status, 'failed');
  assert.deepEqual(out.calls, []);
  assert.deepEqual(out.facts, []);
});
for (const source of ['9007199254740993', '{"n":0.10000000000000001}', '1e400', '-0']) {
  test(`actual workflow engine refuses lossy JSON number before tell: ${source}`, { skip: !bundle }, async () => {
    const out = await execute([row(source)]);
    assert.equal(out.result.status, 'failed');
    assert.deepEqual(out.asks, ['tool:read-a-task-result']);
    assert.deepEqual(out.calls, []);
    assert.deepEqual(out.facts, []);
  });
}
test('actual source answer and target envelope fit unchanged native transport', { skip: !bundle || !process.env.TASK_RESULT_ACTUAL_ANSWER || !process.env.TASK_RESULT_ACTUAL_TASK }, async () => {
  const bytes = readFileSync(process.env.TASK_RESULT_ACTUAL_ANSWER);
  const task = JSON.parse(readFileSync(process.env.TASK_RESULT_ACTUAL_TASK)).result.rows[0].task;
  const told = task.details.told_as, payload = { ...told.payload, finished_by: task.taken_by };
  const out = await execute([row(pointer(bytes), { kind: told.source, event_id: told.event_id, payload })], { bytes });
  assert.equal(out.result.status, 'completed', out.result.error_message);
  assert.deepEqual(out.facts, [{ kind: told.source, event_id: told.event_id, payload: { ...payload, result: JSON.parse(bytes) } }]);
  assert.ok(Buffer.byteLength(JSON.stringify({ value: JSON.parse(bytes) })) < 131072);
  assert.ok(Buffer.byteLength(JSON.stringify(out.facts[0])) < 262144);
});
