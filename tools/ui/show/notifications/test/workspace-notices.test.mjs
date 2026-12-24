// The workspace's bell with a stand-in statement runner: a group's kind comes from the rows of account-notices.json (server
// warnings are quiet), one missing table does not silence the other, and a mark goes to its own table or is refused before a
// statement runs. The statements themselves run on a real PostgreSQL in workspace-screens account-notifications.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadBundle } from './bundle-for-test.mjs';

globalThis.location ??= { origin: 'https://workspace.example.test' };
const notifications = await loadBundle(fileURLToPath(new URL('../../../../workspace-screens/web/src/workspace/account-notifications.ts', import.meta.url)));
const rows = JSON.parse(readFileSync(new URL('../../../../workspace-screens/web/src/workspace/account-notices.json', import.meta.url), 'utf8'));
const kinds = JSON.parse(readFileSync(new URL('../notification-kinds.json', import.meta.url), 'utf8')).kinds;

const group = (more) => ({ grp: 'id:1', repeats: '1', first_at: '2026-12-20 10:00:00+00', last_at: '2026-12-21 10:00:00+00', read: false, id: '1', kind: 'needs-you', title: 'A made-up title', body: '', ...more });
const thread = (more) => ({ key: 'made-up:1', title: 'Fix the boat', provider: 'made-up-ai', state: 'finished', since: '2026-12-21 11:00:00+00', said: 'It floats.', read: false, ...more });

function stand({ groups = [], threads = [], missing = [] } = {}) {
  const ran = [];
  const answers = notifications.notificationsAnswers(async (sql, params) => {
    ran.push({ sql, params });
    if (missing.includes(sql)) throw new Error('relation "made_up" does not exist');
    return sql === rows.list ? groups : sql === rows.ais.list ? threads : [];
  });
  return { ran, list: async () => (await answers('/work/api/notifications', {})).body.items, mark: (body) => answers('/work/api/notifications/read', { method: 'POST', body: JSON.stringify(body) }) };
}

test('a group is one item with its count and times, and the rows say its kind', async () => {
  const { list, ran } = stand({ groups: [group({ grp: 'stopped record', repeats: '3', id: '9', first_at: '2026-12-20 10:00:00+00', last_at: '2026-12-23 08:00:00+00' }), group({ grp: 'letters', id: '6', read: true })] });
  const [server, letter] = await list();
  assert.deepEqual([server.id, server.group, server.count, server.kind, server.at, server.since, server.read], ['told:9', 'stopped record', 3, 'server-warning', '2026-12-23T08:00:00.000Z', '2026-12-20T10:00:00.000Z', false]);
  assert.deepEqual([letter.kind, letter.read, letter.detail], ['needs-you', true, null], 'a group the rows do not name has its newest notice\'s kind');
  assert.deepEqual(ran.find((x) => x.sql === rows.list).params, [rows.most, rows.group_names, rows.days]);
});

test('every group the rows name is quiet: it never counts as unread', () => {
  for (const { kind } of Object.values(rows.groups)) assert.equal(kinds[kind].place, 'quiet');
  for (const name of rows.group_names) assert.ok(rows.groups[name], `${name} has a kind`);
});

test('an AI is one item with its face, its state and its last words; the rows say which states are no news', async () => {
  const items = await stand({ threads: [thread(), thread({ key: 'made-up:2', state: 'working', said: null })] }).list();
  assert.deepEqual([items[0].id, items[0].kind, items[0].detail, items[0].read, items[0].running], ['ai:made-up:1', 'ai-finished', 'It floats.', false, false]);
  assert.deepEqual(items[0].face, { id: 'made-up:1', name: 'Fix the boat', provider: 'made-up-ai' });
  assert.deepEqual([items[1].read, items[1].running, items[1].detail], [true, true, null]);
  for (const state of rows.ais.no_news) assert.ok(kinds[`ai-${state}`], `${state} is a kind`);
});

test('a table nobody has made yet holds nothing, and the other one still answers', async () => {
  assert.equal((await stand({ groups: [group()], missing: [rows.ais.list] }).list()).length, 1);
  assert.equal((await stand({ threads: [thread()], missing: [rows.list] }).list()).length, 1);
});

test('a mark goes to the table its id names, and an id of neither is refused before a statement runs', async () => {
  const s = stand();
  assert.deepEqual((await s.mark({ read: true, ids: ['told:9', 'ai:made-up:1'] })).body, { marked: 2 });
  assert.deepEqual(s.ran, [{ sql: rows.mark_read, params: [['9']] }, { sql: rows.ais.mark_read, params: [['made-up:1']] }]);
  await s.mark({ read: false, ids: ['told:9'] });
  assert.equal(s.ran.at(-1).sql, rows.mark_unread);
  for (const ids of [['other:1'], ['told:9', 'other:1'], ['told:1; drop table notices'], []]) assert.equal((await s.mark({ read: true, ids })).status, 400);
  assert.equal(s.ran.length, 3);
});
