#!/usr/bin/env node
// Resume the same failed native parent after repair, without supplying an answer.
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { checkedInput, contextOf, jsonOf, ownerDependencies, sameOriginal, selected, summary, safeNumbers } from './answer-step.mjs';
import { resumeAuthority } from './configured-native-runtime.mjs';

const IDENTITY = /^1f:[0-9a-f]{64}$/;
const HASH = /^(?:1f:)?[0-9a-f]{64}$/;
const hash = value => value.replace(/^1f:/, '');
const words = value => typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value);
const sameTime = (a, b) => typeof a === 'string' && typeof b === 'string' && Number.isFinite(Date.parse(a)) && Date.parse(a) === Date.parse(b);
const humanFiles = ['answered_by.json', 'answered_at.json', 'corrections.json'];

export function checkedResumeInput(input) {
  const { failed_step, ...answer } = input ?? {};
  checkedInput(answer);
  if (!words(failed_step) || failed_step.length > 2048) throw new Error('failed_step must name the exact failed native step observed.');
  return { ...answer, failed_step };
}

export function acceptedProof(before, request, answer) {
  const held = selected(before, request.step);
  if (held.present) safeNumbers(held.answer);
  const offer = before.task_links?.[request.step]?.native_answer_offer;
  if (before.task_links?.[request.step]?.task !== request.task_id || !held.present || !isDeepStrictEqual(held.answer, answer)
      || held.answered_by !== request.actor || !Number.isFinite(Date.parse(held.answered_at))
      || offer?.task !== request.task_id || offer?.by !== request.actor || offer?.claim?.taken_by !== request.actor
      || !words(offer?.claim?.take_request?.key) || !words(offer?.claim?.take_request?.signature)
      || !sameTime(offer?.claim?.taken_at, offer?.claim?.take_request?.taken_at)
      || !HASH.test(offer?.answer_identity ?? '') || !IDENTITY.test(held.value?.identity ?? '')
      || hash(offer.answer_identity) !== hash(held.value.identity)) {
    throw new Error('The original accepted answer, actual author and native claim witness were not proved.');
  }
  return { held, offer };
}

export async function resumeOriginalRun(input, { readBytes, runHost, readAuthority }) {
  const request = checkedResumeInput(input);
  const build = jsonOf(await runHost(['build-info'], '', request.actor), 'wf build-info');
  if (build.protocol !== 'workflow-host-build/1' || build.built_from !== request.expected_host_commit) {
    return { protocol: 'original-native-run-resume/1', resumed: false, outcome: 'host-build-mismatch', build };
  }
  const bytes = await readBytes(request.answer_file);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 4 * 1024 * 1024) throw new Error('The immutable accepted answer is unavailable or exceeds the native readback bound.');
  const answer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  safeNumbers(answer);
  const options = JSON.stringify({ sections: ['state', 'task_links', 'corrections'], answers: [request.step], limit: 1 });
  const before = contextOf(jsonOf(await runHost(['context', request.run, '-'], options, request.actor), 'wf context before resume'));
  if (before.snapshot !== request.expected_snapshot) throw new Error('The original context changed; read it again before resuming.');
  if (before.cancelled || before.status === 'cancelled' || before.state.status !== 'failed'
      || !before.state.failed?.some(failed => failed.step === request.failed_step)
      || before.state.waiting.length || before.state.stale?.includes(request.step)) {
    throw new Error('The original run is not at this observed failed program with its accepted step intact.');
  }
  const { held, offer } = acceptedProof(before, request, answer);
  const authority = await readAuthority(before.workflow, request.task_id);
  // Match native part_of: a non-empty array of non-empty string parents makes
  // this workflow a part. No workflow-specific allowlist or new admission row.
  const parents = Array.isArray(authority?.parents) ? authority.parents.filter(parent => typeof parent === 'string' && parent.length > 0) : [];
  if (authority?.recipe !== before.workflow || parents.length) throw new Error('The current workflow owner does not permit this standalone parent continuation.');
  if (authority.task !== request.task_id || authority.status !== 'Done' || authority.taken_by !== request.actor
      || !sameTime(authority.taken_at, offer.claim.taken_at)
      || authority.take_request?.key !== offer.claim.take_request.key || authority.take_request?.signature !== offer.claim.take_request.signature
      || !sameTime(authority.take_request?.taken_at, offer.claim.taken_at)) {
    throw new Error('The original Done task no longer holds the accepted answer claim witness.');
  }
  const receipt = { protocol: 'original-native-run-resume/1', resumed: false, requested_actor: request.actor,
    step: request.step, task_id: request.task_id, answer_file: request.answer_file, failed_step: request.failed_step,
    build, before: summary(before), authority, accepted_claim_witness: offer };
  let command;
  try { command = await runHost(['show', before.run], '', request.actor); }
  catch (error) { command = { code: null, started: true, stderr: 'Native continuation acknowledgement is unknown: ' + error.message }; }
  receipt.resumed = command.started !== false;
  receipt.native_exit_code = command.code;
  receipt.native_said = command.stderr ?? '';
  receipt.native_said_truncated = command.stderr_truncated === true;
  if (command.native_environment) receipt.native_environment = command.native_environment;
  let after;
  try { after = contextOf(jsonOf(await runHost(['context', request.run, '-'], options, request.actor), 'wf context after resume')); }
  catch (error) { return { ...receipt, outcome: 'readback-unavailable', error: error.message,
    next: 'Read the same original native context. A lost acknowledgement does not authorize a second run or replacement answer.' }; }
  const now = selected(after, request.step);
  const answerPreserved = now.present && isDeepStrictEqual(now.answer, held.answer) && isDeepStrictEqual(now.value, held.value)
    && now.answered_by === held.answered_by && now.answered_at === held.answered_at
    && humanFiles.every(file => Object.hasOwn(before.files, file) && Object.hasOwn(after.files, file) && isDeepStrictEqual(before.files[file], after.files[file]));
  const originalPreserved = sameOriginal(before, after);
  const proved = answerPreserved && originalPreserved;
  return { ...receipt, outcome: !proved ? 'original-resume-proof-incomplete' : command.started === false ? 'execution-environment-refused'
    : after.state.status === 'failed' ? 'original-run-still-failed' : after.state.waiting.length ? 'original-run-waiting' : 'original-run-continued',
    original_preserved: originalPreserved, accepted_answer_preserved: answerPreserved, after: summary(after),
    actual_answer: { value: now.value, answered_by: now.answered_by, answered_at: now.answered_at },
    next: 'Follow the actual original state. No answer was submitted or replaced, and this receipt does not approve content or publication.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) { raw += chunk; if (Buffer.byteLength(raw, 'utf8') > 32768) throw new Error('The typed resume request is too large.'); }
    const source = process.env.WORKSHOP_SOURCE;
    const deps = await ownerDependencies();
    const result = await resumeOriginalRun(JSON.parse(raw), { ...deps, readAuthority: (workflow, task) => resumeAuthority(source, workflow, task) });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ protocol: 'original-native-run-resume/1', resumed: false, outcome: 'refused', error: error.message }) + '\n');
    process.exitCode = 1;
  }
}
