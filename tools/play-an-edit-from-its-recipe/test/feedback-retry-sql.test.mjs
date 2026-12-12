import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { FEEDBACK_SQL, feedbackRow } from '../do-work/play-an-edit.mjs';

const identity = letter => '1f:' + letter.repeat(64);
test('the actual comment SQL retries the same meaning once and refuses a changed target, person or words', async () => {
  const db = new PGlite();
  try {
    await db.exec('create table seeds (id text primary key, words text not null, came_from jsonb not null, at timestamptz, kept_at timestamptz)');
    const asked = { client_id: '12345678-1234-1234-1234-123456789012', piece: 'forehand', ref: 'main', version: identity('a'), seconds: 12.3456, words: 'the swing is late' };
    const first = feedbackRow(asked, { person: 'one', at: new Date('2026-12-12T09:00:00Z'), host: 'first.example' });
    const once = (await db.query(FEEDBACK_SQL, first.params)).rows[0];
    assert.equal(once.matches, true);
    const retry = feedbackRow(asked, { person: 'one', at: new Date('2026-12-12T09:01:00Z'), host: 'another-front-door.example' });
    const again = (await db.query(FEEDBACK_SQL, retry.params)).rows[0];
    assert.equal(again.matches, true);
    assert.equal(again.id, once.id);
    assert.equal(again.kept_at, once.kept_at, 'the original storage acknowledgment survives retry');
    for (const [patch, person] of [
      [{ words: 'different words' }, 'one'], [{ version: identity('b') }, 'one'],
      [{ seconds: 24 }, 'one'], [{ piece: 'backhand' }, 'one'],
      [{ ref: 'another-ref' }, 'one'], [{}, 'someone-else'],
    ]) {
      const changed = feedbackRow({ ...asked, ...patch }, { person, at: new Date('2026-12-12T09:02:00Z') });
      assert.equal((await db.query(FEEDBACK_SQL, changed.params)).rows[0].matches, false);
    }
    const stored = (await db.query('select words, came_from from seeds')).rows;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].words, asked.words);
    assert.equal(stored[0].came_from.version, asked.version);
    assert.equal(stored[0].came_from.sender, 'one');
    assert.equal(stored[0].came_from.at, '2026-12-12T09:00:00.000Z');
  } finally { await db.close(); }
});
test('a comment on an explicitly selected version retains that valid version ref', () => {
  const asked = { client_id: '12345678-1234-1234-1234-123456789012', piece: 'forehand', ref: identity('a'), version: identity('a'), seconds: 1, words: 'this version' };
  assert.equal(JSON.parse(feedbackRow(asked, { person: 'one' }).params[2]).ref, identity('a'));
  assert.throws(() => feedbackRow({ ...asked, ref: 'one;two' }, { person: 'one' }), /ref is a ref name/);
});

