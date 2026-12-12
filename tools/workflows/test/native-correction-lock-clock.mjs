// Read-only PostgreSQL concurrency proof. Locks and settings last only for each transaction.
// The short heartbeat below exists only in a SELECT result; no task, user or recipe value is changed.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { keptReader, sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { CLAIM_GUARD } from '../do-work/correct-a-stored-step-on-this-computer.mjs';

const settings = () => ({ sql: "select set_config('lock_timeout','7s',true),set_config('statement_timeout','8s',true)", params: [] });
const syntheticActor = "select id,jsonb_build_object('how','heartbeat','seen_at',transaction_timestamp(),'minutes',0.005) as live from public.users";
const lockedPause = `with held as materialized (
  select recipe from public.workflow_recipes where recipe=$1 for update
), acquired as materialized (
  select recipe,clock_timestamp() as acquired_at from held
), pause as materialized (
  select pg_sleep(6) from acquired
) select acquired.recipe,acquired.acquired_at,clock_timestamp() as released_at from acquired cross join pause`;

export async function inspectClaimClockAfterRecipeLock(request, recipe) {
  const reader = sqlReader();
  if (!reader) throw new Error('The existing SQL owner has no native local reader for the concurrency proof.');
  const locker = keptReader(reader), claimant = keptReader(reader);
  const database = request.database;
  const params = [request.task_id, request.by, request.taken_at, request.claim_key, recipe];
  let base = CLAIM_GUARD.replace('select id,live from public.users', syntheticActor);
  assert.notEqual(base, CLAIM_GUARD, 'The proof must substitute the synthetic heartbeat into exactly the current held-actor SELECT.');
  assert.equal(CLAIM_GUARD.split('select id,live from public.users').length, 2);
  // Expose database times and the unchanged claim predicate's count. The production division-by-zero refusal is
  // independently exercised by the real stale-claim inspection. Measuring client round trips would not prove lock waiting.
  base = base.replace('with held_task as materialized (', 'with proof_started as materialized (select clock_timestamp() as guard_started_at), held_task as materialized (')
    .replace('where id=$1 for update', 'where id=$1 and exists(select 1 from proof_started) for update')
    .replace('select 1/count(*)::integer as verified_claim from current_claim', `select count(*)::integer as live_claim_count,
      (select guard_started_at from proof_started) as guard_started_at,
      (select decided_at from decision) as decided_at,clock_timestamp() as guard_finished_at from current_claim`);
  const oldClock = base.replace('clock_timestamp() as decided_at', 'transaction_timestamp() as decided_at');
  assert.notEqual(oldClock, base);
  assert.equal(base.split('clock_timestamp() as decided_at').length, 2);
  let activeLock = null;
  const sample = async (sql, expected) => {
    const marker = `ws8-lock-clock-${randomUUID()}`;
    activeLock = locker({ database, statements: [
      { sql: settings().sql + ",set_config('application_name',$1,true)", params: [marker] },
      { sql: lockedPause, params: [recipe] },
    ], then: 'commit' });
    // Attach a handler immediately, while observing this exact connection's lock-holding sleep.
    activeLock.catch(() => {});
    const until = performance.now() + 15000;
    let observed = false, polls = 0;
    while (performance.now() < until) {
      const state = await claimant({ database, sql: "select count(*)::integer as sleeping from pg_stat_activity where application_name=$1 and wait_event='PgSleep'", params: [marker] });
      polls++;
      assert.equal(state.exit_code, 0, 'The same database role must observe its own uniquely named proof connection.');
      if (state.result.rows?.[0]?.sleeping === 1) { observed = true; break; }
      await delay(25);
    }
    if (!observed) {
      const held = await activeLock; activeLock = null;
      throw new Error('The proof did not observe the temporary recipe lock: ' + JSON.stringify({ polls, locker: held }));
    }
    const started = performance.now();
    const result = await claimant({ database, statements: [settings(), { sql, params }], then: 'commit' });
    const elapsed = performance.now() - started;
    const held = await activeLock;
    activeLock = null;
    assert.equal(held.exit_code, 0, 'The temporary locker transaction must finish normally.');
    const lock = held.result.statements?.[1]?.rows?.[0];
    assert.equal(lock?.recipe, recipe);
    assert.equal(result.exit_code, 0, 'The timing projection must complete; timeout or transport error is not a pass.');
    const guard = result.result.statements?.[1]?.rows?.[0];
    const began = Date.parse(guard?.guard_started_at), acquired = Date.parse(lock.acquired_at), released = Date.parse(lock.released_at);
    assert.ok(Number.isFinite(began) && Number.isFinite(acquired) && Number.isFinite(released));
    assert.ok(began >= acquired && released - began > 300,
      'PostgreSQL times must prove that the actual guarded query started while the recipe lock was held, with over300 ms still to wait.');
    assert.ok(Date.parse(guard.guard_finished_at) >= released);
    if (expected === 'accepted') {
      assert.equal(guard.live_claim_count, 1, 'The transaction-time control must reproduce acceptance after the synthetic heartbeat has expired.');
    } else {
      assert.equal(guard.live_claim_count, 0, 'The unchanged live-claim predicate must refuse at the actual decision time after the recipe lock.');
      assert.ok(Date.parse(guard.decided_at) >= released);
    }
    return { expected, observed_recipe_lock: true, observation_polls: polls, client_elapsed_ms: Math.round(elapsed),
      server_recipe_lock_wait_at_least_ms: released - began, lock, guard,
      claim_predicate_refused: expected === 'refused' };
  };
  try {
    const warmed = await Promise.all([locker({ database, sql: 'select 1 as ready', params: [] }), claimant({ database, sql: 'select 1 as ready', params: [] })]);
    warmed.forEach(result => assert.equal(result.exit_code, 0));
    const transactionClockControl = await sample(oldClock, 'accepted');
    const decisionClock = await sample(base, 'refused');
    return { protocol: 'native-claim-lock-clock-proof/1', canonical_row_values_changed: false,
      guard_sha256: createHash('sha256').update(CLAIM_GUARD).digest('hex'), synthetic_heartbeat_ms: 300,
      synthetic_heartbeat_location: 'Only the held_actor SELECT result; the real actor row is locked but not changed.',
      real_inputs: ['existing task id', 'actual actor id', 'exact taken_at and claim key', 'existing target recipe', 'PostgreSQL row lock'],
      timing_projection: 'The test adds one pre-lock clock CTE and returns the unchanged claim predicate count with database timestamps. It does not use client latency as evidence. The real stale-claim inspection separately exercises the exact production refusal expression.',
      lock_timeout_ms: 7000, statement_timeout_ms: 8000, locker_sleep_ms: 6000,
      transaction_time_control: transactionClockControl, decision_time_after_locks: decisionClock };
  } finally {
    const closed = await Promise.allSettled([activeLock ?? Promise.resolve(), locker.close(), claimant.close()]);
    for (const result of closed) if (result.status === 'rejected') throw result.reason;
  }
}
