import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { ALL_VERSION_RUNS_SQL, COMMENTS_OF_PIECE_SQL, FEEDBACK_OF_PIECE_SQL, FEEDBACK_SQL, PIECES_SQL, VERSION_SQL,
  clientAccessFor, feedbackRow, notePreviewOf, passChecker, sendFile, stagesOf, startPlayer } from '../do-work/play-an-edit.mjs';
import { prepared } from './prepared.mjs';

const identity = c => `1f:${c.repeat(64)}`;
const binding = { client: 'client-a', database: 'client_a', team: 'team-a' };
const origin = 'https://review.example.test';
const pair = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'test-key' };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = (payload, key = pair.privateKey) => {
  const body = `${b64({ alg: 'EdDSA', kid: 'test-key' })}.${b64(payload)}`;
  return `Bearer ${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`;
};
const member = () => ({ sub: 'user-a', email: 'member@example.test', emailVerified: true,
  iss: origin, aud: origin, exp: Date.now() / 1000 + 120, team_ids: ['team-a'] });
const checker = () => passChecker({ keys: `${origin}/api/auth/jwks`, issuer: origin, audience: origin, teamClaim: 'team_ids' }, async () => ({ keys: [jwk] }));
const comment = { client_id: 'comment-00000001', piece: 'p', ref: 'main', version: identity('a'), seconds: 1.25, words: 'At this moment' };
const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [{ id: 'one', kind: 'clip', source: 'a.mp4', in: 0, out: 1, frames: 30 }] } });

async function fixture(clientAccess = binding, budgetBytes = null, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'player-client-access-'));
  const cache = join(root, 'p', 'preview-cache');
  const calls = [], writes = [];
  const reads = {
    readHead: ({ database, piece, ref }) => {
      calls.push({ database, piece, ref });
      if (database !== 'client_a' || piece !== 'p') throw new Error(`The configured database has no version for project_folder:${piece}.`);
      return { thing: `project_folder:${piece}`, ref, head: identity('a'), generation: 1,
        parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) };
    },
    readSmall: () => Buffer.from(edit),
    startStream: async () => ({ address: value => value, stop() {} }),
    preparePreview: prepared(async () => {
      const out = join(cache, 'preview.mp4'); writeFileSync(out, '0123456789');
      return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 10, mbps: 0.1 };
    }),
    ask: async (database, sql, params) => {
      calls.push({ database, sql, params });
      if (sql === VERSION_SQL && database === 'client_a' && params[0] === 'project_folder:p' && params[1] === identity('a')) {
        return [{ id: identity('a'), note: {}, made_at: '2026-01-01T00:00:00Z' }];
      }
      return [];
    },
    listen: () => ({ stop() {} }),
    write: async (database, sql, params) => {
      writes.push({ database, sql, params });
      return [{ id: params[0], kept_at: '2026-01-01T00:00:00Z', matches: true }];
    },
    ...overrides,
  };
  const served = await startPlayer({ database: 'client_a', piece: 'p', cache, feedbackDatabase: 'shared_comments',
    passCheck: checker(), clientAccess, budgetBytes }, reads);
  return { ...served, calls, writes, root, cache, async close() {
    served.server.closeAllConnections();
    await new Promise(resolve => served.server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  } };
}

test('a client binding cannot silently omit its team, point at another database, or use a header as membership', async () => {
  assert.equal(clientAccessFor(null, 'client_a'), null, 'unconfigured deployments keep their existing mode');
  assert.deepEqual(clientAccessFor(binding, 'client_a'), { ...binding, team_claim: 'team_ids' });
  for (const value of [{}, [], false, { ...binding, client: '' }, { ...binding, team: '' },
    { ...binding, team: ' team-a' }, { ...binding, database: 'client_b' }, { ...binding, team_claim: '' }, { ...binding, teams: ['team-a'] }]) {
    assert.throws(() => clientAccessFor(value, 'client_a'));
  }
  await assert.rejects(startPlayer({ database: 'client_a', clientAccess: binding }), /signed pass checker/);
  await assert.rejects(startPlayer({ database: 'client_a', clientAccess: binding, passCheck: checker(), personHeader: 'x-person' }), /without a person header/);
  const cache = mkdtempSync(join(tmpdir(), 'unowned-player-start-'));
  try {
    mkdirSync(join(cache, 'heads')); writeFileSync(join(cache, 'heads', 'preserve'), 'existing head');
    await assert.rejects(startPlayer({ database: 'client_a', clientAccess: binding, passCheck: checker(), piece: 'foreign', cache },
      { readHead: async () => { throw new Error('no owned version'); } }), /no owned version/);
    assert.equal(readFileSync(join(cache, 'heads', 'preserve'), 'utf8'), 'existing head', 'startup proves ownership before removing cached heads');
  } finally { rmSync(cache, { recursive: true, force: true }); }
});

test('every HTTP, media, feedback and event route refuses unsigned and other-client requests before reading or writing', async () => {
  const f = await fixture();
  try {
    const paths = ['', 'access.json', 'home.json', 'plan.json', 'versions.json', 'feedback.json', 'look.css', 'stages.js', 'stages.css',
      `progress.json?version=${identity('a')}`, `stages.json?version=${identity('a')}`, 'final.mp4', 'tile.mp4', 'still.jpg',
      'preview.mp4', 'm/deadbeef-0', 'export.json?run=1-2-workflow_export', 'events', 'home-events'];
    const before = f.calls.length;
    for (const path of paths) {
      const unsigned = await fetch(f.url + path, { headers: { 'X-Signed-In-Email': 'member@example.test', 'X-Team-Ids': 'team-a' } });
      assert.equal(unsigned.status, 401, path); await unsigned.text();
      const foreign = await fetch(f.url + path, { headers: { Authorization: token({ ...member(), team_ids: ['team-b'] }) } });
      assert.equal(foreign.status, 403, path); await foreign.text();
    }
    for (const path of ['feedback', 'head', 'export']) {
      const denied = await fetch(f.url + path, { method: 'POST', headers: { Authorization: token({ ...member(), team_ids: [] }) }, body: JSON.stringify(comment) });
      assert.equal(denied.status, 403, path); await denied.text();
    }
    assert.equal(f.calls.length, before, 'denied requests do not read client data');
    assert.equal(f.writes.length, 0, 'denied requests write no comment or action');
  } finally { await f.close(); }
});

// A screen whose access the player admits is still drawn in the sidebar only from a sidebar list its offer names
// (reported 2:08 PM CST Dec 16 2026: "i dont see a review or teleprompter ... in the sidebar for my account").
test('Review and Teleprompter each name a sidebar list that exists', () => {
  const part = JSON.parse(readFileSync(new URL('../part.json', import.meta.url), 'utf8'));
  const sidebar = JSON.parse(readFileSync(new URL('../../organize-the-sidebar/show/workspace/surfaces.json', import.meta.url), 'utf8'));
  const lists = new Set(sidebar.sidebar_collections.map(list => list.id));
  const surfaces = part.offers.map(offer => offer.screen?.surface).filter(Boolean);
  for (const id of ['video.review', 'video.prompt']) {
    const surface = surfaces.find(one => one.surface_id === id);
    assert.ok(surface, `${id} is offered`);
    assert.ok(lists.has(surface.sidebar_collection), `${id} sits in a sidebar list (${surface.sidebar_collection})`);
  }
});

test('screen access reports the admitted program scope without reading content', async () => {
  for (const [scope, expected] of [[binding, ['video.review']], [null, ['video.review','video.prompt']]]) {
    const f = await fixture(scope);
    try {
      const before = f.calls.length;
      const answer = await fetch(f.url + 'access.json', {headers:{Authorization:token(member())}});
      assert.equal(answer.status, 200);
      assert.equal(answer.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await answer.json(), {access_refs:expected});
      assert.equal(f.calls.length,before);
    } finally { await f.close(); }
  }
});

test('a current signed member plays and comments only in the configured database and preserves the exact feedback scope', async () => {
  const f = await fixture();
  try {
    const headers = { Authorization: token(member()) };
    const page = await fetch(f.url, { headers }); assert.equal(page.status, 200); await page.text();
    const media = await fetch(f.url + 'preview.mp4?database=client_b&client=client-b', { headers: { ...headers, Range: 'bytes=2-5' } });
    assert.equal(media.status, 206); assert.equal(await media.text(), '2345');
    const kept = await fetch(f.url + 'feedback', { method: 'POST', headers, body: JSON.stringify({ ...comment, client: 'client-b', database: 'client_b', person: 'someone-else' }) });
    assert.equal(kept.status, 200); await kept.text();
    const source = JSON.parse(f.writes[0].params[2]);
    assert.equal(source.sender, 'member@example.test'); assert.equal(source.client, 'client-a'); assert.equal(source.database, 'client_a');
    assert.equal(source.version, comment.version); assert.equal(source.seconds, 1.25);
    const wrong = await fetch(f.url + 'feedback', { method: 'POST', headers, body: JSON.stringify({ ...comment, version: identity('b') }) });
    assert.equal(wrong.status, 404); await wrong.text();
    assert.equal(f.writes.length, 1, 'a foreign or unknown version is never written to shared comments');
    assert.ok(f.calls.every(call => call.database === 'client_a'), 'request parameters never select another data store');
  } finally { await f.close(); }
});

test('expired, not-yet-valid, forged, wrongly addressed and malformed passes cannot enter a client deployment', async () => {
  const f = await fixture();
  try {
    const good = member();
    for (const payload of [{ ...good, exp: 1 }, { ...good, nbf: Date.now() / 1000 + 120 }, { ...good, nbf: 'tomorrow' },
      { ...good, iss: 'https://other.example.test' }, { ...good, aud: 'another-service' },
      { ...good, sub: null }, { ...good, team_ids: 'team-a' }, { ...good, team_ids: [null] }, null]) {
      const answer = await fetch(f.url, { headers: { Authorization: token(payload) } });
      assert.equal(answer.status, 401); await answer.text();
    }
    const forged = await fetch(f.url, { headers: { Authorization: token(good, stranger.privateKey) } });
    assert.equal(forged.status, 401); await forged.text();
    const { team_ids, ...newSignup } = good;
    for (const payload of [newSignup, { ...good, team_ids: [] }]) {
      const answer = await fetch(f.url, { headers: { Authorization: token(payload) } });
      assert.equal(answer.status, 403, 'a new signup does not gain client access'); await answer.text();
    }
  } finally { await f.close(); }
});

test('warm sibling preview and still caches cannot bypass client database ownership', async () => {
  for (const clientAccess of [binding, null]) {
    const f = await fixture(clientAccess);
    try {
      const foreign = join(f.root, 'foreign', 'preview-cache');
      mkdirSync(foreign, { recursive: true });
      const preview = join(foreign, 'flat-secret.mp4');
      writeFileSync(preview, 'foreign private video');
      notePreviewOf(foreign, identity('b'), preview);
      writeFileSync(join(foreign, `still-${identity('b').replace(':', '-')}.jpg`), 'foreign private still');
      const headers = { Authorization: token(member()) };
      for (const path of ['tile.mp4', 'still.jpg']) {
        const answer = await fetch(`${f.url}${path}?piece=foreign&head=${identity('b')}`, { headers });
        assert.equal(answer.status, clientAccess ? 404 : 200, `${path}: the optional strict boundary preserves legacy mode`);
        const bytes = await answer.text();
        if (clientAccess) assert.doesNotMatch(bytes, /foreign private/);
        else assert.match(bytes, /foreign private/);
      }
      const own = join(f.cache, 'flat-own.mp4');
      writeFileSync(own, 'own playable video'); notePreviewOf(f.cache, identity('a'), own);
      writeFileSync(join(f.cache, `still-${identity('a').replace(':', '-')}.jpg`), 'own still');
      for (const path of ['tile.mp4', 'still.jpg']) {
        const answer = await fetch(`${f.url}${path}?piece=p&head=${identity('a')}`, { headers });
        assert.equal(answer.status, 200); assert.match(await answer.text(), /own/);
      }
    } finally { await f.close(); }
  }
});

test('an admitted event stream ends when its signed team membership expires', async () => {
  const f = await fixture();
  try {
    for (const path of ['events', 'home-events']) {
      const answer = await fetch(f.url + path, { headers: { Authorization: token({ ...member(), exp: (Date.now() + 500) / 1000 }) }, signal: AbortSignal.timeout(3000) });
      assert.equal(answer.status, 200);
      const reader = answer.body.getReader();
      assert.equal((await reader.read()).done, false);
      assert.equal((await reader.read()).done, true, 'no open-ended subscription survives the pass');
    }
  } finally { await f.close(); }
});

test('protected final ranges are not browser-cached across account changes, while legacy identity caching stays intact', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'client-final-range-'));
  const final = join(directory, 'final.mp4'); writeFileSync(final, '0123456789');
  let upstreamReads = 0;
  const upstream = createServer((request, response) => { upstreamReads++; sendFile(request, response, final); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    for (const clientAccess of [binding, null]) {
      const f = await fixture(clientAccess, null, {
        ask: async (_database, sql) => sql === PIECES_SQL ? [{ piece: 'p', head: identity('a'), generation: 1, done: true, final: identity('f') }] : [],
        startStream: async () => ({ address: () => `http://127.0.0.1:${upstream.address().port}/final.mp4`, stop() {} }),
      });
      try {
        const url = `${f.url}final.mp4?piece=p&final=${identity('f')}`;
        const answer = await fetch(url, { headers: { Authorization: token(member()), Range: 'bytes=2-5' } });
        assert.equal(answer.status, 206); assert.equal(await answer.text(), '2345');
        assert.equal(answer.headers.get('cache-control'), clientAccess ? 'no-store' : 'private, max-age=31536000, immutable');
        if (clientAccess) {
          const before = upstreamReads;
          const changed = await fetch(url, { headers: { Authorization: token({ ...member(), team_ids: ['team-b'] }) } });
          assert.equal(changed.status, 403); await changed.text();
          assert.equal(upstreamReads, before, 'an account switch cannot reach the upstream media');
        }
      } finally { await f.close(); }
    }
  } finally { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); rmSync(directory, { recursive: true, force: true }); }
});

test('an unowned piece cannot create or evict a sibling cache through a preview, plan or event request', async () => {
  const f = await fixture(binding, 1000);
  try {
    const foreign = join(f.root, 'foreign', 'preview-cache');
    mkdirSync(foreign, { recursive: true });
    const saved = join(foreign, 'flat-private.mp4');
    const bytes = Buffer.alloc(4096, 7); writeFileSync(saved, bytes);
    for (const piece of ['foreign', 'not-created']) {
      for (const path of ['plan.json', 'preview.mp4', 'events']) {
        const answer = await fetch(`${f.url}${path}?piece=${piece}`, { headers: { Authorization: token(member()) } });
        assert.equal(answer.status, 500, 'the existing head reader reports the missing owned version'); await answer.text();
        assert.deepEqual(readFileSync(saved), bytes, 'a denied load cannot run cache eviction');
        assert.equal(existsSync(join(f.root, 'not-created')), false, 'a denied load cannot create a cache');
      }
    }
  } finally { await f.close(); }
});

test('real shared comment SQL isolates identical piece names, binds retries to the client, and preserves legacy mode', async () => {
  const db = new PGlite();
  try {
    await db.exec('create table seeds (id text primary key, words text not null, came_from jsonb not null, at timestamptz, kept_at timestamptz)');
    const scopes = [binding, { client: 'client-b', database: 'client_b', team: 'team-b' }, null];
    for (const [index, clientAccess] of scopes.entries()) {
      const row = feedbackRow({ ...comment, client_id: `comment-scope-${index}` }, { person: 'member@example.test', clientAccess });
      await db.query(FEEDBACK_SQL, row.params);
    }
    for (const query of [FEEDBACK_OF_PIECE_SQL, COMMENTS_OF_PIECE_SQL]) {
      assert.deepEqual((await db.query(query, ['p', 'client_a', 'client-a'])).rows.map(row => row.id), ['review:comment-scope-0']);
      assert.deepEqual((await db.query(query, ['p', 'client_b', 'client-b'])).rows.map(row => row.id), ['review:comment-scope-1']);
      assert.equal((await db.query(query, ['p', 'client_b', 'client-a'])).rows.length, 0);
      assert.equal((await db.query(query, ['p', null, null])).rows.length, 3, 'old deployments still read their existing comments');
    }
    const changed = feedbackRow({ ...comment, client_id: 'comment-scope-0' }, { person: 'member@example.test', clientAccess: scopes[1] });
    assert.equal((await db.query(FEEDBACK_SQL, changed.params)).rows[0].matches, false, 'same retry id cannot cross client scope');
  } finally { await db.close(); }
});

test('client progress includes only runs named by that client database, not another client with the same piece name', async () => {
  const run = id => ({ run_id: id, workflow: 'workflow:make-a-piece', status: 'waiting', started_at: '2026-01-01T00:00:00Z', request: 'project_folder:p' });
  const ask = async (_database, sql) => {
    if (sql === VERSION_SQL) return [{ id: identity('a'), note: {}, made_at: '2026-01-01T00:00:00Z' }];
    if (sql === ALL_VERSION_RUNS_SQL) return [{ r: '1-2-workflow_make-a-piece' }];
    if (sql.startsWith('with named as')) return [{ data: { runs: [run('1-2-workflow_make-a-piece'), run('3-4-workflow_make-a-piece')], statuses: [], definitions: [], answered: [] } }];
    if (sql.startsWith('with scoped_tasks')) return [{ data: { tasks: [] } }];
    return [];
  };
  const own = await stagesOf({ database: 'client_a', runsDatabase: 'shared_runs', piece: 'p', version: identity('a'), clientAccess: binding }, ask);
  assert.ok(own.tasks.some(row => row.id === 'run:1-2-workflow_make-a-piece'));
  assert.ok(!own.tasks.some(row => row.id === 'run:3-4-workflow_make-a-piece'));
});
