// Real encoded fixtures exercise the existing privacy consumer without loading a face or tracking model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pythonForTests } from '../../../test-helpers/python-environment.mjs';

// The native gate prepares the repository's existing hash-pinned default profile explicitly. Missing dependencies fail;
// this privacy test never silently skips and never installs an environment itself.
const python = pythonForTests();

test('face agreement is measured on the current frame and never inherited from a prior occupant or missing detection',
  {timeout: 30000}, () => {
    const done = spawnSync(python, [join(import.meta.dirname, 'test_blur_fresh_face_agreement.py'), '-v'],
      {encoding: 'utf8', timeout: 30000});
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(done.stderr, /\nOK\b/);
    assert.doesNotMatch(done.stderr, /skipped=/);
  });

test('stereo voice decisions cannot cancel, preserve other channels, and use the actual installed VAD',
  {timeout: 180000}, () => {
    const done = spawnSync(python, [join(import.meta.dirname, 'test_blur_stereo_voice_decisions.py'), '-v'],
      {encoding: 'utf8', timeout: 180000});
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(done.stderr, /\nOK\b/);
    assert.doesNotMatch(done.stderr, /skipped=/);
  });

test('voice sample masks preserve source clocks, precision and adjacent sound, and unsupported tracks refuse',
  {timeout: 180000}, () => {
    const done = spawnSync(python, [join(import.meta.dirname, 'test_blur_audio_clock.py'), '-v'],
      {encoding: 'utf8', timeout: 180000});
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(done.stderr, /\nOK\b/);
    assert.doesNotMatch(done.stderr, /skipped=/);
  });

test('bound person masks preserve the source grid and outside pixels, and incompatible evidence cannot make output',
  {timeout: 180000}, () => {
    const done = spawnSync(python, [join(import.meta.dirname, 'test_blur_person_tracks.py'), '-v'],
      {encoding: 'utf8', timeout: 180000});
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(done.stderr, /\nOK\b/);
    assert.doesNotMatch(done.stderr, /skipped=/);
  });

test('the existing blur output path and no-agreed-voice rules remain intact',
  {timeout: 60000}, () => {
    const done = spawnSync(python, ['-m', 'unittest', '-v', 'test_blur_output_folder', 'test_blur_silence_without_voices'],
      {cwd: import.meta.dirname, encoding: 'utf8', timeout: 60000});
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(done.stderr, /\nOK\b/);
    assert.doesNotMatch(done.stderr, /skipped=/);
  });

test('the existing tracker binds the source and selects the exact integer and fractional source frames',
  {timeout: 60000}, () => {
    const done = spawnSync(python, ['-m', 'unittest', '-v', 'test_track_selected_object.TheCleanup',
      'test_track_selected_object.TheRefusals', 'test_track_selected_object.TheByteBinding', 'test_track_selected_object.TheExactExtraction'],
    {cwd: join(import.meta.dirname, '../../track-and-compare-movement/test'), encoding: 'utf8', timeout: 60000});
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(done.stderr, /\nOK\b/);
    assert.doesNotMatch(done.stderr, /skipped=/);
  });

test('the canonical packed layout imports its own identity and shape owners and renders the bounded fixture',
  {timeout: 60000}, async () => {
    const { lay, laidSpecs } = await import('../../../test-helpers/run-a-row.mjs');
    const record = JSON.parse(readFileSync(new URL('../records.json', import.meta.url), 'utf8')).things
      .find(item => item.payload?.id === 'tool:blur-faces-not-agreed').payload;
    const folder = mkdtempSync(join(tmpdir(), 'person-mask-packed-'));
    try {
      lay(laidSpecs(record), folder);
      assert.equal(record.invoke.run[1], '/opt/media-composition/do-work/blur-faces-not-agreed.py');
      const packedScript = join(folder, record.invoke.run[1]);
      const identityOwner = join(folder, 'opt/content-identity/read-data');
      const shapeOwner = join(folder, 'opt/read-a-videos-shape/do-work');
      for (const file of [packedScript, join(identityOwner, 'made_from.py'), join(shapeOwner, 'read_videos_shape.py')])
        assert.ok(existsSync(file), `The native layout must contain ${file}`);
      const script = `
import importlib.util, json, pathlib, sys
packed, identity_owner, shape_owner, fixture_path = sys.argv[1:]
sys.path[:0] = [identity_owner, shape_owner]
import made_from, read_videos_shape
assert pathlib.Path(made_from.__file__).resolve().is_relative_to(pathlib.Path(identity_owner).resolve())
assert pathlib.Path(read_videos_shape.__file__).resolve().is_relative_to(pathlib.Path(shape_owner).resolve())
spec = importlib.util.spec_from_file_location('packed_mask_fixture', fixture_path)
fixture_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture_module)
fixture_module.SCRIPT = pathlib.Path(packed)
fixture = fixture_module.PersonTrackTests()
fixture.setUp()
try:
    fixture.test_real_render_preserves_shape_rate_count_and_records_provenance()
finally:
    fixture.doCleanups()
print(json.dumps({'packed_imports': True, 'synthetic_render': True, 'model_inference': False}))
`;
      const done = spawnSync(python, ['-c', script, packedScript, identityOwner, shapeOwner,
        join(import.meta.dirname, 'test_blur_person_tracks.py')], {encoding: 'utf8', timeout: 60000});
      assert.equal(done.status, 0, done.stdout + done.stderr);
      assert.equal(JSON.parse(done.stdout.trim()).synthetic_render, true);
    } finally { rmSync(folder, {recursive: true, force: true}); }
  });
