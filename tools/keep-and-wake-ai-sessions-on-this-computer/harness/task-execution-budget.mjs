// Actual starts are monotonic. Verified allowances change a separate finite ceiling on the same receipt.
import { lstatSync } from 'node:fs';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
const count = value => Number.isSafeInteger(value) && value >= 0;
export function executionCeiling(settings, record) {
  const base = settings.tasks?.max_attempts;
  if (!count(base) || base < 1) throw new Error('The existing task execution budget is not configured.');
  return Math.max(base, count(record?.execution_ceiling) ? record.execution_ceiling : base);
}
export function cumulativeExecutions(record, history = []) {
  const rows = [...history.filter(row => row.handoff_id === record.handoff_id), record];
  const observed = new Set(rows.filter(row => row.request_key && count(row.pid) && row.pid > 0)
    .map(row => JSON.stringify([row.request_key, row.pid])));
  return Math.max(observed.size, ...rows.map(row => count(row.executor_starts) ? row.executor_starts : 0));
}
export function executionAllowance(record, settings, kind, evidence = null) {
  if (!record?.request_key || !count(record.executor_starts)) throw new Error('The exact started attempt is not retained.');
  const grants = Array.isArray(record.execution_allowances) ? record.execution_allowances : [];
  const id = makeHashCodeHexFromJson({ kind, request_key: record.request_key, taken_at: record.taken_at ?? null, evidence });
  if (grants.some(row => row.id === id)) return { execution_ceiling: executionCeiling(settings, record), execution_allowances: grants };
  if (grants.length >= 64) throw new Error('The original execution allowance history requires review.');
  const ceiling = executionCeiling(settings, record) + 1;
  return { execution_ceiling: ceiling, execution_allowances: [...grants, {
    id, kind, request_key: record.request_key, taken_at: record.taken_at ?? null,
    executor_starts: record.executor_starts, executor_ceiling: ceiling, evidence,
  }] };
}
export const executionSourceKey = source => ({ protocol: source?.protocol, path: source?.path,
  identity: source?.identity, budget_identity: source?.budget_identity });
const same = (a, b) => a !== undefined && b !== undefined && makeHashCodeHexFromJson(a) === makeHashCodeHexFromJson(b);
const pending = record => Object.entries(record ?? {}).some(([key, value]) =>
  key !== 'rearm_pending' && key.endsWith('_pending') && value === true);
export const sourceReviewIdentity = ({ task, contract, source, provider }) =>
  makeHashCodeHexFromJson({ kind: 'loaded-source-condition', task, contract, source: executionSourceKey(source), provider });
export function sourceConditionCredit({ task, record, history = [], settings, source, contract, job_contract, provider, now,
  alive = () => false, allowCurrentTake = false }) {
  if (!task || !record || task.user_stop || task.continuation?.cancelled || task.stuck || task.in_the_way
    || !['open', 'blocked', ...(allowCurrentTake ? ['taken'] : [])].includes(task.state)
    || task.continuation?.owner !== record.agent_id
    || ![settings.tasks.review_action, settings.tasks.recovery_action].includes(task.continuation?.action)
    || !Number.isFinite(Date.parse(task.continuation.after)) || Date.parse(task.continuation.after) > Date.parse(now)
    || !provider || task.for && !['anyone', 'ai'].includes(task.for)
    || task.asks?.submit || String(task.id ?? task.handoff_id).startsWith(settings.tasks.step_task_prefix)
    || settings.tasks.execution_context?.sources?.includes(task.told_as?.source)) return null;
  const rows = Array.isArray(task.continuation_reviews) ? task.continuation_reviews : [];
  if (rows.length > 64 || new Set(rows.map(row => row.id)).size !== rows.length) return null;
  for (const review of rows) {
    if (review?.kind !== 'loaded-source-condition' || review.protocol !== 'task-execution-review-v1'
      || review.contract_identity !== contract || review.ai_id !== provider
      || ![task.sent_by, record.agent_id].filter(Boolean).includes(review.by)
      || typeof review.because !== 'string' || !review.because.trim() || review.because.length > 8000
      || !Array.isArray(review.evidence) || !review.evidence.length || review.evidence.length > 16
      || review.evidence.some(row => typeof row.ref !== 'string' || !row.ref.trim() || row.ref.length > 2048
        || typeof row.observation !== 'string' || !row.observation.trim() || row.observation.length > 8000)
      || !count(review.executor_starts_before) || review.executor_ceiling !== review.executor_starts_before + 1
      || record.executor_starts !== review.executor_starts_before
      || !same(executionSourceKey(review.source), executionSourceKey(source))
      || !/^1f:[0-9a-f]{64}$/.test(review.source?.identity ?? '')
      || !/^1f:[0-9a-f]{64}$/.test(review.source?.budget_identity ?? '')
      || review.id !== sourceReviewIdentity({ task: task.id ?? task.handoff_id, contract, source, provider })) continue;
    if ([...history, record].some(old => old.execution_review?.id === review.id && count(old.pid) && old.pid > 0)) continue;
    const prior = record.request_key === review.from?.request_key && record.taken_at === review.from?.taken_at ? record
      : !record.pid && record.execution_review?.id === review.id
        ? history.find(old => old.request_key === review.from?.request_key && old.taken_at === review.from?.taken_at) : null;
    if (!prior || !Number.isFinite(Date.parse(prior.ended_at)) || !Number.isFinite(Date.parse(prior.taken_at))
      || !Number.isFinite(Date.parse(review.checked_at)) || Date.parse(review.checked_at) < Date.parse(prior.ended_at)
      || Date.parse(review.checked_at) > Date.parse(now) || prior.pid && alive(prior.pid)
      || pending(prior) || prior.native_delivery || prior.native_parent_previous_delivery || prior.native_return
      || review.from.ended_at !== prior.ended_at || !same(prior.job_contract, job_contract)
      || prior.agent_id !== record.agent_id || !count(prior.executor_starts)
      || !same(review.assignees, task.assignees ?? [])) continue;
    const previousTake = task.take_request?.key === prior.request_key + ':take:' + (task.id ?? task.handoff_id)
      && task.take_request.taken_at === prior.taken_at
      && (!task.taken_by || task.taken_by === prior.agent_id && task.taken_at === prior.taken_at);
    const currentTake = record.execution_review?.id === review.id && !record.pid
      && task.take_request?.key === record.request_key + ':take:' + (task.id ?? task.handoff_id)
      && (allowCurrentTake && task.state === 'taken'
        ? task.take_request.taken_at === task.taken_at && task.taken_by === record.agent_id
          && (!record.taken_at || record.taken_at === task.taken_at)
        : Number.isFinite(Date.parse(record.taken_at)) && task.take_request.taken_at === record.taken_at
          && (!task.taken_by || task.taken_by === record.agent_id && task.taken_at === record.taken_at));
    // Rearming archives the last unstarted claim before keeping the next pending request. Its canonical
    // release does not spend the allowance: retain that exact intervening claim, without borrowing a newer
    // owner's take or a receipt whose result, process, or release is still unresolved.
    const releasedUnstartedTake = !task.taken_by && history.some(old => !old.pid
      && old.execution_review?.id === review.id && old.agent_id === record.agent_id
      && old.executor_starts === review.executor_starts_before && !pending(old)
      && !old.native_delivery && !old.native_parent_previous_delivery && !old.native_return
      && Number.isFinite(Date.parse(old.ended_at)) && Number.isFinite(Date.parse(old.released_at))
      && Number.isFinite(Date.parse(old.taken_at)) && same(old.job_contract, job_contract)
      && task.take_request?.key === old.request_key + ':take:' + (task.id ?? task.handoff_id)
      && task.take_request.taken_at === old.taken_at && task.released_taken_at === old.taken_at);
    if (!previousTake && !currentTake && !releasedUnstartedTake) continue;
    if (prior.result_file) {
      try { lstatSync(prior.result_file); continue; } catch (error) { if (error.code !== 'ENOENT') continue; }
    }
    return review;
  }
  return null;
}
