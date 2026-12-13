import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { VERSION_SQL, clientAccessFor, passChecker, startPlayer } from '../do-work/play-an-edit.mjs';
import * as playerModule from '../do-work/play-an-edit.mjs';

// These accounts, keys, media, database bindings and loopback requests are all
// synthetic. No live sign-in, account, email, service or journal is accessed.
const origin = 'https://review.example.test';
const binding = { client: 'client-a', database: 'client_a', team: 'team-a' };
const marker = '__review_client_access_check';
const receiptHeader = 'x-review-client-access-receipt';
const prefix = 'review-client-access-response/1 ';
const identity = c => `1f:${c.repeat(64)}`;
const hash = value => createHash('sha256').update(value).digest('hex');
const sourceHash = hash(readFileSync(new URL('../do-work/play-an-edit.mjs', import.meta.url)));
const evidenceHash = hash(readFileSync(new URL('../read-data/client-access-evidence.mjs', import.meta.url)));
const pair = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'receipt-test-key' };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const signed = (payload, key = pair.privateKey) => {
  const body = `${b64({ alg: 'EdDSA', kid: jwk.kid })}.${b64(payload)}`;
  return `Bearer ${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`;
};
const account = (teams = [], extra = {}) => ({ sub: 'synthetic-owner', email: 'owner@example.test', emailVerified: true,
  iss: origin, aud: origin, exp: Date.now() / 1000 + 120, team_ids: teams, ...extra });
const configuration = extra => ({ keys: `${origin}/api/auth/jwks`, issuer: origin, audience: origin,
  admit: ['owner@example.test'], teamClaim: 'team_ids', ...extra });
const expectedGate = config => hash(JSON.stringify({ keys: config.keys, issuer: config.issuer, audience: config.audience,
  admit: [...new Set(config.admit.map(value => value.toLowerCase()))].sort(), team_claim: config.teamClaim }));
const planPath = piece => `plan.json?piece=${piece}&${marker}=1`;
const tilePath = (piece, head) => `tile.mp4?piece=${piece}&head=${encodeURIComponent(head)}&${marker}=1`;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function bounded(promise, label) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), 2000); })]); }
  finally { clearTimeout(timer); }
}

async function fixture({ mode = 'staged', access = binding, gate = {}, record = undefined, useDefaultJournal = false,
  readHead = undefined, versionRead = undefined } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'player-receipt-http-'));
  const cache = join(root, 'p', 'preview-cache');
  const events = [], reads = [];
  const config = configuration(gate);
  const passCheck = passChecker(config, async () => ({ keys: [jwk] }));
  const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
    spine: { segments: [{ id: 'one', kind: 'clip', source: 'synthetic.mp4', in: 0, out: 1, frames: 30 }] } });
  const head = ({ database, piece, ref }) => {
    reads.push({ kind: 'head', database, piece, ref });
    assert.equal(database, access.database);
    if (!['p', 'q'].includes(piece)) throw new Error('No owned piece in this synthetic fixture.');
    return { thing: `project_folder:${piece}`, ref, head: identity(piece === 'p' ? 'a' : 'b'), generation: 1,
      parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) };
  };
  const options = {
    readHead: request => readHead ? readHead(request, () => head(request)) : head(request),
    readSmall: () => Buffer.from(edit),
    startStream: async () => ({ address: value => value, stop() {} }),
    previewSegments: async ({ cache: target }) => {
      const out = join(target, 'flat-synthetic.mp4'); writeFileSync(out, '0123456789');
      return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 10, mbps: 0.1 };
    },
    listen: () => ({ stop() {} }),
    ask: async (database, sql, params) => {
      reads.push({ kind: 'sql', database, sql, params });
      assert.equal(database, access.database); assert.equal(sql, VERSION_SQL);
      if (versionRead) return versionRead({ database, sql, params });
      return params[0] === 'project_folder:p' && [identity('a'), identity('c')].includes(params[1])
        ? [{ id: params[1], note: {}, made_at: '2026-12-12T20:00:00Z' }] : [];
    },
    ...(!useDefaultJournal ? { recordAccessObservation: record ?? (value => events.push(value)) } : {}),
  };
  let served;
  try {
    served = await startPlayer({ database: access.database, piece: 'p', cache, passCheck,
      ...(mode === 'staged' ? { stagedClientAccess: access } : mode === 'active' ? { clientAccess: access } : {}) }, options);
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
  return { ...served, root, cache, config, events, reads, passCheck,
    async get(path = '', { payload = account(), authorization, key, headers = {}, ...request } = {}) {
      const auth = authorization === undefined ? payload === null ? {} : { Authorization: signed(payload, key) } : { Authorization: authorization };
      const response = await fetch(served.url + path, { ...request, headers: { ...auth, ...headers } });
      const text = await response.text();
      return { status: response.status, headers: response.headers, text };
    },
    async close() { served.server.closeAllConnections(); await new Promise(done => served.server.close(done)); rmSync(root, { recursive: true, force: true }); },
  };
}

function assertReceipt(f, response, event, { target, decision, subject = 'synthetic-owner', status = 200 } = {}) {
  assert.ok(event, 'a completed qualifying response has an actual journal observation');
  assert.equal(response.status, status);
  assert.match(response.headers.get(receiptHeader) ?? '', /^[0-9a-f]{32}$/);
  assert.deepEqual(Object.keys(event).sort(), ['protocol', 'receipt', 'finished_at', 'mode', 'binding_sha256', 'source_sha256',
    'evidence_sha256', 'admission_sha256', 'account_sha256', 'method', 'target', 'status', 'decision'].sort());
  assert.deepEqual({ ...event, receipt: null, finished_at: null }, {
    protocol: 'review-client-access-response/1', receipt: null, finished_at: null, mode: 'staged',
    binding_sha256: hash(JSON.stringify(clientAccessFor(binding, binding.database))), source_sha256: sourceHash,
    evidence_sha256: evidenceHash, admission_sha256: expectedGate(f.config), account_sha256: hash(subject),
    method: 'GET', target, status, decision,
  });
  assert.equal(event.receipt, response.headers.get(receiptHeader));
  assert.ok(Number.isFinite(Date.parse(event.finished_at)) && Math.abs(Date.now() - Date.parse(event.finished_at)) < 10_000);
  assert.equal(response.headers.get('x-review-client-access-binding'), event.binding_sha256);
  assert.equal(response.headers.get('x-review-player-source'), event.source_sha256);
  assert.equal(response.headers.get('x-review-client-access-evidence-source'), event.evidence_sha256);
  assert.equal(response.headers.get('x-review-client-access-gate'), event.admission_sha256);
  assert.equal(response.headers.get('x-review-client-access-account'), event.account_sha256);
  assert.equal(response.headers.get('x-review-client-access-decision'), decision);
  const encoded = JSON.stringify(event);
  for (const secret of ['owner@example.test', 'synthetic-owner', 'Bearer ', 'Cookie', 'private-note', 'password', origin]) {
    assert.equal(encoded.includes(secret), false, `journal must not contain ${secret}`);
  }
}

test('real completed root, marked plan and range responses each record one exact source/config/account receipt', async () => {
  const f = await fixture();
  try {
    const root = await f.get();
    assertReceipt(f, root, f.events[0], { target: '/', decision: 'email-admitted' });
    assert.equal(root.headers.get('x-review-client-access-check'), null, 'old admitted-owner access is not called a membership check');
    const plan = await f.get(`plan.json?${marker}=1&piece=p`, { payload: account(['team-a']) });
    assertReceipt(f, plan, f.events[1], { target: `/plan.json?piece=p&${marker}=1`, decision: 'membership-admitted' });
    const media = await f.get(tilePath('p', identity('a')), { payload: account(['team-a']), headers: { Range: 'bytes=2-5' } });
    assert.equal(media.text, '2345'); assert.equal(media.headers.get('content-range'), 'bytes 2-5/10');
    assertReceipt(f, media, f.events[2], { target: '/' + tilePath('p', identity('a')), decision: 'membership-admitted', status: 206 });
    assert.equal(f.events.length, 3); assert.equal(new Set(f.events.map(row => row.receipt)).size, 3);
  } finally { await f.close(); }
});

test('a marked signed nonmember records the real membership refusal before any data read', async () => {
  const f = await fixture();
  try {
    const before = f.reads.length;
    for (const teams of [[], ['team-b']]) {
      const response = await f.get(planPath('p'), { payload: account(teams), headers: { 'X-Team-Ids': 'team-a' } });
      assertReceipt(f, response, f.events.at(-1), { target: '/' + planPath('p'), decision: 'membership-denied', status: 403 });
      assert.equal(response.headers.get('x-review-client-access-check'), null);
    }
    assert.equal(f.events.length, 2); assert.equal(f.reads.length, before);
  } finally { await f.close(); }
});

test('a true client-version exclusion is distinguished from a missing owned preview or failed metadata read', async () => {
  const f = await fixture();
  try {
    const foreign = await f.get(tilePath('foreign', identity('f')), { payload: account(['team-a']) });
    assertReceipt(f, foreign, f.events[0], { target: '/' + tilePath('foreign', identity('f')), decision: 'client-version-excluded', status: 404 });
    const missing = await f.get(tilePath('p', identity('c')), { payload: account(['team-a']) });
    assertReceipt(f, missing, f.events[1], { target: '/' + tilePath('p', identity('c')), decision: 'membership-admitted', status: 404 });
    const failure = await f.get(planPath('missing'), { payload: account(['team-a']) });
    assertReceipt(f, failure, f.events[2], { target: '/' + planPath('missing'), decision: 'membership-admitted', status: 500 });
    assert.equal(f.events.length, 3);
  } finally { await f.close(); }
});

test('aborting an actual pending HTTP response produces no completed-response receipt after its metadata read settles', async t => {
  t.diagnostic(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch }));
  const entered = deferred(), release = deferred(), closed = deferred(), endAttempted = deferred();
  const f = await fixture({ readHead: async (request, ordinary) => {
    if (request.piece === 'q') { entered.resolve(); await release.promise; }
    return ordinary();
  } });
  let targetResponse, client, finishes = 0;
  const lifecycle = [];
  const observe = event => lifecycle.push({ event, writableFinished: targetResponse.writableFinished,
    writableEnded: targetResponse.writableEnded, destroyed: targetResponse.destroyed });
  f.server.prependListener('request', (request, response) => {
    if (!request.url.startsWith('/plan.json?piece=q&')) return;
    targetResponse = response;
    response.once('close', () => { observe('close'); closed.resolve(); });
    response.on('finish', () => { finishes++; observe('finish'); });
    response.on('prefinish', () => observe('prefinish'));
    const end = response.end;
    response.end = function (...args) {
      observe('end-attempt'); const value = end.apply(this, args); observe('end-return'); endAttempted.resolve(); return value;
    };
  });
  try {
    client = httpRequest(f.url + planPath('q'), { headers: { Authorization: signed(account(['team-a'])) } });
    client.on('error', () => {}); client.end();
    await bounded(entered.promise, 'request did not reach held metadata');
    assert.equal(f.events.length, 0, 'nothing is journaled while the response is still pending');
    client.destroy(); await bounded(closed.promise, 'client abort did not close the response');
    t.diagnostic(JSON.stringify({ stage: 'closed-before-end', lifecycle, finishes, receipts: f.events.length }));
    assert.equal(finishes, 0, 'the disconnected response has not emitted finish');
    release.resolve(); await bounded(endAttempted.promise, 'settled metadata did not finish the server handler');
    await nextTurn();
    // Some Node releases derive writableFinished from end() plus empty buffers,
    // even after disconnect. Actual finish events and receipts are the contract.
    t.diagnostic(JSON.stringify({ stage: 'settled-after-end', lifecycle, finishes, receipts: f.events.length }));
    assert.equal(finishes, 0, 'ending the disconnected response must not emit finish');
    assert.equal(f.events.length, 0, 'attempting end after disconnect cannot mint a completed response');
    const stillWorks = await f.get();
    assertReceipt(f, stillWorks, f.events[0], { target: '/', decision: 'email-admitted' });
    assert.equal(f.events.length, 1);
    assert.equal(finishes, 0, 'the disconnected response must not finish during the ordinary follow-up');
  } finally { client?.destroy(); release.resolve(); await f.close(); }
});

test('unsigned, forged, expired, unverified and wrongly addressed requests cannot obtain journal receipts', async () => {
  const f = await fixture();
  try {
    const before = f.reads.length;
    const cases = [
      { payload: null },
      { payload: account(['team-a']), key: stranger.privateKey },
      { payload: account(['team-a'], { exp: 1 }) },
      { payload: account(['team-a'], { emailVerified: false }) },
      { payload: account(['team-a'], { email: 'foreign@example.test' }) },
      { payload: account(['team-a'], { iss: 'https://foreign.example.test' }) },
      { payload: account(['team-a'], { aud: 'foreign' }) },
      { payload: account(['team-a'], { sub: null }) },
      { authorization: 'Bearer fabricated.private-note.signature' },
    ];
    for (const request of cases) {
      const response = await f.get(planPath('p'), request);
      assert.equal(response.status, 401); assert.equal(response.headers.get(receiptHeader), null);
    }
    assert.equal(f.events.length, 0); assert.equal(f.reads.length, before);
  } finally { await f.close(); }
});

test('unknown, duplicate or unsafe queries and non-GET methods never create an activation receipt', async () => {
  const f = await fixture();
  try {
    const paths = [
      '?piece=p', `?${marker}=1`, '?private-note=do-not-log', 'plan.json', `plan.json?${marker}=1`,
      planPath('p') + '&private-note=do-not-log', planPath('p') + '&piece=p', planPath('p') + '&ref=main',
      planPath('owner%40example.test'), planPath('p') + `&${marker}=1`, `plan.json?piece=p&${marker}=0`,
      tilePath('p', identity('a')) + '&head=' + encodeURIComponent(identity('a')),
      tilePath('p', identity('a')) + '&token=private-note',
      `tile.mp4?piece=p&head=private-note&${marker}=1`,
      `still.jpg?piece=foreign&head=${identity('f')}&${marker}=1`,
      `not-a-route?piece=p&${marker}=1`,
    ];
    for (const path of paths) {
      const response = await f.get(path, { payload: account(['team-a']) });
      assert.equal(response.headers.get(receiptHeader), null, path);
    }
    for (const method of ['HEAD', 'POST']) {
      for (const path of ['', planPath('p'), tilePath('p', identity('a'))]) {
        const response = await f.get(path, { method, payload: account(['team-a']), ...(method === 'POST' ? { body: 'private-note' } : {}) });
        assert.equal(response.headers.get(receiptHeader), null, method + ' ' + path);
      }
    }
    assert.equal(f.events.length, 0);
  } finally { await f.close(); }
});

test('active and legacy modes cannot issue a stale staged receipt even on the same eligible URLs', async () => {
  for (const mode of ['active', 'legacy']) {
    const f = await fixture({ mode });
    try {
      for (const teams of [[], ['team-a']]) {
        for (const path of ['', planPath('p'), tilePath('foreign', identity('f'))]) {
          const response = await f.get(path, { payload: account(teams) });
          assert.equal(response.headers.get(receiptHeader), null, mode + ' ' + path);
        }
      }
      assert.equal(f.events.length, 0);
    } finally { await f.close(); }
  }
});

test('two actual admitted accounts receive distinct subject hashes and fresh non-reusable response IDs', async () => {
  const f = await fixture({ gate: { admit: ['owner@example.test', 'second@example.test'] } });
  try {
    const a = await f.get();
    const b = await f.get('', { payload: account([], { sub: 'synthetic-second-owner', email: 'second@example.test' }) });
    const again = await f.get();
    assertReceipt(f, a, f.events[0], { target: '/', decision: 'email-admitted' });
    assertReceipt(f, b, f.events[1], { target: '/', decision: 'email-admitted', subject: 'synthetic-second-owner' });
    assertReceipt(f, again, f.events[2], { target: '/', decision: 'email-admitted' });
    assert.notEqual(f.events[0].account_sha256, f.events[1].account_sha256);
    assert.equal(f.events[0].account_sha256, f.events[2].account_sha256);
    assert.equal(new Set(f.events.map(event => event.receipt)).size, 3);
    assert.equal(JSON.stringify(f.events).includes('second@example.test'), false);
    assert.equal(JSON.stringify(f.events).includes('synthetic-second-owner'), false);
  } finally { await f.close(); }
});

test('overlapping requests keep each receipt on its own account and target when responses finish out of order', async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ gate: { admit: ['owner@example.test', 'second@example.test'] },
    readHead: async (request, ordinary) => {
      if (request.piece === 'q') { entered.resolve(); await release.promise; }
      return ordinary();
    } });
  let pending;
  try {
    pending = f.get(planPath('q'), { payload: account(['team-a'], { sub: 'synthetic-second-owner', email: 'second@example.test' }) });
    await bounded(entered.promise, 'the overlapping request did not reach its held read');
    const first = await f.get();
    assertReceipt(f, first, f.events[0], { target: '/', decision: 'email-admitted' });
    assert.equal(f.events.length, 1, 'a still-pending response has no event even while another response finishes');
    release.resolve();
    const second = await pending;
    assertReceipt(f, second, f.events[1], { target: '/' + planPath('q'), decision: 'membership-admitted', subject: 'synthetic-second-owner' });
    assert.equal(f.events.length, 2); assert.notEqual(f.events[0].receipt, f.events[1].receipt);
  } finally { release.resolve(); if (pending) await pending; await f.close(); }
});

test('receipt admission identity follows actual normalized checker configuration and remains read-only', async () => {
  const a = await fixture({ gate: { admit: ['OWNER@example.test', 'owner@example.test', 'second@example.test'] } });
  const b = await fixture({ gate: { admit: ['second@example.test', 'owner@example.test'] } });
  const c = await fixture({ gate: { admit: ['owner@example.test'] } });
  try {
    for (const f of [a, b, c]) {
      const response = await f.get();
      assertReceipt(f, response, f.events[0], { target: '/', decision: 'email-admitted' });
      assert.deepEqual(Object.getOwnPropertyDescriptor(f.passCheck, 'admissionHash'), {
        value: expectedGate(f.config), writable: false, enumerable: false, configurable: false,
      });
    }
    assert.equal(a.events[0].admission_sha256, b.events[0].admission_sha256);
    assert.notEqual(a.events[0].admission_sha256, c.events[0].admission_sha256);
    for (const delta of [{ keys: origin + '/different-keys' }, { issuer: origin + '/issuer' },
      { audience: 'different-audience' }, { teamClaim: 'different_teams' }]) {
      const config = configuration(delta);
      const checker = passChecker(config, async () => ({ keys: [jwk] }));
      assert.notEqual(checker.admissionHash, c.events[0].admission_sha256);
    }
  } finally { await Promise.all([a.close(), b.close(), c.close()]); }
});

test('journal write failure cannot rewrite or turn a completed HTTP response into a second response', async () => {
  const attempts = [];
  const f = await fixture({ record: value => { attempts.push(value); throw new Error('Synthetic unavailable journal collector'); } });
  try {
    const response = await f.get();
    assertReceipt(f, response, attempts[0], { target: '/', decision: 'email-admitted' });
    assert.equal(attempts.length, 1); assert.equal(f.events.length, 0);
    assert.ok(response.text.includes('<html'), 'the actual response was still delivered');
  } finally { await f.close(); }
});

async function journalChild({ closedPipe = false } = {}) {
  // A child is necessary: mocking process.stdout.write cannot exercise fd1 or
  // an asynchronous OS EPIPE. The real recorder receives actual HTTP finish.
  const moduleURL = new URL('../do-work/play-an-edit.mjs', import.meta.url).href;
  const program = `
    import { createServer } from 'node:http';
    const before = { stdout: process.stdout.listenerCount('error'), uncaught: process.listenerCount('uncaughtException') };
    const { noteAccessResponse } = await import(${JSON.stringify(moduleURL)});
    const facts = { staged:true, binding:'1'.repeat(64), source:'2'.repeat(64), evidence:'3'.repeat(64), admission:'4'.repeat(64), account:'5'.repeat(64) };
    const server = createServer((request, response) => {
      response.setHeader('x-review-client-access-decision', 'email-admitted');
      noteAccessResponse(request, response, new URL(request.url, 'http://127.0.0.1'), facts);
      response.writeHead(200, {'Content-Type':'text/plain'}); response.end('completed');
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    process.on('message', async message => {
      if (message !== 'go') return;
      const responses = [];
      for (let i = 0; i < ${closedPipe ? 2 : 1}; i++) {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/', {
          headers:{Authorization:'Bearer synthetic-private-header', Cookie:'synthetic-private-cookie'}
        });
        responses.push({status:response.status,receipt:response.headers.get('x-review-client-access-receipt'),body:await response.text()});
      }
      // This timer waits only for the actual async callback fault to surface;
      // it does not fabricate a completion or install an error handler.
      await new Promise(done => setTimeout(done, 75));
      const after = { stdout: process.stdout.listenerCount('error'), uncaught: process.listenerCount('uncaughtException') };
      server.closeAllConnections(); await new Promise(done => server.close(done));
      process.send({completed:true,responses,before,after}, () => process.disconnect());
    });
    process.send({ready:true});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', program], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stdout = '', stderr = '', completed = null, closedBeforeResponse = false;
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  child.on('message', message => {
    if (message.ready) {
      if (closedPipe) {
        child.stdout.once('close', () => { closedBeforeResponse = true; child.send('go'); });
        child.stdout.destroy();
      } else child.send('go');
    }
    if (message.completed) completed = message;
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    const exit = await new Promise((done, reject) => {
      child.once('error', reject); child.once('close', (code, signal) => done({ code, signal }));
    });
    return { ...exit, stdout, stderr, completed, closedBeforeResponse };
  } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
}

test('the default production fd1 recorder writes one safe JSON line after a real child HTTP completion', async () => {
  const child = await journalChild();
  assert.equal(child.code, 0, child.stderr); assert.equal(child.signal, null);
  assert.equal(child.stderr, ''); assert.equal(child.completed?.completed, true);
  assert.deepEqual(child.completed.after, child.completed.before, 'the recorder installs no broad stream or uncaught-error handler');
  const lines = child.stdout.trimEnd().split('\n'); assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(prefix)); assert.ok(Buffer.byteLength(lines[0]) < 2048);
  const event = JSON.parse(lines[0].slice(prefix.length));
  assert.equal(event.protocol, 'review-client-access-response/1'); assert.equal(event.mode, 'staged');
  assert.equal(event.receipt, child.completed.responses[0].receipt); assert.match(event.receipt, /^[0-9a-f]{32}$/);
  assert.equal(event.method, 'GET'); assert.equal(event.target, '/'); assert.equal(event.status, 200);
  assert.equal(event.decision, 'email-admitted');
  assert.deepEqual(child.completed.responses.map(({ status, body }) => ({ status, body })), [{ status: 200, body: 'completed' }]);
  assert.equal(child.stdout.includes('synthetic-private'), false);
});

test('an actual closed journal pipe cannot terminate the service or prevent the following HTTP response', async () => {
  const child = await journalChild({ closedPipe: true });
  assert.equal(child.closedBeforeResponse, true, 'the parent must close the real pipe before the first response finishes');
  assert.equal(child.code, 0, child.stderr); assert.equal(child.signal, null);
  assert.equal(child.stderr, ''); assert.equal(child.stdout, '');
  assert.equal(child.completed?.completed, true);
  assert.deepEqual(child.completed.responses.map(({ status, body }) => ({ status, body })), [
    { status: 200, body: 'completed' }, { status: 200, body: 'completed' },
  ]);
  assert.deepEqual(child.completed.after, child.completed.before, 'pipe recovery must not suppress unrelated process errors');
});

test('the production journal queue uses fixed fd1, one write at a time and bounded bytes without unbounded retry', async () => {
  assert.equal(typeof playerModule.accessJournalWriter, 'function');
  const calls = [];
  const record = playerModule.accessJournalWriter((fd, buffer, offset, length, position, callback) => {
    calls.push({ fd, buffer: Buffer.from(buffer), offset, length, position, callback });
  });
  const value = { payload: 'x'.repeat(1000) };
  record(value);
  const lineBytes = calls[0].length, capacity = Math.floor(65536 / lineBytes);
  for (let i = 1; i < capacity + 20; i++) record(value);
  assert.equal(calls.length, 1, 'pending records cannot start concurrent fd writes');
  for (let i = 0; i < capacity; i++) {
    const call = calls[i]; assert.ok(call, 'each admitted bounded record eventually writes');
    assert.equal(call.fd, 1); assert.equal(call.offset, 0); assert.equal(call.position, null);
    assert.equal(call.length, call.buffer.length); assert.ok(call.length <= 4096);
    assert.equal(call.buffer.toString(), prefix + JSON.stringify(value) + '\n');
    call.callback(null, call.length); await nextTurn();
    assert.ok(calls.length <= i + 2, 'only one successor may begin after completion');
  }
  assert.equal(calls.length, capacity, 'full-queue arrivals are dropped and never retried later');
  record({ next: true }); assert.equal(calls.length, capacity + 1, 'successful draining frees the fixed byte budget');
  calls.at(-1).callback(null, calls.at(-1).length); await nextTurn();
});

test('oversized UTF-8 journal records are dropped while an ordinary following record remains usable', async () => {
  assert.equal(typeof playerModule.accessJournalWriter, 'function');
  const calls = [];
  const record = playerModule.accessJournalWriter((fd, buffer, offset, length, position, callback) => {
    calls.push({ buffer, length, callback });
  });
  record({ payload: 'é'.repeat(2500) });
  assert.equal(calls.length, 0, 'the limit counts encoded bytes, not JavaScript characters');
  record({ small: true }); assert.equal(calls.length, 1);
  calls[0].callback(null, calls[0].length); await nextTurn();
});

test('callback error, partial write and synchronous writer failure stop that logger and drop pending records', async () => {
  assert.equal(typeof playerModule.accessJournalWriter, 'function');
  for (const failure of ['error', 'partial', 'throw']) {
    const calls = [], listeners = { stdout: process.stdout.listenerCount('error'), uncaught: process.listenerCount('uncaughtException') };
    const record = playerModule.accessJournalWriter((fd, buffer, offset, length, position, callback) => {
      calls.push({ length, callback }); if (failure === 'throw') throw new Error('Synthetic fd failure');
    });
    record({ first: true }); record({ pending: true });
    assert.equal(calls.length, 1);
    if (failure === 'error') calls[0].callback(Object.assign(new Error('Synthetic EPIPE'), { code: 'EPIPE' }), 0);
    if (failure === 'partial') calls[0].callback(null, calls[0].length - 1);
    await nextTurn(); record({ later: true }); await nextTurn();
    assert.equal(calls.length, 1, failure + ' must not retry, flush stale queued lines or resume on a later request');
    assert.deepEqual({ stdout: process.stdout.listenerCount('error'), uncaught: process.listenerCount('uncaughtException') }, listeners);
  }
});
