import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { callerReadBudget, noLimitBytes, releaseCaller, releaseOf } from '../do-work/caller-read-budget.mjs';
import { streamServer } from '../do-work/files-stream.mjs';

function legacyBook(t, columns) {
  const folder = mkdtempSync(join(tmpdir(), 'release-schema-'));
  const db = new DatabaseSync(join(folder, 'caller-read-budget.sqlite'));
  t.after(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE callers (caller TEXT PRIMARY KEY, cap INTEGER, direct INTEGER NOT NULL, copies INTEGER NOT NULL) STRICT;
    CREATE TABLE releases (label TEXT PRIMARY KEY, cap_bytes INTEGER NOT NULL, lane TEXT NOT NULL,
      lead TEXT NOT NULL, released_at TEXT NOT NULL${columns === 6 ? ', run TEXT' : ''}) STRICT;
    INSERT INTO releases (label, cap_bytes, lane, lead, released_at) VALUES ('prior', 1000, 'original lane', 'original lead', 'original time');
    INSERT INTO callers VALUES ('prior', 1000, 999, 0);
    CREATE TRIGGER release_is_not_changed BEFORE UPDATE ON releases
      BEGIN SELECT RAISE(ABORT, 'a release is written once and never re-opened'); END;
    CREATE TRIGGER release_is_not_removed BEFORE DELETE ON releases
      BEGIN SELECT RAISE(ABORT, 'a release is written once and never re-opened'); END;`);
  return { folder, db };
}

for (const columns of [5, 6]) test(`a ${columns}-column release book preserves prior charges and immutable triggers`, t => {
  const { folder, db } = legacyBook(t, columns);
  const before = { ...db.prepare('SELECT * FROM releases WHERE label = ?').get('prior') };
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all();
  const next = { label: 'successor', cap_bytes: 2000, lane: 'same lane', lead: 'new lead', run: 'original-run' };
  // A release bound to a run keeps no cap: the cap it states is not kept (grade_rule:a-ceiling-once-removed-is-structurally-blocked-from-returning).
  assert.deepEqual(releaseCaller(folder, next), { ...next, cap_bytes: noLimitBytes, released_at: releaseOf(folder, 'successor').released_at });
  assert.deepEqual(releaseOf(folder, 'prior'), Object.fromEntries(Object.entries(before).filter(([key]) => key !== 'run')));
  assert.deepEqual({ ...callerReadBudget(folder, 'prior') }, { cap: 1000, direct: 999, copies: 0 });
  assert.deepEqual(db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all(), triggers);
  assert.throws(() => releaseCaller(folder, next), /caller_already_released/);
  assert.throws(() => db.exec("UPDATE releases SET cap_bytes=4000 WHERE label='prior'"), /never re-opened/);
  assert.throws(() => db.exec("DELETE FROM releases WHERE label='prior'"), /never re-opened/);
});

test('a run-bound stream refuses a foreign run before any read and accepts its original run option', async t => {
  const { folder } = legacyBook(t, 6);
  releaseCaller(folder, { label: 'bounded', cap_bytes: 65536, lane: 'fixture', lead: 'fixture lead', run: 'original-run' });
  const identity = '1f:' + 'a'.repeat(64);
  const data = Buffer.alloc(1024, 42);
  let reads = 0;
  const read = async (id, offset, length) => { reads++; return { total: data.length, bytes: data.subarray(offset, Math.min(data.length, offset + length)) }; };
  const { server, route } = streamServer({ identities: [identity], read, caller: 'bounded', run: 'original-run', proxy_folder: folder, backfill: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}${route}${identity}`;
    const denied = await fetch(url + '?run=foreign-run', { headers: { Range: 'bytes=0-15' } });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, 'caller_not_yours');
    assert.equal(reads, 0);
    const allowed = await fetch(url, { headers: { Range: 'bytes=0-15' } });
    assert.equal(allowed.status, 206);
    assert.deepEqual(Buffer.from(await allowed.arrayBuffer()), data.subarray(0, 16));
    assert.ok(reads > 0);
    assert.deepEqual({ ...callerReadBudget(folder, 'prior') }, { cap: 1000, direct: 999, copies: 0 });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
