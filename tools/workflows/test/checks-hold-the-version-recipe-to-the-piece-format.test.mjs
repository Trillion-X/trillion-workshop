// tools/workflows/test/checks-hold-the-version-recipe-to-the-piece-format.test.mjs
// A preview is 540p and full resolution is rendered once on accept (Brian, Dec 8 2026). checks#gather compared the version
// preview's probed pixels with the approved 1080x1920 frame, so a version given as the cut could never pass (Dec 15 2026, both
// forehand runs: "width: expected 1080, observed 304; height: expected 1920, observed 540"). A version is now held to the format
// by its recipe's declared output, and its preview file only by its aspect.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { changeAtPath, correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/make-one-piece-checks-before-piece-id.json', import.meta.url), 'utf8'));
const stepOf = (definition, id) => definition.steps.find(step => step.id === id);
// The fixture is the observed row with names, home paths and database names replaced, so its step bytes differ from the live
// row's. Each record's own hashes are the live row's, which the corrector checks when it applies it; here the same changes are
// pinned to the fixture's steps, in the order they were applied to the live row.
const pinnedTo = (definition, record) => ({ ...record, steps: record.steps.map(part => {
  if (!part.changes) return part;
  const step = structuredClone(stepOf(definition, part.step)), original = hash(step);
  part.changes.forEach(change => changeAtPath(step, change));
  return { ...part, original_step_sha256: original, corrected_step_sha256: hash(step) };
}) });
const pieceId = correction('checks-take-the-piece-id-and-read-its-timeline');
const before = correctedDefinition(fixture.definition, pinnedTo(fixture.definition, pieceId)).definition;
const record = correction('checks-hold-the-version-recipe-to-the-piece-format');
const pinned = pinnedTo(before, record);
const after = correctedDefinition(before, pinned).definition;
const program = stepOf(after, 'checks#gather').config.input.argv[2];

/** The corrected program's two format functions, run on `cases` ({profile, preview, stream}); each answers its errors. */
const formatErrors = cases => {
  const start = program.indexOf('def piece_format_errors('), end = program.indexOf('\n\ndef probe(');
  const body = program.slice(start, end) + program.slice(program.indexOf('def version_format_errors('), program.indexOf('\n\n\nif piece_picture:'));
  const ran = spawnSync('python3', ['-I', '-c', `import json, sys\n${body}\ncases = json.load(sys.stdin)\n`
    + 'print(json.dumps([version_format_errors(c["profile"], c["preview"], c["stream"]) if c["preview"] else piece_format_errors(c["profile"], c["stream"]) for c in cases]))'],
  { input: JSON.stringify(cases), encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(ran.stdout);
};
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'version-format-'));
const recipe = (name, encode) => { const file = path.join(folder, `${name}.edit.json`); fs.writeFileSync(file, JSON.stringify({ encode })); return file; };
const profile = { frame: { width: 1080, height: 1920, fps: [30, 1] }, encode: { pixel_format: 'yuv420p' } };
const version = file => ({ version: '1f:' + 'a'.repeat(64), parts: { edit: file } });
const preview540 = { width: 304, height: 540, r_frame_rate: '30/1', pix_fmt: 'yuv420p' };

test('the record applies once and changes only the format comparison of checks#gather', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.equal(correctedDefinition(before, pinned).changed, true);
  assert.equal(correctedDefinition(after, pinned).changed, false, 'a second apply changes nothing');
  assert.throws(() => correctedDefinition(before, record), /step_changed/, 'a row whose step is not the reviewed original is refused');
  for (const key of ['original_step_sha256', 'corrected_step_sha256']) assert.match(record.steps[0][key], /^[0-9a-f]{64}$/);
  const others = definition => definition.steps.filter(step => step.id !== 'checks#gather');
  assert.deepEqual(others(after), others(before));
  assert.deepEqual(after.edges, before.edges);
  assert.match(program, /mismatches = \(version_format_errors\(piece_picture, version_preview, stream\) if version_preview\n\s+else piece_format_errors\(piece_picture, stream\)\)/);
});

test('a 540p preview of a version whose recipe declares 1080x1920 passes', () => {
  assert.deepEqual(formatErrors([{ profile, preview: version(recipe('full', { width: 1080, height: 1920, fps: '30/1' })), stream: preview540 }]), [[]]);
});

test('a 16:9 preview fails on its aspect', () => {
  const [errors] = formatErrors([{ profile, preview: version(recipe('full', { width: 1080, height: 1920, fps: '30/1' })),
    stream: { ...preview540, width: 960, height: 540 } }]);
  assert.deepEqual(errors, ['preview aspect: expected 1080:1920 within one pixel, observed 960x540']);
});

test('a recipe declaring 720x1280 fails, though its preview has the right aspect', () => {
  const [errors] = formatErrors([{ profile, preview: version(recipe('small', { width: 720, height: 1280, fps: '30/1' })), stream: preview540 }]);
  assert.deepEqual(errors, ['width: expected 1080, the recipe declares 720', 'height: expected 1920, the recipe declares 1280']);
});

test('a version whose recipe cannot be read fails by name, and a cut handed in as a file is held to every field as before', () => {
  const [unread, file] = formatErrors([
    { profile, preview: version(path.join(folder, 'missing.edit.json')), stream: preview540 },
    { profile, preview: null, stream: preview540 },
  ]);
  assert.equal(unread.length, 1);
  assert.match(unread[0], /^the recipe of version 1f:a{64} could not be read/);
  assert.deepEqual(file, ['width: expected 1080, observed 304', 'height: expected 1920, observed 540']);
});
