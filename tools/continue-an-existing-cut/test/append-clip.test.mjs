// Mathematical local media only. No production edit, person's speech, keeper, model, or publishing operation.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEditOperations, continueByOperations, identityOfEntry, identityOfFile, identitiesOfOperations, makeVersionFromHead, recordedEdit, relayRoom, timelineOfEdit } from '../do-work/prepare-revision.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { pythonForTests } from '../../../test-helpers/python-environment.mjs';
import { pathResolver } from '../../play-an-edit-from-its-recipe/do-work/recipe.mjs';

const python = pythonForTests('default');
const previousPython = process.env.WORKSHOP_TEST_PYTHON;

const workshop = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const shape = join(workshop, 'tools/read-a-videos-shape/do-work/read_videos_shape.py');
const compose = join(workshop, 'tools/media-composition/do-work/video-compose.mjs');
const kept = process.env.APPEND_CLIP_PROOF_DIR;
const root = kept ? resolve(kept) : mkdtempSync(join(tmpdir(), 'append-clip-fixture-'));
const at = name => join(root, name);
const ff = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
const grid = file => JSON.parse(execFileSync(python, ['-I', '-c',
  'import json,runpy,sys;print(json.dumps(runpy.run_path(sys.argv[1])["probe_frame_grid"](sys.argv[2],.000001)))', shape, file], { encoding: 'utf8', timeout: 30000 }));
const clip = (name, colour, fps = 12, extra = []) => ff(['-f', 'lavfi', '-i', `color=c=${colour}:s=64x48:r=${fps}:d=1`,
  ...extra, '-an', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', at(name)]);
const voice = (name, hz) => ff(['-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=0.5`, '-c:a', 'pcm_s16le', at(name)]);
let blue, red, oldVoice, newVoice;
before(() => {
  process.env.WORKSHOP_TEST_PYTHON = python;
  mkdirSync(root, { recursive: true });
  clip('blue.mp4', 'blue'); clip('red.mp4', 'red'); clip('ten-fps.mp4', 'red', 10);
  clip('red-thirty.mp4', 'red', 30);
  ff(['-f', 'lavfi', '-i', 'color=c=blue:s=64x48:r=30:d=18.5', '-an', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', at('blue-555.mp4')]);
  clip('offset.mkv', 'red', 12, ['-output_ts_offset', '2']);
  clip('gap.mkv', 'red', 12, ['-vf', "setpts='PTS+if(gte(N,6),1/(12*TB),0)'", '-fps_mode', 'passthrough']);
  voice('old.wav', 440); voice('new.wav', 880);
  blue = at('blue.mp4'); red = at('red.mp4'); oldVoice = at('old.wav'); newVoice = at('new.wav');
});
after(() => {
  if (previousPython === undefined) delete process.env.WORKSHOP_TEST_PYTHON;
  else process.env.WORKSHOP_TEST_PYTHON = previousPython;
  if (!kept) rmSync(root, { recursive: true, force: true });
});

const original = (frames = 6) => ({ encode: { width: 64, height: 48, fps: '12/1', crf: 14, preset: 'ultrafast' },
  spine: { segments: [{ id: 'core', kind: 'clip', source: blue, identity: identityOfFile(blue), in: 0, out: frames / 12, frames, muted: true }] },
  audio_graph: { narration: [{ artifact: oldVoice, artifact_identity: identityOfFile(oldVoice), start: 0, in: 0, out: .5, role: 'voice', name: 'synthetic old tone' }] },
  safe_zone: { x0: 2, x1: 62, y0: 2, y1: 46 }, video_overlays: [] });
const append = (extra = {}) => ({ op: 'append-clip', why: 'Append a measured synthetic closing picture.', span: 'pickup', source: red, identity: identityOfFile(red), in: 0, out: .5, muted: true, ...extra });
const placement = (extra = {}) => ({ op: 'add-placement', why: 'Place the separately timed synthetic new take.', role: 'voice', artifact: newVoice,
  artifact_identity: identityOfFile(newVoice), text: 'synthetic new tone', start: .5, in: 0, out: .5, ...extra });

test('append preserves a 555-frame original prefix, every old row, overlay, and editorial field', () => {
  const base = original(555); base.encode.fps = '30/1';
  Object.assign(base.spine.segments[0], { source: at('blue-555.mp4'), identity: identityOfFile(at('blue-555.mp4')), out: 18.5 });
  base.video_overlays.push({ source_path: 'held-original-overlay.mov', start: 0, end: 18.5 });
  const before = JSON.stringify(base), result = applyEditOperations(base, [append({ source: at('red-thirty.mp4'), identity: identityOfFile(at('red-thirty.mp4')) })]);
  assert.equal(JSON.stringify(base), before);
  assert.deepEqual(result.edl.spine.segments.slice(0, 1), base.spine.segments);
  assert.deepEqual(result.edl.audio_graph, base.audio_graph);
  assert.deepEqual(result.edl.video_overlays, base.video_overlays);
  for (const key of ['encode', 'safe_zone']) assert.deepEqual(result.edl[key], base[key]);
  assert.equal(result.changes[0].appended_at.frame, 555);
  assert.equal(result.changes[0].appended_at.seconds, 18.5);
  assert.equal(result.edl.spine.segments[1].frames, 15);
  assert.equal(timelineOfEdit(result.edl).length_s, 19);
  assert.equal(result.carried_over.spans[0].identity, identityOfEntry(base.spine.segments[0]));
  assert.equal(result.carried_over.narration.length, 1);
  assert.equal(result.carried_over.overlays.length, 1);
});

test('append binds a measured sub-window and preserves explicit source-sound decisions', () => {
  const op = append({ in: 1 / 12, out: 7 / 12 }); delete op.muted;
  try {
    process.env.WORKSHOP_TEST_PYTHON = at('missing-explicit-python');
    assert.throws(() => applyEditOperations(original(), [op]), /decoded-frame reader.*ENOENT/);
  } finally { process.env.WORKSHOP_TEST_PYTHON = python; }
  const result = applyEditOperations(original(), [op]);
  const added = result.edl.spine.segments[1];
  assert.equal(added.frames, 6); assert.equal(added.muted, undefined);
  assert.equal(added.identity, op.identity); assert.equal(added.source_identity, op.identity);
  assert.deepEqual([result.changes[0].source_window.from_frame, result.changes[0].source_window.to_frame], [1, 7]);
  assert.equal(result.changes[0].source_window.reader_identity, identityOfFile(shape));
  const recorded = recordedEdit(result.edl, identitiesOfOperations({ ops: [op] }), ['pickup']);
  assert.equal(recorded.assets.find(row => row.path === red).identity, op.identity);
  assert.equal(recorded.edit.spine.segments[0].source, blue);
  assert.equal(recorded.edit.spine.segments[1].source, 'assets/kept/red.mp4');
  assert.throws(() => recordedEdit(result.edl, new Map(), ['pickup']), /matching operation\/EDL byte identity/);
  const collision = structuredClone(result.edl); collision.spine.segments[0].source = 'assets/kept/red.mp4';
  assert.throws(() => recordedEdit(collision, identitiesOfOperations({ ops: [op] }), ['pickup']), /replace the preserved relative file/);
  const aliasRoot = at('preserved-aliases');
  const oldAsset = join(aliasRoot, 'assets/kept/red.mp4');
  mkdirSync(dirname(oldAsset), { recursive: true }); copyFileSync(blue, oldAsset);
  const oldIdentity = identityOfFile(oldAsset);
  const resolveFile = pathResolver(join(aliasRoot, 'edit.json'), aliasRoot);
  for (const name of ['./assets/kept/red.mp4', 'assets/kept/sub/../red.mp4']) {
    assert.equal(resolveFile(name), oldAsset, 'the original consumer resolves the alias to the preserved asset');
    const aliased = structuredClone(result.edl); aliased.spine.segments[0].source = name;
    const before = JSON.stringify(aliased);
    assert.throws(() => recordedEdit(aliased, identitiesOfOperations({ ops: [op] }), ['pickup']), /replace the preserved relative file/);
    assert.equal(JSON.stringify(aliased), before, 'refusal keeps the original path text and every prior field');
    const grade = structuredClone(result.edl); grade.spine.segments[0].grade = `lut3d=file=${name},eq=saturation=1`;
    const beforeGrade = JSON.stringify(grade);
    assert.throws(() => recordedEdit(grade, identitiesOfOperations({ ops: [op] }), ['pickup']), /replace the preserved relative file/);
    assert.equal(JSON.stringify(grade), beforeGrade, 'embedded file= references are preserved on refusal');
    assert.equal(identityOfFile(oldAsset), oldIdentity);
  }
  const distinct = structuredClone(result.edl);
  distinct.spine.segments[0].grade = 'lut3d=file=assets/kept/red.mp4.backup,eq=saturation=1';
  const distinctRecorded = recordedEdit(distinct, identitiesOfOperations({ ops: [op] }), ['pickup']);
  assert.deepEqual(distinctRecorded.edit.spine.segments[0], distinct.spine.segments[0], 'a longer distinct file name is not a substring collision');

});

for (const [name, change, pattern] of [
  ['off-grid seek', () => ({ in: .01 }), /frame grid/],
  ['source exhaustion', () => ({ out: 1.25 }), /decoded frames/],
  ['different measured frame rate', () => ({ source: at('ten-fps.mp4'), identity: identityOfFile(at('ten-fps.mp4')) }), /differs from the edit/],
  ['shifted source clock', () => ({ source: at('offset.mkv'), identity: identityOfFile(at('offset.mkv')) }), /start at zero/],
  ['nonconstant decoded clock', () => ({ source: at('gap.mkv'), identity: identityOfFile(at('gap.mkv')) }), /decoded-frame reader/],
  ['source without video', () => ({ source: newVoice, identity: identityOfFile(newVoice) }), /decoded-frame reader/],
  ['stale byte identity', () => ({ identity: '1f:' + '0'.repeat(64) }), /not the file its identity names/],
  ['existing span identifier', () => ({ span: 'core' }), /new, unique span/],
]) test(`append refuses ${name} and leaves the original unchanged`, () => {
  const base = original(), before = JSON.stringify(base);
  assert.throws(() => applyEditOperations(base, [append(change())]), pattern);
  assert.equal(JSON.stringify(base), before);
});

test('append refuses source bytes changing after the actual decoded-grid measurement', () => {
  const copy = at('changing.mp4'); copyFileSync(red, copy);
  const op = append({ source: copy, identity: identityOfFile(copy) });
  assert.throws(() => applyEditOperations(original(), [op], { measureAppendGrid: file => {
    const observed = grid(file); appendFileSync(file, 'changed after the actual read'); return observed;
  } }), /bytes changed while/);
});

test('append refuses unknown, hidden, or transition clocks', () => {
  for (const change of [base => { delete base.encode.fps; }, base => { delete base.spine.segments[0].frames; },
    base => { base.spine.segments[0].hidden = true; }, base => { base.spine.transitions = [{ renderer: 'xfade', duration: .1 }]; }]) {
    const base = original(); change(base);
    assert.throws(() => applyEditOperations(base, [append()]), /declared encode.fps|explicit positive frame count|transition timeline/);
  }
});

test('append cannot bundle old-span, old-field, or prior-sound changes', () => {
  for (const other of [
    { op: 'change-framing', why: 'synthetic forbidden old-span edit', span: 'core', framing: { layout: 'changed' } },
    { op: 'set-edit-field', why: 'synthetic forbidden old-field edit', field: 'safe_zone', value: { x0: 0 } },
    placement({ start: 0 }), placement({ out: .75 }), placement({ out: undefined }),
    { op: 'add-overlay', why: 'synthetic forbidden prefix cover', artifact: red, artifact_identity: identityOfFile(red), start: 0 },
  ]) assert.throws(() => applyEditOperations(original(), [append(), other]), /prior span|changed though|new picture tail|preserved picture prefix/);
});

function job(name, base, ops, asked = true) {
  const dir = at(name); mkdirSync(dir);
  const edl = join(dir, 'base.json'), input = join(dir, 'operations.json');
  writeFileSync(edl, JSON.stringify(base, null, 2) + '\n');
  const words = 'Add this synthetic pickup after the intact test core.';
  const row = { id: 'fixture:append-request', by: 'fixture-person', words, parts: ['span pickup', 'narration new', 'overlay new'] };
  const request = { version: 1, piece: 'synthetic-append', kind: 'Video', base: { edl, edl_identity: identityOfFile(edl) },
    said: { person: 'fixture-person', rows: asked ? [row] : [] },
    ops: ops.map(op => ({ ...op, cites: [{ row: row.id, words }] })) };
  writeFileSync(input, JSON.stringify(request, null, 2) + '\n');
  return { input, edl, out: join(dir, 'output'), before: readFileSync(edl) };
}

test('normal continuation uses the existing cites, held-source checks, and immutable receipt', () => {
  const base = original(), batch = [append(), placement()], j = job('normal-continue', base, batch);
  const held = [];
  const result = continueByOperations({ operationsFile: j.input, out: j.out, heldInFiles: identity => { held.push(identity); return true; } });
  assert.deepEqual(readFileSync(j.edl), j.before);
  assert.equal(result.approved, false); assert.equal(result.rendered, null); assert.deepEqual(result.made, []);
  assert.equal(result.timeline.length_s, 1); assert.equal(result.asked[0].part, 'span pickup');
  assert.ok(held.includes(identityOfFile(red))); assert.ok(held.includes(identityOfFile(newVoice)));
  assert.deepEqual(JSON.parse(readFileSync(result.edl.file)).audio_graph.narration[0], base.audio_graph.narration[0]);
  assert.equal(result.edl.identity, identityOfFile(result.edl.file));
  assert.throws(() => continueByOperations({ operationsFile: j.input, out: j.out, heldInFiles: () => true }), /already holds/);
});

test('missing cite, unheld asset, and stale original identity refuse before any output', () => {
  for (const kind of ['cite', 'unheld', 'stale']) {
    const j = job('refused-' + kind, original(), [append()], kind !== 'cite');
    if (kind === 'stale') appendFileSync(j.edl, ' ');
    assert.throws(() => continueByOperations({ operationsFile: j.input, out: j.out, heldInFiles: () => kind !== 'unheld' }),
      /not among|not in|cited|said|Files|prior edit changed/);
    assert.equal(existsSync(j.out), false);
  }
});

test('actual existing room relay changes are refused before an appended edit is written', () => {
  const base = original();
  base.audio_graph.narration.push({ artifact: oldVoice, artifact_identity: identityOfFile(oldVoice), start: 0, in: 0, out: 2, role: 'room', audio_filters: '' });
  const before = JSON.stringify(base);
  try {
    process.env.WORKSHOP_TEST_PYTHON = at('missing-explicit-python');
    assert.throws(() => relayRoom(base), /room rows could not be laid again.*ENOENT/);
    assert.equal(JSON.stringify(base), before);
  } finally { process.env.WORKSHOP_TEST_PYTHON = python; }
  const j = job('room-relay-refusal', base, [append()]);
  assert.throws(() => continueByOperations({ operationsFile: j.input, out: j.out, heldInFiles: () => true }), /automatically re-lay sound rows/);
  assert.equal(existsSync(j.out), false); assert.deepEqual(readFileSync(j.edl), j.before);
});

test('existing make-a-version consumer records the appended picture on its original try route', async () => {
  const j = job('version-consumer', original(), [append(), placement()]);
  const calls = [], keptBytes = new Map(), head = '1f:' + '1'.repeat(64), version = '1f:' + '2'.repeat(64);
  const result = await makeVersionFromHead({ request: { database: 'fixture-database', piece: 'fixture-piece', head,
    run: 'fixture-original-run', by: 'fixture-actor', rules_from: ['fixture-database'], merge: false,
    corrections: [{ name: 'pickup', operations: j.input }] }, out: at('version-consumer-output') }, {
    heldInFiles: () => true, toolCall: ['fixture-uninvoked-tool'], openBase: async () => null,
    keeper: { keepBytes: async bytes => { const identity = makeHashCodeHexFromBytes(bytes); keptBytes.set(identity, Buffer.from(bytes)); return identity; } },
    merge: async request => { calls.push(request); return request.op === 'record' ? { status: 'done', version } : { status: 'done' }; },
  });
  assert.deepEqual(calls.map(call => call.op), ['branch', 'record']);
  assert.equal(calls[0].from, head); assert.equal(calls[1].parent, head);
  assert.equal(calls[1].run, 'fixture-original-run'); assert.equal(result.ref, 'try/pickup');
  const record = calls[1].set;
  assert.equal(record['files["assets/kept/red.mp4"]'], identityOfFile(red));
  const editIdentity = record['files["src/rebuild/timeline/edit.json"]'];
  const edit = JSON.parse(keptBytes.get(editIdentity));
  assert.equal(edit.spine.segments[1].source, 'assets/kept/red.mp4');
  assert.equal(edit.spine.segments[1].identity, identityOfFile(red));
  assert.equal(edit.spine.segments[0].source, blue);
  assert.deepEqual(readFileSync(j.edl), j.before);
});

const render = (name, edl) => {
  const dir = at(name); mkdirSync(dir); const input = join(dir, 'edit.json'), output = join(dir, 'cut.mp4');
  mkdirSync(join(dir, 'stages'));
  writeFileSync(input, JSON.stringify(edl, null, 2) + '\n');
  const ran = spawnSync(process.execPath, [compose, '--edl', input, '--out', output, '--workdir', join(dir, 'stages')],
    { encoding: 'utf8', timeout: 60000, env: { ...process.env, FFMPEG_PROGRAM: 'ffmpeg' } });
  writeFileSync(join(dir, 'stdout.txt'), ran.stdout ?? ''); writeFileSync(join(dir, 'stderr.txt'), ran.stderr ?? '');
  assert.equal(ran.status, 0, ran.stderr);
  const clock = grid(output), pcm = ff(['-i', output, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
  const samples = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
  const pixels = ff(['-i', output, '-an', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  return { output, clock, samples, pixels };
};
const amplitude = (samples, start, stop, hz) => {
  let a = 0, b = 0; const from = Math.round(start * 48000), to = Math.min(samples.length, Math.round(stop * 48000));
  for (let k = from; k < to; k++) { a += samples[k] * Math.sin(2 * Math.PI * hz * k / 48000); b += samples[k] * Math.cos(2 * Math.PI * hz * k / 48000); }
  return 2 * Math.hypot(a, b) / Math.max(1, to - from);
};

test('real compositor keeps the old picture and voice, then plays the new tail; placement alone remains short', () => {
  const base = original(), oldRoute = applyEditOperations(base, [placement()]).edl;
  const revised = applyEditOperations(base, [append(), placement()]).edl;
  const before = render('placement-only-control', oldRoute), after = render('appended-consumer', revised);
  assert.equal(before.clock.frames, 6); assert.equal(after.clock.frames, 12); assert.equal(after.clock.fps, 12);
  assert.equal(before.pixels.length, 18); assert.equal(after.pixels.length, 36);
  for (let k = 0; k < 6; k++) {
    assert.ok(after.pixels[k * 3 + 2] > after.pixels[k * 3] + 100, 'the old blue prefix remains blue');
    assert.ok(after.pixels[(k + 6) * 3] > after.pixels[(k + 6) * 3 + 2] + 100, 'only the appended tail becomes red');
  }
  const oldTone = amplitude(after.samples, .1, .4, 440), wrongOldTone = amplitude(after.samples, .1, .4, 880);
  const newTone = amplitude(after.samples, .6, .9, 880), wrongNewTone = amplitude(after.samples, .6, .9, 440);
  assert.ok(oldTone > .03 && oldTone > wrongOldTone * 10);
  assert.ok(newTone > .03 && newTone > wrongNewTone * 10);
  assert.ok(after.samples.length >= 48000);
  const proof = { kind: 'synthetic-append-consumer-proof', old_placement_only: { frames: before.clock.frames, seconds: before.clock.frames / before.clock.fps },
    appended: { frames: after.clock.frames, seconds: after.clock.frames / after.clock.fps, timestamps_s: after.clock.timestamps_s },
    old_tone_amplitude: oldTone, new_tone_amplitude: newTone, prior_objects_preserved: true, old_placement_route_does_not_extend_picture: true,
    original_video_or_voice_used: false, python_profile: 'default', selected_test_python: python,
    production_companion_closure_verified: false, production_installation_verified: false };
  writeFileSync(at('actual-synthetic-consumer-proof.json'), JSON.stringify(proof, null, 2) + '\n');
});
