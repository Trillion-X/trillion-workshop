// A native workflow's exact task answer returning through its existing host. The task, its started receipt and
// the native accepted-answer store remain the durable work; this module creates no queue, watcher or AI worker.
import { execFileSync } from 'node:child_process';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

export const NATIVE_DELIVERY_PROTOCOL = 'native-task-answer-v1';
const fields = ['protocol', 'task', 'store', 'run', 'workflow', 'step', 'event_id', 'taken_by', 'taken_at', 'take_key', 'take_signature', 'answer_identity', 'review_id', 'review_identity'];
const replyFields = fields.filter(field => field !== 'store');
const matches = (left, right, keys = fields) => keys.every(key => left?.[key] === right?.[key]);
const refusal = words => Object.assign(new Error(words), { refused: true });
const dataOf = settings => settings.tasks?.execution_context?.native_continuation;
const identity = value => makeHashCodeHexFromBytes(Buffer.from(JSON.stringify(value)));
const birthValid = birth => Array.isArray(birth) && birth.length === 2
  && Number.isSafeInteger(birth[0]) && birth[0] > 0 && Number.isSafeInteger(birth[1]) && birth[1] >= 0 && birth[1] < 1_000_000;
const positivePid = value => Number.isSafeInteger(value) && value > 0;
const baselineValid = (rows, anchor = null) => Array.isArray(rows)
  && new Set(rows.map(row => row?.pid)).size === rows.length
  && rows.every(row => positivePid(row?.pid) && birthValid(row?.birth)
    && (!anchor || row.birth[0] < anchor[0] || row.birth[0] === anchor[0] && row.birth[1] < anchor[1]));

/** Consume the existing running-programs public inspector. It owns the OS-specific process/session rules;
 * this adapter keeps only the original native delivery's birth-qualified observation, never another registry. */
function processInspector(settings, locate = program => program, env = process.env) {
  const data = dataOf(settings)?.process_inspection;
  if (typeof data?.program !== 'string' || !data.program || typeof data.script !== 'string' || !data.script
    || !Number.isSafeInteger(data.timeout_ms) || data.timeout_ms < 1 || data.timeout_ms > 10_000
    || !Number.isSafeInteger(data.most_bytes) || data.most_bytes < 1 || data.most_bytes > 16_777_216)
    throw new Error('The existing native process inspector is not configured.');
  const program = locate(data.program);
  if (!program) throw new Error('The existing process inspector program is unavailable.');
  const script = fileURLToPath(new URL(data.script, import.meta.url));
  const size = statSync(script).size;
  if (size < 1 || size > data.most_bytes) throw new Error('The existing process inspector source is outside its bound.');
  const source = readFileSync(script);
  if (source.length !== size) throw new Error('The existing process inspector source changed while it was read.');
  const sourceIdentity = makeHashCodeHexFromBytes(source);
  return { program, script, source_identity: sourceIdentity,
    read(operation, args = [], input = null) {
      return JSON.parse(execFileSync(program, [script, operation, ...args], { env, encoding: 'utf8',
        ...(input === null ? {} : { input: JSON.stringify(input) }), timeout: data.timeout_ms,
        maxBuffer: data.most_bytes, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] }));
    } };
}

const processKey = process => identity({ protocol: process.protocol, pid: process.pid, sid: process.sid,
  group: process.group, birth: process.birth, started: process.started, baseline: process.baseline,
  request_identity: process.request_identity });

/** The leader's disappearance is insufficient: its original session can still contain a live tool descendant.
 * An unknown or reused PID is review evidence, never an alive assertion, absence proof or signal authority. */
export function nativeProcessState(record, settings, { locate, env } = {}) {
  const delivery = record?.native_delivery;
  if (!positivePid(delivery?.pid)) return { state: 'absent', why: 'No native child was admitted.' };
  const kept = delivery.process;
  if (kept?.protocol !== 'native-process-session-v1' || kept.pid !== delivery.pid || kept.sid !== kept.pid
    || kept.group !== kept.pid || !birthValid(kept.birth) || typeof kept.started !== 'string'
    || !baselineValid(kept.baseline, kept.birth) || kept.request_identity !== identity(delivery.request)
    || kept.identity !== processKey(kept))
    return { state: 'unknown', why: 'The original native process has no complete claim-bound session identity.' };
  if (delivery.process_absence?.process_identity === kept.identity)
    return { state: 'absent', proof: delivery.process_absence };
  try {
    const inspector = processInspector(settings, locate, env);
    const absent = inspector.read('session-absent', [], { sid: kept.sid, anchor_birth: kept.birth, baseline: kept.baseline });
    if (typeof absent !== 'boolean') throw new Error('The existing inspector returned no complete session observation.');
    return absent ? { state: 'absent', proof: { process_identity: kept.identity, inspector_identity: inspector.source_identity } }
      : { state: 'running', process_identity: kept.identity };
  } catch (error) { return { state: 'unknown', why: error?.message ?? String(error) }; }
}
export const nativeProcessAlive = (record, settings, options) => nativeProcessState(record, settings, options).state === 'running';

/** An older host must be detected before an unassigned question consumes a claim or an AI attempt. This probe
 * executes no workflow, reads no task store and changes no run. The caller uses its ordinary program resolver. */
export function nativeContinuationReady(settings, locate, env, { withProcessBaseline = false } = {}) {
  const data = dataOf(settings);
  try {
    if (data?.protocol !== NATIVE_DELIVERY_PROTOCOL || !Array.isArray(data.probe) || !data.probe.length
      || !Array.isArray(data.command) || !data.command.length || [...data.command, ...data.probe].some(part => typeof part !== 'string' || !part)
      || !Number.isInteger(data.start_within_seconds) || data.start_within_seconds < 1 || data.start_within_seconds > 1800
      || !Number.isInteger(data.probe_timeout_ms) || data.probe_timeout_ms < 1
      || !Number.isInteger(data.most_request_bytes) || data.most_request_bytes < 1
      || !Number.isInteger(data.most_reply_bytes) || data.most_reply_bytes < 1)
      throw new Error('No native continuation protocol is configured.');
    const program = locate(data.probe[0]);
    if (!program) throw new Error('The native workflow host is not installed.');
    const value = JSON.parse(execFileSync(program, data.probe.slice(1), { env, encoding: 'utf8',
      timeout: data.probe_timeout_ms, maxBuffer: data.most_reply_bytes, stdio: ['ignore', 'pipe', 'pipe'] }));
    if (value.protocol !== data.protocol || value.requires_own_process_group !== true
      || value.task_store !== settings.tasks_store
      || value.max_request_bytes < data.most_request_bytes || value.deadline_kind !== 'start-before'
      || value.walk_wall_time_limit !== false || value.max_start_delay_ms < data.start_within_seconds * 1000)
      throw new Error('The installed native host does not support this exact bounded task return.');
    const inspector = processInspector(settings, locate, env);
    const baseline = inspector.read('session-baseline');
    if (!baselineValid(baseline)) throw new Error('The existing process inspector returned no complete prelaunch baseline.');
    return { ready: true, protocol: value.protocol, review_protocol: value.review_protocol ?? null,
      process_inspector: { program: inspector.program, script: inspector.script, source_identity: inspector.source_identity },
      ...(withProcessBaseline ? { process_baseline: baseline } : {}),
      host: { program: realpathSync(program), built_from: /^[0-9a-f]{40}$/.test(value.wf_built_from ?? '') ? value.wf_built_from : null,
        native_runs: typeof value.native_runs === 'string' ? value.native_runs : null } };
  } catch (error) { return { ready: false, reason: error?.message ?? String(error) }; }
}

/** Keep the delivery before the original answer write. A repeated finish reuses the exact same claim and result;
 * it can never replace a pending result or borrow a later claim made by the same worker. */
export function prepareNativeDelivery(settings, records, job, read, answer, at) {
  if (read?.told_as?.source !== 'wf-step-answered') return null;
  const record = records.one(job.handoff_id);
  // A reviewed native-parent repair has its own guard/claim context. Its already-answered question must never be
  // represented as ordinary unanswered-step admission; only this result-return boundary reads its parent locator.
  const repair = record?.native_parent_repair_context;
  const context = repair ? repair.parent : record?.workflow_context;
  const take = read.take_request;
  const data = dataOf(settings);
  const kept = record?.native_delivery;
  const protocol = kept?.request?.protocol ?? data?.protocol;
  if (protocol !== NATIVE_DELIVERY_PROTOCOL || !context || context.source !== 'wf-step-answered'
    || Boolean(repair && record.workflow_context)
    || context.store !== settings.tasks_store || record.agent_id !== job.agent_id || record.taken_at !== job.taken_at
    || read.taken_by !== job.agent_id || read.taken_at !== job.taken_at
    || take?.key !== `${record.request_key}:take:${job.handoff_id}` || typeof take.signature !== 'string'
    || !take.signature || take.taken_at !== job.taken_at || context.run !== read.told_as.payload?.run || context.step !== read.told_as.payload?.step
    || context.workflow !== read.told_as.payload?.workflow || typeof read.told_as.event_id !== 'string') {
    throw refusal('The original native answer has no exact persisted task claim and parent context.');
  }
  const answerText = JSON.stringify(answer);
  if (typeof answerText !== 'string') throw refusal('The native workflow answer must be a JSON value.');
  const reviewed = repair && (repair.review_id !== undefined || repair.review_identity !== undefined);
  if (reviewed && (typeof repair.review_id !== 'string' || !repair.review_id.trim() || repair.review_id.length > 200
    || typeof repair.review_identity !== 'string' || !/^1f:[0-9a-f]{64}$/.test(repair.review_identity)))
    throw refusal('The native parent repair has no exact kept review result identity.');
  const request = { protocol, task: job.handoff_id, store: context.store, run: context.run,
    workflow: context.workflow, step: context.step, event_id: read.told_as.event_id,
    taken_by: job.agent_id, taken_at: job.taken_at, take_key: take.key, take_signature: take.signature,
    answer_text: answerText, answer_identity: makeHashCodeHexFromBytes(Buffer.from(answerText)), offered_at: at.toISOString(),
    ...(reviewed ? { review_id: repair.review_id, review_identity: repair.review_identity } : {}) };
  if (kept) {
    if (!matches(kept.request, request) || kept.request.answer_text !== request.answer_text)
      throw refusal('A different native result or claim is already retained on this original task.');
    return kept;
  }
  if (!Number.isSafeInteger(data?.most_request_bytes) || data.most_request_bytes < 1
    || Buffer.byteLength(JSON.stringify({ ...request, deadline_ms: Number.MAX_SAFE_INTEGER })) > data.most_request_bytes)
    throw refusal('The exact native answer exceeds the supported return bound.');
  const delivery = { request, pending: true, attempts: 0, offered_at: request.offered_at };
  records.update(job.handoff_id, { native_delivery: delivery, answer_pending: true, release_pending: false });
  return delivery;
}

const checkedReply = (reply, request) => {
  if (!matches(reply, request, replyFields) || !['accepted', 'pending', 'refused'].includes(reply?.state)) return null;
  if (reply.state === 'accepted' && (typeof reply.answered_by !== 'string' || !reply.answered_by
    || !Number.isFinite(Date.parse(reply.answered_at)) || typeof reply.parent_status !== 'string'
    || !Array.isArray(reply.waiting) || !Array.isArray(reply.failed))) return null;
  return reply;
};
const readReply = (file, request, data) => {
  if (!file || !Number.isSafeInteger(data?.most_reply_bytes) || data.most_reply_bytes < 1) return null;
  try {
    const size = statSync(file).size;
    if (!size || size > data.most_reply_bytes) return null;
    return checkedReply(JSON.parse(readFileSync(file, 'utf8')), request);
  } catch { return null; }
};

/** The native child uses the existing durable-PID launch gate and its own process group. The request must start
 * promptly, but a running workflow keeps its tools' own deadlines: a productive local tool is never killed merely
 * because the walk took longer. Its output stays beside this original run and the ordinary pass recovers it.
 * A recovery pass can defer waiting for the child through its existing run/finalization promises. */
export async function continueNativeDelivery(settings, records, record, { now = () => new Date(), locate, env, spawnRun, defer = false,
  canStart = () => ({ allowed: false, why: 'This native return has no current resource admission.' }) }) {
  const data = dataOf(settings);
  const original = record.native_delivery;
  if (!original) throw refusal('No native answer delivery is retained.');
  const keep = patch => {
    const latest = records.one(record.handoff_id);
    if (!latest || latest.agent_id !== record.agent_id || latest.taken_at !== record.taken_at
      || !matches(latest.native_delivery?.request, original.request)) throw refusal('The original native delivery claim changed.');
    return records.update(record.handoff_id, { native_delivery: { ...latest.native_delivery, ...patch } }).native_delivery;
  };
  const settle = reply => {
    if (reply?.state === 'accepted') { keep({ pending: false, ack: reply, acknowledged_at: now().toISOString() }); return reply; }
    if (reply?.state === 'refused') { keep({ pending: false, needs_review: true, refusal: reply,
      ...(reply.repair_kind ? { repair_kind: reply.repair_kind } : {}), review_at: now().toISOString() }); return reply; }
    if (reply?.state === 'pending') {
      if (reply.requires_review === true) {
        const refused = { ...reply, state: 'refused' };
        keep({ pending: false, pending_reply: reply, needs_review: true, refusal: refused, review_at: now().toISOString() });
        return refused;
      }
      keep({ pending: true, pending_reply: reply });
    }
    return null;
  };
  const observeProcess = () => {
    const state = nativeProcessState(records.one(record.handoff_id), settings, { locate, env });
    if (state.state === 'absent' && state.proof) keep({ process_absence: { ...state.proof, at: now().toISOString() } });
    return state;
  };
  const uncertainProcess = state => {
    const latest = records.one(record.handoff_id).native_delivery;
    const waits = data?.retry_after_seconds;
    const checks = latest.process_checks ?? 0;
    if (!latest.process || !Array.isArray(waits) || !waits.length || !Number.isSafeInteger(checks) || checks >= waits.length)
      return settle({ ...original.request, answer_text: undefined, state: 'refused', repair_kind: 'native-process-identity',
        why: `The original native effect remains unverified. Review this exact session and saved result without rerunning it or signalling a reused PID. ${state.why}` });
    if (latest.process_next_at && now().getTime() < Date.parse(latest.process_next_at))
      return { state: 'pending', why: 'The same native session awaits its existing bounded inspection time.' };
    const count = checks + 1;
    keep({ pending: true, process_checks: count, process_reason: state.why,
      process_next_at: count < waits.length ? new Date(now().getTime() + waits[count] * 1000).toISOString() : null });
    return count >= waits.length ? uncertainProcess(state) : { state: 'pending', why: state.why };
  };
  // Even a complete-looking output cannot release this claim while any member of its original native session
  // is still alive. A reused or unreadable PID is neither a live assertion nor permission to replay the effect.
  const currentProcess = observeProcess();
  if (currentProcess.state === 'running') return { state: 'pending', why: 'The same native continuation session is still running.' };
  if (currentProcess.state === 'unknown') return uncertainProcess(currentProcess);
  if (checkedReply(original.ack, original.request)?.state === 'accepted') return original.ack;
  if (original.needs_review) return original.refusal ?? { state: 'refused', why: original.last_error ?? 'The native delivery exhausted its bounded attempts.' };
  const saved = data?.protocol === NATIVE_DELIVERY_PROTOCOL ? readReply(original.reply_file, original.request, data) : null;
  const settled = settle(saved);
  if (settled) return settled;
  const unavailable = why => settle({ ...original.request, answer_text: undefined, state: 'refused',
    repair_kind: 'native-host-unavailable', why: `The original answer is retained, but its native consumer remains unavailable after bounded checks. Restore the existing host and deliver this same result without another answerer. ${why}` });
  if (data?.protocol !== NATIVE_DELIVERY_PROTOCOL)
    return unavailable('The current settings no longer name the original native continuation protocol.');
  const waits = data.retry_after_seconds;
  if (!Array.isArray(waits) || !waits.length || waits.some(value => !Number.isFinite(value) || value < 0))
    return unavailable('The current native continuation has no valid bounded retry policy.');
  // An unavailable binary/protocol is repair work, not an unbounded global admission lock. These checks use the
  // ordinary pass and the same bounded retry schedule; they consume neither an AI attempt nor a native execution.
  // Persist the count before returning so a lost coordinator cannot restart the unavailable-condition budget.
  const unavailableChecks = original.unavailable_checks ?? 0;
  if (!Number.isSafeInteger(unavailableChecks) || unavailableChecks < 0)
    return unavailable('The retained unavailable-condition count is invalid.');
  if (unavailableChecks >= waits.length) return unavailable(original.unavailable_reason ?? original.last_error ?? 'No compatible native protocol is installed.');
  if ((original.attempts ?? 0) >= waits.length) {
    const reply = { ...original.request, answer_text: undefined, state: 'refused',
      why: 'The original native answer remains unacknowledged after its bounded continuation attempts; review this original result and parent without rerunning the AI.' };
    return settle(reply);
  }
  if (original.ended_at && now().getTime() < Date.parse(original.ended_at) + waits[original.attempts ?? 0] * 1000)
    return { state: 'pending', why: 'The original native continuation is waiting for its existing retry time.' };
  if (original.unavailable_next_at && now().getTime() < Date.parse(original.unavailable_next_at))
    return { state: 'pending', why: 'The retained result is waiting for its existing native-host check time.' };
  const ready = nativeContinuationReady(settings, locate, env, { withProcessBaseline: true });
  const program = ready.ready ? locate(data.command?.[0]) : null;
  const missing = !ready.ready ? ready.reason : !program ? 'The native workflow continuation command is missing.'
    : original.request.review_id && ready.review_protocol !== 'native-parent-review-v1'
      ? 'The installed native host does not support the kept same-original repair review.' : null;
  if (missing) {
    const checks = unavailableChecks + 1, at = now();
    keep({ pending: true, unavailable_checks: checks, unavailable_last_at: at.toISOString(),
      unavailable_reason: missing, last_error: missing,
      unavailable_next_at: checks < waits.length ? new Date(at.getTime() + waits[checks] * 1000).toISOString() : null });
    return checks >= waits.length ? unavailable(missing) : { state: 'pending', why: missing };
  }
  if (original.unavailable_next_at) keep({ unavailable_next_at: null, available_again_at: now().toISOString() });
  const admission = canStart();
  if (admission?.allowed !== true) return { state: 'pending', waiting_for_resources: true,
    why: admission?.why ?? 'The current computer has no capacity for another native continuation.' };
  // The resource owner reserves this one pass's start before the child exists. The exact process incarnation is
  // kept while the already-existing launch pipe is still closed, so a lost coordinator cannot run an unrecorded effect.
  const inspector = processInspector(settings, locate, env);
  if (inspector.source_identity !== ready.process_inspector.source_identity)
    return { state: 'pending', why: 'The existing process inspector changed before the native start.' };
  const attempt = (original.attempts ?? 0) + 1;
  const replyFile = join(dirname(record.log), `${encodeURIComponent(record.handoff_id)}.native-${record.request_key}-${attempt}.json`);
  mkdirSync(dirname(replyFile), { recursive: true });
  const out = openSync(replyFile, 'w'), errors = openSync(record.log, 'a');
  const request = { ...original.request, deadline_ms: now().getTime() + data.start_within_seconds * 1000 };
  keep({ pending: true, attempts: attempt, reply_file: replyFile, launch_started_at: now().toISOString(),
    deadline_ms: request.deadline_ms, pid: null, process: null, process_absence: null, process_checks: 0,
    process_next_at: null, ended_at: null, code: null, signal: null });
  const completion = (async () => {
    let child;
    try {
    child = spawnRun(program, data.command.slice(1), { env, detached: true, stdio: ['pipe', out, errors] }, native => {
      const rows = inspector.read('group-ancestors', [String(native.pid)]);
      const row = Array.isArray(rows) && rows.find(value => value?.pid === native.pid);
      if (!row || row.group !== native.pid || !birthValid(row.birth) || typeof row.started !== 'string'
        || !baselineValid(ready.process_baseline, row.birth)
        || inspector.read('member', [], { pid: native.pid, birth: row.birth, sid: native.pid }) !== true)
        throw new Error('The native child has no verified own-session identity before its effect.');
      const process = { protocol: 'native-process-session-v1', pid: native.pid, sid: native.pid, group: row.group,
        birth: row.birth, started: row.started, baseline: ready.process_baseline,
        request_identity: identity(original.request), inspector: ready.process_inspector, captured_at: now().toISOString() };
      process.identity = processKey(process);
      keep({ pid: native.pid, process });
    });
    if (!child?.pid) throw new Error('The native continuation did not start.');
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
    const exited = await new Promise(resolve => {
      child.once('error', error => resolve({ code: null, signal: null, error: String(error?.message ?? error) }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    fsyncSync(out); fsyncSync(errors);
    keep({ ended_at: now().toISOString(), code: exited.code, signal: exited.signal,
      last_error: exited.error ?? (exited.code === 0 ? null : `The native continuation exited ${exited.code ?? exited.signal}.`) });
    } catch (error) {
      keep({ ended_at: now().toISOString(), last_error: error?.message ?? String(error) });
    } finally { closeSync(out); closeSync(errors); }
    const endedProcess = observeProcess();
    if (endedProcess.state === 'running') return { state: 'pending', why: 'The native host exited, but its original session still has live work.' };
    if (endedProcess.state === 'unknown') return uncertainProcess(endedProcess);
    const reply = readReply(replyFile, original.request, data);
    return settle(reply) ?? { state: 'pending', why: reply?.why ?? 'The native continuation has no accepted reply yet.' };
  })();
  return defer ? { state: 'pending', why: 'The same native continuation is running under its retained claim.', completion } : completion;
}
