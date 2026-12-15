// The SQL records transport against a real PostgreSQL, each statement run as tool:run-sql-in-my-database runs it (its own
// runSql: one prepared statement on its own connection), on a server started with that tool's own test packages
// (embedded-postgres in a temp folder). Nothing saved reads as
// nothing held, the first write makes the table, a write is read back with the identity the engine computes, a stale or
// already-taken expectation changes nothing and answers the value held, and the source's outbox confirms through it.
import { mkdtempDisposableSync } from 'node:fs';
import assert from 'node:assert/strict';

import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { runSql } from '../do-work/run-sql.mjs';

const fromTheSqlTool = createRequire(new URL('../package.json', import.meta.url));
const EmbeddedPostgres = fromTheSqlTool('embedded-postgres').default ?? fromTheSqlTool('embedded-postgres');
const pg = fromTheSqlTool('pg');
import { identityOf, remoteRecordsSource } from '../../records-door/show/records-source.ts';
import { accountRecords, sqlRecordsTransport } from '../../records-door/show/workspace/sql-records.ts';
import kept from '../../records-door/show/workspace/account-records.json' with { type: 'json' };

let server: any, client: any, connection = '';
const statements: string[] = [];
const run = async (sql: string, params: unknown[]) => { statements.push(sql.split(' ')[0]); return (await runSql({ connection, input: { sql, params } })).rows; };
const freePort = () => new Promise<number>(resolve => { const probe = net.createServer().listen(0, () => { const { port } = probe.address() as net.AddressInfo; probe.close(() => resolve(port)); }); });

const folder = mkdtempDisposableSync(join(tmpdir(), 'sql-records-'));
before(async () => {
  const port = await freePort();
  server = new EmbeddedPostgres({ databaseDir: folder.path, user: 'postgres', password: 'made-up-pw', port, persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise();
  await server.start();
  client = new pg.Client({ host: '127.0.0.1', port, user: 'postgres', password: 'made-up-pw', database: 'postgres' });
  await client.connect();
  connection = `postgresql://postgres:made-up-pw@127.0.0.1:${port}/postgres`;
});
after(async () => { await client?.end(); await server?.stop(); folder.remove(); });

const RETRY = { first_ms: 40, most_ms: 100 };
const LAYOUT = { panes: [{ tabs: ['tool:a', 'tool:b'] }], wide: 0.5, 'z-last': true, a: 1 };

test('a read before anything is saved answers nothing held and makes no table', async () => {
  const transport = sqlRecordsTransport(run, 'workspace_records', RETRY);
  assert.deepEqual(await transport.read(['screen-arrangement-layout-state']), { records: {} });
  assert.equal((await client.query("select to_regclass('workspace_records') as t")).rows[0].t, null);
  statements.length = 0;
  assert.deepEqual(await transport.read(['sidebar']), { records: {} });
  assert.deepEqual(statements, [], 'a page that found no table does not ask again');
  await client.query('create table workspace_records (label text primary key, value text not null, identity text not null, changed_at timestamptz not null default now())');
  await client.query(`insert into workspace_records values ('sidebar', '"left"', 'x')`);
  assert.deepEqual(await transport.read(['sidebar'], { fresh: true }), { records: { sidebar: 'left' } }, 'a fresh read asks the database');
  await client.query('drop table workspace_records');
});

test('the first write makes the table; a read answers the value and identity as written', async () => {
  const transport = sqlRecordsTransport(run, 'workspace_records', RETRY);
  assert.deepEqual(await transport.write({ writes: [{ address_label: 'layout', payload: LAYOUT, expected_identity: null }] }), { written: 1 });
  const { records } = await transport.read(['layout', 'other']);
  assert.deepEqual(records, { layout: LAYOUT });
  assert.equal(JSON.stringify(records!.layout), JSON.stringify(LAYOUT), 'the same bytes, keys in the order written');
  assert.equal(identityOf(records!.layout), identityOf(LAYOUT));
});

test('an expectation that no longer holds changes nothing and answers the value held', async () => {
  const transport = sqlRecordsTransport(run, 'workspace_records', RETRY);
  const next = { ...LAYOUT, wide: 0.7 };
  assert.deepEqual(await transport.write({ writes: [{ address_label: 'layout', payload: next, expected_identity: identityOf(LAYOUT) }] }), { written: 1 });
  const stale = await transport.write({ writes: [{ address_label: 'layout', payload: { lost: true }, expected_identity: identityOf(LAYOUT) }] });
  assert.deepEqual(stale, { written: 0, conflicts: [{ address: 'layout', current: { found: true, value: next } }] });
  const taken = await transport.write({ writes: [{ address_label: 'layout', payload: { lost: true }, expected_identity: null }] });
  assert.deepEqual(taken.conflicts, [{ address: 'layout', current: { found: true, value: next } }]);
  const missing = await transport.write({ writes: [{ address_label: 'gone', payload: 1, expected_identity: identityOf(0) }] });
  assert.deepEqual(missing.conflicts, [{ address: 'gone', current: { found: false } }]);
  assert.deepEqual((await transport.read(['layout'])).records, { layout: next });
});

test('a write with no expectation replaces, and the table is made once per page', async () => {
  statements.length = 0;
  const transport = sqlRecordsTransport(run, 'workspace_records', RETRY);
  await transport.write({ writes: [{ address_label: 'a', payload: [1] }] });
  await transport.write({ writes: [{ address_label: 'a', payload: [2] }, { address_label: 'b', payload: 'x' }] });
  assert.deepEqual((await transport.read(['a', 'b'])).records, { a: [2], b: 'x' });
  assert.equal(statements.filter(word => word === 'create').length, 1);
});

test("the source's outbox confirms a write through the database", async () => {
  const source = remoteRecordsSource(sqlRecordsTransport(run, 'workspace_records', RETRY));
  const accepted = new Promise(resolve => source.outbox.onAccepted((_writes, result) => resolve(result)));
  source.outbox.send({ key: 'k', path: 'records', body: { writes: [{ address_label: 'sent', payload: { ok: 1 } }] } });
  assert.deepEqual(await accepted, { written: 1 });
  assert.deepEqual((await source.read(['sent'])).records, { sent: { ok: 1 } });
});

test('after a failed write the next waits, doubling to the most, and a written batch ends the wait', async () => {
  let fail = true, asked = 0, firstStatement = 0;
  const flaky = sqlRecordsTransport(async (sql, params) => {
    firstStatement ||= performance.now();
    asked += 1;
    if (fail) throw new Error('could not reach the database');
    return run(sql, params);
  }, 'paced_records', RETRY);
  // Measure pacing up to the first statement. PostgreSQL connection and commit time
  // are independent of the retry delay. Still await and assert the actual outcome.
  const timed = async () => {
    firstStatement = 0;
    const at = performance.now();
    const pending = flaky.write({ writes: [{ address_label: 'a', payload: 1 }] });
    if (fail) await assert.rejects(pending, /could not reach the database/);
    else assert.deepEqual(await pending, { written: 1 });
    assert.ok(firstStatement >= at);
    return firstStatement - at;
  };
  assert.ok(await timed() < 30, 'the first write does not wait');
  assert.ok(await timed() >= 38, 'after one failure: first_ms');
  assert.ok(await timed() >= 78, 'after two: doubled');
  const most = await timed();
  assert.ok(most >= 98 && most < 160, `never more than most_ms (${most})`);
  assert.equal(asked, 4, 'one attempt per write, never a loop');
  fail = false;
  await flaky.write({ writes: [{ address_label: 'a', payload: 1 }] });
  assert.ok(await timed() < 30, 'a written batch ends the wait');
});

test('a table name that is not a plain name is refused before any statement', () => {
  assert.throws(() => sqlRecordsTransport(run, 'records; drop table x', RETRY), /not a plain table name/);
});

test('two account doors read their own saved value for the same label', async () => {
  const door = (name: string) => accountRecords(async (tool, input) => {
    assert.equal(tool, kept.tool);
    assert.equal(input.credential_name, kept.credential_name);
    assert.deepEqual(input.params, [['layout']]);
    return { result: { rows: [{ label: 'layout', value: JSON.stringify(name) }] } };
  });
  for (const name of ['first', 'second']) {
    assert.deepEqual((await door(name).source.read(['layout'])).records, { layout: name });
  }
  await assert.rejects(accountRecords(async () => ({})).source.read(['layout']), /did not return/);
});

test('an error on a later value leaves no applied prefix', async () => {
  const t = sqlRecordsTransport(run, 'atomic_records', RETRY);
  await t.write({ writes: [{ address_label: 'a', payload: 0 }] });
  await client.query("alter table atomic_records add check (label <> 'b')");
  await assert.rejects(t.write({ writes: [{ address_label: 'a', payload: 1 }, { address_label: 'b', payload: 2 }] }), /check constraint/);
  assert.deepEqual(await t.read(['a','b']), { records: { a: 0 } });
});

test('large batches use one mutation and one fresh read for all stale labels', async () => {
  const t = sqlRecordsTransport(run, 'many_records', RETRY);
  await t.write({ writes: [{ address_label: 'base', payload: 0 }] });
  const writes = Array.from({ length: 100 }, (_, i) => ({ address_label: "a'🍐" + i, payload: [i], expected_identity: null }));
  statements.length = 0;
  const start = performance.now();
  assert.deepEqual(await t.write({ writes }), { written: 100 });
  console.log('100 inserts', performance.now() - start, 'ms', statements.length, 'statements');
  assert.equal(statements.length, 1);
  statements.length = 0;
  const mixed = await t.write({ writes: [...writes, { address_label: 'base', payload: 1, expected_identity: identityOf(0) },
    { address_label: 'another', payload: 3 }, { address_label: 'new', payload: 4, expected_identity: null }] });
  assert.equal(statements.length, 2);
  assert.equal(mixed.written, 3);
  assert.deepEqual(mixed.conflicts, writes.map(w => ({ address: w.address_label, current: { found: true, value: w.payload } })));
  assert.deepEqual(await t.read(['base','another','new']), { records: { base: 1, another: 3, new: 4 } });
});

test('a lost answer and stale retries never replace the next conditional winner', async () => {
  let lose = true;
  const t = sqlRecordsTransport(async (sql, params) => {
    const rows = await run(sql, params);
    if (lose && rows.length) { lose = false; throw Error('lost reply'); }
    return rows;
  }, 'lost_records', RETRY);
  const edit = (payload: number, expected_identity: string | null) => ({ writes: [{ address_label: 'x', payload, expected_identity }] });
  await assert.rejects(t.write(edit(1, null)), /lost reply/);
  const outcomes = await Promise.all([2,3].map(n => t.write(edit(n, identityOf(1)))));
  assert.equal(outcomes.filter(o => o.written === 1).length, 1);
  const winner = outcomes[0].written ? 2 : 3;
  assert.equal((await t.write(edit(1, null))).written, 0);
  assert.deepEqual(await t.read(['x']), { records: { x: winner } });
});

test('duplicate inputs and missing, repeated, unrelated or malformed confirmations fail closed', async () => {
  const a = { address_label: 'a', payload: 1 }, b = { ...a, address_label: 'b' };
  let calls = 0;
  const t = sqlRecordsTransport(async () => { calls++; return []; }, 'data', RETRY);
  await assert.rejects(t.write({ writes: [a,a] }));
  assert.equal(calls, 0);
  const ok = { label: 'a', applied: true };
  for (const rows of [[], [ok], [ok,ok], [ok,{label:'c',applied:true}], [ok,{label:'b',applied:1}], [ok,{label:'b',applied:false}]]) {
    const source = sqlRecordsTransport(async () => rows, 'data', RETRY);
    await assert.rejects(source.write({ writes: [a,b] }), /verified/);
  }
});

test('1,024 mixed decisions agree with the original values across four batches', async () => {
  const t = sqlRecordsTransport(run, 'mixed_records', RETRY);
  const expected = new Map<string, number>();
  for (let round = 0; round < 4; round++) {
    const conflicts: string[] = [];
    const writes = Array.from({ length: 256 }, (_, i) => {
      const label = 'label-' + i, before = expected.get(label), payload = round * 256 + i;
      const mode = (round + i) % 4;
      const condition = [undefined, null, identityOf(before ?? -1), identityOf(-2)][mode];
      if (mode === 0 || (mode === 1 && before === undefined) || (mode === 2 && before !== undefined)) {
        expected.set(label, payload);
      } else conflicts.push(label);
      return { address_label: label, payload, expected_identity: condition };
    });
    const reply = await t.write({ writes });
    assert.equal(reply.written, writes.length - conflicts.length);
    assert.deepEqual(reply.conflicts?.map(c => c.address), conflicts);
    assert.deepEqual((await t.read(writes.map(w => w.address_label))).records, Object.fromEntries(expected));
  }
});

test('large escaped payloads round trip without wrapping the entire batch in a JSON string', async () => {
  const t = sqlRecordsTransport(run, 'escaped_records', RETRY);
  const payload = JSON.stringify(['"', String.fromCharCode(92), '\n']).repeat(32768);
  const writes = ['a','b'].map(address_label => ({ address_label, payload }));
  assert.deepEqual(await t.write({ writes }), { written: 2 });
  assert.deepEqual(await t.read(['a','b']), { records: { a: payload, b: payload } });
});
