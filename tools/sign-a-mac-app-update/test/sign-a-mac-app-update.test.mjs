// tools/sign-a-mac-app-update/test/sign-a-mac-app-update.test.mjs
//
// A synthetic Ed25519 seed stands in for the vault's held key, behind the records door's stand-in
// (tools/records-door/test/fake-door.mjs), which signs as the engine's secrets:sign does and answers the signature in hex.
// The door is read from the descriptor the engine writes (url and capability, no resource). Proved here: the signature
// verifies over the payload and is base64 for the record, a key the row's right does not name is refused, and a refused input
// never reaches the door.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { openRecordsDoor } from '../../records-door/read-data/records-door.mjs';
import { startFakeDoor } from '../../records-door/test/fake-door.mjs';
import { KEY_NAME, OPERATION, SignError, signRecordText } from '../do-work/sign-a-mac-app-update.mjs';

const SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const right = { at: '@secrets', id: KEY_NAME, operations: [OPERATION] };
const publicKey = createPublicKey(createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${SEED}`, 'hex'), format: 'der', type: 'pkcs8' }));

async function withDoor(rights, body) {
  const door = await startFakeDoor({ signingKeys: { [KEY_NAME]: SEED }, rights });
  try { return await body(openRecordsDoor({ descriptor: door.descriptor }), door); } finally { await door.close(); }
}

test('the signature verifies over the payload and is base64 for the record', async () => {
  const payload = 'trillion-mac-update-v1\n202611112042\n202611112042\nhttps://app.example.com/download/Example-202611112042.dmg\nabc';
  const answer = await withDoor([right], door => signRecordText({ payload, door }));
  assert.equal(answer.name, KEY_NAME);
  const signature = Buffer.from(answer.signature_base64, 'base64');
  assert.equal(signature.length, 64);
  assert.ok(verify(null, Buffer.from(payload, 'utf8'), publicKey, signature), 'the signature verifies with the public half');
});

test('the one call is the fixed key name and operation at @secrets, and carries this run capability', async () => {
  await withDoor([right], async (door, fake) => {
    await signRecordText({ payload: 'lines', door });
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].method, OPERATION);
    assert.equal(fake.calls[0].authorization, `Bearer ${fake.capability}`);
    assert.equal(fake.calls[0].input.name, KEY_NAME);
  });
});

test('a key the row does not grant is refused by the door, and the capability is not in the error', async () => {
  await withDoor([{ ...right, id: 'another-key' }], async (door, fake) => {
    await assert.rejects(signRecordText({ payload: 'lines', door }), error => {
      assert.ok(error instanceof SignError);
      assert.equal(error.status, 3);
      assert.ok(!error.message.includes(fake.capability), 'the capability is never in an error');
      return true;
    });
  });
});

test('an empty payload and one over 64 KiB are refused before any call', async () => {
  await withDoor([right], async (door, fake) => {
    await assert.rejects(signRecordText({ payload: '', door }), SignError);
    await assert.rejects(signRecordText({ payload: 'x'.repeat(64 * 1024 + 1), door }), SignError);
    assert.equal(fake.calls.length, 0, 'nothing reaches the door');
  });
});
