// The bell's two routes over a real PostgreSQL, each statement run as tool:run-sql-in-my-database runs it, with the
// notices table made by the statement the notice workflows give and the AIs' table made and kept by the statements of
// tools/actor-rows-from-ai-sessions: no table is no news; repeats of one thing are one line; an AI's thread is one line that
// is news only when it finished, stopped or asks; a mark changes one row; an id of neither is refused before any statement.
import { tempFolder } from '../../../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';

import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { runSql } from '../../../../run-sql-in-my-database/do-work/run-sql.mjs';
import { notificationsAnswers } from './account-notifications.ts';
import threads from '../../../../actor-rows-from-ai-sessions/read-data/threads-in-my-database.json' with { type: 'json' };

const fromTheSqlTool = createRequire(new URL('../../../../run-sql-in-my-database/package.json', import.meta.url));
const EmbeddedPostgres = fromTheSqlTool('embedded-postgres').default ?? fromTheSqlTool('embedded-postgres');
let server: any, connection = '', statements = 0;
const run = async (sql: string, params: unknown[]) => { statements += 1; return (await runSql({ connection, input: { sql, params } })).rows; };
const freePort = () => new Promise<number>(resolve => { const probe = net.createServer().listen(0, () => { const { port } = probe.address() as net.AddressInfo; probe.close(() => resolve(port)); }); });
(globalThis as { location?: unknown }).location = { origin: 'https://door.example.test' };

before(async () => {
  const port = await freePort();
  server = new EmbeddedPostgres({ databaseDir: tempFolder(join(tmpdir(), 'notices-')), user: 'postgres', password: 'made-up-pw', port, persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise();
  await server.start();
  connection = `postgresql://postgres:made-up-pw@127.0.0.1:${port}/postgres`;
});
after(async () => { await server?.stop(); });

const answer = notificationsAnswers(run);
const list = () => answer('/work/api/notifications', {});
const mark = (read: boolean, ids: unknown[]) => answer('/work/api/notifications/read', { method: 'POST', body: JSON.stringify({ read, ids }) });

test('no notices table is no notices', async () => {
  assert.deepEqual(await list(), { status: 200, body: { items: [] } });
});

type Item = { id: string; kind: string; title: string; detail: string | null; read: boolean; at: string; since?: string; group?: string; count?: number; actions: unknown[]; running: boolean; face?: { id: string; name: string; provider: string | null }; chips?: { text: string }[] };
const items = async () => ((await list())!.body as { items: Item[] }).items;

test('the newest notices come first with their words and read state, and a mark changes only those named', async () => {
  // The table as the notice workflows make it (tools/workflows/recipes/check-my-code-against-my-rules.json).
  await run('create table if not exists notices (id bigint generated always as identity primary key, device_id text, title text not null default \'\', body text not null default \'\', url text, made_at timestamptz not null default now(), read_at timestamptz, acted_at timestamptz)', []);
  await run('alter table notices add column if not exists kind text, add column if not exists key text', []);
  await run("insert into notices (title, body, made_at, kind) values ('older', '', now() - interval '1 hour', 'wake-stopped'), ('newer', 'what happened', now(), null), ('long ago', '', now() - interval '20 days', null)", []);
  const [newer, older, ...rest] = await items();
  assert.deepEqual([newer, older].map(item => [item.title, item.detail, item.read, item.kind, item.count]), [['newer', 'what happened', false, 'notice', 1], ['older', null, false, 'wake-stopped', 1]]);
  assert.deepEqual(rest, [], 'one of weeks ago is no news');
  assert.deepEqual(newer.actions, [], 'a notice carries no action, so none is offered');
  assert.deepEqual(await mark(true, [older.id]), { status: 200, body: { marked: 1 } });
  assert.deepEqual((await items()).map(item => [item.title, item.read]), [['newer', false], ['older', true]]);
  await mark(false, [older.id]);
  assert.equal((await items())[1].read, false);
  await run('delete from notices', []);
});

test('repeats of one thing are one line, read as its newest is, and a later repeat is news again', async () => {
  await run(`insert into notices (title, made_at, kind, key) values
    ('first', now() - interval '3 hours', 'needs-you', 'tool: a:1'), ('second', now() - interval '2 hours', 'needs-you', 'tool: b:2'), ('third', now() - interval '1 hour', 'needs-you', 'tool: a:3'),
    ('a disk', now() - interval '30 minutes', 'needs-you', 'inside one-computer disk-filling / 2026-12-17'), ('a unit', now() - interval '20 minutes', 'needs-you', 'inside another-computer unit-failed x 2026-12-17'),
    ('a letter', now() - interval '10 minutes', 'needs-you', 'letters')`, []);
  const lines = await items();
  assert.deepEqual(lines.map(line => [line.group?.replace(/^id:.*/, 'id'), line.title, line.count, line.kind]), [['id', 'a letter', 1, 'needs-you'], ['inside', 'a unit', 2, 'server-warning'], ['tool', 'third', 3, 'server-warning']]);
  const tool = lines[2];
  assert.ok(Date.parse(tool.at) - Date.parse(tool.since!) > 7_000_000, 'when the first and the last came');
  await mark(true, [tool.id]);
  assert.equal((await items())[2].read, true, 'the newest one read is the line read');
  assert.equal((await run('select count(*)::int as n from notices where read_at is not null', []))[0].n, 1, 'one row changed');
  await run("insert into notices (title, kind, key) values ('fourth', 'needs-you', 'tool: a:4')", []);
  assert.deepEqual((await items()).slice(0, 1).map(line => [line.title, line.count, line.read]), [['fourth', 4, false]]);
  await run('drop table notices', []);
});

const keep = (rows: Record<string, unknown>[], computer = 'a-mac') => run(threads.keep, [JSON.stringify(rows), computer]);
const thread = (key: string, state: string, minutes: number, more = {}) => ({ key: `made-up:${key}`, title: `The ${key}`, provider: 'made-up-ai', state, since: Date.now() - minutes * 60_000, said: `${key} said this`, ...more });

test('an AI thread is one line: what it does now, its last words, and news only when it is news', async () => {
  await run(threads.make, []);
  await run(threads.make, []);
  await keep([thread('boat', 'working', 5), thread('sail', 'finished', 10), thread('oar', 'needs-you', 1, { said: null }), thread('net', 'idle', 30), thread('dock', 'idle', 600)]);
  const lines = await items();
  assert.deepEqual(lines.map(line => [line.id, line.kind, line.running, line.read]), [
    ['ai:made-up:oar', 'ai-needs-you', false, false], ['ai:made-up:boat', 'ai-working', true, true], ['ai:made-up:sail', 'ai-finished', false, false], ['ai:made-up:net', 'ai-idle', false, true]],
  'newest first; idle for hours is left out; working and idle are no news');
  assert.deepEqual(lines[2].face, { id: 'made-up:sail', name: 'The sail', provider: 'made-up-ai' });
  assert.equal(lines[2].detail, 'sail said this');
  assert.deepEqual(lines[2].chips!.map(chip => chip.text), ['Finished']);
  await mark(true, ['ai:made-up:sail']);
  assert.equal((await items())[2].read, true);
  await keep([thread('boat', 'working', 5), thread('sail', 'finished', 2)]);
  const after = await items();
  assert.deepEqual(after.map(line => [line.title, line.read]), [['The sail', false], ['The boat', true]], 'it finished once more, and what is gone is gone');
});

test('the same again touches nothing, another computer keeps its own, and one that fell asleep has nobody at work', async () => {
  const row = thread('boat', 'working', 5);
  await keep([row]);
  await run("update ai_threads_now set seen_at = now() - interval '20 seconds', read_at = now()", []);
  await keep([row]);
  assert.ok((await run("select seen_at < now() - interval '15 seconds' as untouched, read_at is not null as marked from ai_threads_now", []))[0].untouched);
  await keep([thread('kite', 'working', 1)], 'another-mac');
  assert.equal((await items()).length, 2);
  await run("update ai_threads_now set seen_at = now() - interval '10 minutes' where computer = 'a-mac'", []);
  assert.deepEqual((await items()).map(line => [line.title, line.kind]), [['The kite', 'ai-working'], ['The boat', 'ai-idle']]);
  await keep([row]);
  const [back] = await run("select seen_at > now() - interval '5 seconds' as awake, read_at is not null as marked from ai_threads_now where computer = 'a-mac'", []);
  assert.deepEqual(back, { awake: true, marked: true }, 'awake again, and what was read stays read');
  await keep([], 'another-mac');
  assert.equal((await items()).length, 1);
});

test('an id that is not one of the notices is refused before any statement, and other addresses are not answered here', async () => {
  statements = 0;
  assert.equal((await mark(true, ['told:1; drop table notices']))!.status, 400);
  assert.equal((await mark(true, ['other:1']))!.status, 400);
  assert.equal((await mark(true, []))!.status, 400);
  assert.equal(statements, 0);
  assert.equal(await answer('/work/api/door/tools:list', {}), null);
});
