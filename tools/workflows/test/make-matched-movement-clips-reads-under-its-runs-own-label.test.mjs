// tools/workflows/test/make-matched-movement-clips-reads-under-its-runs-own-label.test.mjs
// workflow:make-matched-movement-clips, step prepare: it declares files_read {prefix matched}, so wf releases `matched-RUN` for
// each run at its start (live-namespace caller-read-budget.mjs releaseForARun) and the job reads under it, never under one label
// every run's input types. Two runs of the recipe each read under their own label.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';
import { releaseForARun, releaseOf } from '../../live-namespace/do-work/caller-read-budget.mjs';

const record = JSON.parse(fs.readFileSync(new URL('../corrections/make-matched-movement-clips-reads-under-its-runs-own-label.json', import.meta.url), 'utf8'));
const [{ changes: [change] }] = record.steps;
const prepare = () => ({ id: 'prepare', kind: 'ask', config: { name: 'python3', input: { argv: ['tools/track-and-compare-movement/do-work/make_matched_clips.py', 'prepare'] } } });
const corrected = () => ({ ...prepare(), config: { ...prepare().config, files_read: structuredClone(change.value_after) } });

test('the record adds one declared allowance with the prefix the job reads under', () => {
  assert.equal(record.recipe, 'workflow:make-matched-movement-clips');
  assert.deepEqual(change.path, ['config', 'files_read']);
  assert.equal(change.value_after.prefix, 'matched');
  const python = fs.readFileSync(new URL('../../track-and-compare-movement/do-work/make_matched_clips.py', import.meta.url), 'utf8');
  assert.match(python, /FILES_READ_PREFIX = "matched"/);
});

test('applied to a step without files_read it declares it, and a second application changes nothing', () => {
  const definition = { steps: [prepare()], edges: [] };
  const rule = { steps: [{ ...record.steps[0], original_step_sha256: hash(prepare()), corrected_step_sha256: hash(corrected()) }] };
  const fixed = correctedDefinition(definition, rule);
  assert.equal(fixed.changed, true);
  assert.deepEqual(fixed.definition.steps[0].config.files_read, { prefix: 'matched', cap_bytes: 2270000000 });
  assert.equal(correctedDefinition(fixed.definition, rule).changed, false);
});

test('two runs of the recipe each read under their own label, and a label is released once', () => {
  const folder = fs.mkdtempSync(new URL('./', import.meta.url).pathname + '.own-label-');
  try {
    const { prefix } = change.value_after;
    const release = run => releaseForARun(folder, { prefix, run, recipe: record.recipe, started_by: 'ai:tester' });
    const first = release('1797522207-90428957748000'), second = release('1797523000-11111111111000');
    assert.equal(first.label, 'matched-1797522207-90428957748000');
    assert.equal(second.label, 'matched-1797523000-11111111111000');
    assert.notEqual(first.label, second.label);
    assert.equal(releaseOf(folder, first.label).run, '1797522207-90428957748000');
    assert.equal(releaseOf(folder, second.label).run, '1797523000-11111111111000');
    assert.throws(() => release('1797522207-90428957748000'), /caller_already_released|released once/);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
