// tools/cross-techniques-with-a-goal/test/describe-cap.test.mjs
//
// describe.max_rows (describe-the-library.mjs): a run describes at most that many rows (the first by id); the rest come back in
// not_described as deferred, never as an error, and a cap of 0 describes none. With no cap every row is described.
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRows } from '../do-work/describe-the-library.mjs';

const source = { database: 'owner_db', table: 'techniques' };
const rows = ['d', 'a', 'c', 'b'].map(id => ({ id: `owner_db.techniques:${id}`, row: { id, description: `words ${id}` }, idField: 'id', rawId: id }));
const asked = [];
const propose = async items => { asked.push(...items.map(item => item.id)); return { proposed: items.map(row => ({ row, proposed: { mechanism: ['outcome preview'] } })), unread: [] }; };
const settle = async items => ({ rows: items.map(item => ({ id: item.id, mechanism: ['outcome preview'], operates_on: ['attention'], needs: [], produces: [], from_medium: 'video' })), waiting: [], admitted: [] });
const read = async ({ sql }) => (sql.includes('information_schema') ? [{ c: 'id', t: 'text' }] : []);
const write = async () => ({});

test('a cap describes the first rows by id and defers the rest without an error', async () => {
  asked.length = 0;
  const result = await describeRows({ sources: [{ source, rows }], describe: { max_rows: 2 } }, { read, write, propose, settle });
  assert.deepEqual(asked, ['owner_db.techniques:a', 'owner_db.techniques:b']);
  assert.equal(result.described.length, 2);
  assert.deepEqual(result.not_described.map(item => item.id), ['owner_db.techniques:c', 'owner_db.techniques:d']);
  assert.match(result.not_described[0].why, /^deferred: over this run's cap of 2 rows/);
  assert.equal(result.deferred, 2);
});

test('a cap of 0 describes none and defers every row; no cap describes every row', async () => {
  asked.length = 0;
  const none = await describeRows({ sources: [{ source, rows }], describe: { max_rows: 0 } }, { read, write, propose, settle });
  assert.equal(asked.length, 0);
  assert.equal(none.not_described.length, 4);
  const every = await describeRows({ sources: [{ source, rows }], describe: {} }, { read, write, propose, settle });
  assert.equal(every.described.length, 4);
  assert.equal(every.not_described.length, 0);
});
