// tools/workflows/test/rows-request-goes-in-on-stdin.test.mjs
// sqlRows sends its request on standard input, so a row larger than an argument list (1 MiB) can be read and written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sqlRows } from '../read-data/workflow-rows.mjs';

test('a 3 MB parameter travels as input, never as an argument', () => {
  const big = 'x'.repeat(3 * 1024 * 1024);
  let seen;
  const run = (command, args, options) => { seen = { command, args, options }; return JSON.stringify({ result: { rows: [{ ok: 1 }] } }); };
  const rows = sqlRows('select $1', [big], { run, setting: { database: 'owner_for_who_runs_it', command: 'engine', tries: 1 }, names: [] });
  assert.deepEqual(rows, [{ ok: 1 }]);
  assert.deepEqual(seen.args, ['run-a-tool', 'tool:run-sql-in-my-database', '-']);
  assert.equal(JSON.parse(seen.options.input).params[0].length, big.length);
  assert.ok(seen.args.every(argument => argument.length < 1024));
});
