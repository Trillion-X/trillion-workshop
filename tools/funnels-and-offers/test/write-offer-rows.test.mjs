// The one writer of the offer kind: rows are checked against the one schema and the whole offer set before anything is
// written, every write names its writer in the same transaction the database guard reads, and the write is refused when
// the offers changed after they were read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { rowsOf } from '../../../test-helpers/tool-rows.mjs';
import { kitFileOf } from '../../../test-helpers/every-item-kit.mjs';
import { kitProblems } from '../../workflows/read-data/kit-problems.mjs';
import { OFFER_SCHEMA, offerSchemaStatements, offerSetProblems, offersAfter, upsertStatement, writeOfferRows } from '../do-work/write-offer-rows.mjs';

const box = { id: 'offer:box', label: 'Box', for_sale: true, price_options: [{ id: 'price:box-monthly', label: '$40 a month', amount_cents: 4000 }] };
const club = { id: 'offer:club', label: 'Club', for_sale: true, leads_to: [{ offer_id: 'offer:box', relation: 'upsell', shown_when: ['holding'] }], price_options: [{ id: 'price:club', label: '$10', amount_cents: 1000 }] };

/** A fake SQL reader: answers the read with `current`, and the commit with one row per statement (or `refuse`). */
function reader({ current = [box], changedAt = '2026-12-04 17:30:04.358731+00', missing = false, refuse } = {}) {
  const asked = [];
  const ask = async request => {
    asked.push(request);
    if (request.sql) {
      if (missing) return { error: 'UndefinedTable: relation "offers" does not exist' };
      return { result: { rows: [{ offers: current, changed_at: changedAt, count: current.length }] } };
    }
    return { result: { statements: request.statements.map((statement, index) => {
      if (refuse && statement.sql.includes(refuse)) return { statement: index, error: `refused: ${refuse}` };
      return { statement: index, rows: [{ id: statement.params?.[0] }], row_count: 1 };
    }) } };
  };
  return { ask, asked };
}

test('a write names its writer, checks the read is still current, then upserts, in one committed transaction', async () => {
  const { ask, asked } = reader();
  const answer = await writeOfferRows({ database: 'shop', offers: [club], price_parts: [{ id: 'part:1', offer: 'offer:club', piece: 'length', option_key: 'week', basis: 'flat', amount_cents: 500 }] }, ask);
  assert.deepEqual(answer, { written: { offers: ['offer:club'], offer_price_parts: ['part:1'] }, offers_in_set: 2 });
  assert.equal(asked.length, 2);
  const commit = asked[1];
  assert.equal(commit.database, 'shop');
  assert.equal(commit.then, 'commit');
  const sqls = commit.statements.map(statement => statement.sql);
  const named = sqls.indexOf('SELECT set_config($1, $2, true)');
  assert.deepEqual(commit.statements[named].params, [OFFER_SCHEMA.writer_setting, OFFER_SCHEMA.writer]);
  assert.deepEqual(commit.statements[named + 1], { sql: 'SELECT offer_rows_unchanged_since($1, $2)', params: ['2026-12-04 17:30:04.358731+00', 1] });
  assert.ok(sqls.slice(0, named).every(sql => !sql.startsWith('INSERT')), 'the schema and guard come before any row');
  assert.match(sqls.at(-2), /^INSERT INTO "offers"/);
  assert.match(sqls.at(-1), /^INSERT INTO "offer_price_parts"/);
});

test('a write changes only the fields it gives, stamps changed_at, and sends a jsonb value as JSON text', () => {
  const { sql, params } = upsertStatement('offers', { kind: 'commercial-offer', id: 'offer:box', for_sale: false, leads_to: [], changed_at: 'ignored' });
  assert.equal(sql, 'INSERT INTO "offers" ("id", "for_sale", "leads_to", "changed_at") VALUES ($1::text, $2::boolean, $3::jsonb, now()) ON CONFLICT ("id") DO UPDATE SET "for_sale" = EXCLUDED."for_sale", "leads_to" = EXCLUDED."leads_to", "changed_at" = now() RETURNING "id"');
  assert.deepEqual(params, ['offer:box', false, '[]']);
});

test('a field the schema does not hold is refused before anything is read or written', async () => {
  const { ask, asked } = reader();
  await assert.rejects(writeOfferRows({ database: 'shop', offers: [{ id: 'offer:box', price_choices: [] }] }, ask), /price_choices is not a column of offers/);
  await assert.rejects(writeOfferRows({ database: 'shop', offers: [{ label: 'No id' }] }, ask), /needs its id/);
  await assert.rejects(writeOfferRows({ database: 'shop', price_parts: [{ id: 'part:1', '"; drop': 1 }] }, ask), /not a column/);
  assert.equal(asked.length, 0);
});

test('a write that would break the offer set is refused with its reasons and nothing is written', async () => {
  const cases = [
    [{ id: 'offer:arm', variant_of: 'offer:gone', label: 'Arm' }, /variant of offer:gone, which is not an offer row/],
    [{ id: 'offer:club', label: 'Club', leads_to: [{ offer_id: 'offer:gone', shown_when: ['holding'] }] }, /leads to offer:gone/],
    [{ id: 'offer:all', label: 'All', includes_offer_ids: ['offer:gone'] }, /includes offer:gone/],
    [{ id: 'offer:two', label: 'Two', public_offer_id: 'offer:box' }, /both sold as offer:box/],
    [{ id: 'offer:two', label: 'Two', price_options: [{ id: 'price:box-monthly', label: 'x' }] }, /price:box-monthly is on both/],
  ];
  for (const [row, reason] of cases) {
    const { ask, asked } = reader();
    await assert.rejects(writeOfferRows({ database: 'shop', offers: [row] }, ask), reason);
    assert.equal(asked.length, 1, 'only the read ran');
  }
});

test('a retired offer may share a public id with the one that replaced it', () => {
  assert.deepEqual(offerSetProblems([box, { id: 'offer:old', public_offer_id: 'offer:box', for_sale: false }]), []);
});

test('the set is checked as it will be: a given row is laid over the row it changes', () => {
  assert.deepEqual(offersAfter([box], [{ id: 'offer:box', for_sale: false }]), [{ ...box, for_sale: false }]);
});

test('a database with no offers table gets the tables from the schema on its first write', async () => {
  const { ask, asked } = reader({ missing: true });
  const answer = await writeOfferRows({ credential_name: 'shop-connection', offers: [box] }, ask);
  assert.deepEqual(answer.written.offers, ['offer:box']);
  assert.match(asked[1].statements[0].sql, /^CREATE TABLE IF NOT EXISTS "offers" \(/);
  assert.deepEqual(asked[1].statements.find(statement => statement.sql.startsWith('SELECT offer_rows_unchanged_since')).params, [null, 0]);
});

test('a statement the database refuses (the offers changed since the read) comes back and nothing is kept', async () => {
  const { ask } = reader({ refuse: 'offer_rows_unchanged_since' });
  await assert.rejects(writeOfferRows({ database: 'shop', offers: [club] }, ask), /Nothing was written: refused: offer_rows_unchanged_since/);
});

test('exactly one connection is named', async () => {
  const { ask } = reader();
  await assert.rejects(writeOfferRows({ offers: [box] }, ask), /exactly one of database/);
  await assert.rejects(writeOfferRows({ database: 'a', credential_name: 'b', offers: [box] }, ask), /exactly one of database/);
  await assert.rejects(writeOfferRows({ database: 'shop' }, ask), /Give offers or price_parts/);
});

test('the schema makes both tables, widens them column by column, and arms the one-writer guard on each', () => {
  const statements = offerSchemaStatements();
  for (const table of Object.keys(OFFER_SCHEMA.tables)) {
    assert.ok(statements.some(sql => sql.startsWith(`CREATE TABLE IF NOT EXISTS "${table}"`)));
    for (const column of Object.keys(OFFER_SCHEMA.tables[table].columns)) {
      assert.ok(statements.some(sql => sql.startsWith(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" `)), `${table}.${column}`);
    }
    assert.ok(statements.includes(`CREATE OR REPLACE TRIGGER "0_one_writer" BEFORE INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH ROW EXECUTE FUNCTION offer_rows_one_writer()`));
  }
  const guard = statements.find(sql => sql.includes('FUNCTION offer_rows_one_writer'));
  assert.ok(guard.includes(`current_setting('${OFFER_SCHEMA.writer_setting}', true)`));
  assert.ok(guard.includes(`IS DISTINCT FROM '${OFFER_SCHEMA.writer}'`));
});

// Use the same published-row reader and kit validator as the repository gates, scoped to this owner.
// The normal global catalogue/kit gates remain unchanged; this owner check proves every kit its source offers.
test('the one writer is published by this owner and every offered tool has its complete kit', () => {
  const rows = rowsOf('funnels-and-offers').map(({ payload }) => payload).filter(row => row.kind === 'ai-tool-descriptor');
  assert.equal(rows.filter(row => row.id === OFFER_SCHEMA.writer).length, 1, 'the schema names exactly one published writer');
  for (const row of rows) {
    const kit = JSON.parse(readFileSync(kitFileOf('funnels-and-offers', row.id), 'utf8'));
    assert.deepEqual(kitProblems(kit, { tool: row }), [], row.id);
  }
});
