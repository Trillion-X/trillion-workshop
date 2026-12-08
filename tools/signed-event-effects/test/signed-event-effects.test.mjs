// The transport binding over the built program (do-work/build-native.sh writes built/native).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindSignedEventEffectsProgram } from '../do-work/signed-event-effects.mjs';

const program = fileURLToPath(new URL('../built/native/signed-event-effects', import.meta.url));
const built = existsSync(program);
const skip = built ? false : 'build the program first: sh tools/signed-event-effects/do-work/build-native.sh';

test('a binding refuses a relative program, two seed sources or a bad field name', () => {
  assert.throws(() => bindSignedEventEffectsProgram({ program: 'relative' }), { code: 'signed_event_effects_not_configured' });
  assert.throws(() => bindSignedEventEffectsProgram({ program: '/p', signingSeedFile: '/a', signingSeedEnvName: 'B' }),
    { code: 'signed_event_effects_not_configured' });
  assert.throws(() => bindSignedEventEffectsProgram({ program: '/p', signingSeedEnvName: '1BAD' }),
    { code: 'signed_event_effects_not_configured' });
});

test('a request never names a seed source, and an unbound binding cannot sign', async () => {
  const binding = bindSignedEventEffectsProgram({ program: '/p' });
  await assert.rejects(binding.run({ op: 'sign', seed_file: '/x' }), { code: 'signed_event_effects_not_configured' });
  await assert.rejects(binding.run({ op: 'admit', seed_env_name: 'X' }), { code: 'signed_event_effects_not_configured' });
  await assert.rejects(binding.run({ op: 'sign', signer_id: 's', rules: {} }), { code: 'signed_event_effects_not_configured' });
});

test('a bound seed file and a bound field sign identically, and a key that did not sign is refused', { skip }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'signed-event-effects-'));
  const seedFile = join(folder, 'seed');
  writeFileSync(seedFile, '09'.repeat(32), { mode: 0o600 });
  const signer = bindSignedEventEffectsProgram({ program, signingSeedFile: seedFile });
  const payload = { event_id: 'e1', namespace: 'n', occurred_at: '2026-12-07T00:00:00Z', idempotency_key: 'e1',
    supersedes: [], facts: [{ fact_id: 'f1', subject: 'x', relation: 'r', object: 'y', attributes: {} }] };
  const { signed_event } = await signer.run({ op: 'sign', signer_id: 's', payload });
  const { bytes_hex } = await signer.run({ op: 'bytes-to-sign', payload });
  assert.match(bytes_hex, /^[0-9a-f]+$/);

  const field = bindSignedEventEffectsProgram({ program, signingSeedEnvName: 'SIGNED_EVENT_EFFECTS_TEST_SEED' });
  process.env.SIGNED_EVENT_EFFECTS_TEST_SEED = '09'.repeat(32);
  try {
    assert.deepEqual((await field.run({ op: 'sign', signer_id: 's', payload })).signed_event, signed_event);
  } finally { delete process.env.SIGNED_EVENT_EFFECTS_TEST_SEED; }

  const reader = bindSignedEventEffectsProgram({ program });
  const rules = { authorities: [{ signer_id: 's', public_key_hex: 'ff'.repeat(32), namespaces: [] }] };
  await assert.rejects(reader.run({ op: 'admit', rules, events: [signed_event] }),
    { code: 'SIGNED_EVENT_EFFECTS_EVENT_SIGNATURE_INVALID' });
});
