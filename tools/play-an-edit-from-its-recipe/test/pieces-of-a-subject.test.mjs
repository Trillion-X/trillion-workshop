// A grant scoped to one subject's pieces (--pass-grants {subject, pieces_whose_subject}) opens only the pieces whose row names that
// subject: a proof account plays its own test piece and is refused, 403, every other piece and everything of the owner's own.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { NOT_SHARED, PIECES_SQL, VERSION_SQL, grantsChecker, passChecker, scopedMayReach, startPlayer } from '../do-work/play-an-edit.mjs';
import { prepared } from './prepared.mjs';

const identity = c => `1f:${c.repeat(64)}`;
const origin = 'https://sign-in.example.test';
const pair = generateKeyPairSync('ed25519');
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'test-key' };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = sub => {
  const body = `${b64({ alg: 'EdDSA', kid: 'test-key' })}.${b64({ sub, iss: origin, aud: origin, exp: Date.now() / 1000 + 120 })}`;
  return `Bearer ${body}.${sign(null, Buffer.from(body), pair.privateKey).toString('base64url')}`;
};
const PROOF = 'thing:example:proof_account:live-check';
const policy = { database: 'pursuit', grants: [{ issuer: origin, audience: origin, keys: `${origin}/api/auth/jwks`,
  subjects: ['owner', { subject: 'proof', pieces_whose_subject: PROOF }] }] };
const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [{ id: 'one', kind: 'clip', source: 'a.mp4', in: 0, out: 1, frames: 30 }] } });
const PIECES = [{ piece: 'student-forehand', title: 'Forehand', head: identity('a'), generation: 1, made_at: '1', done: false, checking: false },
  { piece: 'proof-test', title: 'Proof test', subject: PROOF, head: identity('b'), generation: 1, made_at: '2', done: false, checking: false }];

async function player() {
  const root = mkdtempSync(join(tmpdir(), 'player-pieces-of-a-subject-'));
  const cache = join(root, 'student-forehand', 'preview-cache');
  const reads = {
    readHead: ({ piece, ref }) => ({ thing: `project_folder:${piece}`, ref, head: identity(piece === 'proof-test' ? 'b' : 'a'), generation: 1,
      parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) }),
    readSmall: () => Buffer.from(edit),
    startStream: async () => ({ address: value => value, stop() {} }),
    preparePreview: prepared(async request => {
      const out = join(request.cache ?? cache, 'preview.mp4'); writeFileSync(out, '0123456789');
      return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 10, mbps: 0.1 };
    }),
    ask: async (_database, sql) => (sql === PIECES_SQL ? PIECES : sql === VERSION_SQL ? [{ id: identity('a'), note: {}, made_at: '1' }] : []),
    listen: () => ({ stop() {} }),
    write: async (_database, _sql, params) => [{ id: params[0], kept_at: '1', matches: true }],
  };
  const passCheck = grantsChecker(policy, 'pursuit', options => passChecker(options, async () => ({ keys: [jwk] })));
  const served = await startPlayer({ database: 'pursuit', piece: 'student-forehand', cache, feedbackDatabase: 'comments', passCheck }, reads);
  return { url: served.url, async close() {
    served.server.closeAllConnections();
    await new Promise(resolve => served.server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  } };
}

test('a scoped grant reaches the page, its own pieces and nothing of another piece or of the owner', () => {
  const mine = new Set(['proof-test']);
  const at = path => new URL(path, 'http://127.0.0.1');
  const pieceOf = url => url.searchParams.get('piece') || 'student-forehand';
  for (const path of ['/', '/page.mjs', '/look.css', '/home.json', '/access.json', '/plan.json?piece=proof-test', '/piece.mp4?piece=proof-test']) {
    assert.equal(scopedMayReach(at(path), mine, pieceOf), true, path);
  }
  for (const path of ['/plan.json', '/plan.json?piece=student-forehand', '/final.mp4?piece=student-forehand', '/prompt', '/prompts.json',
    '/script-lines.json', '/export', '/export.json?run=1-1-x', '/head?piece=proof-test', '/no-such-address']) {
    assert.equal(scopedMayReach(at(path), mine, pieceOf), false, path);
  }
});

test('the proof account opens its own piece and is refused every student piece; the owner opens both', async () => {
  const live = await player();
  try {
    const ask = (path, sub, options = {}) => fetch(new URL(path, live.url), { ...options, headers: { Authorization: token(sub), ...(options.headers ?? {}) } });
    const own = await ask('plan.json?piece=proof-test', 'proof');
    assert.equal(own.status, 200, await own.clone().text());
    assert.equal((await own.json()).piece, 'project_folder:proof-test');
    for (const path of ['plan.json?piece=student-forehand', 'plan.json', 'versions.json?piece=student-forehand', 'preview.mp4?piece=student-forehand',
      'prompts.json', 'script-lines.json']) {
      const refused = await ask(path, 'proof');
      assert.equal(refused.status, 403, path);
      assert.deepEqual(await refused.json(), { error: NOT_SHARED }, path);
    }
    const home = await (await ask('home.json', 'proof')).json();
    assert.deepEqual(home.pieces.map(item => item.piece), ['proof-test'], 'the home list shows only its own pieces');
    assert.deepEqual((await (await ask('access.json', 'proof')).json()).access_refs, ['video.review']);
    const comment = { client_id: 'comment-00000001', ref: 'main', version: identity('a'), seconds: 1, words: 'Here' };
    const elsewhere = await ask('feedback', 'proof', { method: 'POST', body: JSON.stringify({ ...comment, piece: 'student-forehand' }) });
    assert.equal(elsewhere.status, 403, 'no comment on a piece it may not open');
    const owner = await (await ask('home.json', 'owner')).json();
    assert.deepEqual(owner.pieces.map(item => item.piece).sort(), ['proof-test', 'student-forehand']);
    assert.equal((await ask('plan.json?piece=student-forehand', 'owner')).status, 200);
    assert.equal((await ask('plan.json', 'stranger')).status, 403, 'a verified subject no grant names is refused');
  } finally { await live.close(); }
});
