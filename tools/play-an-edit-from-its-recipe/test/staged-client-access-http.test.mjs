import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import {
  ALL_VERSION_RUNS_SQL, CHECKS_SQL, COMMENTS_OF_PIECE_SQL, EDIT_RUNS_SQL,
  FEEDBACK_OF_PIECE_SQL, FEEDBACK_SQL, FINAL_OF_PIECE_SQL, PIECES_SQL,
  VERSION_CHOICES_SQL, VERSION_SQL, VERSIONS_SQL,
  clientAccessFor, feedbackRow, notePreviewOf, passChecker, sendFile, startPlayer,
} from '../do-work/play-an-edit.mjs';

// Every identity, key, account, database and media byte in this file is synthetic.
// Only loopback HTTP servers and an in-process PostgreSQL fixture are used.
const identity = letter => `1f:${letter.repeat(64)}`;
const binding = { client: 'client-a', database: 'client_a', team: 'team-a' };
const foreignBinding = { client: 'client-b', database: 'client_b', team: 'team-b' };
const origin = 'https://review.example.test';
const pair = generateKeyPairSync('ed25519');
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'staged-test-key' };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const sourceHash = hash(readFileSync(new URL('../do-work/play-an-edit.mjs', import.meta.url)));
const signPass = payload => {
  const body = `${b64({ alg: 'EdDSA', kid: jwk.kid })}.${b64(payload)}`;
  return `Bearer ${body}.${sign(null, Buffer.from(body), pair.privateKey).toString('base64url')}`;
};
const owner = (teams = [], other = {}) => ({ sub: 'synthetic-owner', email: 'owner@example.test', emailVerified: true,
  iss: origin, aud: origin, exp: Date.now() / 1000 + 120, team_ids: teams, ...other });
const checker = (admit = ['owner@example.test']) => passChecker({ keys: `${origin}/api/auth/jwks`,
  issuer: origin, audience: origin, admit, teamClaim: 'team_ids' }, async () => ({ keys: [jwk] }));
const checkPath = path => `${path}${path.includes('?') ? '&' : '?'}__review_client_access_check=1`;
const comment = { client_id: 'staged-comment-00001', piece: 'p', ref: 'main', version: identity('a'),
  seconds: 0.5, words: 'Synthetic timed feedback' };
const at = '2026-12-12T20:00:00Z';

async function fixture({ mode = 'staged', comments = false, media = false, overrides = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'player-staged-http-'));
  const cache = join(root, 'p', 'preview-cache');
  const layer = join(root, 'synthetic-layer.png');
  if (media) writeFileSync(layer, 'own synthetic layer bytes');
  const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
    spine: { segments: [{ id: 'one', kind: 'clip', source: 'fixture.mp4', in: 0, out: 1, frames: 30 }] },
    ...(media ? { image_overlays: [{ image_path: layer, start: 0, end: 1 }] } : {}),
  });
  const calls = [], writes = [], counts = new Map();
  const db = comments ? new PGlite() : null;
  if (db) await db.exec('create table seeds (id text primary key, words text, came_from jsonb, at timestamptz, kept_at timestamptz)');
  const reads = {
    readHead: ({ database, piece, ref }) => {
      calls.push({ type: 'head', database, piece, ref });
      if (database !== binding.database || piece !== 'p') throw new Error('No version belongs to that piece in the configured client database.');
      return { thing: 'project_folder:p', ref, head: identity('a'), generation: 1, parent: null,
        parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) };
    },
    readSmall: () => Buffer.from(edit),
    startStream: async () => ({ address: value => value, stop() {} }),
    previewSegments: async ({ cache: target }) => {
      const out = join(target, 'preview.mp4'); writeFileSync(out, '0123456789');
      return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 10, mbps: 0.1 };
    },
    listen: () => ({ stop() {} }),
    ask: async (database, sql, params) => {
      calls.push({ type: 'sql', database, sql, params });
      if (sql === VERSION_SQL) {
        assert.equal(database, binding.database);
        return params[0] === 'project_folder:p' && params[1] === identity('a')
          ? [{ id: identity('a'), note: {}, made_at: at }] : [];
      }
      if (sql === VERSIONS_SQL || sql === VERSION_CHOICES_SQL) {
        assert.equal(database, binding.database);
        return params[0] === 'project_folder:p' ? [{ id: identity('a'), generation: 1, note: {}, made_at: at }] : [];
      }
      if (sql === PIECES_SQL) {
        assert.equal(database, binding.database);
        return [{ piece: 'p', head: identity('a'), generation: 1, done: true, final: identity('f') }];
      }
      if (sql === FINAL_OF_PIECE_SQL) { assert.equal(database, binding.database); return []; }
      if ([EDIT_RUNS_SQL, ALL_VERSION_RUNS_SQL, CHECKS_SQL].includes(sql)) {
        assert.equal(database, binding.database); return [];
      }
      if (sql.startsWith('with named as')) {
        assert.equal(database, 'shared_runs');
        return [{ data: { runs: [], definitions: [], answered: [], statuses: [
          { name: 'Done', mark: 'done', counts_as_done: true, closed: true, place: 1 },
          { name: 'In progress', mark: 'working', counts_as_done: false, closed: false, place: 2 },
        ] } }];
      }
      if (sql === FEEDBACK_OF_PIECE_SQL || sql === COMMENTS_OF_PIECE_SQL) {
        assert.equal(database, 'shared_comments');
        assert.ok(db, 'this request must use the real shared-comment SQL fixture');
        const key = sql === FEEDBACK_OF_PIECE_SQL ? 'progress' : 'stages';
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return (await db.query(sql, params)).rows;
      }
      throw new Error('Unexpected fixture read: ' + sql);
    },
    write: async (database, sql, params) => {
      assert.equal(database, 'shared_comments'); assert.equal(sql, FEEDBACK_SQL);
      assert.ok(db, 'this request must use the real feedback storage fixture');
      writes.push({ database, sql, params });
      return (await db.query(sql, params)).rows;
    },
    ...overrides,
  };
  const access = mode === 'staged' ? { stagedClientAccess: binding }
    : mode === 'active' ? { clientAccess: binding } : {};
  let served;
  try {
    served = await startPlayer({ database: binding.database, piece: 'p', cache,
      feedbackDatabase: 'shared_comments', runsDatabase: 'shared_runs', passCheck: checker(), ...access }, reads);
  } catch (error) {
    if (db) await db.close(); rmSync(root, { recursive: true, force: true }); throw error;
  }
  return { ...served, root, cache, calls, writes, counts, db,
    async request(path, { payload = owner(), headers = {}, ...options } = {}) {
      const response = await fetch(served.url + path, { ...options,
        headers: { ...(payload === null ? {} : { Authorization: signPass(payload) }), ...headers } });
      const text = await response.text();
      return { status: response.status, headers: response.headers, text,
        json: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null };
    },
    async seed(clientAccess, clientId, words = clientId) {
      const row = feedbackRow({ ...comment, client_id: clientId, words }, { person: 'owner@example.test', clientAccess });
      await db.query(FEEDBACK_SQL, row.params);
      return row.id;
    },
    async close() {
      served.server.closeAllConnections(); await new Promise(resolve => served.server.close(resolve));
      if (db) await db.close(); rmSync(root, { recursive: true, force: true });
    },
  };
}

const commentIds = (kind, value) => kind === 'progress' ? value.feedback.map(row => row.id)
  : value.tasks.filter(row => row.id.startsWith('comment:')).map(row => row.id.slice('comment:'.length));

test('staging requires the existing verified-email admission and proves ownership before cache changes', async () => {
  const admitted = checker();
  assert.equal(admitted.hasEmailAdmission, true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(admitted, 'hasEmailAdmission'),
    { value: true, writable: false, enumerable: false, configurable: false });
  assert.equal(checker(null).hasEmailAdmission, false);
  assert.equal(checker([]).hasEmailAdmission, false);
  const root = mkdtempSync(join(tmpdir(), 'staged-start-refusal-'));
  const cache = join(root, 'cache'); mkdirSync(join(cache, 'heads'), { recursive: true });
  const kept = join(cache, 'heads', 'preserve'); writeFileSync(kept, 'old working cache');
  let reads = 0;
  const noRead = { readHead: async () => { reads++; throw new Error('No owned version'); } };
  const base = { database: binding.database, piece: 'p', cache, stagedClientAccess: binding };
  try {
    await assert.rejects(startPlayer({ ...base, passCheck: checker(null) }, noRead), /verified-email admission/);
    await assert.rejects(startPlayer({ ...base, passCheck: checker([]) }, noRead), /verified-email admission/);
    await assert.rejects(startPlayer({ ...base, passCheck: admitted, personHeader: 'x-person' }, noRead), /without a person header/);
    await assert.rejects(startPlayer({ ...base, passCheck: admitted, clientAccess: binding }, noRead), /mutually exclusive/);
    assert.equal(reads, 0, 'an invalid admission mode does not inspect or change existing data');
    await assert.rejects(startPlayer({ ...base, passCheck: admitted }, noRead), /No owned version/);
    assert.equal(reads, 1);
    assert.equal(readFileSync(kept, 'utf8'), 'old working cache');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the old admitted owner without a team still opens, plays, and stores correctly scoped timed feedback while staged', async () => {
  const f = await fixture({ comments: true });
  try {
    for (const path of ['', 'home.json', 'plan.json', 'feedback.json']) {
      const answer = await f.request(path);
      assert.equal(answer.status, 200, path);
      assert.equal(answer.headers.get('x-review-client-access-mode'), 'staged');
      assert.equal(answer.headers.get('x-review-client-access-check'), null, 'ordinary access is not falsely called a membership check');
      assert.equal(answer.headers.get('x-review-client-access-binding'), hash(JSON.stringify(clientAccessFor(binding, binding.database))));
      assert.equal(answer.headers.get('x-review-player-source'), sourceHash);
      assert.equal(answer.headers.get('x-review-client-access-account'), hash('synthetic-owner'));
    }
    const media = await f.request('preview.mp4?database=client_b&client=client-b', { headers: { Range: 'bytes=2-5' } });
    assert.equal(media.status, 206); assert.equal(media.text, '2345');
    const saved = await f.request('feedback', { method: 'POST', body: JSON.stringify({ ...comment,
      client: 'client-b', database: 'client_b', person: 'someone-else' }) });
    assert.equal(saved.status, 200); assert.equal(saved.json.id, 'review:' + comment.client_id);
    const row = (await f.db.query('select id,words,came_from from seeds')).rows[0];
    assert.deepEqual([row.came_from.sender, row.came_from.client, row.came_from.database,
      row.came_from.version, row.came_from.seconds], ['owner@example.test', binding.client, binding.database, comment.version, comment.seconds]);
    assert.equal(row.words, comment.words);
    const foreign = await f.request('feedback', { method: 'POST', body: JSON.stringify({ ...comment,
      client_id: 'staged-foreign-version', version: identity('b') }) });
    assert.equal(foreign.status, 404); assert.equal(f.writes.length, 1);
  } finally { await f.close(); }
});

test('the marked candidate requires the actual signed mapped team before every page, cache, media, feedback or stream read', async () => {
  const f = await fixture();
  try {
    const routes = ['', 'home.json', 'plan.json', 'versions.json', 'feedback.json', 'look.css', 'stages.js', 'stages.css',
      `progress.json?piece=p&version=${identity('a')}`, `stages.json?piece=p&version=${identity('a')}`,
      `tile.mp4?piece=foreign&head=${identity('b')}`, `still.jpg?piece=foreign&head=${identity('b')}`,
      'final.mp4', 'preview.mp4', 'm/deadbeef-0', 'events', 'home-events'];
    const before = f.calls.length;
    for (const route of routes) {
      for (const payload of [owner(), owner(['team-b'])]) {
        const denied = await f.request(checkPath(route), { payload,
          headers: { 'X-Team-Ids': 'team-a', 'X-Signed-In-Email': 'owner@example.test' } });
        assert.equal(denied.status, 403, route);
        assert.equal(denied.headers.get('x-review-client-access-check'), null);
      }
    }
    for (const payload of [null, owner(['team-a'], { email: 'other@example.test' }), owner(['team-a'], { emailVerified: false })]) {
      const denied = await f.request(checkPath('home.json'), { payload });
      assert.equal(denied.status, 401); assert.equal(denied.headers.get('x-review-client-access-check'), null);
    }
    assert.equal(f.calls.length, before); assert.equal(f.writes.length, 0);
    for (const method of ['GET', 'HEAD']) {
      const good = await f.request(checkPath(''), { method, payload: owner(['team-a']) });
      assert.equal(good.status, 200); assert.equal(good.headers.get('x-review-client-access-check'), 'passed');
      if (method === 'HEAD') assert.equal(good.text, '');
    }
    const media = await f.request(checkPath('preview.mp4'), { payload: owner(['team-a']), headers: { Range: 'bytes=2-5' } });
    assert.equal(media.status, 206); assert.equal(media.text, '2345');
  } finally { await f.close(); }
});

test('candidate markers cannot write, silently change meaning, or claim an absent binding', async () => {
  const f = await fixture({ comments: true });
  try {
    const before = f.calls.length;
    for (const path of ['feedback', 'head', 'export']) {
      const answer = await f.request(checkPath(path), { method: 'POST', payload: owner(['team-a']), body: JSON.stringify(comment) });
      assert.equal(answer.status, 405, path); assert.equal(answer.headers.get('x-review-client-access-check'), null);
    }
    for (const marker of ['__review_client_access_check=0', '__review_client_access_check=',
      '__review_client_access_check=1&__review_client_access_check=1']) {
      const answer = await f.request('home.json?' + marker, { payload: owner(['team-a']) });
      assert.equal(answer.status, 400); assert.equal(answer.headers.get('x-review-client-access-check'), null);
    }
    assert.equal(f.calls.length, before); assert.equal(f.writes.length, 0);
    assert.equal((await f.db.query('select count(*)::int as n from seeds')).rows[0].n, 0);
  } finally { await f.close(); }
  const old = await fixture({ mode: 'legacy' });
  try {
    const missing = await old.request(checkPath(''), { payload: owner(['team-a']) });
    assert.equal(missing.status, 409); assert.equal(missing.headers.get('x-review-client-access-check'), null);
    assert.equal((await old.request('')).status, 200, 'the unconfigured original access path still works');
  } finally { await old.close(); }
});

test('active membership cannot be bypassed by omitting, changing, duplicating, or spoofing the staging marker', async () => {
  const f = await fixture({ mode: 'active' });
  try {
    const before = f.calls.length;
    for (const suffix of ['', '?__review_client_access_check=1', '?__review_client_access_check=0',
      '?__review_client_access_check=1&__review_client_access_check=1']) {
      const denied = await f.request('home.json' + suffix, { payload: owner(['team-b']),
        headers: { 'X-Review-Client-Access-Check': 'passed', 'X-Team-Ids': 'team-a' } });
      assert.ok([400, 403].includes(denied.status), suffix);
      assert.equal(denied.headers.get('x-review-client-access-check'), null);
    }
    assert.equal(f.calls.length, before);
    for (const suffix of ['', '?__review_client_access_check=1']) {
      const allowed = await f.request('home.json' + suffix, { payload: owner(['team-a']) });
      assert.equal(allowed.status, 200); assert.equal(allowed.headers.get('x-review-client-access-mode'), 'active');
      assert.equal(allowed.headers.get('x-review-client-access-check'), suffix ? 'passed' : null);
    }
  } finally { await f.close(); }
});

for (const candidateFirst of [false, true]) test(`ordinary and candidate ${candidateFirst ? 'candidate-first' : 'owner-first'} reads share only the normalized client cache`, async () => {
  const f = await fixture({ comments: true });
  try {
    const own = await f.seed(binding, 'staged-own-cache-note');
    await f.seed(foreignBinding, 'staged-foreign-cache-note', 'Private other-client words');
    await f.seed({ ...binding, database: 'client_b' }, 'staged-conflicting-database-note');
    await f.seed(null, 'staged-unscoped-cache-note');
    for (const candidate of [candidateFirst, !candidateFirst]) for (const kind of ['progress', 'stages']) {
      let route = `${kind}.json?piece=p&version=${identity('a')}&client=client-b&database=client_b`;
      if (candidate) route = checkPath(route);
      const answer = await f.request(route, { payload: owner(candidate ? ['team-a'] : []) });
      assert.equal(answer.status, 200);
      assert.deepEqual(commentIds(kind, answer.json), [own]);
      assert.doesNotMatch(answer.text, /Private other-client|staged-foreign|staged-conflicting|staged-unscoped/);
    }
    for (const kind of ['progress', 'stages']) assert.equal(f.counts.get(kind), 1, 'both admissions reuse the same already-scoped response');
    const scopedReads = f.calls.filter(call => [FEEDBACK_OF_PIECE_SQL, COMMENTS_OF_PIECE_SQL].includes(call.sql));
    assert.ok(scopedReads.length >= 2);
    assert.ok(scopedReads.every(call => JSON.stringify(call.params) === JSON.stringify(['p', binding.database, binding.client])));
    const saved = await f.request('feedback', { method: 'POST', body: JSON.stringify(comment) });
    assert.equal(saved.status, 200);
    for (const kind of ['progress', 'stages']) {
      const answer = await f.request(checkPath(`${kind}.json?piece=p&version=${identity('a')}`), { payload: owner(['team-a']) });
      assert.equal(answer.status, 200); assert.deepEqual(new Set(commentIds(kind, answer.json)), new Set([own, saved.json.id]));
      assert.equal(f.counts.get(kind), 2, 'confirmed ordinary-owner feedback invalidates the same scoped candidate cache');
    }
  } finally { await f.close(); }
});

test('a shared feedback retry id belonging to another client cannot be rebound by the staged owner', async () => {
  const f = await fixture({ comments: true });
  try {
    await f.seed(foreignBinding, comment.client_id, comment.words);
    const before = (await f.db.query('select to_jsonb(seeds) as row from seeds')).rows;
    const conflict = await f.request('feedback', { method: 'POST', body: JSON.stringify(comment) });
    assert.equal(conflict.status, 409);
    assert.deepEqual((await f.db.query('select to_jsonb(seeds) as row from seeds')).rows, before,
      'the actual idempotent SQL preserves the entire other-client row');
    const own = { ...comment, client_id: 'staged-own-new-comment' };
    assert.equal((await f.request('feedback', { method: 'POST', body: JSON.stringify(own) })).status, 200);
    assert.equal((await f.request('feedback', { method: 'POST', body: JSON.stringify(own) })).status, 200);
    assert.equal((await f.db.query('select count(*)::int as n from seeds')).rows[0].n, 2);
    const read = await f.request(checkPath(`progress.json?piece=p&version=${identity('a')}`), { payload: owner(['team-a']) });
    assert.deepEqual(commentIds('progress', read.json), ['review:' + own.client_id]);
  } finally { await f.close(); }
});

test('warm sibling preview and still files remain inaccessible through ordinary staged and candidate routes', async () => {
  const f = await fixture();
  try {
    const foreign = join(f.root, 'foreign', 'preview-cache'); mkdirSync(foreign, { recursive: true });
    const preview = join(foreign, 'flat-secret.mp4'); writeFileSync(preview, 'foreign private video');
    notePreviewOf(foreign, identity('b'), preview);
    writeFileSync(join(foreign, `still-${identity('b').replace(':', '-')}.jpg`), 'foreign private still');
    const own = join(f.cache, 'flat-own.mp4'); writeFileSync(own, 'own video'); notePreviewOf(f.cache, identity('a'), own);
    writeFileSync(join(f.cache, `still-${identity('a').replace(':', '-')}.jpg`), 'own still');
    for (const candidate of [false, true]) for (const resource of ['tile.mp4', 'still.jpg']) {
      const path = `${resource}?piece=foreign&head=${identity('b')}`;
      const denied = await f.request(candidate ? checkPath(path) : path, { payload: owner(candidate ? ['team-a'] : []) });
      assert.equal(denied.status, 404); assert.doesNotMatch(denied.text, /foreign private/);
      const ownPath = `${resource}?piece=p&head=${identity('a')}`;
      const allowed = await f.request(candidate ? checkPath(ownPath) : ownPath, { payload: owner(candidate ? ['team-a'] : []) });
      assert.equal(allowed.status, 200); assert.match(allowed.text, /^own /);
    }
    const before = readFileSync(preview);
    for (const route of ['plan.json', 'preview.mp4', 'events']) {
      const denied = await f.request(`${route}?piece=not-created`);
      assert.equal(denied.status, 500, 'the existing owned-head reader refuses the missing piece');
    }
    assert.deepEqual(readFileSync(preview), before);
    assert.equal(existsSync(join(f.root, 'not-created')), false);
  } finally { await f.close(); }
});

test('staged and active final ranges retain no-store and refuse another piece before any upstream bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'staged-final-upstream-'));
  const path = join(root, 'final.mp4'); writeFileSync(path, '0123456789');
  let upstreamReads = 0;
  const upstream = createServer((request, response) => { upstreamReads++; sendFile(request, response, path); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    for (const mode of ['staged', 'active']) {
      const f = await fixture({ mode, overrides: {
        startStream: async () => ({ address: () => `http://127.0.0.1:${upstream.address().port}/final.mp4`, stop() {} }),
      } });
      try {
        for (const candidate of [false, true]) {
          const payload = owner(mode === 'active' || candidate ? ['team-a'] : []);
          const base = `final.mp4?piece=p&final=${identity('f')}`;
          const answer = await f.request(candidate ? checkPath(base) : base, { payload, headers: { Range: 'bytes=2-5' } });
          assert.equal(answer.status, 206); assert.equal(answer.text, '2345');
          assert.equal(answer.headers.get('content-range'), 'bytes 2-5/10');
          assert.equal(answer.headers.get('cache-control'), 'no-store');
          const before = upstreamReads;
          const foreign = `final.mp4?piece=foreign&final=${identity('b')}`;
          assert.equal((await f.request(candidate ? checkPath(foreign) : foreign, { payload })).status, 404);
          const notMember = await f.request(checkPath(base), { payload: owner(['team-b']) });
          assert.equal(notMember.status, 403); assert.equal(upstreamReads, before);
        }
      } finally { await f.close(); }
    }
  } finally {
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('a warmed local layer stays behind the same signed admission and membership gates', async () => {
  const f = await fixture({ media: true });
  try {
    const plan = await f.request('plan.json'); assert.equal(plan.status, 200);
    const resource = plan.json.images[0].media;
    assert.match(resource, /^m\/[a-f0-9]{8}-\d+$/);
    assert.equal((await f.request(resource)).text, 'own synthetic layer bytes');
    const candidate = await f.request(checkPath(resource), { payload: owner(['team-a']) });
    assert.equal(candidate.status, 200); assert.equal(candidate.text, 'own synthetic layer bytes');
    const denied = await f.request(checkPath(resource), { payload: owner(['team-b']) });
    assert.equal(denied.status, 403); assert.doesNotMatch(denied.text, /own synthetic layer bytes/);
    assert.equal((await f.request(resource, { payload: null })).status, 401);
  } finally { await f.close(); }
});

test('ordinary staged and marked event streams both end at the actual signed pass expiry', async () => {
  const f = await fixture();
  try {
    for (const candidate of [false, true]) for (const route of ['events', 'home-events']) {
      const payload = owner(candidate ? ['team-a'] : [], { exp: (Date.now() + 500) / 1000 });
      const answer = await fetch(f.url + (candidate ? checkPath(route) : route), {
        headers: { Authorization: signPass(payload) }, signal: AbortSignal.timeout(3000),
      });
      assert.equal(answer.status, 200);
      const reader = answer.body.getReader();
      assert.equal((await reader.read()).done, false);
      assert.equal((await reader.read()).done, true, 'the ordinary staging path does not create an immortal subscription');
    }
  } finally { await f.close(); }
});
