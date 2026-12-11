// tools/workflows/test/one-history-records.test.mjs
// The One History correction records (Dec 9 2026): keep-media-edits-and-versions keeps each snapshot as a version naming
// its parent (V7, the live row brought to its kit); person-sees answers the version shown (V4); publish marks the accepted
// release, the delivery variants and the experiments as refs of the piece's history, and learn merges or drops each try
// (V5); edit#keep keeps the handed cut as the next version of the piece's project thing (V2). Each record is applied to the steps it names and checked against answers it must take and answers it must refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { correction } from '../do-work/correct-checks-read-bindings.mjs';

const record = name => correction(name);
const changeAt = (rule, step, ...keys) => rule.steps.find(part => part.step === step).changes.find(change => change.path.join('.') === keys.join('.'));

// The parts of JSON Schema the step submits use here: type object, required, anyOf of required, pattern, enum and items.
function fits(schema, value) {
  if (schema.anyOf && !schema.anyOf.some(branch => fits(branch, value))) return false;
  if (schema.enum) return schema.enum.includes(value);
  if (schema.minItems && (!Array.isArray(value) || value.length < schema.minItems)) return false;
  if (Array.isArray(schema.type) && schema.type.includes('null') && value === null) return true;
  if (schema.type === 'string' || schema.pattern) {
    if (typeof value !== 'string') return false;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return false;
    return value.length >= (schema.minLength ?? 0);
  }
  if (schema.type === 'array') return Array.isArray(value) && value.every(item => !schema.items || fits(schema.items, item));
  if (schema.type === 'object' || schema.required || schema.properties) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if ((schema.required ?? []).some(key => !(key in value))) return false;
    return Object.entries(schema.properties ?? {}).every(([key, inner]) => !(key in value) || fits(inner, value[key]));
  }
  return true;
}

const version = '1f:' + 'c'.repeat(64);

test('keep-media-edits-and-versions: each snapshot is a version that names its parent, and the prove checks expect the parentless one refused', () => {
  const rule = record('keep-media-edits-and-versions-keeps-each-snapshot-as-a-version');
  assert.equal(rule.recipe, 'workflow:keep-media-edits-and-versions');
  for (const step of ['prove', 'prove#again']) {
    for (const where of ['context', 'input']) {
      const change = changeAt(rule, step, 'config', where, 'do');
      assert.match(change.text_after, /joined by tool:merge-changes-from-branches/);
      assert.match(change.text_after, /This snapshot does not name its parent/);
      assert.doesNotMatch(change.text_before, /merge-changes-from-branches/);
    }
  }
  const outcomes = rule.steps.flatMap(part => part.changes.filter(change => Array.isArray(change.value_after)));
  assert.equal(outcomes.length, 6, 'the prove checks, their wrong-lists and both asked checks');
  for (const change of outcomes) {
    assert.equal(change.value_before.length, 9);
    assert.deepEqual(change.value_after, [...change.value_before, 'refused']);
  }
});

test('person-sees answers the version shown: a shown cut without a version id is refused, an auto decision needs none', () => {
  const rule = record('person-sees-names-the-version-shown');
  for (const step of ['person-sees', 'person-sees#again']) {
    for (const where of ['context', 'input']) {
      const submit = {
        type: 'object',
        anyOf: changeAt(rule, step, 'config', where, 'submit', 'anyOf').value_after,
        properties: { version: changeAt(rule, step, 'config', where, 'submit', 'properties', 'version').value_after },
      };
      const shown = { shown: ['cut.mp4'], stands: [] };
      assert.equal(fits(submit, { ...shown, version }), true);
      assert.equal(fits(submit, shown), false, 'shown without its version');
      assert.equal(fits(submit, { ...shown, version: 'v25.mp4' }), false, 'a file name is not a version id');
      assert.equal(fits(submit, { decision: 'approved', decided_by: 'approval_setting' }), true);
      assert.match(changeAt(rule, step, 'config', where, 'do').text_after, /artifact_ref/);
    }
  }
});

test('publish keeps the accepted release, the variants and the tries as refs; learn settles each try', () => {
  const rule = record('publish-and-learn-keep-the-piece-history');
  for (const step of ['publish', 'publish#again']) {
    for (const where of ['context', 'input']) {
      assert.ok(changeAt(rule, step, 'config', where, 'submit', 'required').value_after.includes('history'));
      const history = changeAt(rule, step, 'config', where, 'submit', 'properties', 'history').value_after;
      const good = {
        thing: 'project_folder:a-piece',
        accepted: { ref: 'release/accepted/cccccccc', version },
        variants: [{ shape: '16x9', ref: 'variant/16x9', version }],
        tries: [{ ref: 'try/hook-b', version }],
      };
      assert.equal(fits(history, good), true);
      assert.equal(fits(history, { ...good, accepted: { ref: 'release/accepted', version } }), false, 'the release names its version');
      assert.equal(fits(history, { ...good, variants: [{ shape: '16x9', ref: 'main', version }] }), false, 'a variant is not main');
      assert.equal(fits(history, { ...good, thing: 'thing:owner:render:abc' }), false, 'the history is the piece, never a cut row');
      const words = changeAt(rule, step, 'config', where, 'do').text_after;
      assert.match(words, /ref_rule:\*:release-accepted-is-frozen/);
      assert.match(words, /ref_rule:\*:main-never-takes-a-variant/);
    }
  }
  for (const step of ['learn', 'learn#again']) {
    for (const where of ['context', 'input']) {
      assert.ok(changeAt(rule, step, 'config', where, 'submit', 'required').value_after.includes('tries'));
      const tries = changeAt(rule, step, 'config', where, 'submit', 'properties', 'tries').value_after;
      assert.equal(fits(tries, []), true);
      assert.equal(fits(tries, [{ ref: 'try/hook-b', outcome: 'merged', version, why: 'won day 7 retention' }]), true);
      assert.equal(fits(tries, [{ ref: 'try/hook-b', outcome: 'kept', why: 'liked it' }]), false);
    }
  }
});

test('every record names its recipe, a source key and the hashes of the steps it was reviewed against', () => {
  for (const name of ['keep-media-edits-and-versions-keeps-each-snapshot-as-a-version', 'person-sees-names-the-version-shown', 'publish-and-learn-keep-the-piece-history',
    'edit-keep-records-the-cut-on-the-piece-history', 'edit-keep-records-the-cut-on-the-piece-history-standalone',
    'fix-once-keeps-the-fix-on-the-piece-history', 'a-correction-names-the-version-it-corrects',
    'edit-steps-name-each-derived-source', 'fix-once-names-each-derived-source']) {
    const rule = JSON.parse(fs.readFileSync(new URL(`../corrections/${name}.json`, import.meta.url), 'utf8'));
    assert.match(rule.recipe, /^workflow:/);
    assert.ok(rule.source_key);
    for (const part of rule.steps) {
      assert.match(part.original_step_sha256, /^[0-9a-f]{64}$/);
      assert.match(part.corrected_step_sha256, /^[0-9a-f]{64}$/);
      assert.notEqual(part.original_step_sha256, part.corrected_step_sha256);
    }
  }
});

test('edit#keep hands the keeper the piece and the head edit#prior-cut read, in the edit workflow and in its copy inside the content workflow', () => {
  const standalone = record('edit-keep-records-the-cut-on-the-piece-history-standalone');
  const inside = record('edit-keep-records-the-cut-on-the-piece-history');
  assert.equal(standalone.recipe, 'workflow:make-one-piece-edit');
  assert.equal(inside.steps[0].inside, 'workflow:make-one-piece-edit');
  assert.deepEqual(inside.steps[0].changes, standalone.steps[0].changes);
  assert.equal(inside.steps[0].corrected_step_sha256, standalone.steps[0].corrected_step_sha256);
  const stdin = ['config', 'input', 'stdin', 'transform', '0', 'args', 'values', '0'];
  assert.deepEqual(changeAt(standalone, 'edit#keep', ...stdin, 'piece_id').value_after.select, { from: 'input', path: 'piece_id' });
  assert.deepEqual(changeAt(standalone, 'edit#keep', ...stdin, 'prior').value_after.select, { key: 'edit#prior-cut', from: 'steps', path: 'output.prior' });
  assert.match(changeAt(standalone, 'edit#keep', 'config', 'input', 'do').text_after, /refused naming the head, nothing is written/);
});

test('edit#fix#keep keeps the fix on top of the version edit#keep recorded', () => {
  const rule = record('fix-once-keeps-the-fix-on-the-piece-history');
  assert.equal(rule.recipe, 'workflow:make-one-piece-checks-fix-once');
  const stdin = ['config', 'input', 'stdin', 'transform', '0', 'args', 'values', '0'];
  assert.deepEqual(changeAt(rule, 'edit#fix#keep', ...stdin, 'piece_id').value_after.select, { from: 'input', path: 'piece_id' });
  assert.deepEqual(changeAt(rule, 'edit#fix#keep', ...stdin, 'prior').value_after.head.select, { key: 'edit#keep', from: 'steps', path: 'output.version' });
});

test('a correction names the version the person saw: a kept thing by its version id, anything else by null, never left out', () => {
  const rule = record('a-correction-names-the-version-it-corrects');
  for (const where of ['context', 'input']) {
    const bad = ['config', where, 'submit', 'properties', 'rules', 'items', 'properties', 'bad'];
    const schema = {
      type: 'object',
      required: changeAt(rule, 'say-each-rule', ...bad, 'required').value_after,
      properties: { where: { type: 'string', minLength: 3 }, shows: { type: 'string', minLength: 3 }, version: changeAt(rule, 'say-each-rule', ...bad, 'properties', 'version').value_after },
    };
    const seen = { where: 'a piece, its 25th cut', shows: 'a removed sound came back' };
    assert.equal(fits(schema, { ...seen, version }), true);
    assert.equal(fits(schema, { ...seen, version: null }), true);
    assert.equal(fits(schema, seen), false, 'the version is never left out');
    assert.equal(fits(schema, { ...seen, version: 'v25' }), false, 'a label is not a version id');
    assert.match(changeAt(rule, 'say-each-rule', 'config', where, 'do').text_after, /bad\.version is the version id they saw/);
  }
});

test('each edit step answers derived: a source made from originals names its tool, recipe and originals', () => {
  for (const [name, steps] of [['edit-steps-name-each-derived-source', ['edit', 'edit#again', 'edit#continue']], ['fix-once-names-each-derived-source', ['edit#fix']]]) {
    const rule = record(name);
    assert.deepEqual(rule.steps.map(part => part.step), steps);
    for (const part of rule.steps) {
      const schema = part.changes.find(change => change.path.at(-1) === 'derived').value_after;
      const crop = { path: 'out-26/crop-03-whole.mp4', made_from: { tool: 'tool:continue-an-existing-cut', recipe: { op: 'change-framing' }, from: [version] } };
      assert.equal(fits(schema, [crop]), true);
      assert.equal(fits(schema, [{ path: crop.path }]), false, 'made_from is required');
      assert.equal(fits(schema, [{ ...crop, made_from: { ...crop.made_from, from: [] } }]), false, 'it names the originals it is made from');
      assert.equal(fits(schema, [{ ...crop, made_from: { ...crop.made_from, tool: 'by hand' } }]), false, 'a tool or workflow makes it');
      assert.match(part.changes.find(change => change.path.at(-1) === 'do').text_after, /Answer derived/);
    }
  }
});
