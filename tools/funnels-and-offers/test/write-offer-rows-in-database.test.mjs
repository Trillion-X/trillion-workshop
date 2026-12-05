import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeOfferRowsInDatabase } from '../do-work/write-offer-rows-in-database.mjs';

const offer = { id: 'offer:bread-box', label: 'Bread box', for_sale: true };
const current = { ...offer, summary: 'Bread each week', price_options: [] };
const changedAt = '2026-01-01 00:00:00+00';
const cause = `task.${'a'.repeat(64)}`;

test('the installed entry uses the original writer and SQL runner with one held connection and the task cause', async () => {
  let reads = 0;
  const calls = [];
  const result = await writeOfferRowsInDatabase({ database: 'shop', offers: [{ id: offer.id, label: 'Weekly bread box' }] }, {
    readConnection: () => { reads++; return 'postgresql://example:made-up-password@database.invalid/shop'; },
    cause,
    run: async options => {
      calls.push(options);
      if (options.input.sql) return { rows: [{ offers: [current], changed_at: changedAt, count: 1 }] };
      return { statements: options.input.statements.map(statement => ({ rows: [{ id: statement.params?.[0] }] })) };
    },
  });
  assert.deepEqual(result, { written: { offers: [offer.id], offer_price_parts: [] }, offers_in_set: 1 });
  assert.equal(reads, 1);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.cause, cause);
    assert.equal(call.connection, calls[0].connection);
    assert.ok(call.usedMs >= 0);
    assert.equal(call.input.database, 'shop');
    assert.equal(call.input.connection, undefined);
  }
  const commit = calls[1].input;
  assert.equal(commit.then, 'commit');
  assert.deepEqual(commit.statements.find(s => s.sql === 'SELECT set_config($1, $2, true)').params, ['offers.writer', 'tool:write-offer-rows']);
  assert.deepEqual(commit.statements.find(s => s.sql === 'SELECT offer_rows_unchanged_since($1, $2)').params, [changedAt, 1]);
});

test('invalid input is refused before the entry reads the held connection or runs SQL', async () => {
  let touched = false;
  const options = { readConnection: () => { touched = true; throw new Error('must not read'); }, run: async () => { touched = true; } };
  await assert.rejects(writeOfferRowsInDatabase({ offers: [offer] }, options), /exactly one of database/);
  await assert.rejects(writeOfferRowsInDatabase({ database: 'shop', offers: [{ ...offer, unknown_column: true }] }, options), /not a column/);
  assert.equal(touched, false);
});

test('a SQL refusal propagates without its held connection or password and no retry writes', async () => {
  let calls = 0;
  const connection = 'postgresql://example:made-up-password@database.invalid/shop';
  await assert.rejects(writeOfferRowsInDatabase({ database: 'shop', offers: [offer] }, {
    readConnection: () => connection,
    run: async ({ input }) => {
      calls++;
      if (input.sql) return { rows: [{ offers: [current], changed_at: changedAt, count: 1 }] };
      throw new Error(`database refused ${connection} with made-up-password`);
    },
  }), error => /Nothing was written: database refused \[held\] with \[held\]/.test(error.message)
    && !error.message.includes(connection) && !error.message.includes('made-up-password'));
  assert.equal(calls, 2);
});
