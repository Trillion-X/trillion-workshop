// tools/workflows/test/correct-optional-keep-send-names-its-read-time.test.mjs
// Task finding-recipe-write-guard-checks-the-read-time-only-when-told (Dec 17 2026): refuse_stale_recipe_writes holds a write to
// the time it read the recipe only when the write names it (recipes.read_kept_at). This writer compared the definition but named
// no read time; it now reads kept_at with the row, names it in the same update and compares it, and refuses a row with none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCorrection, hash } from '../do-work/correct-optional-keep-send.mjs';

const send = { id: 'send', kind: 'ask', config: { name: 'sample' } };
const rule = {
  recipe: 'workflow:sample', why: 'sample', sender_step_sha256: hash(send),
  original_edge: { from: 'keep', to: 'send', kind: 'always' },
  guard: { id: 'send#when', kind: 'return', config: { value: true } },
  edges: [{ from: 'send#when', to: 'send', kind: 'always' }],
};
const before = { steps: [{ id: 'agency' }, { id: 'keep' }, send], edges: [{ from: 'agency', to: 'keep', kind: 'always' }, rule.original_edge] };

function store(row) {
  const calls = [];
  let written = null;
  const sqlRows = (sql, params) => {
    calls.push({ sql, params });
    if (/^update/i.test(sql)) { written = { definition: JSON.parse(params[0]), source: JSON.parse(params[1]) }; return [{ recipe: rule.recipe }]; }
    return [written ? { recipe: rule.recipe, ...written } : row];
  };
  return { calls, sqlRows };
}

test('the write names the read time it read and compares kept_at to it', async () => {
  const { calls, sqlRows } = store({ recipe: rule.recipe, definition: before, source: null, read_kept_at: '2026-12-17 15:00:00.123456+00' });
  const answer = await applyCorrection({ database: 'sample', by: 'ai:sample', rule }, { sqlRows });
  assert.equal(answer.changed, true);
  assert.match(calls[0].sql, /kept_at::text as read_kept_at/);
  const update = calls.find(call => /^update/i.test(call.sql));
  assert.match(update.sql, /kept_at=set_config\('recipes\.read_kept_at', \$6::text, true\)::timestamptz/);
  assert.match(update.sql, /and kept_at=\$6::timestamptz/);
  assert.equal(update.params[5], '2026-12-17 15:00:00.123456+00');
});

test('a row read with no read time is refused before any write', async () => {
  const { calls, sqlRows } = store({ recipe: rule.recipe, definition: before, source: null });
  await assert.rejects(applyCorrection({ database: 'sample', by: 'ai:sample', rule }, { sqlRows }), /original_recipe_read_time_missing/);
  assert.ok(!calls.some(call => /^update/i.test(call.sql)));
});
