#!/usr/bin/env node
// The original native host owns every workflow mutation. This adapter supplies
// one identity-checked Files answer to its fixed "answer" verb and reads its proof.
import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { nativeWithConfiguredPython } from './configured-native-runtime.mjs';

const IDENTITY = /^1f:[0-9a-f]{64}$/;
const NATIVE_HASH = /^(?:1f:)?[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const MAX_HOST_BYTES = 8 * 1024 * 1024;
const INPUTS = new Set(['computer', 'run', 'step', 'actor', 'task_id', 'answer_file', 'expected_snapshot', 'expected_host_commit']);
const ORIGINAL_FILES = ['definition.json', 'input.json', 'started_by.json', 'starter.json', 'person.json', 'started_at.json', 'workshop_tree.json'];
const text = (value, most) => typeof value === 'string' && value.length > 0 && value.length <= most && !/[\0\r\n]/.test(value);

export function checkedInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('One typed original-step request is required.');
  const extra = Object.keys(input).find(key => !INPUTS.has(key));
  if (extra) throw new Error('The original-step adapter does not take ' + extra + '.');
  if (!text(input.run, 4096) || !isAbsolute(input.run)) throw new Error('run must be the exact absolute original native folder.');
  if (!text(input.step, 2048)) throw new Error('step must name one exact waiting step.');
  if (!text(input.actor, 1024)) throw new Error('actor must be the actual canonical claimant.');
  if (!text(input.task_id, 4096) || !input.task_id.startsWith('record:calendar-task:')) throw new Error('task_id must name the original claimed task.');
  if (!IDENTITY.test(input.answer_file ?? '')) throw new Error('answer_file must be an immutable Files identity.');
  if (!IDENTITY.test(input.expected_snapshot ?? '')) throw new Error('expected_snapshot must come from the original context reader.');
  if (!COMMIT.test(input.expected_host_commit ?? '')) throw new Error('expected_host_commit must name the reviewed native host build.');
  return input;
}

export function safeNumbers(value) {
  if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new Error('The answer contains a number this JSON transport cannot compare exactly; preserve it through an exact-number owner before submitting.');
  }
  if (Array.isArray(value)) value.forEach(safeNumbers);
  else if (value && typeof value === 'object') Object.values(value).forEach(safeNumbers);
}

export function jsonOf(result, operation) {
  if (!result || result.code !== 0 || result.stdout_truncated) {
    throw new Error(operation + ' did not return a complete successful native answer: ' + (result?.stderr || result?.signal || result?.code || 'no answer'));
  }
  try { return JSON.parse(result.stdout); } catch { throw new Error(operation + ' did not return JSON.'); }
}

export function contextOf(value) {
  if (value?.protocol !== 'native-workflow-context/1' || value.read_only !== true || !text(value.run, 4096) || !value.original || !value.answers?.selected) {
    throw new Error('The installed host did not return the original native context protocol.');
  }
  if (!Array.isArray(value.state?.waiting) || (value.state?.stale !== undefined && !Array.isArray(value.state.stale))) {
    throw new Error('The installed host did not return complete native waiting and stale state.');
  }
  return value;
}

export const selected = (context, step) => context.answers.selected[step] ?? { present: false };
export const summary = context => ({
  run: context.run, folder: context.folder, workflow: context.workflow, original: context.original,
  snapshot: context.snapshot, files: context.files, status: context.state?.status ?? context.status,
  waiting: (context.state?.waiting ?? []).map(row => ({ step: row.step, for: row.for })),
  failed: context.state?.failed ?? [], stale: context.state?.stale ?? [],
});
export const sameOriginal = (before, after) => before.run === after.run && before.workflow === after.workflow
  && before.folder === after.folder && isDeepStrictEqual(before.original, after.original)
  && ORIGINAL_FILES.every(name => Object.hasOwn(before.files ?? {}, name) && Object.hasOwn(after.files ?? {}, name)
    && (before.files[name] === null ? !['definition.json', 'input.json'].includes(name) : IDENTITY.test(before.files[name]?.identity ?? ''))
    && isDeepStrictEqual(before.files[name], after.files[name]));
const hashWithoutPrefix = value => typeof value === 'string' ? value.replace(/^1f:/, '') : value;

export async function answerOriginalStep(input, { readBytes, runHost }) {
  const request = checkedInput(input);
  const build = jsonOf(await runHost(['build-info'], '', request.actor), 'wf build-info');
  if (build.protocol !== 'workflow-host-build/1' || build.built_from !== request.expected_host_commit) {
    return { protocol: 'original-native-step-answer/1', submitted: false, outcome: 'host-build-mismatch', build,
      expected_host_commit: request.expected_host_commit };
  }
  // keptBytesHere is the existing Files transport: it reads the actual immutable
  // object and refuses any bytes whose BLAKE3 is not the requested identity.
  const bytes = await readBytes(request.answer_file);
  if (!(bytes instanceof Uint8Array)) throw new Error('Files does not hold the answer_file.');
  if (bytes.byteLength > MAX_ANSWER_BYTES) throw new Error('The answer exceeds the native selected-answer readback bound of 4 MiB.');
  const answerText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let answer;
  try { answer = JSON.parse(answerText); } catch { throw new Error('The Files answer must contain valid UTF-8 JSON.'); }
  safeNumbers(answer);
  const options = JSON.stringify({ sections: ['state', 'task_links', 'corrections'], answers: [request.step], limit: 1 });
  const before = contextOf(jsonOf(await runHost(['context', request.run, '-'], options, request.actor), 'wf context before'));
  const prior = selected(before, request.step);
  const receipt = {
    protocol: 'original-native-step-answer/1', submitted: false, build,
    answer_file: request.answer_file, answer_bytes: bytes.byteLength, requested_actor: request.actor,
    step: request.step, task_id: request.task_id, before: summary(before),
  };
  if (before.task_links?.[request.step]?.task !== request.task_id) throw new Error('The original native step does not name this task_id.');
  if (before.cancelled || before.status === 'cancelled' || before.state?.status === 'cancelled') throw new Error('The original run is cancelled.');
  if (prior.present) {
    if (!isDeepStrictEqual(prior.answer, answer)) throw new Error('The original step already holds a different answer; this operation never corrects or replaces it.');
    if ((before.state?.waiting ?? []).some(row => row.step === request.step) || (before.state?.stale ?? []).includes(request.step)) {
      throw new Error('The original step has retained but waiting or stale evidence; its owner must resolve that state.');
    }
    return { ...receipt, outcome: 'already-held', answer_held: true, actual_answer: {
      value: prior.value, answered_by: prior.answered_by, answered_at: prior.answered_at,
    }, original_preserved: true, after: summary(before), workflow_replayed: false };
  }
  if (before.snapshot !== request.expected_snapshot) throw new Error('The original context changed since expected_snapshot; read the current original run before answering.');
  if (!(before.state?.waiting ?? []).some(row => row.step === request.step)) throw new Error('This exact original step is not waiting.');
  // Actor is only this child process's identity. No starter, stored actor, claim,
  // run input, definition, or state file is changed by the adapter.
  let command;
  try {
    command = await runHost(['answer', before.run, request.step, '-'], answerText, request.actor);
  } catch (error) {
    // A lost transport acknowledgement cannot tell us whether native work ran.
    // Read the original evidence below instead of reporting a failed submission.
    command = { code: null, started: true, stderr: 'The native answer transport did not acknowledge: ' + error.message };
  }
  receipt.submitted = command.started !== false;
  receipt.native_exit_code = command.code;
  receipt.native_signal = command.signal ?? null;
  receipt.native_said = command.stderr ?? '';
  receipt.native_said_truncated = command.stderr_truncated === true;
  if (command.native_environment) receipt.native_environment = command.native_environment;
  let after;
  try {
    after = contextOf(jsonOf(await runHost(['context', request.run, '-'], options, request.actor), 'wf context after'));
  } catch (error) {
    return { ...receipt, outcome: 'readback-unavailable', answer_held: null, error: error.message,
      next: 'Read the same original context. Do not assume failure or resubmit a different answer.' };
  }
  const held = selected(after, request.step);
  const matches = held.present === true && isDeepStrictEqual(held.answer, answer);
  const preserved = sameOriginal(before, after);
  const offer = after.task_links?.[request.step]?.native_answer_offer;
  const witness = matches && offer?.task === request.task_id && offer?.by === request.actor
    && offer?.claim?.taken_by === request.actor
    && text(offer?.claim?.taken_at, 128)
    && text(offer?.claim?.take_request?.key, 4096)
    && text(offer?.claim?.take_request?.signature, 4096)
    && offer.claim.take_request.taken_at === offer.claim.taken_at
    && NATIVE_HASH.test(offer?.answer_identity ?? '') && IDENTITY.test(held.value?.identity ?? '')
    && hashWithoutPrefix(offer?.answer_identity) === hashWithoutPrefix(held.value?.identity);
  const authored = matches && held.answered_by === request.actor && typeof held.answered_at === 'string' && Number.isFinite(Date.parse(held.answered_at));
  let taskProjection = null, projectionError = null;
  try {
    const projected = jsonOf(await runHost(['sync-tasks', before.run], '', request.actor), 'wf sync-tasks preview');
    if (projected.run !== before.run || projected.applied !== false || projected.workflow_replayed !== false) throw new Error('The native task preview did not retain its read-only contract.');
    taskProjection = {
      task: request.task_id,
      settlements: (projected.settlements ?? []).filter(row => row.task === request.task_id),
      unchanged: (projected.unchanged ?? []).filter(row => row.task === request.task_id),
      applied: false, workflow_replayed: false,
    };
  } catch (error) { projectionError = error.message; }
  const done = taskProjection?.unchanged?.some(row => row.task === request.task_id && row.status === 'Done') === true;
  return { ...receipt, outcome: matches && authored && preserved && witness ? (done ? 'answer-kept-task-done' : 'answer-kept-task-projection-pending') : matches ? 'answer-kept-proof-incomplete' : 'answer-not-kept',
    answer_held: matches, answer_author_verified: authored, original_preserved: preserved, claim_witness_verified: witness,
    actual_answer: held.present ? { value: held.value, answered_by: held.answered_by, answered_at: held.answered_at } : null,
    native_claim_witness: offer ?? null,
    task_projection: taskProjection, task_projection_error: projectionError, task_done: done,
    after: summary(after), next: 'Use the original context reader for the next waiting instructions; this receipt does not mark the workflow or content complete.' };
}

// Fixed native program, fixed verbs chosen above, no shell or caller environment.
export function runNativeHost(args, stdin, actor, nativeEnvironment = {}) {
  return new Promise(resolve => {
    const child = spawn('wf', args, { shell: false, env: { ...process.env, ...nativeEnvironment, WF_ACTOR: actor }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    let started = false, outBytes = 0, errBytes = 0, outKept = 0, errKept = 0;
    child.once('spawn', () => { started = true; });
    child.stdout.on('data', chunk => { outBytes += chunk.length; if (outKept < MAX_HOST_BYTES) { const keep = chunk.subarray(0, MAX_HOST_BYTES - outKept); out.push(keep); outKept += keep.length; } });
    child.stderr.on('data', chunk => { errBytes += chunk.length; err.push(chunk); errKept += chunk.length; while (errKept > 16384 && err.length > 1) errKept -= err.shift().length; });
    child.once('error', error => resolve({ code: null, started, stdout: '', stderr: error.message }));
    child.once('close', (code, signal) => resolve({ code, signal, started,
      stdout: Buffer.concat(out).toString('utf8'), stdout_truncated: outBytes > MAX_HOST_BYTES,
      stderr: Buffer.concat(err).subarray(-16384).toString('utf8'), stderr_truncated: errBytes > 16384 }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

export async function ownerDependencies() {
  const source = process.env.WORKSHOP_SOURCE;
  if (!source || !isAbsolute(source)) throw new Error('The tool needs its installed Workshop source_tree; no caller path is substituted.');
  const { keptBytesHere } = await import(pathToFileURL(join(source, 'tools/live-namespace/do-work/kept-bytes-on-this-computer.mjs')).href);
  return { readBytes: keptBytesHere().readBytes, runHost: nativeWithConfiguredPython(runNativeHost, source) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (Buffer.byteLength(raw, 'utf8') > 32768) throw new Error('The typed original-step request is too large.');
    }
    const result = await answerOriginalStep(JSON.parse(raw), await ownerDependencies());
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ protocol: 'original-native-step-answer/1', submitted: false, outcome: 'refused', error: error.message }) + '\n');
    process.exitCode = 1;
  }
}

