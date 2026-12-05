import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  authorityOrigin, createSignedEventAuthority, requireAdmission, requireRustAdmission,
} from '../do-work/signed-event-authority.mjs';
import { createOriginalEventSigner } from '../do-work/original-event-signer.mjs';

const origin = 'https://authority.example';
const hash = `1f:${'a'.repeat(64)}`;
const otherHash = `1f:${'b'.repeat(64)}`;
const event = (id = 'event-1') => ({
  payload: { event_id: id, namespace: 'commerce', occurred_at: '2026-12-05T12:00:00Z',
    idempotency_key: id, supersedes: [], facts: [
      { fact_id: `${id}:item-a`, subject: 'buyer-a', relation: 'quote.reserved', object: 'offer-a', attributes: { amount_cents: '24900' } },
      { fact_id: `${id}:item-b`, subject: 'buyer-a', relation: 'quote.reserved', object: 'offer-b', attributes: { amount_cents: '99900' } },
    ] },
  proof: { signer_id: 'operator', signature_hex: 'ab'.repeat(64) },
});
const admission = (ids = ['event-1'], replay = false) => ({
  receipts: replay ? [] : ids.map((event_id, index) => ({ event_id, accepted_event_count_after_append: index + 1 })),
  evaluation: { event_hashes: Object.fromEntries(ids.map(id => [id, hash])), superseded_events: {}, effects: [] },
});
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const cliReply = (answer = admission()) => ({ ok: true, dry_run: false, event_ids: ['event-1'], authority_status: 200, response: answer });

test('sends the original signed multi-fact payload to the actual authority route unchanged', async () => {
  const input = event();
  input.payload.supersedes = ['older-event'];
  const answer = admission();
  answer.evaluation.superseded_events = { 'older-event': 'event-1' };
  let calls = 0;
  const authority = createSignedEventAuthority({ authorityUrl: origin }, { fetchImpl: async (url, init) => {
    calls++;
    assert.equal(url, `${origin}/signed-events`);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { events: [input] });
    return reply(answer);
  } });
  assert.deepEqual(await authority.admit([input]), answer);
  assert.equal(calls, 1);
});

test('replay acknowledgement needs no new append receipt and preserves supersession', async () => {
  const answer = admission(['event-1'], true);
  answer.evaluation.superseded_events = { 'event-0': 'event-1' };
  assert.equal(requireAdmission(answer, ['event-1']), answer);
  assert.equal(requireAdmission(answer, ['event-1']).evaluation.superseded_events['event-0'], 'event-1');
});

test('refuses HTTP-success partial admissions and never accepts the supplied-replies runner', () => {
  assert.throws(() => requireAdmission(admission(['event-1']), ['event-1', 'event-2']), { code: 'incomplete_admission' });
  assert.throws(() => requireAdmission({ admitted_count: 1, effects: [], sent: [], write_replies: [{ written: true }] }, ['event-1']), { code: 'invalid_admission' });
});

test('refuses old fallback hashes and unrelated append receipts', () => {
  const fallback = admission();
  fallback.evaluation.event_hashes['event-1'] = `sha256:${'a'.repeat(64)}`;
  assert.throws(() => requireAdmission(fallback, ['event-1']), { code: 'incomplete_admission' });
  const unrelated = admission();
  unrelated.receipts[0].event_id = 'other-event';
  assert.throws(() => requireAdmission(unrelated, ['event-1']), { code: 'invalid_receipt' });
});

test('propagates denied proxy reach without a direct-connection retry', async () => {
  let calls = 0;
  const denied = new Error('run proxy answered 403');
  const authority = createSignedEventAuthority({ authorityUrl: origin }, { fetchImpl: async () => { calls++; throw denied; } });
  await assert.rejects(authority.admit([event()]), error => error === denied);
  assert.equal(calls, 1);
});

test('retains authority rejection as a refusal, without inventing admission', async () => {
  const authority = createSignedEventAuthority({ authorityUrl: origin }, { fetchImpl: async () => reply({ error: 'conflict' }, 409) });
  await assert.rejects(authority.admit([event()]), { code: 'authority_rejected', status: 409 });
});

test('rejects ambiguous or credential-bearing authority locations', () => {
  for (const value of ['http://authority.example', 'https://name:secret@authority.example', `${origin}/v1`, `${origin}/?token=x`, `${origin}/#elsewhere`]) {
    assert.throws(() => authorityOrigin(value), { code: 'authority_configuration' });
  }
  assert.equal(authorityOrigin(`${origin}/`), origin);
});

test('degraded HTTP-200 health is not readiness', async () => {
  const authority = createSignedEventAuthority({ authorityUrl: origin }, { fetchImpl: async () => reply({ signed_event_effect_lifecycle_loaded: false, lifecycle_error_count: 0 }) });
  assert.equal((await authority.health()).ready, false);
});

test('effect reads preserve subject filters and refuse a mixed-subject answer', async () => {
  let seen;
  const authority = createSignedEventAuthority({ authorityUrl: origin }, { fetchImpl: async url => {
    seen = new URL(url);
    return reply({ effects: [{ subject: 'buyer-a', kind: 'quote_reservation', object: 'offer-a' }] });
  } });
  assert.equal((await authority.listEffects({ subject: 'buyer-a', kind: 'quote_reservation', object: 'offer-a' })).effects.length, 1);
  assert.equal(seen.searchParams.get('subject'), 'buyer-a');
  assert.equal(seen.searchParams.get('object'), 'offer-a');
  const wrong = createSignedEventAuthority({ authorityUrl: origin }, { fetchImpl: async () => reply({ effects: [{ subject: 'someone-else' }] }) });
  await assert.rejects(wrong.listEffects({ subject: 'buyer-a' }), { code: 'invalid_effects' });
  await assert.rejects(authority.listEffects({}), { code: 'invalid_request' });
});

test('a Rust dry run and a partial CLI answer never count as admitted', () => {
  assert.throws(() => requireRustAdmission({ ...cliReply(), dry_run: true }, ['event-1']), { code: 'not_admitted' });
  assert.throws(() => requireRustAdmission({ ...cliReply(), event_ids: ['wrong'] }, ['event-1']), { code: 'not_admitted' });
  assert.throws(() => requireRustAdmission(cliReply(admission([])), ['event-1']), { code: 'incomplete_admission' });
  assert.deepEqual(requireRustAdmission(cliReply(), ['event-1']), admission());
});

async function withOriginalSigner(runTest) {
  const folder = await mkdtemp(join(tmpdir(), 'original-signer-contract-'));
  const program = join(folder, 'admit-signed-event-effects');
  await writeFile(program, 'copied original binary fixture');
  const config = { program, binaryIdentity: hash, signingSeedFile: '/dev/fd/4', seedFd: 4,
    signerId: 'operator', namespaces: ['commerce'], authorityUrl: origin };
  // These tests cover the adapter boundary. Real cryptographic and persistent
  // admission behavior is exercised by the original Rust service route tests.
  const identity = bytes => bytes.toString() === 'copied original binary fixture' ? hash : otherHash;
  try { await runTest({ folder, program, config, identity }); }
  finally { await rm(folder, { recursive: true, force: true }); }
}

test('calls the checked original signer with a seed descriptor, preserves all facts, then removes payload scratch', async () => {
  await withOriginalSigner(async ({ config, identity }) => {
    let payloadPath;
    const signer = createOriginalEventSigner(config, { identity, run: async (program, args, options) => {
      assert.equal(program, config.program);
      assert.equal(args[args.indexOf('--signing-seed-hex-file') + 1], '/dev/fd/4');
      assert.equal(options.seedFd, 4);
      assert.equal(args.includes('--dry-run'), false);
      payloadPath = args[args.indexOf('--payload') + 1];
      assert.deepEqual(JSON.parse(await readFile(payloadPath, 'utf8')), event().payload);
      return JSON.stringify(cliReply());
    } });
    assert.deepEqual(await signer.admit(event().payload), admission());
    await assert.rejects(access(dirname(payloadPath)));
  });
});

test('a changed signer binary is rejected before invoking a program', async () => {
  await withOriginalSigner(async ({ program, config, identity }) => {
    await writeFile(program, 'changed bytes');
    const signer = createOriginalEventSigner(config, { identity, run: () => { throw new Error('must not run'); } });
    await assert.rejects(signer.admit(event().payload), { code: 'signer_identity_changed' });
  });
});

test('unbound namespaces and caller-directed file value sources never reach the signer', async () => {
  await withOriginalSigner(async ({ config, identity }) => {
    const signer = createOriginalEventSigner(config, { identity, run: () => { throw new Error('must not run'); } });
    await assert.rejects(signer.admit({ ...event().payload, namespace: 'other-owner' }), { code: 'namespace_not_bound' });
    const payload = event().payload;
    payload.facts[0].attributes.read = { $kind: 'signed-event-effects.value-source', source: { kind: 'json_pointer_value', path: '/private', pointer: '' } };
    await assert.rejects(signer.admit(payload), { code: 'unresolved_payload' });
  });
});

test('cleans temporary payload files after original signer failure', async () => {
  await withOriginalSigner(async ({ config, identity }) => {
    let payloadPath;
    const signer = createOriginalEventSigner(config, { identity, run: async (_program, args) => {
      payloadPath = args[args.indexOf('--payload') + 1];
      throw new Error('original authority unavailable');
    } });
    await assert.rejects(signer.admit(event().payload), /original authority unavailable/);
    await assert.rejects(access(dirname(payloadPath)));
  });
});
