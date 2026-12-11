// tools/sign-bytes-with-a-held-key/test/sign-bytes.test.mjs
//
// A synthetic Ed25519 seed (RFC 8032 test vector 1) stands in for the vault's held key, behind the records door's stand-in
// (tools/records-door/test/fake-door.mjs), which signs `payload_hex` as the engine does. Proved here: the signature covers
// exactly the decoded bytes (bytes that are no text), it equals the one the signed-event-effects program's own `sign` makes
// over an event's canonical bytes with the same key, a key the row's right does not name is refused, and a malformed request
// never reaches the door. The program is run too when it is built here (tools/signed-event-effects/built/native).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, createPrivateKey, verify } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openRecordsDoor } from '../../records-door/read-data/records-door.mjs';
import { startFakeDoor } from '../../records-door/test/fake-door.mjs';
import { OPERATION, SignError, requestOf, signBytes } from '../do-work/sign-bytes.mjs';

const SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const NAME = 'events-signer';
const right = { at: '@secrets', id: NAME, operations: [OPERATION] };

// An event payload and its canonical CBOR bytes, as the signed-event-effects program's `bytes-to-sign` answers them, and
// the signature its own `sign` makes over them with SEED. Ed25519 is deterministic: the vault's signature is this one.
const EVENT = { event_id: 'event-1', namespace: 'test', occurred_at: '2026-12-08T00:00:00Z', idempotency_key: 'key-1', supersedes: [],
  facts: [{ fact_id: 'f1', subject: 'x', relation: 'r', object: 'y', attributes: {} }] };
const EVENT_BYTES_HEX = 'a6686576656e745f6964676576656e742d31696e616d65737061636564746573746b6f636375727265645f617474323032362d31322d30385430303a30303a30305a6f6964656d706f74656e63795f6b6579656b65792d316a737570657273656465738065666163747381a567666163745f6964626631677375626a65637461786872656c6174696f6e6172666f626a65637461796a61747472696275746573a0';
const PROGRAM_SIGNATURE_HEX = '5a56f816c526087d1805e42623340e9318fa3fc454260997e8c3aaa8df9f479b625d234006128e5887043423afd2e3b4e9141acb86032aadce781abdbbbe630f';

const publicKey = () => createPublicKey(createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${SEED}`, 'hex'), format: 'der', type: 'pkcs8' }));

async function withDoor(rights, body) {
  const door = await startFakeDoor({ signingKeys: { [NAME]: SEED }, rights });
  try { return await body(openRecordsDoor({ descriptor: door.descriptor })); } finally { await door.close(); }
}

test('bytes that are no text are signed exactly, and the signature verifies over them', async () => {
  const bytes = Buffer.from([0xa2, 0x61, 0x61, 0x01, 0x9f, 0xff, 0x00, 0xc3]);
  const answer = await withDoor([right], door => signBytes({ name: NAME, bytes_hex: bytes.toString('hex') }, door));
  assert.equal(answer.name, NAME);
  assert.match(answer.signature_hex, /^[0-9a-f]{128}$/);
  assert.ok(verify(null, bytes, publicKey(), Buffer.from(answer.signature_hex, 'hex')), 'the signature covers the decoded bytes');
  assert.ok(!verify(null, Buffer.from(bytes.toString('hex')), publicKey(), Buffer.from(answer.signature_hex, 'hex')), 'not the hex text');
});

test('an event signed through the vault carries the signature the signed-event-effects program makes', async () => {
  const answer = await withDoor([right], door => signBytes({ name: NAME, bytes_hex: EVENT_BYTES_HEX }, door));
  assert.equal(answer.signature_hex, PROGRAM_SIGNATURE_HEX);
});

test('the built signed-event-effects program answers the same bytes and accepts the vault signature as its own', async t => {
  // The program built beside this tool, or the one SIGNED_EVENT_EFFECTS_PROGRAM names (a build kept elsewhere).
  const program = process.env.SIGNED_EVENT_EFFECTS_PROGRAM
    ?? fileURLToPath(new URL('../../signed-event-effects/built/native/signed-event-effects', import.meta.url));
  if (!existsSync(program)) {
    t.skip('the program is not built here (tools/signed-event-effects/do-work/build-native.sh)');
    return;
  }
  const ask = request => JSON.parse(spawnSync(program, { input: JSON.stringify(request), encoding: 'utf8' }).stdout);
  assert.equal(ask({ op: 'bytes-to-sign', payload: EVENT }).result.bytes_hex, EVENT_BYTES_HEX);
  const folder = mkdtempSync(join(tmpdir(), 'sign-bytes-'));
  writeFileSync(join(folder, 'seed'), SEED, { mode: 0o600 });
  const own = ask({ op: 'sign', signer_id: 'test-signer', payload: EVENT, seed_file: join(folder, 'seed') }).result.signed_event;
  const answer = await withDoor([right], door => signBytes({ name: NAME, bytes_hex: EVENT_BYTES_HEX }, door));
  assert.equal(own.proof.signature_hex, answer.signature_hex, 'the program would sign the event exactly as the vault did');
});

test('a key the row does not grant is refused by the door', async () => {
  await assert.rejects(withDoor([{ ...right, id: 'another-key' }], door => signBytes({ name: NAME, bytes_hex: '00' }, door)), error => {
    assert.ok(error instanceof SignError);
    assert.equal(error.status, 3);
    return true;
  });
});

test('a malformed request is refused before any call', () => {
  for (const input of [null, [], {}, { name: NAME }, { bytes_hex: '00' }, { name: NAME, bytes_hex: '0' }, { name: NAME, bytes_hex: 'A2' },
    { name: NAME, bytes_hex: 'zz' }, { name: NAME, bytes_hex: '00', payload: 'x' }, { name: 'Bad Name', bytes_hex: '00' },
    { name: NAME, bytes_hex: '00'.repeat(64 * 1024 + 1) }]) {
    assert.throws(() => requestOf(input), SignError, JSON.stringify(input)?.slice(0, 80));
  }
  assert.deepEqual(requestOf({ name: NAME, bytes_hex: '00'.repeat(64 * 1024), row: 'listed-row' }).name, NAME);
});
