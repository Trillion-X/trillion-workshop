import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { checkJournal, checkObservation } from '../../start-a-computer/do-work/native-review-client-access.mjs';
import { VERSION_SQL, passChecker, startPlayer } from '../do-work/play-an-edit.mjs';
import { ACCESS_CAPTURE_HEADERS, captureAccessObservation, checkedCaptureContext } from '../do-work/access-check.mjs';

// Actual loopback HTTP and Ed25519 passes, entirely synthetic. The fixture's
// fetch adapter models the existing signed-in front door; production capture
// neither receives a pass nor reads cookies/authorization. No live account,
// session, client data, player service or journal is accessed by these tests.
const issuer = 'https://review.example.test';
const binding = { client: 'client-a', database: 'client_a', team: 'team-a' };
// The player consumes project-folder suffixes. The canonical workflow piece id
// is a separate provenance field and is not silently converted into this name.
const own = 'effortless-forehands-dec04-filmed-part-3';
const foreign = 'one-history-proof-1796851542';
const pin = '4'.repeat(40), identity = c => `1f:${c.repeat(64)}`;
const hash = value => createHash('sha256').update(value).digest('hex');
const pair = generateKeyPairSync('ed25519');
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'capture-http-test' };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const signed = payload => {
  const body = `${b64({ alg: 'EdDSA', kid: jwk.kid })}.${b64(payload)}`;
  return `Bearer ${body}.${sign(null, Buffer.from(body), pair.privateKey).toString('base64url')}`;
};
const account = (extra = {}) => ({ sub: 'synthetic-owner', email: 'owner@example.test', emailVerified: true,
  iss: issuer, aud: issuer, exp: Date.now() / 1000 + 120, team_ids: ['team-a'], ...extra });
const query = extra => new URLSearchParams({ source: pin, excluded_piece: foreign, excluded_version: identity('f'), ...extra });
const pagePath = extra => `access-check?${query(extra)}`;
const readContext = html => JSON.parse(html.match(/<script type="application\/json" id="access-check-context">([^]*?)<\/script>/)?.[1] ?? 'null');

async function fixture({ mode = 'staged', piece = own } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'review-capture-http-'));
  const events = [], reads = [], calls = [];
  const passCheck = passChecker({ keys: `${issuer}/api/auth/jwks`, issuer, audience: issuer,
    admit: ['owner@example.test'], teamClaim: 'team_ids' }, async () => ({ keys: [jwk] }));
  const edit = JSON.stringify({ private_note: 'private-plan-text-must-not-be-exported', encode: { width: 1080, height: 1920, fps: '30/1' },
    spine: { segments: [{ id: 'one', kind: 'clip', source: 'private-source-name.mp4', in: 0, out: 1, frames: 30 }] } });
  let served;
  try {
    served = await startPlayer({ database: binding.database, piece, cache: join(folder, 'preview-cache'), passCheck,
      ...(mode === 'staged' ? { stagedClientAccess: binding } : mode === 'active' ? { clientAccess: binding } : {}) }, {
      readHead: ({ database, piece: named, ref }) => {
        reads.push({ database, piece: named });
        assert.equal(database, binding.database); assert.equal(named, piece);
        return { thing: `project_folder:${named}`, ref, head: identity('a'), generation: 1, parent: null,
          parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) };
      },
      readSmall: () => Buffer.from(edit), startStream: async () => ({ address: value => value, stop() {} }),
      previewSegments: async ({ cache }) => { const out = join(cache, 'flat-synthetic.mp4'); writeFileSync(out, '0123456789');
        return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 10, mbps: 0.1 }; },
      listen: () => ({ stop() {} }), recordAccessObservation: event => events.push(event),
      ask: async (database, sql, params) => { reads.push({ database, sql, params });
        assert.equal(database, binding.database); assert.equal(sql, VERSION_SQL);
        return params[0] === `project_folder:${piece}` && params[1] === identity('a') ? [{ id: identity('a'), note: {}, made_at: '2026-12-12T20:00:00Z' }] : []; },
    });
  } catch (error) { rmSync(folder, { recursive: true, force: true }); throw error; }
  served.server.prependListener('request', (_request, response) => {
    response.setHeader('Set-Cookie', 'private-session=must-not-be-exported; HttpOnly');
    response.setHeader('X-Private-Trace', 'private-header-must-not-be-exported');
  });
  const origin = new URL(served.url).origin;
  return { ...served, origin, events, reads, calls, passCheck,
    async get(path = '', { payload = account(), method = 'GET' } = {}) {
      const response = await fetch(served.url + path, { method, headers: payload === null ? {} : { Authorization: signed(payload) } });
      return { status: response.status, headers: response.headers, text: await response.text() };
    },
    browserFetch(payload = account()) { return async (url, options) => {
      calls.push({ url, method: options.method, credentials: options.credentials, cache: options.cache,
        redirect: options.redirect, referrerPolicy: options.referrerPolicy, hasHeaders: Object.hasOwn(options, 'headers') });
      assert.equal(new URL(url).origin, origin);
      return fetch(url, { ...options, headers: { Authorization: signed(typeof payload === 'function' ? payload(url) : payload) } });
    }; },
    async close() { served.server.closeAllConnections(); await new Promise(done => served.server.close(done)); rmSync(folder, { recursive: true, force: true }); },
  };
}

function ownerContext(f, context) {
  return { origin: f.origin, user_id: context.user_id, piece: context.piece, player_commit: context.player_commit,
    player_sha256: context.source_sha256, evidence_sha256: context.evidence_sha256, admission_sha256: context.admission_sha256,
    binding_sha256: context.binding_sha256, player_unit: 'review-player.service' };
}
function syntheticJournal(events, unit = 'review-player.service') {
  const invocation = 'a'.repeat(32), pid = 1234;
  return { unit, pid, invocation, entries: events.map((event, index) => ({
    MESSAGE: `review-client-access-response/1 ${JSON.stringify(event)}`, _SYSTEMD_UNIT: unit,
    _SYSTEMD_INVOCATION_ID: invocation, _PID: String(pid), _TRANSPORT: 'stdout', __CURSOR: `synthetic-${index}`,
    __REALTIME_TIMESTAMP: String(BigInt(Date.parse(event.finished_at)) * 1000n),
  })) };
}

test('actual admitted staged page derives configured own piece and signed account, and has no auto capture', async () => {
  const f = await fixture();
  try {
    const page = await f.get(pagePath(), { payload: account({ team_ids: [] }) });
    assert.equal(page.status, 200);
    const context = checkedCaptureContext(readContext(page.text));
    assert.equal(context.piece, own); assert.equal(context.excluded_piece, foreign);
    assert.equal(context.user_id, 'synthetic-owner'); assert.equal(context.account_sha256, hash('synthetic-owner'));
    assert.equal(context.player_commit, pin);
    assert.equal(context.source_sha256, hash(readFileSync(new URL('../do-work/play-an-edit.mjs', import.meta.url))));
    assert.equal(context.evidence_sha256, hash(readFileSync(new URL('../read-data/client-access-evidence.mjs', import.meta.url))));
    assert.equal(context.admission_sha256, f.passCheck.admissionHash);
    assert.equal(page.headers.get('cache-control'), 'no-store'); assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.match(page.text, /id="access-observation"[^>]* hidden/);
    assert.equal(page.text.includes('owner@example.test'), false); assert.equal(page.text.includes('Bearer '), false);
    assert.equal(f.events.length, 0, 'opening the page is not one of the three observations');
    const module = await f.get('access-check.js', { payload: account({ team_ids: [] }) });
    assert.equal(module.status, 200); assert.match(module.headers.get('content-type'), /^text\/javascript/);
    assert.equal(module.text, readFileSync(new URL('../do-work/access-check.mjs', import.meta.url), 'utf8'));
  } finally { await f.close(); }
});

test('real three GETs produce a safe observation accepted only with their existing finished-response journal receipts', async () => {
  const f = await fixture();
  try {
    const context = readContext((await f.get(pagePath())).text);
    const result = await captureAccessObservation(context, { origin: f.origin, fetch: f.browserFetch() });
    await nextTurn();
    assert.equal(result.protocol, 'review-client-access-stage-observation/1');
    assert.equal(f.calls.length, 3); assert.equal(f.events.length, 3);
    for (const call of f.calls) assert.deepEqual({ ...call, url: null }, { url: null, method: 'GET', credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', hasHeaders: false });
    const urls = f.calls.map(call => new URL(call.url));
    assert.equal(urls[0].pathname, '/'); assert.equal(urls[0].search, '');
    assert.equal(urls[1].pathname, '/plan.json'); assert.equal(urls[1].searchParams.get('piece'), own);
    assert.equal(urls[2].pathname, '/tile.mp4'); assert.equal(urls[2].searchParams.get('piece'), foreign);
    assert.equal(urls[2].searchParams.get('head'), identity('f'));
    const selected = ownerContext(f, context), journal = syntheticJournal(f.events);
    assert.equal(checkObservation(result, selected).foreign_asset_existence_verified, false);
    assert.equal(checkJournal(result, selected, journal).receipts.length, 3);
    const receipts = result.checks.map(check => check.headers['x-review-client-access-receipt']);
    assert.deepEqual(receipts, f.events.map(event => event.receipt));
    for (const check of result.checks) assert.ok(Object.keys(check.headers).every(name => ACCESS_CAPTURE_HEADERS.includes(name)));
    const exported = JSON.stringify(result);
    for (const privateValue of ['Bearer ', 'Authorization', 'Set-Cookie', 'private-session', 'X-Private-Trace', 'private-header',
      'owner@example.test', 'private-plan-text', 'private-source-name', 'password']) assert.equal(exported.includes(privateValue), false, privateValue);
    assert.throws(() => checkJournal(result, selected, { ...journal, entries: [] }), /does not hold every/);
    assert.throws(() => checkJournal(result, selected, { ...journal, invocation: 'b'.repeat(32) }), /actual player invocation/);
    assert.throws(() => checkObservation(result, { ...selected, player_commit: '9'.repeat(40) }), /another source/);
  } finally { await f.close(); }
});

test('page and module preserve actual signature, verified-email, expiry and staged-only gates', async () => {
  const staged = await fixture(), active = await fixture({ mode: 'active' }), legacy = await fixture({ mode: 'legacy' });
  try {
    for (const path of [pagePath(), 'access-check.js']) {
      for (const payload of [null, account({ emailVerified: false }), account({ email: 'stranger@example.test' }), account({ exp: Date.now() / 1000 - 1 })]) {
        assert.equal((await staged.get(path, { payload })).status, 401);
      }
      assert.equal((await active.get(path)).status, 409);
      assert.equal((await active.get(path, { payload: account({ team_ids: [] }) })).status, 403);
      assert.equal((await legacy.get(path)).status, 409);
      assert.equal((await staged.get(path, { method: 'POST' })).status, 405);
      assert.equal((await staged.get(path, { method: 'HEAD' })).status, 405);
    }
    assert.equal((await staged.get('', { payload: account({ team_ids: [] }) })).status, 200, 'old ordinary admitted access remains');
    assert.equal((await active.get('', { payload: account({ team_ids: [] }) })).status, 403, 'active membership cannot be bypassed');
  } finally { await Promise.all([staged.close(), active.close(), legacy.close()]); }
});

test('closed page query refuses invented account, own scope, credentials, URLs, headers and receipts', async () => {
  const f = await fixture();
  try {
    const malformed = [pagePath() + '&source=' + pin, pagePath() + '&__review_client_access_check=1', pagePath() + '&user_id=other',
      pagePath() + '&piece=other', pagePath() + '&url=https://elsewhere.test/', pagePath() + '&headers=Authorization',
      pagePath() + '&receipt=' + 'a'.repeat(32), pagePath({ excluded_piece: own }), pagePath({ source: 'main' }),
      pagePath({ excluded_piece: '../other' }), pagePath({ excluded_piece: '<script>' }), pagePath({ excluded_version: 'head' }),
      'access-check', 'access-check.js?source=' + pin];
    for (const path of malformed) {
      const reply = await f.get(path); assert.equal(reply.status, 400, path);
      assert.equal(reply.text.includes('<script>'), false); assert.equal(reply.text.includes('Authorization'), false);
    }
    assert.equal(f.events.length, 0);
  } finally { await f.close(); }
});

test('real account or membership change during capture refuses the whole triplet while ordinary access still works', async () => {
  const f = await fixture();
  try {
    const context = readContext((await f.get(pagePath())).text);
    const failure = { message: 'The access check could not finish. Reload this page and try again.' };
    await assert.rejects(captureAccessObservation(context, { origin: f.origin, fetch: f.browserFetch(url =>
      new URL(url).pathname === '/' ? account() : account({ sub: 'another-signed-account' })) }), failure);
    assert.equal(f.calls.length, 2);
    f.calls.length = 0;
    await assert.rejects(captureAccessObservation(context, { origin: f.origin, fetch: f.browserFetch(account({ team_ids: [] })) }), failure);
    assert.equal(f.calls.length, 2); assert.equal(f.events.at(-1).decision, 'membership-denied');
    assert.equal((await f.get('', { payload: account({ team_ids: [] }) })).status, 200);
  } finally { await f.close(); }
});

test('a missing owned preview or wrong positive status cannot become an actual scope-denial observation', async () => {
  const f = await fixture();
  try {
    const context = readContext((await f.get(pagePath())).text);
    const fetchWrongOwn = async (url, options) => {
      if (new URL(url).pathname === '/tile.mp4') {
        const changed = new URL(url); changed.searchParams.set('piece', own); changed.searchParams.set('head', identity('a'));
        return f.browserFetch()(changed.href, options);
      }
      return f.browserFetch()(url, options);
    };
    await assert.rejects(captureAccessObservation(context, { origin: f.origin, fetch: fetchWrongOwn }),
      { message: 'The access check could not finish. Reload this page and try again.' });
    assert.equal(f.events.at(-1).decision, 'membership-admitted');
    assert.equal(f.events.at(-1).status, 200);
  } finally { await f.close(); }
});

test('canonical workflow provenance is not inferred to be a supported player route', async () => {
  const canonical = `thing:ethos:piece:${own}`, f = await fixture({ piece: canonical });
  try {
    const page = await f.get(pagePath());
    assert.equal(page.status, 200, 'the context accepts the existing evidence grammar without rewriting its ids');
    const context = readContext(page.text); assert.equal(context.piece, canonical);
    const reply = await f.get(`plan.json?${new URLSearchParams({ piece: canonical, __review_client_access_check: '1' })}`);
    assert.equal(reply.status, 500, 'the unchanged player routing refuses this separate provenance id');
    await assert.rejects(captureAccessObservation(context, { origin: f.origin, fetch: f.browserFetch() }),
      { message: 'The access check could not finish. Reload this page and try again.' });
    assert.equal(f.calls.length, 2, 'an unsupported configured route never yields a completed observation');
  } finally { await f.close(); }
});
