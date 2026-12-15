// tools/workflows/test/checks-gather-measures-the-versions-own-parts-and-files.test.mjs
// When the cut is a version, checks#gather measures the version's own parts, whatever its caller handed, hands the version's file map
// as the measure's `files`, and hands the script beats beside any timeline (Dec 15 2026, run 1797273027: the edit step's working
// edit.json was measured in place of version 1f:28ccd04b's, grade-files-held-by-identity failed 16 against 0 and
// final-words-match-the-outline was not run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { changeAtPath, correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/make-one-piece-checks-before-piece-id.json', import.meta.url), 'utf8'));
const stepOf = (definition, id) => definition.steps.find(step => step.id === id);
// The fixture's step bytes differ from the live row's, so each record's changes are pinned to the fixture in the order they were applied.
const pinnedTo = (definition, record) => ({ ...record, steps: record.steps.map(part => {
  if (!part.changes) return part;
  const step = structuredClone(stepOf(definition, part.step)), original = hash(step);
  part.changes.forEach(change => changeAtPath(step, change));
  return { ...part, original_step_sha256: original, corrected_step_sha256: hash(step) };
}) });
let before = fixture.definition;
for (const name of ['checks-take-the-piece-id-and-read-its-timeline', 'checks-hold-the-version-recipe-to-the-piece-format'])
  before = correctedDefinition(before, pinnedTo(before, correction(name))).definition;
const record = correction('checks-gather-measures-the-versions-own-parts-and-files');
const pinned = pinnedTo(before, record);
const after = correctedDefinition(before, pinned).definition;
const program = stepOf(after, 'checks#gather').config.input.argv[2];

/** The corrected parts choice and script line, run on {given, version_preview}; answers {given, version_not_made, script}. */
const chosen = cases => {
  const parts = program.slice(program.indexOf('version_not_made = {}'), program.indexOf("edit_file = given['edit']"));
  const scriptLine = program.split('\n').find(line => line.startsWith('script = script_lines or'));
  const ran = spawnSync('python3', ['-I', '-c', 'import json, sys\nout = []\nfor case in json.load(sys.stdin):\n'
    + '    given, version_preview, script_lines, timeline = case["given"], case["version_preview"], None, case["given"].get("timeline")\n'
    + `    exec(${JSON.stringify(parts + scriptLine)})\n`
    + '    out.append({"given": given, "version_not_made": version_not_made, "script": script})\nprint(json.dumps(out))'],
  { input: JSON.stringify(cases), encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(ran.stdout);
};
const version = (parts, notMade = {}) => ({ version: '1f:' + '2'.repeat(64), parts, parts_not_made: notMade });
const beats = [{ source: 'on-screen', words: 'Forehand' }, { source: 'filmed-point', words: 'Start back here.' }];

test('the record applies once and changes only checks#gather', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.equal(correctedDefinition(before, pinned).changed, true);
  assert.equal(correctedDefinition(after, pinned).changed, false, 'a second apply changes nothing');
  assert.throws(() => correctedDefinition(before, record), /step_changed/, 'a row whose step is not the reviewed original is refused');
  for (const key of ['original_step_sha256', 'corrected_step_sha256']) assert.match(record.steps[0][key], /^[0-9a-f]{64}$/);
  const others = definition => definition.steps.filter(step => step.id !== 'checks#gather');
  assert.deepEqual(others(after), others(before));
  assert.deepEqual(after.edges, before.edges);
  assert.match(program, /\*\*\(\{'files': given\['files'\]\} if isinstance\(given\.get\('files'\), str\) and os\.path\.isfile\(given\['files'\]\) else \{\}\)/);
});

test("a version's parts replace the caller's, its file map included", () => {
  const [one] = chosen([{ given: { edit: '/edit-step/edit.json', words: '/other-preview.words.json', timeline: { segments: [] }, beats },
    version_preview: version({ edit: '/v.mp4.edit.json', timeline: '/v.mp4.timeline.json', words: '/v.mp4.words.json', files: '/v.mp4.files.json' }) }]);
  assert.equal(one.given.edit, '/v.mp4.edit.json');
  assert.equal(one.given.words, '/v.mp4.words.json');
  assert.equal(one.given.timeline, '/v.mp4.timeline.json');
  assert.equal(one.given.files, '/v.mp4.files.json');
});

test("a part the version could not make is left out with the player's reason, never filled from the caller", () => {
  const [one] = chosen([{ given: { spec: '/edit-step/spec.json', geometry: '/edit-step/geometry.json', beats },
    version_preview: version({ edit: '/v.mp4.edit.json', overlay_not_made: 'no overlay of the edit is the layer its caption request draws' },
      { geometry: 'a clip names no source' }) }]);
  assert.equal(one.given.spec, undefined);
  assert.equal(one.given.geometry, undefined);
  assert.equal(one.version_not_made.spec, `version 1f:${'2'.repeat(64)} has no overlay_spec: no overlay of the edit is the layer its caption request draws`);
  assert.equal(one.version_not_made.geometry, `version 1f:${'2'.repeat(64)} has no geometry: a clip names no source`);
});

test('without a version the caller\'s parts stay, and the spoken beats are the script beside a timeline', () => {
  const [plain, empty] = chosen([
    { given: { edit: '/edit-step/edit.json', timeline: { segments: [{ seg: 'a', start: 0, dur: 1 }] }, beats }, version_preview: null },
    { given: { beats: [{ source: 'on-screen', words: 'Forehand' }] }, version_preview: null }]);
  assert.equal(plain.given.edit, '/edit-step/edit.json');
  assert.deepEqual(plain.version_not_made, {});
  assert.deepEqual(plain.script, ['Start back here.']);
  assert.equal(empty.script, null, 'no spoken beat is no script');
});
