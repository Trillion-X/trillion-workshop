// tools/workflows/test/checks-measure-the-version-given-as-cut.test.mjs
// The correction that makes workflow:make-one-piece-checks measure the version it is given as its cut (Dec 10 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('checks-measure-the-version-given-as-cut');
const added = record.steps.find(part => part.added_step).added_step;
const program = added.config.input.argv[2];
const run = given => {
  const done = spawnSync('python3', ['-I', '-c', program], { input: JSON.stringify(given), encoding: 'utf8', env: { PATH: process.env.PATH } });
  return { code: done.status, answer: JSON.parse(done.stdout.trim().split('\n').at(-1)) };
};

test('the record adds checks#version-preview before checks#gather and names the one existing player program', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.equal(record.steps.find(part => part.added_step).corrected_step_sha256, hash(added));
  assert.match(program, /play-an-edit\.mjs/);
  assert.match(program, /'--serve', 'false'/);
  const edges = record.steps.find(part => part.edges_changed).edges_changed;
  assert.deepEqual(edges.map(change => [change.before?.to ?? null, change.after.from + '>' + change.after.to]),
    [['checks#gather', 'checks#buyer-words>checks#version-preview'], [null, 'checks#version-preview>checks#gather']]);
  const gather = record.steps.find(part => part.step === 'checks#gather');
  const text = gather.changes.map(change => change.text_after ?? '').join('\n');
  assert.match(text, /verify_version_preview\(version_preview, given\['cut'\]\)/);
  assert.match(text, /record\.get\('recipe'\) != version/, 'the made-from record beside the preview must name the version');
});

test('a file the edit handed in, or no version to read, makes no preview and says why', () => {
  assert.match(run({ file: '1f:' + 'a'.repeat(64) }).answer.skipped, /handed in a file/);
  const none = run({ piece: 'project_folder:p' });
  assert.equal(none.code, 0);
  assert.match(none.answer.skipped, /no version, database/);
});

test('a version with no Workshop place or work place is refused in words, not measured on nothing', () => {
  const refused = run({ version: '1f:' + 'b'.repeat(64), piece: 'project_folder:p', database: 'd' });
  assert.equal(refused.code, 1);
  assert.match(refused.answer.error, /WF_WORKSHOP_PLACE/);
});

test('a version\'s preview is measured at the preview stage, so no final-resolution check fails a 540p picture', () => {
  const stage = correction('checks-measure-a-versions-preview-at-the-preview-stage');
  const text = stage.steps[0].changes[0].text_after;
  assert.match(text, /\*\*\(\{'stage': 'preview'\} if version_preview else \{\}\)/);
  assert.equal(stage.steps[0].step, 'checks#gather');
});

test('the cuts a run made are the one cut gather verified, so a version\'s preview is not refused as not made in this run', () => {
  const made = correction('checks-made-cut-is-the-one-gather-verified');
  assert.deepEqual(made.steps.map(item => item.step), ['checks', 'checks#checks', 'checks#wrong', 'checks#again', 'checks#again#checks', 'checks#again#wrong']);
  for (const part of made.steps) for (const change of part.changes) {
    assert.deepEqual(change.value_before, ['steps', 'edit#answer', 'cuts', '*', 'file']);
    assert.deepEqual(change.value_after, ['steps', 'checks#gather', 'cut']);
  }
});

test('the reread after the consumers accepts the proof of a version\'s preview as it accepts a producer copy', () => {
  const reread = correction('checks-copy-consistency-rereads-a-version-preview');
  assert.equal(reread.steps[0].step, 'checks#copy-consistency');
  assert.match(reread.steps[0].changes[0].text_after, /'current-producer-local-copy', 'version-preview'/);
});

test('the verdicts step reads the edit step\'s made list only when there is one', () => {
  const optional = correction('checks-verdicts-made-list-is-optional');
  const after = optional.steps[0].changes[0].value_after;
  assert.equal(after.transform[0].args.values[0].omit_if_missing, true);
  assert.equal(after.transform[0].args.values[0].select.path, 'output.made');
});

test('the checks are handed the version\'s own parts: its edit, the timeline of it and the piece\'s script row', () => {
  const parts = correction('checks-gather-hands-the-versions-own-parts');
  const gather = parts.steps.find(item => item.step === 'checks#gather');
  const text = gather.changes.map(change => change.text_after ?? '').join('\n');
  assert.match(text, /for part in \('edit', 'timeline'\)/);
  assert.match(text, /thing:ethos:script:/);
  assert.equal(gather.changes.some(change => change.path.at(-1) === 'piece'), true, 'the run\'s piece reaches gather');
  assert.match(parts.steps.find(item => item.step === 'checks#version-preview').changes[0].text_after, /'parts': made\.get\('parts'\)/);
});

test('the checks are handed the version\'s geometry, timed words and caption-layer spec, and the piece\'s selected format when its row holds one', () => {
  const more = correction('checks-gather-hands-the-versions-geometry-words-and-caption-layer');
  const gather = more.steps.find(item => item.step === 'checks#gather');
  const text = gather.changes.map(change => change.text_after ?? '').join('\n');
  assert.match(text, /\('geometry', 'geometry'\), \('words', 'words'\), \('spec', 'overlay_spec'\)/);
  assert.match(text, /version_parts=dict\(shown_parts/);
  assert.match(text, /facts->>'chosen_format'/);
  assert.match(more.steps.find(item => item.step === 'checks#version-preview').changes[0].text_after, /'parts_not_made': made\.get\('parts_not_made'\)/);
});

test('a standalone run on a version given as cut ends after its verdicts: the fix loop and done read `fix`, not `failed`', () => {
  const more = correction('checks-a-version-given-as-cut-is-measured-and-not-fixed-by-this-run');
  assert.deepEqual(more.steps[0].changes[0].path, ['config', 'value', 'fix']);
  const edges = more.steps[0].edges_changed;
  assert.equal(edges.length, 2);
  for (const change of edges) assert.equal(change.after.config.select.path, 'output.fix');
  assert.deepEqual(edges.map(change => change.after.to), ['checks#fix', 'checks#done']);
  assert.match(JSON.stringify(more.steps[0].changes[0].value_after), /"path":"cut"/);
});

test('gather names a bare format id as a row of the piece\'s own format_references', () => {
  const more = correction('checks-gather-resolves-the-pieces-chosen-format-as-a-library-id');
  assert.match(more.steps[0].changes[0].text_after, /format_references:\{given\['chosen_format'\]\}/);
});
