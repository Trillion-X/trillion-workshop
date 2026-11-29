import test from 'node:test';
import assert from 'node:assert/strict';
import { heldBackSql, readSql, watchForTransitions } from '../do-work/mechanisms/row-changes.mjs';

const source = 'fixture-connection';
const table = 'row_changes';
const changes = [
  { table_name: 'flowers', op: 'INSERT', before: null, after: { id: 1 } },
  { table_name: 'pictures', op: 'UPDATE', before: { count: 1 }, after: { count: 2 } },
  { table_name: 'shelves', op: 'DELETE', before: { id: 1 }, after: null },
].map((change, index) => ({
  ...change, database: 'fixture', txid: '10', position: String(index + 1), at: '2026-11-22T12:08:00Z', by: null,
}));

async function watch(accept = () => true, most_per_read = 2) {
  const control = new AbortController();
  const queries = [];
  const delivered = [];
  const notices = [];
  let kept;
  const client = {
    async query(sql, params = []) {
      queries.push(sql);
      if (sql === 'LISTEN row_changes') return { rows: [] };
      if (sql === readSql(table)) {
        const [, position, limit] = params;
        return { rows: changes.slice(Number(position), Number(position) + limit) };
      }
      if (sql === heldBackSql(table)) {
        setImmediate(() => control.abort());
        return { rows: [{ xmin: '11', waiting: 0, database: 'fixture', holder: null }] };
      }
      throw new Error('This connection may only read its change log');
    },
    async end() {},
  };
  await watchForTransitions({ from_the_start: true, most_per_read }, {
    connection: 'postgresql://fixture',
    connect: async () => client,
    signal: control.signal,
    where: source,
    onTransition(change) {
      delivered.push(change);
      return accept(change, control);
    },
    async keepState(state) { kept = state; },
    say(line) { notices.push(JSON.parse(line)); },
  });
  return { queries, delivered, notices, kept };
}

const counts = told => [{ 'row-changes': source, told, not_told: 0, judged: false }];

test('a pass reports every accepted change across pages using only its change-log connection', async () => {
  const { queries, delivered, notices, kept } = await watch();
  assert.deepEqual(queries, ['LISTEN row_changes', readSql(table), readSql(table), heldBackSql(table)]);
  assert.deepEqual(delivered.map(({ detail }) => detail.change), ['added', 'changed', 'removed']);
  assert.deepEqual(kept.after, { txid: '10', position: '3' });
  assert.deepEqual(notices, counts(3));
});

test('a refused change is excluded from the pass count and kept place', async () => {
  const { delivered, notices, kept } = await watch(change => change.event_key !== 'fixture:10:2');
  assert.deepEqual(delivered.map(change => change.event_key), ['fixture:10:1', 'fixture:10:2']);
  assert.deepEqual(kept.after, { txid: '10', position: '1' });
  assert.deepEqual(notices, counts(1));
});

test('stopping mid-pass reports the accepted prefix once', async () => {
  const { delivered, notices, kept } = await watch((change, control) => {
    control.abort();
    return true;
  });
  assert.deepEqual(delivered.map(change => change.event_key), ['fixture:10:1']);
  assert.deepEqual(kept.after, { txid: '10', position: '1' });
  assert.deepEqual(notices, counts(1));
});
