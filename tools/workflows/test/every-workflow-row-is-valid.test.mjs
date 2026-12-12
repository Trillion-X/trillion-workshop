// The plan's "every recipe valid" loop (new-setup task 1.5), over the workflow rows, the original of every workflow:
// every workflow_recipes row passes the recipe check of tools/render-a-workflow-file-from-its-row (read-data/run.mjs mode
// "dry": fileFromRow, the carried-body rule and recipeProblems), except a row named in workflow-rows-awaiting-repair.json,
// the dated repair queue that may only shrink. Narrowed by that list until the queue is empty; then the list is deleted.
// It reads the person's rows (read-data/workflow-rows.mjs) and is skipped by name where no rows are reachable. A learned path row
// (one whose made_from names the path_id it was recorded from, state Draft) is not judged here: whether such a row is a recipe
// at all is still open (new-setup task 1.5), and the paths keep being recorded, so they are told apart by that field.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NoRowsReachable, workflowRows } from '../read-data/workflow-rows.mjs';
import { queued } from './awaiting-repair.mjs';

const RUN = fileURLToPath(new URL('../../render-a-workflow-file-from-its-row/read-data/run.mjs', import.meta.url));

// The rows are the person's, read through the engine; where they cannot be read the test is skipped with the reason
// (dec8-g10 lead's rule c), and it runs wherever they are reachable.
let reached = null;
let skip = false;
try { reached = workflowRows(); } catch (error) {
  if (!(error instanceof NoRowsReachable)) throw error;
  skip = `needs the person's workflow_recipes rows, read through the engine: ${error.message}`;
}

test('every workflow row passes the recipe check, or is in the repair queue', { skip }, () => {
  const learnedPath = row => Boolean((typeof row.made_from === 'string' ? JSON.parse(row.made_from) : row.made_from)?.path_id);
  const rows = reached.filter(row => !learnedPath(row));
  const blockRows = rows.filter(row => (typeof row.definition === 'string' ? JSON.parse(row.definition) : row.definition)?.stands_for);
  const out = execFileSync(process.execPath, [RUN], { input: JSON.stringify({ rows, block_rows: blockRows, mode: 'dry' }), encoding: 'utf8', maxBuffer: 1 << 28 });
  const failing = out.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(plan => plan.problems.length);
  const unqueued = failing.filter(plan => !queued(plan.id));
  assert.deepEqual(unqueued.map(plan => `${plan.id}: ${plan.problems.join('; ')}`), [], 'a failing row that is not in the repair queue');
  const repaired = out.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(plan => !plan.problems.length && queued(plan.id)).map(plan => plan.id);
  if (repaired.length) console.log(`# repaired, take off the queue: ${repaired.join(', ')}`);
});
