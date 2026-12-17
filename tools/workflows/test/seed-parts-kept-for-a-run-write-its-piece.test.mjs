// tools/workflows/test/seed-parts-kept-for-a-run-write-its-piece.test.mjs
// The reviewed record that makes the keep step of workflow:link-a-seed-part-to-what-it-touches write the piece of the run a
// seed part is linked to into the seed's came_from. The recipe's own step hashes are those of the live row; this checks the
// record's shape and that its one change lands once, in front of the settle statement, and adds nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('seed-parts-kept-for-a-run-write-its-piece-in-came-from');
const [part] = record.steps;

test('the record names the keep step inside the linker and one change to its SQL', () => {
  assert.equal(record.recipe, 'workflow:link-a-seed-part-to-what-it-touches');
  assert.equal(record.steps.length, 1);
  assert.equal(part.step, 'keep');
  assert.equal(part.inside, 'workflow:link-a-seed-part-to-what-it-touches:link-one');
  assert.match(part.original_step_sha256, /^[0-9a-f]{64}$/);
  assert.match(part.corrected_step_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(part.changes.map(change => change.path), [['config', 'input', 'sql']]);
});

test('the change puts the piece write in front of the settle statement and leaves the rest of the SQL as it was', () => {
  const [change] = part.changes;
  const sql = `WITH ok AS (SELECT 1), ins AS (SELECT 2), ${change.text_before} = 'judged' RETURNING 1) SELECT 3`;
  const step = { config: { input: { sql } } };
  changeAtPath(step, change);
  const after = step.config.input.sql;
  assert.ok(after.startsWith('WITH ok AS (SELECT 1), ins AS (SELECT 2), piece AS ('));
  assert.ok(after.endsWith(` ${change.text_before} = 'judged' RETURNING 1) SELECT 3`.slice(1)));
  for (const piece of ['piece AS (', 'said AS (', 'seeded AS (UPDATE seeds s SET came_from = s.came_from ||']) assert.equal(after.split(piece).length, 2, piece);
  assert.match(after, /NOT s\.came_from \? 'piece'/, 'a seed that already names a piece keeps it');
  assert.match(after, /ok JOIN wf_runs r ON ok\.kind = 'run'/, 'only a link to a run carries a piece');
});
