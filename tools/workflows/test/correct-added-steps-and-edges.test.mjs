// tools/workflows/test/correct-added-steps-and-edges.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const keep = () => ({ id: 'keep', kind: 'ask', config: { name: 'python3', input: { argv: ['-I', 'keep.py'] } } });
const into = { from: 'made', kind: 'always', to: 'review' };
const definition = () => ({ steps: [{ id: 'made', kind: 'ask' }, { id: 'review', kind: 'ask' }], edges: [{ ...into }] });
const record = () => ({ steps: [
  { step: 'keep', added_step: keep(), corrected_step_sha256: hash(keep()) },
  { edges_changed: [{ before: into, after: { ...into, to: 'keep' } }, { after: { from: 'keep', kind: 'always', to: 'review' } }] }] });

test('a reviewed step is added and its edges are moved once; a second apply changes nothing', () => {
  const answer = correctedDefinition(definition(), record());
  assert.equal(answer.changed, true);
  assert.deepEqual(answer.definition, { steps: [...definition().steps, keep()],
    edges: [{ from: 'made', kind: 'always', to: 'keep' }, { from: 'keep', kind: 'always', to: 'review' }] });
  assert.equal(correctedDefinition(answer.definition, record()).changed, false, 'a corrected recipe is left alone');
});

test('a step of that id that is not the reviewed one, an edge in another state, or an added step that is not its hash is refused', () => {
  const other = definition(); other.steps.push({ id: 'keep', kind: 'return' });
  assert.throws(() => correctedDefinition(other, record()), /step_changed/);
  const moved = definition(); moved.edges[0].to = 'elsewhere';
  assert.throws(() => correctedDefinition(moved, record()), /edge_changed/);
  const half = definition(); half.edges.push({ from: 'keep', kind: 'always', to: 'review' });
  assert.throws(() => correctedDefinition(half, record()), /edge_changed/, 'an after already there while its before remains is refused');
  const lying = record(); lying.steps[0].added_step.config.input.argv[1] = 'other.py';
  assert.throws(() => correctedDefinition(definition(), lying), /added_step_differs/);
  assert.throws(() => correctedDefinition(definition(), { steps: [{ edges_changed: [] }] }), /edges_changed_required/);
});

const gone = () => ({ id: 'publish', kind: 'ask', config: { name: 'anyone' } });
const ending = () => ({ steps: [{ id: 'made', kind: 'ask' }, { id: 'review', kind: 'ask' }, gone()],
  edges: [{ ...into }, { from: 'review', kind: 'always', to: 'publish' }] });
const removal = () => ({ steps: [
  { edges_changed: [{ before: { from: 'review', kind: 'always', to: 'publish' } }] },
  { step: 'publish', removed_step: true, original_step_sha256: hash(gone()) }] });

test('a reviewed step is removed with its edges once; a second apply changes nothing', () => {
  const answer = correctedDefinition(ending(), removal());
  assert.equal(answer.changed, true);
  assert.deepEqual(answer.definition, { steps: [{ id: 'made', kind: 'ask' }, { id: 'review', kind: 'ask' }], edges: [{ ...into }] });
  assert.equal(correctedDefinition(answer.definition, removal()).changed, false, 'a corrected recipe is left alone');
});

test('a removed step that is not the reviewed one, or whose edges stay, is refused', () => {
  const other = ending(); other.steps[2].config.name = 'someone';
  assert.throws(() => correctedDefinition(other, removal()), /step_changed/);
  const kept = { steps: [removal().steps[1]] };
  assert.throws(() => correctedDefinition(ending(), kept), /edge_names_a_removed_step/);
  assert.throws(() => correctedDefinition(ending(), { steps: [{ step: 'publish', removed_step: true }] }), /removed_step_differs/);
});

test('the landed records that add the keep after each handed-in cut and the no-kept-cut refusal carry both hashes', () => {
  for (const name of ['edit-keeps-the-cut-it-hands-in', 'checks-refuse-a-cut-no-one-kept', 'fix-once-keeps-the-cut-it-hands-in']) {
    const rule = correction(name);
    assert.match(rule.recipe, /^workflow:make-one-piece-/);
    assert.ok(rule.why.length > 80 && rule.source_key);
    for (const part of rule.steps) {
      if (part.edges_changed) { assert.ok(part.edges_changed.length > 0); continue; }
      assert.match(part.corrected_step_sha256, /^[0-9a-f]{64}$/);
      if (part.added_step) assert.equal(hash(part.added_step), part.corrected_step_sha256);
      else assert.match(part.original_step_sha256, /^[0-9a-f]{64}$/);
    }
  }
});

test('the records that end the content workflow at the accepted version, mark a person-accepted edit and read a routed post carry their hashes', () => {
  const content = correction('content-ends-at-the-accepted-version');
  assert.equal(content.recipe, 'workflow:make-one-piece-of-content-from-audience-to-publish');
  const removed = content.steps.filter(part => part.removed_step).map(part => part.step);
  assert.deepEqual(removed.filter(id => !/^(publish|learn)(#|$)/.test(id)), [], 'only the publish and learn groups leave the row');
  assert.ok(removed.includes('publish') && removed.includes('learn') && removed.includes('learn#lessons'));
  const accept = content.steps.find(part => part.step === 'accept');
  assert.equal(hash(accept.added_step), accept.corrected_step_sha256);
  assert.equal(accept.added_step.config.name, 'tool:merge-changes-from-branches');
  assert.equal(accept.added_step.config.input.op, 'branch');
  const moves = content.steps.find(part => part.edges_changed).edges_changed;
  assert.ok(moves.some(change => change.before?.to === 'publish' && change.after?.to === 'accept'));
  assert.ok(moves.some(change => !change.before && change.after?.from === 'accept' && change.after?.to === 'time-target'));
  for (const part of content.steps.filter(part => part.removed_step)) assert.match(part.original_step_sha256, /^[0-9a-f]{64}$/);
  const edit = correction('edit-review-by-the-person-marks-the-version-accepted');
  assert.equal(edit.recipe, 'workflow:make-one-piece-edit');
  const mark = edit.steps.find(part => part.added_step);
  assert.equal(hash(mark.added_step), mark.corrected_step_sha256);
  assert.equal(edit.steps.find(part => part.edges_changed).edges_changed[0].after.kind, 'on_result');
  const results = correction('results-read-the-post-from-a-routed-row-change');
  assert.equal(results.recipe, 'workflow:record-a-published-piece-and-its-verdict');
  for (const rule of [content, edit, results]) assert.ok(rule.why.length > 80 && rule.source_key);
});

test('standalone acceptance requires the exact review before branching the kept timeline', () => {
  const original = correction('edit-review-by-the-person-marks-the-version-accepted');
  const step = original.steps.find(part => part.step === 'review#accept').added_step;
  const edges = original.steps.find(part => part.edges_changed).edges_changed.map(change => change.after);
  const definition = { steps: [step], edges };
  const fix = correction('edit-accept-uses-the-kept-timeline');
  const result = correctedDefinition(definition, fix);
  const { input, context } = result.definition.steps[0].config;
  assert.deepEqual(input.thing, {
    $kind: 'binding', select: { from: 'steps', key: 'edit#keep', path: 'output.piece' },
  });
  assert.deepEqual(input.from, step.config.input.from);
  assert.equal(context.piece_review_input, 'from');
  assert.deepEqual(result.definition.edges, edges);
  assert.equal(correctedDefinition(result.definition, fix).changed, false);

  const changed = structuredClone(definition);
  changed.steps[0].config.input.thing = 'project_folder:another-piece';
  assert.throws(() => correctedDefinition(changed, fix), /step_changed/);
});

test('the full content workflow defers release in the edit and checks the final shown version', () => {
  const editRelease = correction('edit-review-by-the-person-marks-the-version-accepted');
  const childStep = editRelease.steps.find(part => part.added_step).added_step;
  const childEdge = editRelease.steps.find(part => part.edges_changed).edges_changed[0].after;
  const child = { steps: [childStep], edges: [childEdge] };
  const editFix = correction('edit-can-defer-release-to-its-caller');
  const fixedChild = correctedDefinition(child, editFix).definition;
  assert.equal(fixedChild.steps.find(step => step.id === 'review#accept'), fixedChild.steps[0]);
  assert.deepEqual(fixedChild.steps[0], childStep);
  assert.deepEqual(fixedChild.edges[0], { ...childEdge, to: 'review#release-mode' });
  assert.deepEqual(fixedChild.steps.find(step => step.id === 'review#release-mode').config.value.transform, [
    { op: 'op:core.get_path', args: { path: 'defer_release' } },
    { op: 'op:core.ne', args: { value: true } },
  ]);
  assert.equal(correctedDefinition(fixedChild, editFix).changed, false);

  const priorContent = correction('content-ends-at-the-accepted-version');
  const contentAccept = priorContent.steps.find(part => part.step === 'accept').added_step;
  const editAction = { id: 'edit#answer', kind: 'action', config: { definition_id: 'workflow:make-one-piece-edit' } };
  const content = {
    steps: [editAction, contentAccept],
    edges: [{ from: 'person-sees#answer', to: 'accept', kind: 'always' }],
  };
  const contentFix = correction('content-releases-once-after-final-viewer-review');
  const fixedContent = correctedDefinition(content, contentFix).definition;
  const byId = new Map(fixedContent.steps.map(step => [step.id, step]));
  assert.deepEqual(byId.get('edit#answer').config.inputs.transform, [
    { op: 'op:core.set', args: { key: 'defer_release', value: true } },
  ]);
  const lookup = byId.get('accept#timeline').config.input;
  const release = byId.get('accept').config;
  assert.deepEqual(lookup.params, [contentAccept.config.input.from]);
  assert.deepEqual(release.input.from, contentAccept.config.input.from);
  assert.equal(release.input.thing.select.key, 'accept#timeline');
  assert.equal(release.context.piece_review_input, 'from');
  assert.equal(byId.get('accept#missing-timeline').kind, 'fail');
  assert.deepEqual(fixedContent.edges.map(({ from, to }) => [from, to]), [
    ['person-sees#answer', 'accept#timeline'],
    ['accept#timeline', 'accept'],
    ['accept#timeline', 'accept#missing-timeline'],
  ]);
  assert.equal(correctedDefinition(fixedContent, contentFix).changed, false);
});
