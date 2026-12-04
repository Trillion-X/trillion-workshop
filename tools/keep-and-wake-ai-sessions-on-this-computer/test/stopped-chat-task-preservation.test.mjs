import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import sql from './fixtures/notice-stopped-chats-sql.json' with { type: 'json' };

const definition = `CREATE TABLE calendar_tasks (
  id text PRIMARY KEY, title text, plain_title text, status text, labels jsonb,
  pursuit text, priority text, job text, details jsonb, sent_by text, sent_at text,
  made_at timestamptz, changed_at timestamptz, finished_at text, finished_by text,
  taken_by text, taken_at text, assignee text, outcome text
); CREATE TABLE task_changes (task_id text, kind text, status text, title text);`;
const owner = 'workflow:notice-stopped-ai-chats-on-this-computer';
const source = 'codex:00000001-aaaa-4bbb-8ccc-dddddddddddd';
const id = `record:calendar-task:stopped-chat:${source}`;
const stop = (at = '2026-12-04T00:00:00Z', fields = {}) => ({ source_id: source, stopped_at: at, kind: 'stopped', reason: 'a usage limit', transcript: '/proof/transcript.jsonl', lanes: [], board_rows: [], ...fields });
const world = async () => {
  const db = new PGlite();
  await db.exec(definition);
  const keep = async (stopped = [], settled = []) => (await db.query(sql.keep, [JSON.stringify({ items: stopped }), '2026-12-04T02:00:00Z', owner, JSON.stringify({ items: settled })])).rows[0];
  const row = async () => (await db.query('SELECT * FROM calendar_tasks WHERE id = $1', [id])).rows[0];
  return { db, keep, row };
};

test('repeated sightings of the same stopped turn create one recovery obligation and no extra changes', async () => {
  const w = await world();
  try {
    assert.equal((await w.keep([stop()])).written.length, 1);
    for (let n = 0; n < 5; n += 1) assert.deepEqual((await w.keep([stop()])).written, []);
    assert.equal((await w.db.query('SELECT count(*)::int AS n FROM task_changes')).rows[0].n, 1);
  } finally { await w.db.close(); }
});

for (const status of ['In progress', 'Waiting', 'Blocked', 'Broken', 'Not needed']) {
  test(`the detector cannot reclaim or reopen ${status} work even for a newer stop`, async () => {
    const w = await world();
    try {
      await w.keep([stop()]);
      await w.db.query('UPDATE calendar_tasks SET status=$1, taken_by=$2, taken_at=$3 WHERE id=$4', [status, 'ai:existing-owner', '2026-12-04T00:05:00Z', id]);
      const before = await w.row();
      assert.deepEqual((await w.keep([stop()])).written, []);
      assert.deepEqual((await w.keep([stop('2026-12-04T01:00:00Z')])).written, []);
      assert.deepEqual(await w.row(), before);
    } finally { await w.db.close(); }
  });
}

test('Done reopens only for a strictly newer stopped turn after completion, and old sightings cannot rewind it', async () => {
  const w = await world();
  try {
    await w.keep([stop()]);
    await w.db.query("UPDATE calendar_tasks SET status='Done', finished_at=$1, finished_by=$2, taken_by=$2, taken_at=$3 WHERE id=$4", ['2026-12-04T00:30:00Z', 'ai:finished-owner', '2026-12-04T00:05:00Z', id]);
    for (const at of ['2026-12-04T00:00:00Z', '2026-12-04T00:20:00Z']) assert.deepEqual((await w.keep([stop(at)])).written, []);
    const newer = stop('2026-12-04T01:00:00Z');
    assert.equal((await w.keep([newer])).written.length, 1);
    assert.equal((await w.row()).status, 'To do');
    assert.equal((await w.row()).taken_by, null);
    assert.equal((await w.row()).finished_at, null);
    assert.deepEqual((await w.keep([newer])).written, []);
    assert.deepEqual((await w.keep([stop()])).written, []);
    assert.equal((await w.row()).details.stop.stopped_at, newer.stopped_at);
  } finally { await w.db.close(); }
});

test('settlement records evidence for active ownership without finishing its work or repeating the observation', async () => {
  const w = await world();
  try {
    await w.keep([stop()]);
    await w.db.query("UPDATE calendar_tasks SET status='In progress', taken_by='ai:existing-owner', outcome='Verify original outcome' WHERE id=$1", [id]);
    const settled = { source_id: source, at: '2026-12-04T01:00:00Z', why: 'It is working again.' };
    assert.deepEqual((await w.keep([], [settled])).closed, []);
    const after = await w.row();
    assert.equal(after.status, 'In progress');
    assert.equal(after.taken_by, 'ai:existing-owner');
    assert.equal(after.outcome, 'Verify original outcome');
    assert.equal(after.finished_at, null);
    assert.deepEqual(after.details.settled, settled);
    assert.equal((await w.keep([], [settled])).task_changes, 0);
    assert.equal((await w.db.query(sql.read)).rows[0].open[0].source_id, source);
  } finally { await w.db.close(); }
});

test('an explicit stop closes only an unclaimed recovery and cannot later be reopened by detection', async () => {
  const w = await world();
  try {
    await w.keep([stop()]);
    const settled = { source_id: source, at: '2026-12-04T01:00:00Z', why: 'The person stopped this chat.', intentional_stop: true };
    assert.deepEqual((await w.keep([], [settled])).closed, [id]);
    assert.equal((await w.row()).status, 'Not needed');
    assert.deepEqual((await w.keep([stop('2026-12-04T01:30:00Z')])).written, []);
    assert.equal((await w.row()).status, 'Not needed');
    assert.deepEqual((await w.db.query(sql.read)).rows[0].open, []);
  } finally { await w.db.close(); }
});

test('an old settlement cannot finish a newer stop', async () => {
  const w = await world();
  try {
    await w.keep([stop('2026-12-04T01:00:00Z')]);
    assert.deepEqual((await w.keep([], [{ source_id: source, at: '2026-12-04T00:30:00Z', why: 'It answered before the newer error.' }])).closed, []);
    assert.equal((await w.row()).status, 'To do');
  } finally { await w.db.close(); }
});
