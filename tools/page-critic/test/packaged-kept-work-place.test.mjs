import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRow, select } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';

const id = 'tool:check-the-work-place-of-a-kept-thing';
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const descriptors = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records;
const row = descriptors.find(record => record.payload.id === id)?.payload;
const packing = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url)));
const held = JSON.parse(readFileSync(new URL('./fixtures/active-work-place-rules.json', import.meta.url)));
const input = { database: 'sample_work_owner', rules_in: 'sample_rules_owner', id: 'sample:kept-render', rules: held.map(rule => rule.id) };

test('the native package owner generates exactly the published closure for the fixed keeper check', { timeout: 180000 }, () => {
  const generated = packageFilesByRow({ repo, ref: 'HEAD' });
  if (process.env.KEPT_WORK_PLACE_CHECK_OUTPUT) {
    writeFileSync(join(process.env.KEPT_WORK_PLACE_CHECK_OUTPUT, 'generated-work-place-package.json'), JSON.stringify({ [id]: generated[id] }, null, 2) + '\n');
  }
  assert.equal(row?.invoke.kind, 'container');
  assert.deepEqual(row.invoke.records, { fd: 3, runs: 'party' });
  assert.equal(row.invoke.capabilities, undefined);
  assert.equal(row.invoke.key, undefined);
  assert.ok(packing[id]?.length, 'the installed entry must have a declared package');
  assert.deepEqual(packing[id], generated[id]);
});

test('the complete packaged entry uses only the SQL owner and preserves real measured pass and refusal', { timeout: 120000 }, async () => {
  for (const scenario of ['good', 'bad-place', 'missing-rules', 'sql-refused']) {
    const effective = structuredClone(row);
    effective.invoke.files.package_files = packing[id];
    // The existing stand-in door models an explicit tool list, not the person's
    // party authority. Restrict this fixture to the one existing owner called;
    // no actual account grant, connection or database is handed to a test.
    effective.invoke.records.runs = ['tool:run-sql-in-my-database'];
    const sqlOwner = request => {
      assert.ok(['sample_work_owner', 'sample_rules_owner'].includes(request.database));
      assert.equal(request.statement_timeout_ms, 120000);
      if (scenario === 'sql-refused') throw new Error('sample SQL owner refused its read');
      if (request.sql.includes('jsonb_agg(id)')) {
        assert.deepEqual(request.params, [input.id]);
        return { rows: [{ ids: [input.id] }] };
      }
      if (request.sql.includes('jsonb_agg(facts)')) {
        assert.equal(request.database, 'sample_rules_owner');
        return { rows: [{ rules: scenario === 'missing-rules' ? [] : held.map(rule => rule.facts) }] };
      }
      assert.equal(request.database, 'sample_work_owner');
      assert.ok(held.some(rule => rule.facts.reads.sql === request.sql));
      return { rows: [{ name: input.id, source_path: 'sample measured path', under_tool_source: scenario === 'bad-place', outside_any_project: false }] };
    };
    const result = await runRow(effective, input, { tool_runs: { 'tool:run-sql-in-my-database': sqlOwner } });
    assert.equal(result.cannot, undefined, result.cannot);
    assert.equal(result.unanswered.length, 0);
    assert.ok(result.runs.length > 0);
    assert.ok(result.runs.every(run => run.tool === 'tool:run-sql-in-my-database'));
    if (scenario === 'good') {
      assert.equal(result.code, 0, result.stderr);
      const answer = select(result.last, row.result_selector);
      assert.equal(answer.checked, true);
      assert.equal(answer.readings, 2);
      assert.deepEqual(answer.things, [input.id]);
    } else {
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, scenario === 'bad-place' ? /inside a tool source repository/ : scenario === 'missing-rules' ? /active rules read/ : /sample SQL owner refused/);
    }
  }
});
