// A failed native continuation keeps its original answer. This is evidence for the existing task consumer's
// qualified repair, never permission to ask the answered question again or to walk an uncertain effect.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { makeHashCodeHexFromBytes, makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { taskHasStop } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { NATIVE_DELIVERY_PROTOCOL, nativeProcessState } from './native-workflow-delivery.mjs';

const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const expand = value => value?.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
const originalFields = ['protocol', 'task', 'run', 'workflow', 'step', 'event_id', 'answer_identity'];
const claimFields = ['taken_by', 'taken_at', 'take_key', 'take_signature'];
const same = (left, right) => makeHashCodeHexFromJson(left) === makeHashCodeHexFromJson(right);
/** The existing native journal keeps an accepted stop before its marker is projected. A malformed entry at
 * this exact run key is unreadable authority; a neighbouring run's entry is never consulted. */
export function nativeJournalStopsRun(journal, run) {
  if (journal === null) return false;
  const row = journal?.row;
  if (!object(row) || row.run_id !== basename(run)) throw new Error('The exact native run journal is inconsistent.');
  if (row.status === 'cancelled' || row.cancellation != null) return true;
  if (row.replacement_intent == null && row.replaced_by == null) return false;
  const intent = row.replacement_intent;
  if (!object(intent) || intent.run !== run || !object(intent.note) || !object(row.replaced_by)
    || !same(intent.note, row.replaced_by) || typeof intent.note.replaced_by !== 'string'
    || !intent.note.replaced_by.trim() || intent.note.ended !== row.status)
    throw new Error('The exact native replacement journal is inconsistent.');
  return true;
}
const matches = (marker, request, state) => object(marker) && marker.state === state
  && originalFields.every(field => marker[field] === request[field])
  && claimFields.every(field => typeof marker[field] === 'string' && marker[field]);

function boundedText(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error('The evidence is not a bounded ordinary file.');
    const parts = [];
    let total = 0;
    while (total <= limit) {
      const buffer = Buffer.alloc(Math.min(65_536, limit + 1 - total));
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (!bytes) break;
      total += bytes;
      if (total > limit) throw new Error('The evidence changed beyond its declared byte bound.');
      parts.push(buffer.subarray(0, bytes));
    }
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true });
    if (named.isSymbolicLink() || named.dev !== before.dev || named.ino !== before.ino
      || before.size !== after.size || before.mtimeNs !== after.mtimeNs
      || named.size !== after.size || named.mtimeNs !== after.mtimeNs)
      throw new Error('The exact evidence file changed while it was read.');
    return Buffer.concat(parts, total).toString('utf8');
  } finally { closeSync(fd); }
}

function parentReader(settings) {
  const rules = settings.tasks?.execution_context;
  if (!rules || !Number.isSafeInteger(rules.max_parent_bytes) || rules.max_parent_bytes < 1)
    throw new Error('The native parent has no declared read bound.');
  const text = (path, optional = false) => {
    try {
      return boundedText(path, rules.max_parent_bytes);
    } catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  };
  const value = (path, optional = false) => {
    const bytes = text(path, optional);
    return bytes === null ? null : JSON.parse(bytes);
  };
  return { text, value };
}

function acceptedAnswer(reader, run, step) {
  const log = reader.text(join(run, 'answers.jsonl'), true);
  if (log !== null) {
    let found = false, answer;
    // This is the owner's committed-log convention: ignore an incomplete final line, keep all earlier records.
    for (const line of log.slice(0, log.lastIndexOf('\n') + 1).split('\n')) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.step !== step) continue;
      found = record.removed !== true;
      answer = record.answer;
    }
    return { found, answer };
  }
  const answers = reader.value(join(run, 'answers.json'), true);
  if (!object(answers)) throw new Error('The native accepted-answer store is missing or unreadable.');
  return { found: Object.hasOwn(answers, step), answer: answers[step] };
}

/** Read the exact native owner's current evidence without executing a workflow. The previous delivery may
 * have read an answer without completing its walk; that is a review of uncertain effects, not an unanswered ask.
 * The caller separately fences the previous/new canonical claim and the original review/continuation record. */
export function inspectNativeParentRepair(task, delivery, settings) {
  const no = (reason, unavailable = false) => ({ admitted: false, reason, unavailable });
  const request = delivery?.request, reply = delivery?.pending_reply;
  const id = task?.id ?? task?.handoff_id;
  const payload = task?.told_as?.payload;
  const rules = settings.tasks?.execution_context;
  if (!object(task) || taskHasStop(task) || task.withdrawn || task.stuck || task.in_the_way
    || !object(request) || request.protocol !== NATIVE_DELIVERY_PROTOCOL || request.store !== settings.tasks_store
    || request.task !== id || id !== `${settings.tasks.step_task_prefix}${request.event_id}`
    || task.told_as?.source !== 'wf-step-answered' || task.told_as.event_id !== request.event_id
    || payload?.run !== request.run || payload.workflow !== request.workflow || payload.step !== request.step
    || task.step !== request.step || !['anyone', 'ai'].includes(task.for) || payload.for !== task.for
    || !object(task.asks) || !Object.hasOwn(task, 'answer') || typeof request.answer_text !== 'string'
    || makeHashCodeHexFromBytes(Buffer.from(request.answer_text)) !== request.answer_identity)
    return no('The original accepted answer, generation or authority is not retained.');
  if (!delivery.needs_review || delivery.pending || nativeProcessState({ native_delivery: delivery }, settings).state !== 'absent'
    || !object(reply) || reply.requires_review !== true || !originalFields.every(field => reply[field] === request[field]))
    return no('The native owner has not returned a quiet, exact failed-parent review.');
  let answer;
  try { answer = JSON.parse(request.answer_text); }
  catch { return no('The original answer bytes are unreadable.'); }
  if (!same(answer, task.answer)) return no('Another canonical answer replaced the retained original result.');
  try {
    const root = realpathSync(expand(rules.native_runs));
    const run = request.run;
    if (!isAbsolute(run) || realpathSync(dirname(run)) !== root || lstatSync(run).isSymbolicLink()
      || !basename(run).endsWith(`-${request.workflow.replaceAll(':', '_')}`))
      return no('The native repair names no direct run in this existing owner store.');
    const reader = parentReader(settings);
    const stopped = () => {
      for (const name of ['cancelled.json', 'replaced_by.json']) {
        try { lstatSync(join(run, name)); return true; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const journal = reader.value(join(dirname(root), 'unsynced', basename(run)), true);
      return nativeJournalStopsRun(journal, run);
    };
    if (stopped()) return no('The original native parent is explicitly stopped.');
    const told = reader.value(join(run, 'told_waiting.json'))?.[request.step];
    if (!object(told) || told.task !== id || told.fact_id !== request.event_id || told.for !== task.for || told.told !== true)
      return no('The native owner names another task or generation.');
    const read = matches(told.native_read, request, 'read');
    const consumed = matches(told.native_consumed, request, 'consumed');
    const legacy = reply.legacy_completion_without_consumption_marker === true
      && told.native_read == null && told.native_consumed == null && reply.read_marker == null && reply.consumption_marker == null;
    if ((!read && !consumed && !legacy) || (reply.answer_read === true && (!read || !same(reply.read_marker, told.native_read)))
      || (reply.consumed === true && (!consumed || !same(reply.consumption_marker, told.native_consumed)))
      || reply.answer_read !== true && reply.consumed !== true && !legacy)
      return no('The original answer has no matching actual native read or consumption evidence.');
    const accepted = acceptedAnswer(reader, run, request.step);
    if (!accepted.found || !same(accepted.answer, answer)) return no('The native accepted answer changed or was removed.');
    const stateText = reader.text(join(run, 'last.json'));
    const state = JSON.parse(stateText);
    if (!object(state) || state.run !== run || state.workflow !== undefined && state.workflow !== request.workflow
      || taskHasStop(state) || state.cancelled || ['cancelled', 'skipped'].includes(state.status))
      return no('The original native parent is stopped or no longer has this identity.');
    const definitionText = reader.text(join(run, 'definition.json'));
    const definition = JSON.parse(definitionText);
    if (definition?.id !== request.workflow) return no('The native definition no longer names the original workflow.');
    const definitionIdentity = makeHashCodeHexFromBytes(Buffer.from(definitionText));
    const identity = makeHashCodeHexFromBytes(Buffer.from(stateText));
    const parent = { source: 'wf-step-answered', store: request.store, run, workflow: request.workflow,
      step: request.step, event_id: request.event_id };
    const native = { task: id, store: request.store, run, workflow: request.workflow, step: request.step,
      event_id: request.event_id, answer_identity: request.answer_identity, state_identity: identity,
      definition_identity: definitionIdentity,
      state_sha256: createHash('sha256').update(stateText).digest('hex'),
      definition_sha256: createHash('sha256').update(definitionText).digest('hex'),
      read_marker: read ? told.native_read : null, consumption_marker: consumed ? told.native_consumed : null,
      ...(legacy ? { legacy_completion_without_consumption_marker: true } : {}) };
    if (stopped()) return no('The original native parent was stopped while its repair evidence was read.');
    // Another worker's completed outcome is transport reconciliation, never permission to spend another AI run.
    if (state.status === 'completed' && !legacy) return { admitted: false, outcome_ready: true, parent, native_parent: native,
      reason: 'The original native parent already completed; return the unchanged result without a repair executor.' };
    if (reply.parent_state_identity !== identity || reply.parent_state_file !== join(run, 'last.json')
      || reply.parent_state_bytes !== Buffer.byteLength(stateText) || reply.parent_definition_identity !== definitionIdentity)
      return no('The native parent or definition changed after the retained failure; reread through its existing delivery owner.');
    if (state.status === 'running' || state.status === 'pending') return no('The native parent is still being worked on.');
    const failed = Array.isArray(state.failed) ? state.failed : [];
    const completed = Object.entries(state.steps ?? {}).filter(([, status]) => status === 'completed' || status?.status === 'completed')
      .map(([step]) => step).sort();
    const condition = { task: id, run, step: request.step, event_id: request.event_id, answer_identity: request.answer_identity,
      definition_identity: definitionIdentity, status: state.status,
      failed_steps: failed.map(item => item?.step).filter(step => typeof step === 'string').sort(),
      completed_steps: completed, answer_read: read, answer_consumed: consumed,
      legacy_completion_without_consumption_marker: legacy };
    return { admitted: true, parent, native_parent: native, condition_identity: makeHashCodeHexFromJson(condition),
      condition, original_answer_text: request.answer_text, original_request: request,
      parent_state: state, source_state_bytes: Buffer.byteLength(stateText),
      answered_by: reader.value(join(run, 'answered_by.json'), true)?.[request.step] ?? null,
      answered_at: reader.value(join(run, 'answered_at.json'), true)?.[request.step] ?? null };
  } catch { return no('The exact current native repair evidence could not be read.', true); }
}

/** A repair result is a deliberate effect review under the new claim. It does not replace the old answer and
 * it authorizes no walk until the native owner validates and consumes the same kept review once. */
export function checkNativeRepairResult(result, { review, record, task, checkedAt }) {
  const evidence = (value, most) => Array.isArray(value) && value.length > 0 && value.length <= most
    && value.every(row => object(row) && typeof row.ref === 'string' && row.ref.trim()
      && row.ref.length <= 2048 && typeof row.observation === 'string' && row.observation.trim() && row.observation.length <= 8000);
  const claim = result?.claim, take = task?.take_request;
  if (!object(result) || result.decision !== 'continue-original-parent' || !object(claim)
    || record.agent_id !== task.taken_by || record.taken_at !== task.taken_at
    || claim.taken_by !== record.agent_id || claim.taken_at !== record.taken_at
    || claim.take_key !== take?.key || claim.take_signature !== take?.signature
    || take?.key !== `${record.request_key}:take:${record.handoff_id}` || take.taken_at !== record.taken_at
    || taskHasStop(task) || !evidence(result.evidence, 16)
    || !Number.isFinite(Date.parse(result.checked_at)) || Date.parse(result.checked_at) < Date.parse(record.taken_at)
    || Date.parse(result.checked_at) > Date.parse(checkedAt)
    || !object(result.own_workflow) || typeof result.own_workflow.run !== 'string'
    || result.own_workflow.run.length > 4096 || result.own_workflow.run === review.native_parent.run
    || typeof result.own_workflow.actor !== 'string' || !result.own_workflow.actor || result.own_workflow.actor.length > 300
    || !Array.isArray(result.effects) || result.effects.length > 64
    || new Set(result.effects.map(effect => effect?.step)).size !== result.effects.length
    || result.effects.some(effect => !object(effect) || typeof effect.step !== 'string' || !effect.step
      || effect.step.length > 500 || effect.step === review.native_parent.step
      || !['already-kept', 'safe-to-repeat', 'not-run'].includes(effect.disposition) || !evidence(effect.evidence, 8))
    || Buffer.byteLength(JSON.stringify(result)) > 65_536)
    return 'The native-parent review has no exact current claim, own workflow or bounded effect evidence.';
  return null;
}

/** Read only the guard's exact claim association, never an actor claim embedded by the review writer. */
export function nativeRepairActor(receiptFile, record) {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(record.request_key)) throw new Error('The review has no safe actual claim key.');
  const file = `${receiptFile}.${record.request_key}.actor`;
  const text = boundedText(file, 16_384), actor = JSON.parse(text);
  if (actor.protocol !== 'task-worker-session-v1' || actor.task !== record.handoff_id
    || actor.request_key !== record.request_key || actor.taken_at !== record.taken_at || actor.pid !== record.pid
    || !Number.isSafeInteger(actor.pid) || actor.pid <= 0
    || typeof actor.session_id !== 'string' || !actor.session_id || actor.session_id.length > 1024
    || typeof actor.ai_id !== 'string' || !actor.ai_id.startsWith('ai:') || actor.ai_id.length > 1024)
    throw new Error('The kept actor association belongs to another claim or worker.');
  return { text, identity: makeHashCodeHexFromBytes(Buffer.from(text)), actor };
}

/** The existing consumer keeps the review from its bound file under the actual new claim. The original answer
 * stays unchanged; this result reviews only the native parent's effects and is consumed once by that owner. */
export function nativeRepairResult(settings, records, record, task, checkedAt) {
  const review = record.native_parent_review;
  const context = record.native_parent_repair_context;
  const expected = `${records.file(record.handoff_id)}.${record.request_key}.review-result`;
  if (!object(review) || review.kind !== 'native-parent-repair' || context?.review_id !== review.id
    || record.native_repair_result_file !== expected) throw new Error('The repair result was not bound to this new claim before launch.');
  const text = boundedText(expected, 65_536), result = JSON.parse(text);
  const refusal = checkNativeRepairResult(result, { review, record, task, checkedAt });
  if (refusal) throw new Error(refusal);
  const actor = nativeRepairActor(records.file(record.handoff_id), record);
  if (result.own_workflow.actor !== actor.actor.session_id) throw new Error('The effect review borrowed another native session.');
  const reader = parentReader(settings), root = realpathSync(expand(settings.tasks.execution_context.native_runs));
  const run = result.own_workflow.run;
  if (!isAbsolute(run) || realpathSync(dirname(run)) !== root || lstatSync(run).isSymbolicLink()
    || run === review.native_parent.run || reader.value(join(run, 'started_by.json')) !== actor.actor.session_id)
    throw new Error('The review did not run inside this exact worker session’s own native workflow.');
  for (const marker of ['cancelled.json', 'replaced_by.json']) {
    try { lstatSync(join(run, marker)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    throw new Error('The reviewer’s own workflow was cancelled or replaced.');
  }
  const journal = reader.value(join(dirname(root), 'unsynced', basename(run)), true);
  if (nativeJournalStopsRun(journal, run))
    throw new Error('The reviewer’s own workflow has a cancelled or replaced owner journal.');
  const definition = reader.value(join(run, 'definition.json'));
  if (!object(definition) || typeof definition.id !== 'string' || !definition.id.trim())
    throw new Error('The reviewer’s own native workflow has no kept definition.');
  return { result, result_text: text, result_identity: makeHashCodeHexFromBytes(Buffer.from(text)),
    actor_receipt: { text: actor.text, identity: actor.identity } };
}
