// tools/workflows/test/checks-verdicts-refuse-a-kind-with-no-required-checks.test.mjs
// The verdict writers (checks#verdicts of workflow:make-one-piece-checks, checks#reverdicts of its fix-once) wrote nothing and
// succeeded when the made version named a piece kind with no required checks: the edit said short-video, the required checks are
// kept under Video, so from Dec 12 to Dec 16 2026 no content run wrote a verdict and no piece could pass the gate. The corrected
// `kinds` column refuses that (the step fails and routes to checks#verdicts-unkept) and still counts the kinds when every one
// has required checks; the edit's kind schema now takes Video. The corrected SQL is replayed on the owner's own database, in a
// rolled-back transaction, by the apply readback; this test holds the record's shape, anchors and the kind pattern.
import test from 'node:test';
import assert from 'node:assert/strict';
import { correction, changeAtPath } from '../do-work/correct-checks-read-bindings.mjs';

const verdicts = correction('checks-verdicts-refuse-a-kind-with-no-required-checks');
const reverdicts = correction('checks-reverdicts-refuse-a-kind-with-no-required-checks');
const edit = correction('edit-names-the-piece-kind-its-required-checks-use');

test('both verdict writers get the same one change of their kinds column, and only it', () => {
  assert.deepEqual([verdicts.recipe, verdicts.steps[0].step], ['workflow:make-one-piece-checks', 'checks#verdicts']);
  assert.deepEqual([reverdicts.recipe, reverdicts.steps[0].step], ['workflow:make-one-piece-checks-fix-once', 'checks#reverdicts']);
  for (const record of [verdicts, reverdicts]) {
    assert.equal(record.steps.length, 1);
    assert.equal(record.steps[0].changes.length, 1);
    const [change] = record.steps[0].changes;
    assert.deepEqual(change.path, ['config', 'input', 'sql']);
    assert.equal(change.text_before, '(SELECT count(*) FROM k)::int AS kinds');
    assert.match(change.text_after, /AS kinds$/);
    assert.notEqual(record.steps[0].original_step_sha256, record.steps[0].corrected_step_sha256);
  }
  assert.equal(verdicts.steps[0].changes[0].text_after, reverdicts.steps[0].changes[0].text_after);
});

test('the corrected column refuses a kind with no required checks and a version with no kind, and counts otherwise', () => {
  const sql = verdicts.steps[0].changes[0].text_after;
  // The refusal is the recipes' own idiom: a REFUSED sentence cast to int, reached only when something is missing.
  assert.match(sql, /CASE WHEN u\.missing IS NULL THEN u\.n\s+ELSE \('REFUSED: no verdict can be written: ' \|\| u\.missing/);
  assert.match(sql, /\)::int END/);
  assert.match(sql, /WHEN NOT EXISTS \(SELECT 1 FROM k\) THEN 'the made version names no piece kind'/);
  assert.match(sql, /'the piece kind ' \|\| k\.kind \|\| ' has no required checks'/);
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM public\.piece_required_checks q WHERE q\.kind = k\.kind AND q\.required\)/);
  assert.match(sql, /string_agg\(DISTINCT q\.kind, ', ' ORDER BY q\.kind\) FROM public\.piece_required_checks q WHERE q\.required/);
  // Applied to a step, the change replaces the one anchor and leaves the writer's other columns as they were.
  const held = { config: { input: { sql: 'SELECT (SELECT count(*) FROM ins)::int AS written,\n  (SELECT count(*) FROM k)::int AS kinds' } } };
  changeAtPath(held, verdicts.steps[0].changes[0]);
  assert.equal(held.config.input.sql, 'SELECT (SELECT count(*) FROM ins)::int AS written,\n  ' + sql);
});

test('the edit names the kind as the required checks do: Video passes its pattern, an empty or spaced kind does not', () => {
  assert.equal(edit.recipe, 'workflow:make-one-piece-edit');
  assert.deepEqual(edit.steps.map(step => step.step), ['edit', 'edit#again']);
  for (const step of edit.steps) {
    const [change] = step.changes;
    assert.deepEqual(change.path, ['config', 'input', 'submit', 'properties', 'made', 'items', 'properties', 'kind']);
    assert.equal(change.value_before.pattern, '^[a-z0-9:_./-]+$');
    assert.ok(!new RegExp(change.value_before.pattern).test('Video'), 'the known bad: the old pattern refused Video');
    const pattern = new RegExp(change.value_after.pattern);
    for (const kind of ['Video', 'site-reel', 'post', 'Writing', 'site-comparison']) assert.ok(pattern.test(kind), kind);
    for (const kind of ['', ' Video', 'short video', '-x']) assert.ok(!pattern.test(kind), kind);
    assert.match(change.value_after.description, /a short video is Video/);
    const held = { config: { input: { submit: { properties: { made: { items: { properties: { kind: structuredClone(change.value_before) } } } } } } } };
    changeAtPath(held, change);
    assert.deepEqual(held.config.input.submit.properties.made.items.properties.kind, change.value_after);
  }
});
