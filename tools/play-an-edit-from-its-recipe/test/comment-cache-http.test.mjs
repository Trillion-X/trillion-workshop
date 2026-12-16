import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { ALL_VERSION_RUNS_SQL, COMMENTS_OF_PIECE_SQL, EDIT_RUNS_SQL, FEEDBACK_OF_PIECE_SQL,
  FEEDBACK_SQL, VERSION_SQL, VERSIONS_SQL, passChecker, startPlayer } from '../do-work/play-an-edit.mjs';
import { prepared } from './prepared.mjs';

const identity = letter => '1f:' + letter.repeat(64);
const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [{ id: 'one', kind: 'clip', source: 'fixture.mp4', in: 0, out: 1, frames: 30 }] } });
const versions = [identity('a'), identity('b')];
const comment = { client_id: 'saved-cache-comment-0001', piece: 'p', ref: 'main', version: versions[0], seconds: 0.5, words: 'This exact saved moment' };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

async function fixture(strict = false) {
  const db = new PGlite();
  await db.exec('create table seeds (id text primary key, words text, came_from jsonb, at timestamptz, kept_at timestamptz)');
  const root = mkdtempSync(join(tmpdir(), 'player-comment-cache-'));
  const cache = join(root, 'p', 'preview-cache');
  const counts = new Map(), held = new Map();
  const f = { db, counts, writes: 0, loads: 0, reply: null };
  const at = '2026-12-12T20:00:00Z';
  const readHead = ({ piece, ref }) => ({ thing: 'project_folder:' + piece, ref, head: identity('a'), generation: 1,
    parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) });
  const reads = {
    readHead, readSmall: () => Buffer.from(edit),
    startStream: async () => ({ address: value => value, stop() {} }),
    preparePreview: prepared(async () => {
      f.loads++;
      const out = join(cache, 'preview.mp4'); writeFileSync(out, 'fixture');
      return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 7, mbps: 0.1 };
    }),
    listen: () => ({ stop() {} }),
    ask: async (database, sql, params) => {
      if (sql === VERSION_SQL) return versions.includes(params[1]) && ['project_folder:p', 'project_folder:p-other'].includes(params[0])
        ? [{ id: params[1], note: {}, made_at: at }] : [];
      if (sql === VERSIONS_SQL) return versions.map((id, generation) => ({ id, generation, note: {}, made_at: at }));
      if (sql === EDIT_RUNS_SQL || sql === ALL_VERSION_RUNS_SQL) return [];
      if (sql.startsWith('with named as')) return [{ data: { runs: [], definitions: [], answered: [], statuses: [
        { name: 'Done', mark: 'done', counts_as_done: true, closed: true, place: 1 },
        { name: 'In progress', mark: 'working', counts_as_done: false, closed: false, place: 2 },
      ] } }];
      if (sql === FEEDBACK_OF_PIECE_SQL || sql === COMMENTS_OF_PIECE_SQL) {
        assert.equal(database, 'fixture_comments');
        const key = (sql === FEEDBACK_OF_PIECE_SQL ? 'progress' : 'stages') + ':' + params[0];
        counts.set(key, (counts.get(key) ?? 0) + 1);
        // Execute the actual scoped reader SQL, taking its snapshot before a deliberately held response.
        const rows = (await db.query(sql, params)).rows;
        const pending = held.get(key);
        if (pending) { held.delete(key); pending.started.resolve(); await pending.finish.promise; }
        return rows;
      }
      throw new Error('Unexpected read: ' + sql);
    },
    write: async (database, sql, params) => {
      assert.equal(database, 'fixture_comments'); assert.equal(sql, FEEDBACK_SQL); f.writes++;
      // Keep the production idempotent INSERT/conflict check; only its returned acknowledgment may be faulted.
      const rows = (await db.query(sql, params)).rows;
      return f.reply ? f.reply(rows) : rows;
    },
  };
  const pair = generateKeyPairSync('ed25519'), origin = 'https://review.example.test';
  const token = team => {
    const body = [{ alg: 'EdDSA', kid: 'cache-fixture' }, { sub: 'fixture-user', email: 'member@example.test', emailVerified: true,
      iss: origin, aud: origin, exp: Date.now() / 1000 + 120, team_ids: [team] }]
      .map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
    return `Bearer ${body}.${sign(null, Buffer.from(body), pair.privateKey).toString('base64url')}`;
  };
  const headers = strict ? { Authorization: token('fixture-team') } : { 'x-fixture-person': 'member@example.test' };
  const access = strict ? { clientAccess: { client: 'fixture-client', database: 'fixture_client', team: 'fixture-team' },
    passCheck: passChecker({ keys: origin + '/api/auth/jwks', issuer: origin, audience: origin, teamClaim: 'team_ids' },
      async () => ({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'cache-fixture' }] })) }
    : { personHeader: 'x-fixture-person' };
  const served = await startPlayer({ database: 'fixture_client', piece: 'p', cache,
    feedbackDatabase: 'fixture_comments', runsDatabase: 'fixture_runs', ...access }, reads);
  f.post = async (body = comment, extraHeaders = headers) => {
    const answer = await fetch(served.url + 'feedback', { method: 'POST', headers: extraHeaders, body: JSON.stringify(body) });
    return { status: answer.status, body: await answer.json() };
  };
  f.read = async (kind, piece = 'p', version = versions[0]) => {
    const answer = await fetch(served.url + kind + '.json?' + new URLSearchParams({ piece, version }), { headers });
    return { status: answer.status, body: await answer.json() };
  };
  f.hold = kind => {
    const value = { started: deferred(), finish: deferred() };
    held.set(kind + ':p', value); return value;
  };
  f.foreignHeaders = { Authorization: token('foreign-team') };
  f.close = async () => {
    served.server.closeAllConnections(); await new Promise(resolve => served.server.close(resolve));
    await db.close(); rmSync(root, { recursive: true, force: true });
  };
  return f;
}

const commentsIn = (kind, result) => kind === 'progress' ? result.body.feedback
  : result.body.tasks.filter(task => task.id.startsWith('comment:'));

for (const strict of [false, true]) test(`an exact comment ACK refreshes all warmed versions of its piece in ${strict ? 'signed client' : 'legacy'} mode`, async () => {
  const f = await fixture(strict);
  try {
    if (strict) await f.db.query('insert into seeds values ($1,$2,$3,$4,$4)', ['foreign-comment', 'Private other-client words',
      { piece: 'p', version: versions[0], seconds: 0.5, client: 'other-client', database: 'other_client' }, '2026-12-12T20:00:00Z']);
    for (const kind of ['progress', 'stages']) {
      for (const version of versions) assert.equal(commentsIn(kind, await f.read(kind, 'p', version)).length, 0);
      assert.equal(commentsIn(kind, await f.read(kind, 'p-other')).length, 0);
    }
    const saved = await f.post();
    assert.equal(saved.status, 200); assert.equal(saved.body.id, 'review:' + comment.client_id);
    for (const kind of ['progress', 'stages']) {
      for (const version of versions) {
        const read = await f.read(kind, 'p', version);
        assert.equal(read.status, 200);
        const comments = commentsIn(kind, read);
        assert.equal(comments.length, 1, kind + ' cannot reuse the pre-save response');
        assert.match(comments[0].id, new RegExp(comment.client_id + '$'));
        if (kind === 'progress') assert.deepEqual([comments[0].version, comments[0].seconds], [comment.version, 0.5]);
        else assert.equal(comments[0].title, comment.words);
      }
      assert.equal(commentsIn(kind, await f.read(kind, 'p-other')).length, 0);
      assert.equal(f.counts.get(kind + ':p'), 4, 'both viewed versions read the updated piece-wide comments');
      assert.equal(f.counts.get(kind + ':p-other'), 1, 'a similarly named other piece keeps its cache');
    }
    assert.equal(f.loads, 1, 'refreshing comments does not prepare another preview');
    if (strict) {
      const denied = await f.post({ ...comment, client_id: 'foreign-cache-comment' }, f.foreignHeaders);
      assert.equal(denied.status, 403);
      await f.read('progress'); assert.equal(f.counts.get('progress:p'), 4);
      assert.equal(f.writes, 1, 'other-team input cannot store a comment or invalidate the admitted client cache');
    }
  } finally { await f.close(); }
});

test('unconfirmed writes and conflicts leave caches alone; the exact retry stores one comment and then refreshes', async () => {
  const f = await fixture();
  try {
    for (const kind of ['progress', 'stages']) assert.equal(commentsIn(kind, await f.read(kind)).length, 0);
    f.reply = () => { throw new Error('The acknowledgment was lost after storage'); };
    assert.equal((await f.post()).status, 500);
    f.reply = () => [];
    assert.equal((await f.post()).status, 502);
    f.reply = rows => [{ ...rows[0], id: 'review:another-comment' }];
    assert.equal((await f.post()).status, 502);
    f.reply = null;
    assert.equal((await f.post({ ...comment, words: 'A conflicting payload' })).status, 409);
    assert.equal((await f.post({ ...comment, seconds: -1 })).status, 400);
    for (const kind of ['progress', 'stages']) {
      assert.equal(commentsIn(kind, await f.read(kind)).length, 0);
      assert.equal(f.counts.get(kind + ':p'), 1, 'only an exact confirmation can invalidate this cache');
    }
    const retry = await f.post();
    assert.equal(retry.status, 200); assert.equal(retry.body.id, 'review:' + comment.client_id);
    for (const kind of ['progress', 'stages']) assert.equal(commentsIn(kind, await f.read(kind)).length, 1);
    const kept = (await f.db.query('select id,words,came_from from seeds')).rows;
    assert.equal(kept.length, 1); assert.equal(kept[0].words, comment.words);
    assert.deepEqual([kept[0].came_from.version, kept[0].came_from.seconds], [comment.version, comment.seconds]);
  } finally { await f.close(); }
});

for (const kind of ['progress', 'stages']) for (const fails of [false, true]) {
  test(`a pre-save ${kind} read that ${fails ? 'fails' : 'finishes'} late cannot replace or evict the post-ACK cache`, async () => {
    const f = await fixture();
    const pending = f.hold(kind);
    let old, freshRead, deadline;
    try {
      old = f.read(kind); await pending.started.promise;
      assert.equal((await f.post()).status, 200);
      freshRead = f.read(kind);
      const fresh = await Promise.race([freshRead, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('The post-ACK read still waits on the pre-save cache entry')), 2000);
      })]);
      clearTimeout(deadline);
      assert.equal(fresh.status, 200); assert.equal(commentsIn(kind, fresh).length, 1);
      if (fails) pending.finish.reject(new Error('Old read failed after its successor'));
      else pending.finish.resolve();
      const previous = await old;
      assert.equal(previous.status, fails ? 500 : 200);
      if (!fails) assert.equal(commentsIn(kind, previous).length, 0, 'the original caller owns its older read; it never becomes the new cache');
      const stillFresh = await f.read(kind);
      assert.equal(stillFresh.status, 200); assert.equal(commentsIn(kind, stillFresh).length, 1);
      assert.equal(f.counts.get(kind + ':p'), 2, 'the superseded read cannot delete the successor cache');
    } finally {
      clearTimeout(deadline);
      pending.finish.resolve(); await Promise.all([old, freshRead].filter(Boolean));
      await f.close();
    }
  });
}
