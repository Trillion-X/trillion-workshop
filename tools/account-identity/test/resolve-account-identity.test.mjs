import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAccountIdentity, accountBindingAddress, ACCOUNT_BINDING_SCHEMA } from '../do-work/resolve-account-identity.ts';
import { deriveAccountIdentity } from '../do-work/derive-account-identity.ts';
import { readMaterializedRoleValue } from '../read-data/account-identity-materialization.ts';

const reply = payload => ({ payload: new TextEncoder().encode(JSON.stringify(payload)) });

test('an owner-published established subject survives the current BLAKE3 derivation', async () => {
  const derived = deriveAccountIdentity({ email: ' BUYER@example.com ' });
  const proof = readMaterializedRoleValue(derived, 'identity.proof.email');
  const subject = `bitfield-account-${'d'.repeat(64)}`;
  const result = await resolveAccountIdentity({ email: ' BUYER@example.com ' }, undefined, async request => {
    assert.equal(request.target, 'engine.operation.label-addressed');
    assert.equal(request.payload.address_label, accountBindingAddress(proof));
    return reply({ found: true, payload: { kind: ACCOUNT_BINDING_SCHEMA, input_identity: proof, subject, source_ref: 'original-admitted-binding' } });
  });
  assert.equal(readMaterializedRoleValue(result, 'identity.subject'), subject);
  assert.equal(readMaterializedRoleValue(result, 'identity.input.normalized'), 'buyer@example.com');
  assert.equal(readMaterializedRoleValue(result, 'identity.proof.email'), proof);
});

test('only an authoritative found:false permits the originally derived new subject', async () => {
  const input = { email: 'buyer@example.com' };
  assert.deepEqual(await resolveAccountIdentity(input, undefined, async () => reply({ found: false })), deriveAccountIdentity(input));
  await assert.rejects(resolveAccountIdentity(input), /binding reader is required/);
  await assert.rejects(resolveAccountIdentity(input, undefined, async () => reply({})), /refusing a new subject/);
  await assert.rejects(resolveAccountIdentity(input, undefined, async () => { throw new Error('binding owner offline'); }), /binding owner offline/);
});

test('a binding for another proof or an unowned subject is refused', async () => {
  const payload = { kind: ACCOUNT_BINDING_SCHEMA, input_identity: `1f:${'e'.repeat(64)}`,
    subject: `bitfield-account-${'d'.repeat(64)}`, source_ref: 'original-admitted-binding' };
  await assert.rejects(resolveAccountIdentity({ email: 'buyer@example.com' }, undefined, async () => reply({ found: true, payload })), /invalid/);
});
