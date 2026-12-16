// tools/workflows/test/checks-verdicts-read-required-checks-through-piece-kinds.test.mjs
// The owner declares in piece_kinds that short-video (the kind the content and edit workflows hand in) is_a Video, and the gate
// (piece_gate_misses) reads required checks through is_a. The verdict writers joined piece_required_checks on the given kind
// only, so from Dec 12 to Dec 16 2026 every content run wrote no verdict. These records make both writers read the required
// checks of the kind and of every kind it is_a, one row per check, and keep the refusal of a kind that has none; a third record
// puts the edit's kind schema back to short-video. The corrected SQL is replayed on the owner's database (rolled back) at apply.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { correction, changeAtPath, hash } from '../do-work/correct-checks-read-bindings.mjs';

const verdicts = correction('checks-verdicts-read-required-checks-through-piece-kinds');
const reverdicts = correction('checks-reverdicts-read-required-checks-through-piece-kinds');
const revert = correction('edit-hands-in-short-video-as-its-kinds-row-says');
const earlier = correction('edit-names-the-piece-kind-its-required-checks-use');

test('both writers resolve kinds through piece_kinds the way the gate does', () => {
  assert.deepEqual([verdicts.recipe, verdicts.steps[0].step], ['workflow:make-one-piece-checks', 'checks#verdicts']);
  assert.deepEqual([reverdicts.recipe, reverdicts.steps[0].step], ['workflow:make-one-piece-checks-fix-once', 'checks#reverdicts']);
  const [kreq] = verdicts.steps[0].changes;
  assert.match(kreq.text_after, /^kreq AS \(WITH RECURSIVE up\(kind, name\) AS \(SELECT k\.kind, k\.kind FROM k UNION SELECT up\.kind, pk\.is_a FROM up JOIN public\.piece_kinds pk ON pk\.kind = up\.name WHERE pk\.is_a IS NOT NULL\)/);
  assert.match(kreq.text_after, /SELECT DISTINCT ON \(up\.kind, q\.check_id\)/);
  assert.match(kreq.text_after, /q\.required AND \(q\.since IS NULL OR q\.since<=now\(\)\)/);
  assert.match(kreq.text_after, /req AS \(SELECT cuts\.fid, k\.kind, k\.piece, q\.check_id, q\.via FROM cuts CROSS JOIN k JOIN kreq q ON q\.kind=k\.kind$/);
  assert.equal(verdicts.steps[0].changes.length, 3);
  assert.equal(reverdicts.steps[0].changes.length, 2);
  assert.deepEqual(reverdicts.steps[0].changes, [verdicts.steps[0].changes[0], verdicts.steps[0].changes[2]]);
  for (const record of [verdicts, reverdicts]) {
    for (const change of record.steps[0].changes) {
      assert.deepEqual(change.path, ['config', 'input', 'sql']);
      assert.ok(!change.text_after.includes('public.piece_required_checks q ON q.kind=k.kind'));
    }
    const refusal = record.steps[0].changes.at(-1);
    assert.match(refusal.text_after, /has no required checks, itself or through piece_kinds/);
    assert.match(refusal.text_after, /WHERE NOT EXISTS \(SELECT 1 FROM kreq q WHERE q\.kind = k\.kind\)/);
  }
});

test('applied to the writer as it stood, the required checks are read only through kreq', () => {
  const REQ = 'JOIN public.piece_required_checks q ON q.kind=k.kind AND q.required AND (q.since IS NULL OR q.since<=now())';
  const sql = ['k AS (SELECT 1),',
    "req AS (SELECT cuts.fid, k.kind, k.piece, q.check_id, q.threshold->'bar'->>'superseded_by' via FROM cuts CROSS JOIN k " + REQ + ' WHERE k.version IS NULL',
    '  UNION ALL',
    "  SELECT k.version, k.kind, k.piece, q.check_id, q.threshold->'bar'->>'superseded_by' FROM k " + REQ + ' WHERE k.version IS NOT NULL),',
    "(SELECT 'the piece kind ' || k.kind || ' has no required checks' FROM k",
    '          WHERE NOT EXISTS (SELECT 1 FROM public.piece_required_checks q WHERE q.kind = k.kind AND q.required) LIMIT 1)'].join('\n');
  const held = { config: { input: { sql } } };
  for (const change of verdicts.steps[0].changes) changeAtPath(held, change);
  const after = held.config.input.sql;
  assert.equal(after.split('public.piece_required_checks q ON').length, 2, 'only kreq joins the required checks');
  assert.equal(after.split('JOIN kreq q ON q.kind=k.kind').length, 3);
  assert.ok(after.indexOf('kreq AS (') < after.indexOf('req AS (SELECT cuts.fid'));
});

test('the edit kind schema returns exactly to what it was before PR 1210', () => {
  assert.equal(revert.recipe, 'workflow:make-one-piece-edit');
  assert.deepEqual(revert.steps.map(step => step.step), earlier.steps.map(step => step.step));
  for (const [i, step] of revert.steps.entries()) {
    const before = earlier.steps[i];
    assert.equal(step.original_step_sha256, before.corrected_step_sha256);
    assert.equal(step.corrected_step_sha256, before.original_step_sha256);
    assert.deepEqual(step.changes[0].value_after, before.changes[0].value_before);
    assert.deepEqual(step.changes[0].value_before, before.changes[0].value_after);
    assert.match(step.changes[0].value_after.description, /e\.g\. short-video/);
  }
});

test('the record files are the reviewed bytes the applier reads', () => {
  for (const name of ['checks-verdicts-read-required-checks-through-piece-kinds', 'checks-reverdicts-read-required-checks-through-piece-kinds', 'edit-hands-in-short-video-as-its-kinds-row-says']) {
    const bytes = JSON.parse(fs.readFileSync(new URL(`../corrections/${name}.json`, import.meta.url), 'utf8'));
    for (const step of bytes.steps) {
      assert.match(step.original_step_sha256, /^[0-9a-f]{64}$/);
      assert.notEqual(step.original_step_sha256, step.corrected_step_sha256);
    }
    assert.equal(hash(bytes).length, 64);
  }
});
