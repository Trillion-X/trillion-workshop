// Narrow proof projections for the existing direct-owner native control. A child that opens a held
// connection can return private diagnostics on either stream; neither stream belongs in an artifact.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeDirectOwnerControlArtifact(out, name, result) {
  if (!['direct-owner-unit', 'direct-owner-native'].includes(name)) throw new Error('unknown_direct_owner_control');
  const signal = typeof result?.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(result.signal) ? result.signal : null;
  const exitCode = Number.isSafeInteger(result?.status) ? result.status : null;
  const record = { control: name, exit_code: exitCode, signal,
    process_error: result?.error ? 'child_process_failed' : null,
    ok: exitCode === 0 && result?.signal === null && !result?.error,
    child_streams_persisted: false };
  writeFileSync(join(out, name + '.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  return record;
}

export function projectDirectOwnerReceipt(value, expectedOwnerSha256) {
  const version = input => typeof input === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(input);
  if (!value || value.ok !== true || value.owner_sha256 !== expectedOwnerSha256
      || !/^[0-9a-f]{64}$/.test(expectedOwnerSha256 ?? '')
      || !version(value.python_version) || !version(value.psycopg2_version)
      || value.qualification?.category !== 'division_by_zero'
      || value.qualification?.statements_answered !== 1 || value.qualification?.first_statement !== 0
      || value.qualification?.later_statement_not_executed !== true
      || value.refusal?.category !== 'not_held' || value.refusal?.exit !== 3
      || value.later_ownership_loss_is_injected !== true || value.forward_calls !== 0
      || value.mutation_statement_calls !== 0 || value.canonical_mutations !== false
      || value.vault_or_settings_changed !== false)
    throw new Error('direct_owner_structured_receipt_not_confirmed');
  return { scope: 'Actual read-only qualification followed by explicit ownership-loss fault injection',
    owner_sha256: expectedOwnerSha256, python_version: value.python_version, psycopg2_version: value.psycopg2_version,
    qualification: { category: 'division_by_zero', statements_answered: 1, first_statement: 0, later_statement_not_executed: true },
    refusal: { category: 'not_held', exit: 3 }, later_ownership_loss_is_injected: true,
    forward_calls: 0, mutation_statement_calls: 0, canonical_mutations: false, vault_or_settings_changed: false, ok: true };
}
