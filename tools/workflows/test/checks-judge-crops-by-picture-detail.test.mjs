// tools/workflows/test/checks-judge-crops-by-picture-detail.test.mjs
// For the format whose no-upscaled-low-quality-sources row names it in threshold.bar.detail_measure.measured_instead_for, checks#gather
// hands clip-quality no max_scale and hands the measure a picture-detail check from the format's reference.framing.detail (Dec 17
// 2026: a Dec 4 short, run 1797338226, failed 9 of 9 clips on the 1.25x cap the row says is not this format's measure).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/make-one-piece-checks-before-measured-spans.json', import.meta.url), 'utf8'));
const gather = (fixture.definition ?? fixture).steps.find(step => step.id === 'checks#gather');
const before = { steps: [gather], edges: [] };
const record = correction('checks-judge-crops-by-picture-detail');
// The fixture's step bytes differ from the live row's, so the record's replacements are pinned to the fixture's step here.
const fixed = structuredClone(gather);
for (const change of record.replacements) fixed.config.input.argv[2] = fixed.config.input.argv[2].replace(change.before, () => change.after);
const pinned = { ...record, original_step_sha256: hash(gather), corrected_step_sha256: hash(fixed) };
const after = correctedDefinition(before, pinned).definition;
const program = after.steps[0].config.input.argv[2];
const MEASURE = new URL('../../check-a-rendered-video/do-work/', import.meta.url).pathname;

/** Runs the corrected clip-quality read, the detail block and the checks list on each case: {threshold, visual, detail} (detail: the
 * format row's reference.framing.detail, or null for no row). Answers {clip_quality, detail_check, detail_why, checks, not_run, fields}. */
const ran = cases => {
  const at = text => { const i = program.indexOf(text); assert.notEqual(i, -1, text); return i; };
  const clip = program.slice(at('clip_quality, clip_why, clip_detail_for = None, None, None'), at('lip_out = {'));
  const detail = program.slice(at('detail_check, detail_why = None, None'), at('motion, motion_missing'));
  const loop = "checks = []\nif detail_why:\n    not_run.append({'id': 'picture-detail', 'why': detail_why})\nfor c in settings['checks'] + ([detail_check] if detail_check else []):\n    checks.append(c)\n";
  assert.ok(program.includes(loop.split('    checks.append')[0]), 'the checks list takes the detail check');
  const out = spawnSync('python3', ['-I', '-c', [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(MEASURE)})`,
    'import measure_a_cut',
    'out = []',
    'for case in json.load(sys.stdin):',
    "    db, given, visual, settings, not_run = 'a_pursuit_database', {'geometry': '/g.json'}, case['visual'], {'checks': []}, []",
    "    def call(db, sql, params=None, case=case):",
    "        if 'piece_required_checks' in sql: return [{'t': json.dumps(case['threshold'])}]",
    "        return [{'d': case['detail']}] if case['detail'] is not None else []",
    `    exec(${JSON.stringify(clip)})`,
    `    exec(${JSON.stringify(detail)})`,
    `    exec(${JSON.stringify(loop)})`,
    "    out.append({'clip_quality': clip_quality, 'detail_check': detail_check, 'detail_why': detail_why, 'checks': checks, 'not_run': not_run,",
    "                'fields': [measure_a_cut.fields_problem(c) for c in checks]})",
    'print(json.dumps(out))'].join('\n')], { input: JSON.stringify(cases), encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
};
const row = format => ({ max_value: '1.25', bar: { min_source_mbps_1080p: 4, ...(format ? { detail_measure: { measured_instead_for: format } } : {}) } });
const detail = { floor: 0.0055, band_from: 0.6, blockiness_max: 1.15, brisque_max: 34.2, samples: 3, scaler: 'lanczos', sharpen: null };

test('the record applies once and changes only the gather program', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  for (const key of ['original_step_sha256', 'corrected_step_sha256']) assert.match(record[key], /^[0-9a-f]{64}$/);
  assert.equal(hash(after.steps[0]), pinned.corrected_step_sha256);
  assert.equal(correctedDefinition(after, pinned).changed, false, 'a second apply changes nothing');
  assert.throws(() => correctedDefinition(before, { ...pinned, original_step_sha256: '0'.repeat(64) }), /step_changed/);
  for (const change of record.replacements) assert.equal(gather.config.input.argv[2].split(change.before).length, 2, change.before);
  const { argv, ...rest } = after.steps[0].config.input;
  const { argv: argvBefore, ...restBefore } = gather.config.input;
  assert.deepEqual(rest, restBefore);
  assert.deepEqual(argv.slice(0, 2), argvBefore.slice(0, 2));
});

test('for the format the row names, clip-quality holds only the bit-rate floor and the measure runs picture-detail', () => {
  const [one] = ran([{ threshold: row('format:a-short-form'), visual: 'format:a-short-form', detail }]);
  assert.deepEqual(one.clip_quality.rule, { min_source_mbps_1080p: 4 });
  assert.equal(one.clip_quality.scale_judged_by, 'picture-detail');
  assert.deepEqual(one.detail_check, { id: 'picture-detail', measure: 'picture_detail', at_most: 0, floor: 0.0055, band_from: 0.6,
    blockiness_max: 1.15, brisque_max: 34.2, why: 'no-upscaled-low-quality-sources for format:a-short-form: format_references format:a-short-form reference.framing.detail' });
  assert.deepEqual(one.checks.map(c => c.id), ['picture-detail']);
  assert.deepEqual(one.fields, [null], 'the measure reads every field the check carries');
});

test('another format, or a row with no detail measure, keeps the 1.25x cap and adds no check', () => {
  const [other, none] = ran([
    { threshold: row('format:a-short-form'), visual: 'format:a-long-form', detail },
    { threshold: row(null), visual: 'format:a-short-form', detail }]);
  for (const one of [other, none]) {
    assert.deepEqual(one.clip_quality.rule, { max_scale: 1.25, min_source_mbps_1080p: 4 });
    assert.equal(one.detail_check, null);
    assert.deepEqual(one.checks, []);
  }
});

test('a format row with no detail floor is named as not run, never measured against a made-up floor', () => {
  const [none, empty] = ran([
    { threshold: row('format:a-short-form'), visual: 'format:a-short-form', detail: null },
    { threshold: row('format:a-short-form'), visual: 'format:a-short-form', detail: { band_from: 0.6 } }]);
  for (const one of [none, empty]) {
    assert.deepEqual(one.clip_quality.rule, { min_source_mbps_1080p: 4 }, 'the cap is still not this format\'s measure');
    assert.equal(one.detail_check, null);
    assert.deepEqual(one.not_run, [{ id: 'picture-detail', why: 'a_pursuit_database format_references format:a-short-form gives no reference.framing.detail.floor' }]);
  }
});
