// A row-changes pass tells its range with only its change-log connection, keeps the range's end only once the engine took
// it, and reports what it told once. Made-up rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RANGE_LIMIT, heldBackSql, rangeSql, watchForTransitions } from '../do-work/mechanisms/row-changes.mjs';

const source = 'fixture-connection';
const table = 'row_changes';

async function watch(accept = () => true) {
  const control = new AbortController();
  const queries = [];
  const delivered = [];
  const notices = [];
  let kept;
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql === 'LISTEN row_changes') return { rows: [] };
      if (sql === rangeSql(table, false, RANGE_LIMIT)) return { rows: [{ count: '3', txid: '10', position: '3', database: 'fixture' }] };
      if (sql === heldBackSql(table)) {
        setImmediate(() => control.abort());
        return { rows: [{ xmin: '11', waiting: 0, database: 'fixture', holder: null }] };
      }
      throw new Error('This connection may only read its change log');
    },
    async end() {},
  };
  await watchForTransitions({ from_the_start: true }, {
    connection: 'postgresql://fixture',
    connect: async () => client,
    signal: control.signal,
    where: source,
    credentialName: source,
    onTransition(change) {
      delivered.push(change);
      return accept(change, control);
    },
    async keepState(state) { kept = state; },
    say(line) { notices.push(JSON.parse(line)); },
  });
  return { queries, delivered, notices, kept };
}

test('a pass tells one range and reports it using only its change-log connection', async () => {
  const { queries, delivered, notices, kept } = await watch();
  assert.deepEqual(queries, ['LISTEN row_changes', rangeSql(table, false, RANGE_LIMIT), heldBackSql(table)]);
  assert.deepEqual(delivered.map(({ detail }) => [detail.after, detail.through, detail.count, detail.read_with]), [['', '10:3', '3', source]]);
  assert.deepEqual(kept.after, { txid: '10', position: '3' });
  assert.deepEqual(notices, [{ 'row-changes': source, told: 3, through: '10:3' }]);
});

test('a refused range keeps no place and reports nothing', async () => {
  const { delivered, notices, kept } = await watch(() => false);
  assert.equal(delivered.length, 1);
  assert.deepEqual(kept, { after: null });
  assert.deepEqual(notices, []);
});

test('stopping while the range is told keeps the place the engine took', async () => {
  const { delivered, notices, kept } = await watch((change, control) => {
    control.abort();
    return true;
  });
  assert.equal(delivered.length, 1);
  assert.deepEqual(kept.after, { txid: '10', position: '3' });
  assert.deepEqual(notices, [{ 'row-changes': source, told: 3, through: '10:3' }]);
});
