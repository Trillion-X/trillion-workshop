import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connectRowClient, rowStatementQuery } from '../do-work/contained-row-client.mjs';

const acknowledged = () => ({ fields: [{ name: 'id' }], rows: [{ id: 'row' }], rowCount: 1 });
const expected = () => ({ columns: ['id'], rows: [{ id: 'row' }], row_count: 1 });
class Client extends EventEmitter {
  connects = 0; queries = []; ends = 0;
  async connect() { this.connects++; }
  async query(statement, params) { this.queries.push({ statement, params }); return acknowledged(); }
  async end() { this.ends++; }
}

test('ordinary SQL connects lazily with an error listener and closes after one statement', async () => {
  let opens = 0; const client = new Client();
  client.connect = async () => { assert.equal(client.listenerCount('error'), 1); client.connects++; };
  const sql = rowStatementQuery(onError => { opens++; return connectRowClient(() => client, onError); });
  assert.equal(opens, 0, 'source verification need not retain an idle database connection');
  assert.deepEqual(await sql('SELECT id FROM example WHERE id=$1', ['row']), expected());
  assert.equal(opens, 1); assert.equal(client.connects, 1); assert.equal(client.ends, 1);
  assert.deepEqual(client.queries, [{ statement: 'SELECT id FROM example WHERE id=$1', params: ['row'] }]);
});

test('sequential row snapshots use separate connections and retain none between reads', async () => {
  const clients = []; let active = 0;
  const sql = rowStatementQuery(onError => connectRowClient(() => {
    const client = new Client(); clients.push(client);
    client.connect = async () => { assert.equal(active, 0); active++; };
    client.end = async () => { client.ends++; active--; };
    return client;
  }, onError));
  await sql('SELECT before', []); assert.equal(active, 0);
  // Native source materialization and remote checks may take longer than the
  // proxy's quiet bound. No SQL session survives into that work.
  await sql('SELECT after', []); assert.equal(active, 0);
  assert.equal(clients.length, 2); assert.notEqual(clients[0], clients[1]);
  assert.ok(clients.every(client => client.ends === 1 && client.queries.length === 1));
});

test('a connection failure is handled before connect and cleans the partial client once', async () => {
  const client = new Client(), failure = new Error('synthetic connect failure');
  client.connect = async () => { client.emit('error', failure); throw failure; };
  const sql = rowStatementQuery(onError => connectRowClient(() => client, onError));
  await assert.rejects(sql('SELECT snapshot', []), error => error === failure);
  assert.equal(client.ends, 1); assert.equal(client.queries.length, 0);
});

test('a close between connect and query rejects normally without running the statement', async () => {
  const client = new Client(), failure = new Error('synthetic early close');
  const sql = rowStatementQuery(async onError => {
    await connectRowClient(() => client, onError);
    client.emit('error', failure);
    return client;
  });
  await assert.rejects(sql('UPDATE example SET value=$1', [1]), error => error === failure);
  assert.equal(client.ends, 1); assert.equal(client.queries.length, 0);
});

test('an active query failure executes once, cleans once and never retries an UPDATE', async () => {
  const client = new Client(), failure = new Error('synthetic unknown query outcome'); let opens = 0;
  client.query = async (statement, params) => {
    client.queries.push({ statement, params });
    client.emit('error', failure); throw failure;
  };
  const sql = rowStatementQuery(onError => { opens++; return connectRowClient(() => client, onError); });
  await assert.rejects(sql('UPDATE example SET value=$1', [1]), error => error === failure);
  assert.equal(opens, 1); assert.equal(client.queries.length, 1); assert.equal(client.ends, 1);
});

test('a close error cannot retract a successfully acknowledged statement', async () => {
  const client = new Client(), closeFailure = new Error('synthetic close failure');
  client.end = async () => { client.ends++; client.emit('error', closeFailure); throw closeFailure; };
  const sql = rowStatementQuery(onError => connectRowClient(() => client, onError));
  assert.deepEqual(await sql('UPDATE example SET value=$1 RETURNING id', [1]), expected());
  assert.equal(client.queries.length, 1); assert.equal(client.ends, 1);
  assert.doesNotThrow(() => client.emit('error', closeFailure), 'late close events stay handled');
});

test('cleanup failure preserves the original uncertain query outcome', async () => {
  const client = new Client(), failure = new Error('synthetic query failure');
  client.query = async () => { throw failure; };
  client.end = async () => { client.ends++; throw new Error('synthetic cleanup failure'); };
  const sql = rowStatementQuery(onError => connectRowClient(() => client, onError));
  await assert.rejects(sql('UPDATE example SET value=$1', [1]), error => error === failure);
  assert.equal(client.ends, 1);
});

test('ordinary statement clients do not replace or close the independent advisory hold client', async () => {
  const hold = await connectRowClient(() => new Client());
  let lost = 0; hold.on('error', () => { lost++; });
  const clients = [];
  const sql = rowStatementQuery(onError => connectRowClient(() => {
    const client = new Client(); clients.push(client); return client;
  }, onError));
  await sql('SELECT before', []); await sql('SELECT after', []);
  assert.equal(hold.ends, 0); assert.ok(clients.every(client => client !== hold && client.ends === 1));
  hold.emit('error', new Error('synthetic hold loss')); assert.equal(lost, 1);
  await hold.end();
});
