import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { passChecker, startPlayer } from '../do-work/play-an-edit.mjs';
import { prepared } from './prepared.mjs';

const identity = letter => '1f:' + letter.repeat(64);
const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [{ id: 'one', kind: 'clip', source: 'fixture.mp4', in: 0, out: 1, frames: 30 }] } });

for (const strict of [false, true]) test(`final byte ranges keep identity across a head move and enforce ${strict ? 'signed client' : 'legacy'} access`, async () => {
  const db = new PGlite();
  const folder = mkdtempSync(join(tmpdir(), 'player-final-identity-'));
  const requested = [], loads = [];
  const media = new Map([[identity('f'), Buffer.from('0123456789')], [identity('e'), Buffer.from('ABCDEFGHIJ')]]);
  const files = createServer((request, response) => {
    const id = decodeURIComponent(request.url.slice(1));
    requested.push(id);
    const bytes = media.get(id);
    if (!bytes) { response.writeHead(404); response.end(); return; }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? 'bytes=0-9');
    response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${bytes.length}`,
      'content-length': Number(end) - Number(start) + 1 });
    response.end(bytes.subarray(Number(start), Number(end) + 1));
  }).listen(0, '127.0.0.1');
  await new Promise(done => files.once('listening', done));
  let server, notify;
  const origin = 'https://review.example.test';
  const pair = generateKeyPairSync('ed25519');
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'final-test' };
  const token = team => {
    const body = [{ alg: 'EdDSA', kid: 'final-test' }, { sub: 'fixture-user', email: 'member@example.test', emailVerified: true,
      iss: origin, aud: origin, exp: Date.now() / 1000 + 120, team_ids: [team] }]
      .map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
    return `Bearer ${body}.${sign(null, Buffer.from(body), pair.privateKey).toString('base64url')}`;
  };
  const headers = strict ? { Authorization: token('fixture-team') } : {};
  try {
    await db.exec(`create table things (id text primary key, title text, kind text, identity text, facts jsonb, made_at timestamptz);
      create table versions (id text, thing text, generation integer, parents text[], note jsonb, made_by text, made_at timestamptz, content jsonb);
      create table ref_heads (thing text, ref text, head text);
      create table row_changes (position integer, table_name text, after jsonb);`);
    const piece = 'project_folder:four';
    await db.query('insert into things values ($1,$2,$3,null,null,now())', [piece, 'Part four', 'project_folder']);
    for (const [id, thing, parent, note, generation] of [
      [identity('a'), piece, [], {}, 1],
      [identity('b'), piece, [identity('a')], { existing_master_identity: identity('e') }, 2],
      [identity('c'), 'project_folder:other', [], {}, 1],
    ]) await db.query('insert into versions values ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, thing, generation, parent, note, 'fixture', `2026-12-12T0${generation}:00:00Z`,
        { files: { 'src/rebuild/timeline/edit.json': identity('d') } }]);
    for (const [id, version, role] of [[identity('f'), identity('a'), 'deliverable'], [identity('e'), null, 'deliverable'],
      [identity('c'), identity('c'), 'deliverable'], [identity('d'), identity('a'), 'preview']]) {
      await db.query('insert into things values ($1,$1,$2,$3,$4,now())',
        ['render:' + id, 'render', id, { role, recipe_of: version ? [version] : [] }]);
    }
    await db.query('insert into ref_heads values ($1,$2,$3)', [piece, 'main', identity('a')]);
    const reads = {
      readHead: ({ piece, ref }) => ({ thing: 'project_folder:' + piece, ref, head: identity('a'), generation: 1,
        parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) }),
      readSmall: () => Buffer.from(edit),
      startStream: async () => ({ address: id => `http://127.0.0.1:${files.address().port}/${id}`, admit() {}, stop() {} }),
      preparePreview: prepared(async ({ cache }) => { loads.push(cache); const out = join(cache, 'flat-1f-' + 'd'.repeat(64) + '.mp4');
        writeFileSync(out, 'fixture'); return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 7, mbps: 0.1 }; }),
      ask: async (database, sql, params) => (await db.query(sql, params)).rows,
      listen: ({ onNotify }) => { notify = onNotify; return { stop() {} }; },
    };
    const access = strict ? { clientAccess: { client: 'fixture-client', database: 'fixture', team: 'fixture-team' },
      passCheck: passChecker({ keys: `${origin}/api/auth/jwks`, issuer: origin, audience: origin, teamClaim: 'team_ids' },
        async () => ({ keys: [jwk] })) } : {};
    const player = await startPlayer({ database: 'fixture', piece: 'boot', cache: join(folder, 'boot', 'preview-cache'), ...access }, reads);
    server = player.server;
    const read = async suffix => {
      const response = await fetch(player.url + 'final.mp4?piece=four' + suffix, { headers: { ...headers, Range: 'bytes=2-5' } });
      return { status: response.status, body: await response.text(), range: response.headers.get('content-range'), cache: response.headers.get('cache-control') };
    };
    const before = loads.length;
    const pinned = '&final=' + encodeURIComponent(identity('f'));
    const original = await read(pinned);
    assert.equal(original.status, 206);
    assert.equal(original.body, '2345');
    assert.equal(original.range, 'bytes 2-5/10');
    assert.equal(original.cache, strict ? 'no-store' : 'private, max-age=31536000, immutable');
    await db.query('update ref_heads set head=$1 where thing=$2', [identity('b'), piece]);
    await db.query('insert into row_changes values (1,$1,$2)', ['statements', { place: 'refs', key: 'main', source: 'ref:project_folder:four#main' }]);
    await notify(1);
    assert.deepEqual(await read(pinned), original, 'every later range of the named old final keeps its own bytes and immutable cache contract');
    assert.equal((await read('')).body, 'CDEF', 'an unpinned request intentionally resolves the current final');
    assert.equal((await read('&final=' + encodeURIComponent(identity('e')))).body, 'CDEF', 'the note relationship resolves the new final');
    const mediaReads = requested.length;
    for (const id of [identity('c'), identity('d'), identity('9')]) {
      assert.equal((await read('&final=' + encodeURIComponent(id))).status, 404, 'other-piece, non-deliverable and unknown identities are refused');
    }
    assert.equal((await read('&final=not-an-identity')).status, 400);
    assert.equal(requested.length, mediaReads, 'refused identities never reach Files');
    if (strict) {
      for (const authorization of [null, token('other-team')]) {
        const denied = await fetch(player.url + 'final.mp4?piece=four' + pinned,
          { headers: authorization ? { Authorization: authorization, Range: 'bytes=2-5' } : { Range: 'bytes=2-5' } });
        assert.equal(denied.status, authorization ? 403 : 401);
        await denied.text();
      }
      assert.equal(requested.length, mediaReads, 'switching account cannot reach even a known historical final');
    }
    const choices = await (await fetch(player.url + 'versions.json?piece=four', { headers })).json();
    assert.equal(choices.piece, 'four');
    assert.deepEqual(choices.versions.map(row => [row.id, row.final]), [[identity('b'), identity('e')], [identity('a'), identity('f')]]);
    assert.equal(loads.length, before, 'final reads and listing historical finals never render');
  } finally {
    server?.closeAllConnections(); server?.close(); files.closeAllConnections(); files.close();
    await db.close(); rmSync(folder, { recursive: true, force: true });
  }
});
