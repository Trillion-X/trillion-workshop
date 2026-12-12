import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runRow } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';
import { checkedInput, takeStoredTask, takeStoredTaskAndClose } from '../do-work/take-a-stored-task.mjs';
import { readFor, runTaskMove } from '../run-a-task-move.mjs';
import { takeATask } from '../task-moves.mjs';

const actor = 'ai:stored-take-test';
const id = 'record:calendar-task:original-large-reviewer';
const request = { database: 'existing_task_database', as: actor, id, claim_key: 'take-original-large-reviewer' };
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const descriptor = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records.find(row => row.payload.id === 'tool:take-a-stored-task').payload;
const packed = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url)))[descriptor.id];
const original = () => ({ title: 'Original reviewer', status: 'To do', assignees: [actor], sent_by: 'ai:original-starter',
  sent_at: '2026-12-12T08:00:00Z', priority: 'medium', original_run: 'unchanged-native-run',
  asks: [{ source: 'full-original-crossing', evidence: 'whole source evidence '.repeat(160000) }] });

function account({ task = original(), beforeWrite, afterWrite } = {}) {
  const rows = new Map([[id, { id, type: 'calendar-task', value: structuredClone(task) }],
    [actor, { id: actor, type: 'user', value: { name: 'Actual registered actor', live: { seen_at: '2026-12-12T10:00:00Z' } } }]]);
  const history = [], calls = [];
  let written = 0;
  const deps = { readFor, runTaskMove, takeATask, now: () => new Date('2026-12-12T10:01:00Z'),
    runSql: () => { throw new Error('This transport test must not contact a real database.'); },
    recordsInTables: (_sql, { rest }) => async (address, method, input, key) => {
      calls.push({ address, method, key });
      if (address === '@tools') return rest(address, method, input, key);
      assert.equal(address, '@own-records');
      if (method === 'records:read') return structuredClone(rows.get(input.id)?.value ?? null);
      assert.equal(method, 'records:write');
      if (beforeWrite) beforeWrite(rows);
      for (const guard of input.guards ?? []) {
        if (!isDeepStrictEqual(rows.get(guard.id)?.value, guard.value)) throw Object.assign(new Error('changed'), { code: 'original_command_conflict' });
      }
      for (const write of input.records) {
        if (!isDeepStrictEqual(rows.get(write.id)?.value, write.expected.value)) throw Object.assign(new Error('changed'), { code: 'original_command_conflict' });
      }
      assert.equal(input.history.by, actor);
      for (const write of input.records) { rows.set(write.id, { id: write.id, type: write.type, value: structuredClone(write.value) }); written += 1; }
      history.push(structuredClone(input.history));
      if (afterWrite) afterWrite(rows);
      return { written: input.records.length };
    },
  };
  return { rows, history, calls, deps, written: () => written };
}

test('a multi-megabyte original is claimed by the real rule without crossing the HTTP input or output', async () => {
  const store = account(), before = structuredClone(store.rows.get(id).value);
  assert.ok(Buffer.byteLength(JSON.stringify(before.asks)) > 3_000_000);
  assert.ok(Buffer.byteLength(JSON.stringify(request)) < 1024);
  const result = await takeStoredTask(request, store.deps);
  assert.equal(result.claimed, true);
  assert.equal(result.written_record_verified, true);
  assert.equal(result.original_asks_preserved, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4096);
  assert.equal(JSON.stringify(result).includes('whole source evidence'), false);
  const after = store.rows.get(id).value;
  assert.deepEqual(after.asks, before.asks);
  assert.equal(after.original_run, before.original_run);
  assert.equal(after.sent_by, before.sent_by);
  assert.equal(after.status, 'In progress');
  assert.equal(after.taken_by, actor);
  assert.equal(store.history.length, 1);
  assert.equal(store.history[0].request_key, request.claim_key);
});

test('a lost reply is recovered with the same logical key and does not claim or append history twice', async () => {
  const store = account();
  const first = await takeStoredTask(request, store.deps);
  const retry = await takeStoredTask(request, store.deps);
  assert.equal(first.claimed, true);
  assert.equal(retry.claimed, true);
  assert.equal(retry.taken_at, first.taken_at);
  assert.deepEqual(retry.take_request, first.take_request);
  assert.equal(store.written(), 1);
  assert.equal(store.history.length, 1);
});

test('a whole-record conflict preserves the intervening original-task change', async () => {
  const store = account({ beforeWrite: rows => { rows.get(id).value.asks[0].evidence += ' New original evidence.'; } });
  const result = await takeStoredTask(request, store.deps);
  assert.equal(result.kept, false);
  assert.equal(result.claimed, false);
  assert.equal(result.reason, 'changed');
  assert.equal(store.rows.get(id).value.status, 'To do');
  assert.ok(store.rows.get(id).value.asks[0].evidence.endsWith(' New original evidence.'));
  assert.equal(store.history.length, 0);
});

test('the actor guard also fences a registration or heartbeat change before commit', async () => {
  const store = account({ beforeWrite: rows => { rows.get(actor).value.live.seen_at = '2026-12-12T10:02:00Z'; } });
  const result = await takeStoredTask(request, store.deps);
  assert.equal(result.claimed, false);
  assert.equal(result.kept, false);
  assert.equal(store.written(), 0);
});

test('the existing take rules still refuse another assignee and an explicit user stop', async () => {
  for (const extra of [{ assignees: ['ai:someone-else'] }, { user_stop: true }]) {
    const store = account({ task: { ...original(), ...extra } });
    await assert.rejects(takeStoredTask(request, store.deps), /rule|take|stop/i);
    assert.equal(store.written(), 0);
  }
});

test('a successful write followed by a changed claim is reported as unverified, never current ownership', async () => {
  const store = account({ afterWrite: rows => { rows.get(id).value.status = 'Done'; } });
  const result = await takeStoredTask(request, store.deps);
  assert.equal(result.kept, true);
  assert.equal(result.claimed, false);
  assert.equal(result.written_record_verified, false);
  assert.equal(result.reason, 'claim-changed-before-readback');
});

test('no unregistered actor, acting-for alias, records, reader, SQL or command input can use this entry', async () => {
  const store = account();
  store.rows.delete(actor);
  await assert.rejects(takeStoredTask(request, store.deps), /registered record/);
  for (const field of ['records', 'acting_for', 'sql_reader', 'sql', 'program', 'credential_name']) {
    assert.throws(() => checkedInput({ ...request, [field]: 'caller override' }), /Only computer/);
  }
  assert.throws(() => checkedInput({ ...request, database: 'existing; drop table users' }), /database/);
  assert.equal(store.written(), 0);
});

test('the declared native entry has exactly its owner-generated package closure', { timeout: 180000 }, () => {
  assert.deepEqual(packed, packageFilesByRow({ repo, ref: 'HEAD' })[descriptor.id]);
});

test('the real packaged CLI loads and refuses a caller SQL override before any owner is reached', async () => {
  const row = structuredClone(descriptor);
  row.invoke.files.package_files = packed;
  const result = await runRow(row, { ...request, sql: 'caller text' });
  assert.equal(result.cannot, undefined, result.cannot);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Only computer, database, as, id and claim_key/);
  assert.equal(result.calls.length, 0);
});

test('the claim receipt waits for its reader to close after the verified write', async () => {
  const store = account();
  let closed = false;
  store.deps.close = async () => { await new Promise(resolve => setTimeout(resolve, 10)); closed = true; };
  const result = await takeStoredTaskAndClose(request, store.deps);
  assert.equal(result.claimed, true);
  assert.equal(closed, true);
});

test('a refused claim still closes its owned reader', async () => {
  const store = account();
  store.rows.delete(actor);
  let closed = false;
  store.deps.close = async () => { closed = true; };
  await assert.rejects(takeStoredTaskAndClose(request, store.deps), /registered record/);
  assert.equal(closed, true);
  assert.equal(store.written(), 0);
});

test('an abnormal reader shutdown cannot be returned as a successful receipt', async () => {
  const store = account();
  store.deps.close = async () => { throw new Error('reader did not close cleanly'); };
  await assert.rejects(takeStoredTaskAndClose(request, store.deps), /did not close cleanly/);
  assert.equal(store.written(), 1, 'the caller must reconcile the canonical write after a failed shutdown');
});
