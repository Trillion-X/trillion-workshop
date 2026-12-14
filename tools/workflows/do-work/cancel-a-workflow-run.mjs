import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
// tools/workflows/do-work/cancel-a-workflow-run.mjs
//
// Stop a run for good: its waiting tasks are withdrawn (details.withdrawn and status Withdrawn), so an answer that comes later is
// refused by the answer-back recipe, and its wf_runs row, when it is still paused or started, is marked cancelled with the reason
// (a run parked on a task has no live process, so `wf cancel` and tools:cancel cannot reach it; nothing else would ever end it).
// The engine's own cancel is never a tool run's to make (a run may only start, list and install at the Workshop). Only the one run's tasks
// are touched: the run key (run.run) selects them, because one fact can start several runs. The holder check runs first; nothing
// changes when it refuses. Reached through the run's door on fd 3 (read-data/engine-door.mjs); names no store and no command.
//
// Runs on the person's own computer, as the person.
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { holderCheck } from '../read-data/workflow-run-holder.mjs';
import { readDoor, sqlRows } from '../read-data/engine-door.mjs';

// Preserve legacy run keys and the current engine's full 128-hex run keys; never truncate a key.
const RUN_KEY = /^(?:[0-9a-f]{64}|[0-9a-f]{128})$/;
const WHY_BYTES = 512;
const DATABASE = /^[a-z][a-z0-9_]*$/;

// The run's envelope fields, read from one of its waiting tasks (the same envelope every step carries), the starter its wf_runs
// row records (the run-start reader writes engine:<wake> in the run's own insert), and the actors its unfinished steps were
// given to (any of its steps, open or done): an engine-started run is held by those actors and the account it ran for (read-data/workflow-run-holder.mjs).
async function runOf(door, database, runKey, fetchImpl) {
  const rows = await sqlRows(door, database, `select t.details->'told_as'->'payload'->'run' as run,
      (select nullif(w.started_by, '') from wf_runs w where w.run_id = $1) as recorded,
      (select coalesce(jsonb_agg(distinct a), '[]'::jsonb) from calendar_tasks u,
         jsonb_array_elements_text(case when jsonb_typeof(u.assignees) = 'array' then u.assignees else '[]'::jsonb end) a
       where u.details->'told_as'->'payload'->'run'->>'run' = $1) as given_to
    from calendar_tasks t where t.details->'told_as'->'payload'->'run'->>'run' = $1 limit 1`, [runKey], `cancel-read:${runKey}:${Date.now()}`, fetchImpl);
  const row = rows[0];
  if (row) {
    const parsed = value => (typeof value === 'string' ? JSON.parse(value) : value);
    const run = parsed(row.run);
    return { actor: run.actor ?? null, started_by: run.started_by ?? row.recorded ?? null, given_to: parsed(row.given_to) ?? [] };
  }
  // No task is left to carry the envelope (its tasks were withdrawn earlier): the run's own row names its starter.
  const kept = (await sqlRows(door, database, 'select started_by, status from wf_runs where run_id = $1', [runKey],
    `cancel-read-row:${runKey}:${Date.now()}`, fetchImpl))[0];
  if (!kept) throw new Error(`no waiting task belongs to run ${runKey}; nothing was done`);
  return { actor: null, started_by: kept.started_by ?? null, status: kept.status };
}

const PARKED = ['paused', 'started'];

/** input: { run_key, caller, database, why? }. Returns { run_key, withdrawn: n, run_row }: run_row is 'cancelled' (its wf_runs row was
 *  parked and is now cancelled), 'already-ended' (the row is not paused or started; it is never rewritten) or 'no-row'.
 *  Refused before any change when the holder check fails. */
export async function cancelWorkflowRun(input, { door = readDoor(), fetchImpl = fetch } = {}) {
  const { run_key: runKey, caller, database, why = 'cancelled by the door' } = input;
  if (typeof runKey !== 'string' || !RUN_KEY.test(runKey)) throw new Error('run_key is the exact 64- or 128-hex run key (run.run) of the run.');
  if (typeof database !== 'string' || !DATABASE.test(database)) throw new Error('give database: the name of the person\'s database the run is in.');
  if (Buffer.byteLength(why) > WHY_BYTES) throw new Error(`why is over ${WHY_BYTES} bytes.`);
  const run = await runOf(door, database, runKey, fetchImpl);
  // A run whose row says it ended, and which has no task left, has nothing to stop: nothing is written.
  if (run.status !== undefined && !PARKED.includes(run.status)) return { run_key: runKey, withdrawn: 0, run_row: 'already-ended' };
  const holder = holderCheck(run, caller);
  if (!holder.ok) throw new Error(holder.why);
  const withdrawn = await sqlRows(door, database, `update calendar_tasks set status = 'Withdrawn',
      details = details || jsonb_build_object('withdrawn', jsonb_build_object('at', now()::text, 'by', $2::text, 'why', $3::text))
    where details->'told_as'->'payload'->'run'->>'run' = $1
      and status not in ('Done', 'Withdrawn', 'Not needed')
    returning id`, [runKey, caller, why], `cancel-withdraw:${runKey}:${Date.now()}`, fetchImpl);
  const marked = await sqlRows(door, database, `update wf_runs set status = 'cancelled', waiting = '[]'::jsonb, updated_at = now(),
      failed = coalesce(failed, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('cancelled', jsonb_build_object('at', now()::text, 'by', $2::text, 'why', $3::text)))
    where run_id = $1 and status in ('paused', 'started') returning run_id`, [runKey, caller, why], `cancel-run-row:${runKey}:${Date.now()}`, fetchImpl);
  let runRow = 'cancelled';
  if (!marked.length) {
    const left = await sqlRows(door, database, 'select status from wf_runs where run_id = $1', [runKey], `cancel-read-ended:${runKey}:${Date.now()}`, fetchImpl);
    runRow = left.length ? 'already-ended' : 'no-row';
  }
  return { run_key: runKey, withdrawn: withdrawn.length, run_row: runRow };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try {
    console.log(JSON.stringify({ result: await cancelWorkflowRun(JSON.parse(readFileSync(0, 'utf8') || '{}')) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
