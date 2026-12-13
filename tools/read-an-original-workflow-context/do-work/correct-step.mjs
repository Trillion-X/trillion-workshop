#!/usr/bin/env node
// Correct one accepted ancestor through the guarded native owner. The adapter
// has no answer writer, workflow parser, task settlement, reset or generic CLI.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { contextOf, jsonOf, ownerDependencies, safeNumbers, selected, summary } from './answer-step.mjs';

const PROTOCOL = 'original-native-step-correction/1';
const NATIVE = 'native-guarded-correction/1';
const IDENTITY = /^1f:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const INPUTS = new Set(['computer', 'run', 'step', 'authority_step', 'actor', 'task_id', 'answer_file', 'why', 'expected_claim', 'expected_snapshot', 'expected_host_commit']);
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\0\r\n]/.test(value);

export function checkedCorrection(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('One typed original correction request is required.');
  const extra = Object.keys(input).find(key => !INPUTS.has(key));
  if (extra) throw new Error('The original correction adapter does not take ' + extra + '.');
  if (!text(input.run, 4096) || !isAbsolute(input.run)) throw new Error('Use the exact absolute original logical run.');
  if (!text(input.step, 2048) || !text(input.authority_step, 2048) || input.step === input.authority_step) throw new Error('Name the accepted ancestor and a different original waiting descendant.');
  if (!text(input.actor, 1024) || !text(input.task_id, 4096) || !input.task_id.startsWith('record:calendar-task:')) throw new Error('Name the actual actor and original claimed waiting task.');
  if (!text(input.why, 8192)) throw new Error('The correction requires a bounded reason on one line.');
  if (!IDENTITY.test(input.answer_file ?? '') || !IDENTITY.test(input.expected_snapshot ?? '') || !COMMIT.test(input.expected_host_commit ?? '')) throw new Error('Use exact immutable answer, native snapshot and reviewed host identities.');
  const claim = input.expected_claim;
  if (!claim || typeof claim !== 'object' || Array.isArray(claim) || Object.keys(claim).some(key => !['taken_by', 'taken_at', 'take_request'].includes(key))
      || claim.taken_by !== input.actor || !text(claim.taken_at, 128) || !text(claim.take_request?.key, 4096)
      || !text(claim.take_request?.signature, 4096) || claim.take_request.taken_at !== claim.taken_at
      || Buffer.byteLength(JSON.stringify(claim)) > 16384) throw new Error('expected_claim must be the actual exact current native task-claim witness.');
  safeNumbers(claim);
  return input;
}

const sameOriginalIdentity = (before, after) => before.run === after.run && before.folder === after.folder && before.workflow === after.workflow
  && isDeepStrictEqual(before.original, after.original) && isDeepStrictEqual(before.files?.['workshop_tree.json'], after.files?.['workshop_tree.json']);
const records = context => Array.isArray(context.corrections?.corrections) ? context.corrections.corrections : [];
function matchesRequestedAnswer(record, answer) {
  if (isDeepStrictEqual(record.new, answer)) return true;
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || !Object.hasOwn(answer, 'because') || !isDeepStrictEqual(record.because, answer.because)) return false;
  const admitted = { ...answer }; delete admitted.because;
  return isDeepStrictEqual(record.new, admitted);
}
function correctionProof(context, request, answer) {
  const held = selected(context, request.step);
  const found = records(context).filter(record => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    const witness = record.native_claim_witness;
    return record.step === request.step && record.by === request.actor && record.why === request.why && text(record.at, 128)
      && witness?.snapshot === request.expected_snapshot && witness?.task === request.task_id && witness?.by === request.actor
      && witness?.authority_step === request.authority_step && witness?.accepted_step === request.step
      && isDeepStrictEqual(witness?.claim, request.expected_claim) && matchesRequestedAnswer(record, answer)
      && held.present === true && isDeepStrictEqual(held.answer, record.new) && held.answered_by === request.actor
      && IDENTITY.test(held.value?.identity ?? '') && witness?.answer_identity === held.value.identity;
  });
  return found.length === 1 ? { record: found[0], actual_answer: held } : null;
}

export async function correctOriginalStep(input, { readBytes, runHost }) {
  const request = checkedCorrection(input);
  const base = { protocol: PROTOCOL, submitted: false, run: request.run, step: request.step, authority_step: request.authority_step,
    task_id: request.task_id, requested_actor: request.actor, answer_file: request.answer_file };
  const build = jsonOf(await runHost(['build-info'], '', request.actor), 'wf build-info');
  if (build.protocol !== 'workflow-host-build/1' || build.built_from !== request.expected_host_commit) {
    return { ...base, outcome: 'host-build-mismatch', build, expected_host_commit: request.expected_host_commit };
  }
  // A reviewed commit alone is insufficient if the installed host lacks this
  // ABI. Old `correct` silently ignores additional flags; it is never called.
  if (!Array.isArray(build.capabilities) || !build.capabilities.includes(NATIVE)) return { ...base, build, outcome: 'guarded-correction-unsupported' };
  const bytes = await readBytes(request.answer_file);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 4 * 1024 * 1024) throw new Error('Files must hold the full answer within the 4 MiB native readback bound.');
  const answer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  safeNumbers(answer);
  const options = JSON.stringify({ sections: ['state', 'task_links', 'corrections'], answers: [request.step], limit: 1 });
  const readContext = async name => contextOf(jsonOf(await runHost(['context', request.run, '-'], options, request.actor), name));
  const before = await readContext('wf context before correction');
  const receipt = { ...base, build, answer_bytes: bytes.byteLength, before: summary(before) };
  if (before.run !== request.run) throw new Error('Use the original logical run identity; a physical alias is not substituted.');
  const recovered = correctionProof(before, request, answer);
  if (recovered) return { ...receipt, outcome: 'already-corrected', correction_kept: true, history_verified: true,
    actual_correction: recovered.record, actual_answer: recovered.actual_answer, workflow_replayed: false, after: summary(before) };
  if (before.snapshot !== request.expected_snapshot) throw new Error('The original native snapshot changed; read the current history before making any new correction request.');
  if (before.cancelled || before.status !== 'paused' || !(before.state.waiting ?? []).some(row => row.step === request.authority_step)
      || before.task_links?.[request.authority_step]?.task !== request.task_id) throw new Error('The exact original claimed descendant is not currently waiting.');
  const prior = selected(before, request.step);
  if (prior.present !== true) throw new Error('The target has no accepted answer; this operation cannot answer a waiting step.');
  safeNumbers(prior.answer);
  const commandInput = { step: request.step, answer, why: request.why, authority_step: request.authority_step,
    task_id: request.task_id, expected_claim: request.expected_claim, expected_snapshot: request.expected_snapshot, expected_host_commit: request.expected_host_commit };
  let command;
  try { command = await runHost(['correct-guarded', before.run, '-'], JSON.stringify(commandInput), request.actor); }
  catch (error) { command = { code: null, started: true, stdout: '', stderr: 'The correction transport did not acknowledge: ' + error.message }; }
  receipt.submitted = command.started !== false;
  receipt.native_exit_code = command.code;
  receipt.native_signal = command.signal ?? null;
  receipt.native_said = command.stderr ?? '';
  receipt.native_said_truncated = command.stderr_truncated === true;
  if (command.native_environment) receipt.native_environment = command.native_environment;
  let native = null;
  try { if (!command.stdout_truncated) native = JSON.parse(command.stdout); } catch {}
  if (native?.protocol !== NATIVE) native = null;
  let after;
  try { after = await readContext('wf context after correction'); }
  catch (error) { return { ...receipt, outcome: 'readback-unavailable', correction_kept: null, error: error.message,
    next: 'Read the same original context and correction history. Do not resubmit or reset an uncertain operation.' }; }
  const proof = correctionProof(after, request, answer);
  const identityPreserved = sameOriginalIdentity(before, after);
  const historyPrefixPreserved = records(before).every((record, index) => isDeepStrictEqual(records(after)[index], record));
  const historyVerified = !!proof && identityPreserved && historyPrefixPreserved && isDeepStrictEqual(proof.record.old, prior.answer);
  const unchanged = native?.outcome === 'unchanged' && native.mutation_started === false && native.workflow_replayed === false
    && native.run === before.run && native.step === request.step && native.snapshot === before.snapshot && after.snapshot === before.snapshot
    && isDeepStrictEqual(selected(after, request.step), prior) && isDeepStrictEqual(records(after), records(before));
  return { ...receipt, outcome: historyVerified ? 'correction-kept' : unchanged ? 'unchanged' : native?.outcome === 'refused' && after.snapshot === before.snapshot ? 'refused' : 'correction-unconfirmed',
    correction_kept: historyVerified ? true : unchanged || (native?.outcome === 'refused' && after.snapshot === before.snapshot) ? false : null,
    history_verified: historyVerified, original_identity_preserved: identityPreserved,
    actual_correction: proof?.record ?? null, native_result: native, after: summary(after),
    changed_native_files: Object.keys(before.files ?? {}).filter(name => !isDeepStrictEqual(before.files[name], after.files?.[name])),
    workflow_replayed: unchanged ? false : null,
    next: 'Continue only from the current original waiting instructions and task generations. This receipt does not answer the authority task or complete the workflow.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) { raw += chunk; if (Buffer.byteLength(raw) > 65536) throw new Error('The typed correction request is too large.'); }
    process.stdout.write(JSON.stringify(await correctOriginalStep(JSON.parse(raw), await ownerDependencies())) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ protocol: PROTOCOL, submitted: false, outcome: 'refused', error: error.message }) + '\n');
    process.exitCode = 1;
  }
}
