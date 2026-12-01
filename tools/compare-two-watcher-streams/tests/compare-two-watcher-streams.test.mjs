import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';
import { collectParity, splitPage } from '../do-work/compare-two-watcher-streams.mjs';

const capture = 'shadow-fixture';
const source = 'a-pursuit-connection';
const start = 'a_pursuit:101:11';
const middle = 'a_pursuit:100:12';
const close = 'a_pursuit:102:13';
const hex = char => char.repeat(64);
const descriptor = { capture, source, run: 'old-run', side: 'old' };
const zero = { old: { after: 0, tail: '' }, shadow: { after: 0, tail: '' } };

function observation(side, key, { digest = hex('a'), outcome = 'accepted' } = {}) {
  return { watcher_parity: 1, capture, side, source, key, event_id: 'where::something-changed@' + key, digest, outcome };
}

function line(...args) {
  return JSON.stringify(observation(...args)) + '\n';
}

function page(run, from, text, written = from + Buffer.byteLength(text)) {
  return { run, from, text, written, next: from + Buffer.byteLength(text), dropped: false, state: 'running' };
}

test('keeps a split receipt and uses byte positions across unrelated Unicode output', () => {
  const receipt = line('old', start);
  const first = 'ordinary π output\n' + receipt.slice(0, 12);
  const read = splitPage(page(descriptor.run, 0, first, Buffer.byteLength(first) + receipt.length - 12),
    zero.old, descriptor);
  assert.equal(read.receipts.length, 0);
  assert.equal(read.cursor.after, Buffer.byteLength(first));
  const rest = splitPage(page(descriptor.run, read.cursor.after, receipt.slice(12)), read.cursor, descriptor);
  assert.equal(rest.cursor.tail, '');
  assert.deepEqual(rest.receipts, [{
    side: 'old', event_key: start, position: '11', event_id: 'where::something-changed@' + start,
    digest: hex('a'), outcome: 'accepted',
  }]);
});

test('discards an incomplete unrelated line without keeping it as parity evidence', () => {
  const before = 'free-form diagnostic which must not be retained';
  const first = splitPage(page(descriptor.run, 0, before), zero.old, descriptor);
  assert.deepEqual(first.cursor, { after: before.length, tail: '', skipping: true });
  const rest = splitPage(page(descriptor.run, first.cursor.after, line('old', start) + line('old', close)),
    first.cursor, descriptor);
  assert.deepEqual(rest.receipts.map(row => row.event_key), [close]);
});

test('invalid source, a malformed reserved receipt, and ring overwrite all fail closed', () => {
  assert.throws(() => splitPage(page(descriptor.run, 0, line('shadow', start)), zero.old, descriptor), /invalid shape/);
  assert.throws(() => splitPage(page(descriptor.run, 0, '{"watcher_parity":1:\n'), zero.old, descriptor), /unreadable/);
  assert.throws(() => splitPage({ ...page(descriptor.run, 2, ''), dropped: true }, zero.old, descriptor), /byte 0/);
});

const schema = readFileSync(new URL('../read-data/parity-store.sql', import.meta.url), 'utf8');

async function fixture(t, options = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  // The database owner's normal SQL tool admits one prepared statement.
  await db.query('DO $watcher_parity_setup$ BEGIN\n' + schema + '\nEND $watcher_parity_setup$');
  await db.query("insert into watcher_parity.captures (id,source,old_run,shadow_run,cursors,opened_at,open_key) values ($1,$2,'old-run','shadow-run',$3,'2026-11-27T12:00:00-06:00',$4)",
    [capture, source, JSON.stringify(zero), start]);
  const old = options.old ?? line('old', start) + line('old', middle, { outcome: 'filtered' }) + line('old', close);
  // The replicator's commit order need not match the old watcher's xid order.
  const shadow = options.shadow ?? line('shadow', middle, { outcome: 'filtered' }) + line('shadow', start) + line('shadow', close);
  const buffers = new Map([['old-run', old], ['shadow-run', shadow]]);
  const statement = async (sql, params) => (await db.query(sql, params)).rows[0];
  const store = {
    readCapture: id => statement('select * from watcher_parity.captures where id=$1', [id]),
    report: async id => (await statement('select watcher_parity.report($1) as report', [id])).report,
    async readPage(run, after) {
      const content = buffers.get(run);
      return options.readPage?.(run, after, content) ?? page(run, after, content.slice(after));
    },
    async keep(id, revision, cursors, receipts, failure) {
      return (await statement('select watcher_parity.keep_page($1,$2,$3,$4,$5) as kept',
        [id, revision, JSON.stringify(cursors), JSON.stringify(receipts), failure])).kept;
    },
  };
  const closeWindow = async (closedAt = '2026-11-28T12:00:00-06:00', sourceCount = 3) => {
    await db.query("update watcher_parity.captures set closed_at=$1,close_key=$2,old_through_byte=$3,shadow_through_byte=$4,old_complete=true,old_horizon='111',boundary_xmax='110',close_lsn='0/AB0',shadow_flush_lsn='0/AB1',source_count=$5 where id=$6",
      [closedAt, close, Buffer.byteLength(old), Buffer.byteLength(shadow), sourceCount, capture]);
  };
  return { db, store, closeWindow };
}

test('commits receipts and both byte places once under a concurrent retry, then matches at 24 hours', async t => {
  const { db, store, closeWindow } = await fixture(t);
  await Promise.all([collectParity(capture, store), collectParity(capture, store)]);
  const recorded = await store.readCapture(capture);
  assert.equal(Number(recorded.revision), 1);
  assert.equal(Number(recorded.old_observed), 3);
  assert.equal(Number(recorded.shadow_observed), 3);
  assert.equal((await collectParity(capture, store)).status, 'collecting');
  await assert.rejects(db.query('select watcher_parity.seal($1)', [capture]), /comparison is not matched/);
  await closeWindow('2026-11-28T11:59:59-06:00');
  assert.equal((await store.report(capture)).status, 'collecting');
  await closeWindow();
  const result = await collectParity(capture, store);
  assert.equal(result.status, 'matched');
  assert.deepEqual([result.window.old_accepted, result.window.shadow_accepted, result.window.old_filtered], [2, 2, 1]);
  assert.equal(result.window.old_redeliveries, 0);
  assert.equal((await db.query('select watcher_parity.seal($1) as sealed', [capture])).rows[0].sealed.status, 'matched');
  const sealed = await store.readCapture(capture);
  assert.equal(sealed.verdict, 'sealed');
  assert.equal(await store.keep(capture, sealed.revision, sealed.cursors, [], null), false);
});

test('keeps a ring gap as a durable refusal even when the next collector run can read again', async t => {
  let dropped = true;
  const { store, closeWindow } = await fixture(t, {
    readPage: (run, after, content) => dropped && run === 'old-run' && { ...page(run, 1, content.slice(1)), dropped: true } || undefined,
  });
  assert.equal((await collectParity(capture, store)).status, 'capture-incomplete');
  dropped = false;
  await closeWindow();
  const report = await collectParity(capture, store);
  assert.equal(report.status, 'capture-incomplete');
  assert.equal(report.old_after, 0);
  assert.equal(report.shadow_after, 0);
});

test('distinguishes a second occurrence from refetching a committed page', async t => {
  const shadow = line('shadow', start) + line('shadow', middle, { outcome: 'filtered' }) +
    line('shadow', middle, { outcome: 'filtered' }) + line('shadow', close);
  const { store, closeWindow } = await fixture(t, { shadow });
  await closeWindow();
  const report = await collectParity(capture, store);
  assert.equal(report.status, 'redelivered');
  assert.equal(report.window.shadow_redeliveries, 1);
  assert.equal((await collectParity(capture, store)).window.shadow_redeliveries, 1);
});

test('detects different payloads and both streams skipping a source event', async t => {
  const shadow = line('shadow', start) + line('shadow', middle, { digest: hex('b'), outcome: 'filtered' }) + line('shadow', close);
  const { store, closeWindow } = await fixture(t, { shadow });
  await closeWindow(undefined, 4);
  const report = await collectParity(capture, store);
  assert.equal(report.status, 'different');
  assert.equal(report.window.disagreement, 1);
  assert.equal(report.window.source_count, 4);
});

test('a supplied page advances one side and a stale retry cannot mark a permanent gap', async t => {
  const { store } = await fixture(t);
  const old = await store.readPage('old-run', 0);
  const shadow = await store.readPage('shadow-run', 0);
  const supplied = { revision: '0', side: 'old', page: old };
  let report = await collectParity(capture, store, supplied);
  assert.equal(report.old_after, old.next);
  assert.equal(report.shadow_after, 0);
  report = await collectParity(capture, store, { ...supplied, page: { ...old, dropped: true } });
  assert.equal(report.status, 'collecting');
  assert.equal(report.old_after, old.next);
  assert.equal(report.shadow_after, 0);
  report = await collectParity(capture, store, { revision: '1', side: 'shadow', page: shadow });
  assert.equal(report.old_after, old.next);
  assert.equal(report.shadow_after, shadow.next);
});

test('loss at the active revision is a permanent gap on the supplied page route', async t => {
  const { store } = await fixture(t);
  const page = await store.readPage('old-run', 0);
  const report = await collectParity(capture, store, {
    revision: '0', side: 'old', page: { ...page, dropped: true },
  });
  assert.equal(report.status, 'capture-incomplete');
  assert.equal(report.old_after, 0);
  assert.equal(report.shadow_after, 0);
});

test('the tool entry point consumes a supplied native page and requests only its declared SQL tool', async t => {
  const { db, store, closeWindow } = await fixture(t);
  await closeWindow();
  const row = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'))
    .records[0].payload;
  const calls = [];
  const server = createServer(async (request, response) => {
    try {
      const ask = JSON.parse(await text(request));
      const { address, method, input } = ask.params.arguments;
      calls.push(method);
      assert.equal(request.headers.authorization, 'Bearer test-context');
      assert.equal(method, 'tools:run');
      assert.equal(address, '@tools');
      assert.deepEqual(row.invoke.records.runs, [input.tool]);
      assert.equal(input.input.credential_name, 'fixture-data');
      const result = await db.query(input.input.sql, input.input.params);
      const structuredContent = { exit_code: 0, result: { rows: result.rows } };
      response.end(JSON.stringify({ jsonrpc: '2.0', id: ask.id, result: { structuredContent } }));
    } catch (error) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const path = row.invoke.run[1].replace('/opt/compare-two-watcher-streams/', '../');
  const child = spawn(process.execPath, [fileURLToPath(new URL(path, import.meta.url))], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const output = text(child.stdout);
  const errors = text(child.stderr);
  const page = await store.readPage('old-run', 0);
  child.stdin.end(JSON.stringify({ capture, credential_name: 'fixture-data', revision: '0', side: 'old', page }));
  child.stdio[row.invoke.records.fd].end(JSON.stringify({
    url: 'http://127.0.0.1:' + server.address().port,
    resource: '@own-records', tools_resource: '@tools', capability: 'test-context',
  }));
  assert.equal((await closed)[0], 0, await errors);
  const raw = JSON.parse(await output);
  assert.equal(row.result_selector, '$.result');
  const report = raw.result;
  assert.equal(row.output_schema.type, 'object');
  for (const field of row.output_schema.required) {
    assert.ok(Object.hasOwn(report, field), `selected report needs ${field}`);
  }
  for (const [field, shape] of Object.entries(row.output_schema.properties)) {
    assert.equal(typeof report[field], shape.type);
  }
  assert.equal(report.capture, capture);
  assert.equal(report.status, 'collecting');
  assert.equal(report.old_after, page.next);
  assert.equal(report.shadow_after, 0);
  assert.deepEqual(calls, ['tools:run', 'tools:run', 'tools:run']);
});

test('the owner recipe reads an authenticated native page for the exact kept run and offset', async t => {
  const { db, store } = await fixture(t);
  const recipe = JSON.parse(readFileSync(new URL('../read-data/collect-one-watcher-page.workflow.json', import.meta.url)));
  const calls = [];
  const host = {
    async run(tool, input) {
      calls.push(tool);
      assert.equal(input.credential_name, 'fixture-data');
      if (tool === 'tool:run-sql-in-my-database') {
        const result = await db.query(input.sql, input.params);
        return { rows: result.rows };
      }
      assert.equal(tool, 'tool:compare-two-watcher-streams');
      assert.equal(input.capture, capture);
      assert.equal(input.side, 'shadow');
      assert.equal(input.revision, '0');
      assert.deepEqual(input.page, await store.readPage('shadow-run', 0));
      return collectParity(input.capture, store, input);
    },
    async operation(method, input) {
      calls.push(method);
      assert.equal(method, 'tools:read');
      assert.deepEqual(input, { run: 'shadow-run', after: 0 });
      return { result: await store.readPage(input.run, input.after) };
    },
  };
  const { id, definition } = recipe.records[0].payload;
  const run = await runWorkflow({ definitions: [definition], workflow_id: id, input: { capture, credential_name: 'fixture-data', side: 'shadow' } }, host);
  assert.equal(run.status, 'completed');
  const report = await store.report(capture);
  assert.equal(report.old_after, 0);
  assert.equal(report.shadow_after, (await store.readPage('shadow-run', 0)).next);
  assert.deepEqual(calls, ['tool:run-sql-in-my-database', 'tools:read', 'tool:compare-two-watcher-streams']);
});
