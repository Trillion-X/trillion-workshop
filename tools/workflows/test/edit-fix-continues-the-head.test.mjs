// tools/workflows/test/edit-fix-continues-the-head.test.mjs
// Task t8k-workflow-cannot-be-skipped (the person, Dec 9 2026 about 1:45 PM CST: "it could skip the workflow which again shouldnt be
// structurally possible"): after failed checks, edit#fix rebuilt the cut and handed in rendered files, checks#regather measured them
// with an old copy of the gather program and checks#reverdicts wrote the verdicts under the version before the fix. These records make
// edit#fix continue the head into a version, preview and measure that version with the programs checks runs, and write its verdicts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { correction, correctedDefinition, changeAtPath } from '../do-work/correct-checks-read-bindings.mjs';

const checks = correction('checks-programs-run-from-their-file');
const fix = correction('edit-fix-continues-the-head');
const partOf = (record, id) => record.steps.find(part => part.step === id);
const changeAt = (part, ...path) => part.changes.find(change => change.path.join('.') === path.join('.'));
const bindings = (value, found = []) => {
  if (Array.isArray(value)) value.forEach(item => bindings(item, found));
  else if (value && typeof value === 'object') {
    if (value.$kind === 'binding' && value.select?.from === 'steps') found.push(`${value.select.key}.${value.select.path}`);
    Object.values(value).forEach(item => bindings(item, found));
  }
  return found;
};
const runs = file => `os.execv(sys.executable, [sys.executable, '-I', os.path.join(lib, 'committed_hooks.py'), os.path.join(lib, '${file}')])`;
const GATHER = 'gather_what_a_versions_checks_measure.py';
const PREVIEW = 'make_a_versions_check_preview.py';

test('checks#gather and checks#version-preview run their program file, replaced whole between its first line and its end', () => {
  for (const [id, file] of [['checks#gather', GATHER], ['checks#version-preview', PREVIEW]]) {
    const [change] = partOf(checks, id).changes;
    assert.deepEqual(change.path, ['config', 'input', 'argv', '2']);
    assert.ok(change.text_before.startsWith(`"""${id} of workflow:make-one-piece-checks`));
    assert.ok(change.text_after.endsWith(runs(file)));
    const program = `${change.text_before}\nprivate middle\n${change.text_through}\n`;
    const step = { config: { input: { argv: ['-I', '-c', program] } } };
    changeAtPath(step, change);
    assert.equal(step.config.input.argv[2], `${change.text_after}\n`, 'the whole program goes, only its trailing newline stays');
  }
});

test('edit#fix hands in a version made by continuing the head, never a file', () => {
  const part = partOf(fix, 'edit#fix');
  const words = changeAt(part, 'config', 'input', 'do').text_after;
  assert.match(words, /continue-cut\.mjs --job REQUEST --phase make-a-version/);
  assert.match(words, /cites: \[\{check: <its id>\}\]/);
  assert.doesNotMatch(words, /tool:assemble-a-plan-into-a-cut|hand in the new cut files/);
  const cuts = changeAt(part, 'config', 'input', 'submit', 'properties', 'cuts');
  assert.ok(JSON.stringify(cuts.value_before).includes('"file"'), 'the rebuild road handed in a file');
  assert.deepEqual(cuts.value_after.items.required, ['version', 'ref']);
  assert.equal(cuts.value_after.items.additionalProperties, false);
  assert.ok(!JSON.stringify(cuts.value_after).includes('"file"'));
  const anyOf = changeAt(part, 'config', 'input', 'submit', 'anyOf').value_after;
  assert.ok(anyOf[0].required.includes('made') && anyOf[0].required.includes('prior') && !anyOf[0].required.includes('cuts.file'));
  assert.deepEqual(anyOf[1].required, ['cannot_fix']);
  assert.deepEqual(changeAt(part, 'config', 'input', 'submit', 'properties', 'made').value_after.items.required, ['piece', 'kind', 'version', 'ref']);
  assert.deepEqual(bindings(changeAt(part, 'config', 'input', 'head').value_after), ['edit#keep.output.version']);
  assert.ok(bindings(changeAt(part, 'config', 'input', 'piece_id').value_after).includes('edit#answer.output.made.0.piece'));
});

test('edit#fix#keep keeps that version for the run\'s piece', () => {
  const part = partOf(fix, 'edit#fix#keep');
  assert.match(changeAt(part, 'config', 'input', 'do').text_after, /keep_handed_version/);
  const piece = part.changes.find(change => change.path.at(-1) === 'piece_id');
  assert.deepEqual(bindings(piece.value_before), []);
  assert.ok(bindings(piece.value_after).includes('edit#answer.output.made.0.piece'));
});

test('the fixed version is previewed and measured by the same programs as checks, and its verdicts are written under it', () => {
  const added = partOf(fix, 'checks#reversion-preview').added_step;
  assert.equal(added.config.input.argv[2], partOf(checks, 'checks#version-preview').changes[0].text_after);
  assert.ok(bindings(added.config.input.stdin).includes('edit#fix#keep.output.version'));
  const regather = partOf(fix, 'checks#regather');
  assert.equal(changeAt(regather, 'config', 'input', 'argv', '2').text_after, partOf(checks, 'checks#gather').changes[0].text_after);
  const stdin = changeAt(regather, 'config', 'input', 'stdin');
  assert.ok(bindings(stdin.value_before).includes('edit#fix.output.cuts.0.file'), 'the old round measured a rendered file');
  const read = bindings(stdin.value_after);
  assert.ok(read.includes('checks#reversion-preview.output.cut') && read.includes('checks#reversion-preview.output.version_preview'));
  assert.ok(!read.some(binding => binding.endsWith('.output.cuts.0.file')), 'no rendered cut file is measured');
  const made = bindings(partOf(fix, 'checks#reverdicts').changes[0].value_after).filter(binding => binding.endsWith('.output.made'));
  assert.deepEqual(made, ['edit#fix.output.made', 'edit#answer.output.made']);
});

test('the round goes keep, preview, gather', () => {
  const part = fix.steps.find(entry => entry.edges_changed);
  const other = { to: 'checks#remeasure', from: 'checks#after-reclips', kind: 'always' };
  const { definition } = correctedDefinition({ steps: [], edges: [{ to: 'checks#regather', from: 'edit#fix#keep', kind: 'always' }, other] }, { steps: [part] });
  assert.deepEqual(definition.edges, [{ to: 'checks#reversion-preview', from: 'edit#fix#keep', kind: 'always' }, other,
    { to: 'checks#regather', from: 'checks#reversion-preview', kind: 'always' }]);
});
