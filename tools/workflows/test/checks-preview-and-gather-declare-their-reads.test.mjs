// tools/workflows/test/checks-preview-and-gather-declare-their-reads.test.mjs
// checks#version-preview and checks#gather declare what they read, and keep their times out of their answers, so two runs of
// the same version reuse them and the checks ask that reads the run (T4, Dec 11 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correction, correctedDefinition } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('checks-preview-and-gather-declare-their-reads-and-keep-times-out-of-their-answers');
const part = id => record.steps.find(item => item.step === id);
const change = (id, key) => part(id).changes.find(item => item.path.at(-1) === key && item.path[1] === (key === '2' ? 'input' : 'context'));

test('the record changes only the preview, gather and copy-consistency steps, and refuses a step that is not its reviewed original', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.deepEqual(record.steps.map(item => item.step), ['checks#version-preview', 'checks#gather', 'checks#copy-consistency']);
  for (const item of record.steps) assert.notEqual(item.original_step_sha256, item.corrected_step_sha256);
  const other = { id: 'checks#gather', kind: 'ask', config: { name: 'python3', input: { argv: ['-I', '-c', 'print(1)'] }, context: { step_id: 'checks#gather' } } };
  assert.throws(() => correctedDefinition({ steps: [other], edges: [] }, { ...record, steps: [part('checks#gather')] }), /step_changed/);
});

test('each step declares the rows it reads, each read one identity row, with its bound inputs as parameters', () => {
  const preview = change('checks#version-preview', 'reads').value_after;
  assert.equal(preview.length, 1);
  assert.match(preview[0].sql, /from public\.versions v where v\.thing = \$2 and \(v\.id = \$1 or v\.id = \(select p\.parents\[1\]/);
  const gather = change('checks#gather', 'reads').value_after;
  assert.equal(gather.length, 2);
  for (const table of ['coach_settings', 'format_references', 'piece_required_checks', "thing:ethos:script:"]) assert.ok(gather[0].sql.includes(table), table);
  assert.equal(gather[1].database, 'trillion_x_pursuits_for_who_runs_it');
  for (const table of ['platform_safe_zones', 'grade-and-repair-speech-audio~person~', "t.kind in ('cut', 'render')"]) assert.ok(gather[1].sql.includes(table), table);
  for (const read of [...preview, ...gather]) assert.match(read.sql, /^select md5\(/, 'one identity row per read, never the rows themselves');
  assert.deepEqual(change('checks#version-preview', 'code').value_after.slice(0, 2), ['tools/play-an-edit-from-its-recipe', 'tools/media-composition']);
});

test('the times go to the run timings and leave the answers', () => {
  const preview = part('checks#version-preview').changes.filter(item => item.path.at(-1) === '2').map(item => item.text_after).join('\n');
  assert.match(preview, /keep_timing\('checks#version-preview', \{'timing_ms': made\.get\('timing_ms'\), 'prepared': made\.get\('prepared'\)\}\)/);
  assert.doesNotMatch(preview.split('print(json.dumps(')[1], /timing_ms|prepared/);
  const gather = part('checks#gather').changes.filter(item => item.path.at(-1) === '2').map(item => item.text_after).join('\n');
  assert.match(gather, /PROOF_TIMES = \('stat', 'verified_at', 'last_stability_check_at'\)/);
  assert.match(gather, /cut_source=answered_proof\('checks#gather', verified_local_copy\)/);
  const copy = part('checks#copy-consistency').changes[0];
  assert.match(copy.text_after, /after\['resolved_path'\] != original\.get\('resolved_path'\)/);
  assert.doesNotMatch(copy.text_after, /assert_producer_copy_stable|after\['stat'\]/);
});

// corrections/checks-preview-takes-the-runs-files-caller.json (team-lead, Dec 12 2026): a run that names its files_caller (a Files label
// released to its lane) has checks#version-preview read through it with --files-caller; a run that names none reads as before.
test('the preview passes the run\'s files_caller to the player only when the run names one', () => {
  const taken = correction('checks-preview-takes-the-runs-files-caller');
  assert.equal(taken.recipe, 'workflow:make-one-piece-checks');
  const [one] = taken.steps;
  assert.equal(one.step, 'checks#version-preview');
  assert.notEqual(one.original_step_sha256, one.corrected_step_sha256);
  const bound = one.changes.find(item => item.path.at(-1) === 'files_caller').value_after;
  assert.deepEqual(bound.select, { from: 'input', path: 'files_caller' });
  assert.equal(bound.omit_if_missing, true);
  const program = one.changes.find(item => item.path.at(-1) === '2').text_after;
  assert.match(program, /\['--files-caller', str\(given\['files_caller'\]\)\] if given\.get\('files_caller'\) else \[\]/);
});
