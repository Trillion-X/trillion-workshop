// Read-only PostgreSQL concurrency proof. Locks and settings last only for each transaction.
// The short heartbeat below exists only in a SELECT result; no task, user or recipe value is changed.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { keptReader, sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { CLAIM_GUARD } from '../do-work/correct-a-stored-step-on-this-computer.mjs';

const settings = () => ({ sql: "select set_config('lock_timeout','3s',true),set_config('statement_timeout','4s',true)", params: [] });
const syntheticActor = "select id,jsonb_build_object('how','heartbeat','seen_at',transaction_timestamp(),'minutes',0.005) as live from public.users";

export async function inspectClaimClockAfterRecipeLock(request, recipe) {
  const reader = sqlReader();
  if (!reader) throw new Error('The existing SQL owner has no native local reader for the concurrency proof.');
  const locker = keptReader(reader), claimant = keptReader(reader);
  const database = request.database;
  const params = [request.task_id, request.by, request.taken_at, request.claim_key, recipe];
  const base = CLAIM_GUARD.replace('select id,live from public.users', syntheticActor);
  assert.notEqual(base, CLAIM_GUARD, 'The proof must substitute the synthetic heartbeat into exactly the current held-actor SELECT.');
  assert.equal(CLAIM_GUARD.split('select id,live from public.users').length, 2);
  const oldClock = base.replace('clock_timestamp() as decided_at', 'transaction_timestamp() as decided_at');
  assert.notEqual(oldClock, base);
  assert.equal(base.split('clock_timestamp() as decided_at').length, 2);
  let activeLock = null;
  const sample = async (sql, expected) => {
    const marker = `ws8-lock-clock-${randomUUID()}`;
    activeLock = locker({ database, statements: [settings(),
      { sql: "select set_config('application_name',$1,true)", params: [marker] },
      { sql: 'select recipe from public.workflow_recipes where recipe=$1 for update', params: [recipe] },
      { sql: 'select pg_sleep(2)', params: [] },
    ], then: 'commit' });
    // Attach a handler immediately, while observing this exact connection's lock-holding sleep.
    activeLock.catch(() => {});
    const until = performance.now() + 5000;
    let observed = false;
    while (performance.now() < until) {
      const state = await claimant({ database, sql: "select count(*)::integer as sleeping from pg_stat_activity where application_name=$1 and wait_event='PgSleep'", params: [marker] });
      assert.equal(state.exit_code, 0, 'The same database role must observe its own uniquely named proof connection.');
      if (state.result.rows?.[0]?.sleeping === 1) { observed = true; break; }
      await delay(25);
    }
    assert.equal(observed, true, 'The claim probe must start only after PostgreSQL confirms that the target recipe lock is held.');
    const started = performance.now();
    const result = await claimant({ database, statements: [settings(), { sql, params },
      { sql: 'select extract(epoch from (clock_timestamp()-transaction_timestamp()))*1000 as transaction_elapsed_ms', params: [] },
    ], then: 'commit' });
    const elapsed = performance.now() - started;
    const held = await activeLock;
    activeLock = null;
    assert.equal(held.exit_code, 0, 'The temporary locker transaction must finish normally.');
    assert.equal(held.result.statements?.[2]?.rows?.[0]?.recipe, recipe);
    assert.ok(elapsed > 300, 'The observed real lock wait must outlast the synthetic 300 ms heartbeat.');
    if (expected === 'accepted') {
      assert.equal(result.exit_code, 0, 'The transaction-time control must reproduce acceptance after the synthetic heartbeat has expired.');
      assert.equal(result.result.statements?.[1]?.rows?.[0]?.verified_claim, 1);
      assert.ok(Number(result.result.statements?.[2]?.rows?.[0]?.transaction_elapsed_ms) > 300);
    } else {
      assert.equal(result.exit_code, 1);
      assert.match(result.error ?? '', /division by zero/i, 'Only the claim guard refusal proves the decision-time fix; a timeout or transport error is not a pass.');
    }
    return { expected, observed_recipe_lock: true, elapsed_ms: Math.round(elapsed), exit_code: result.exit_code,
      transaction_elapsed_ms: result.result?.statements?.[2]?.rows?.[0]?.transaction_elapsed_ms ?? null,
      claim_guard_refused: expected === 'refused', error: result.error ?? null };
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
      lock_timeout_ms: 3000, statement_timeout_ms: 4000, locker_sleep_ms: 2000,
      transaction_time_control: transactionClockControl, decision_time_after_locks: decisionClock };
  } finally {
    const closed = await Promise.allSettled([activeLock ?? Promise.resolve(), locker.close(), claimant.close()]);
    for (const result of closed) if (result.status === 'rejected') throw result.reason;
  }
}
