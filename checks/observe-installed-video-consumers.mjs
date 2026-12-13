// Installed manual consumers only. This does not place software, keep files, merge a version, or edit a production cut.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
assert.equal(args.length, 3, 'Supply the binding file and exactly one --expected-source commit argument from the existing checker.');
const [bindingFile, expectedSourceFlag, expectedSource] = args;
assert.equal(expectedSourceFlag, '--expected-source', 'The expected installed source is an explicit checker argument.');
assert.match(expectedSource, /^[a-f0-9]{40}$/, 'The existing checker supplies the exact 40-character source commit.');
const config = JSON.parse(readFileSync(bindingFile, 'utf8'));
assert.equal(Object.hasOwn(config, 'expected_installed_commit'), false, 'The committed binding file must not contain a self-referential or stale source commit.');
const out = process.env.WS4_INSTALLED_CONSUMER_OUT;
assert.ok(isAbsolute(out ?? ''), 'The existing native owner supplies a new absolute output folder.');
assert.equal(existsSync(out), false, 'Consumer evidence is never overwritten.');
assert.equal(process.env.WORKSHOP_TEST_PYTHON, undefined, 'Installed manual consumption must not substitute a test interpreter.');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const gitBlob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const within = (root, file) => { const rel = relative(root, file); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };
function placement() {
  // The same actual account command used by the normal place owner and existing Files-road consumer. No command is caller supplied.
  const input = { tool: 'tool:run-sql-in-my-database', input: { database: 'trillion_x_pursuits_for_who_runs_it',
    sql: "SELECT id,sha,outcome,dry_run,ended_at,plan,readbacks FROM public.place_moves WHERE computer='macbook-pro-4' ORDER BY id DESC LIMIT 1", params: [], statement_timeout_ms: 20000 } };
  const ran = spawnSync('trillion', ['run-an-engine-operation', 'tools:run', JSON.stringify(input)], { encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(ran.status, 0, 'The existing placement owner read must succeed. No alternate state or raw diagnostic is used.');
  let answer; try { const text = ran.stdout ?? ''; answer = JSON.parse(text.slice(text.indexOf('{'))); } catch { throw new Error('The existing placement owner did not return a complete structured answer.'); }
  const rows = answer?.result?.rows; assert.equal(rows?.length, 1, 'Read exactly the current normal placement row.');
  const row = rows[0]; assert.equal(row.sha, expectedSource, 'The current normal placement must match the exact checked source.');
  assert.equal(row.outcome, 'moved'); assert.equal(row.dry_run, false);
  assert.ok(Array.isArray(row.readbacks) && row.readbacks.length && row.readbacks.every(item => item.ok === true));
  const mover = row.plan?.mover; assert.ok(Array.isArray(mover));
  assert.equal(mover[mover.indexOf('--command') + 1], 'trillion'); assert.equal(mover[mover.indexOf('--pin') + 1], 'f596fa0076f6c620');
  const completed = (row.plan?.steps ?? []).filter(step => step.step === 'move' && step.exit === 0 && step.summary?.commit === row.sha);
  assert.equal(completed.length, 1, 'The existing move owner must supply one unambiguous successful source placement.');
  const moved = completed[0].summary, tree = moved.tree;
  assert.equal(moved.kept?.sealed, true); assert.equal(moved.kept?.source, 'workshop'); assert.equal(moved.kept?.computer, 'f596fa0076f6c620');
  assert.equal(moved.kept?.packages, 'tools'); assert.match(moved.kept?.digests_blake3 ?? '', /^[a-f0-9]{64}$/);
  assert.equal(moved.kept?.place?.at, tree?.folder); assert.equal(moved.place?.at, tree.folder);
  return { id: row.id, sha: row.sha, ended_at: row.ended_at, outcome: row.outcome, installed_tree: tree, selected_source: moved.kept, readbacks: row.readbacks };
}
function checkedLivePlace(placed) {
  // This is the actual kept_entry named by the normal placement recipe, not its historical moved.kept answer.
  const file = config.normal_place_entry;
  assert.ok(isAbsolute(file ?? ''), 'The normal placement recipe must name its actual kept-entry file.');
  const before = lstatSync(file); assert.ok(before.isFile() && !before.isSymbolicLink(), 'The live Workshop pointer must be a regular file.');
  assert.equal(realpathSync(file), file, 'Read the actual normal Workshop pointer path.');
  assert.ok(before.size > 0 && before.size <= 65536, 'The live Workshop pointer must be a bounded complete record.');
  const bytes = readFileSync(file), after = lstatSync(file);
  for (const key of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) assert.equal(after[key], before[key], 'The live Workshop pointer changed while it was read.');
  assert.ok(after.isFile() && !after.isSymbolicLink()); assert.equal(bytes.length, before.size);
  const pointer = JSON.parse(bytes);
  assert.equal(pointer.label, placed.selected_source.source, 'The live Workshop pointer source must match the normal move.');
  assert.equal(pointer.packages, placed.selected_source.packages, 'The live Workshop pointer package root must match the normal move.');
  assert.equal(pointer.digests_blake3, placed.selected_source.digests_blake3, 'The live Workshop pointer digest must match the normal move.');
  assert.equal(pointer.place?.at, placed.installed_tree.folder, 'The live Workshop pointer tree must match the normal move and sealed record.');
  return { path: file, bytes: bytes.length, sha256: hash(bytes), text: bytes.toString('utf8'), selected: pointer };
}
function checkedInstallation(placed) {
  const livePointer = checkedLivePlace(placed);
  const tree = placed.installed_tree;
  const installation = { commit: placed.sha, move_id: placed.id, folder: tree.folder, identity: tree.identity, record: tree.record };
  assert.equal(installation.commit, expectedSource);
  const installed = realpathSync(installation.folder);
  assert.match(installed, /^\/Users\/brianakhtar\/\.trillion\/installed\/workshop\/[a-f0-9]{64}$/);
  assert.equal(basename(installed), installation.identity);
  assert.equal(installation.record, join(dirname(installed), 'records', `${installation.identity}.json`));
  const recordBytes = readFileSync(installation.record), sourceRecord = JSON.parse(recordBytes);
  assert.equal(sourceRecord.tool_id, 'tool:the-workshop');
  assert.equal(sourceRecord.read_only, true);
  assert.equal(sourceRecord.source_commit, expectedSource, 'The sealed installed record must match the exact checked source.');
  assert.equal(sourceRecord.artefact_hash, installation.identity);
  assert.equal(sourceRecord.store_path, installation.identity);
  return { installation, installed, record_sha256: hash(recordBytes), live_pointer: livePointer };
}
function checkedFinalInstallation(beforePlacement, beforeSelection) {
  const afterPlacement = placement();
  assert.equal(String(afterPlacement.id), String(beforePlacement.id), 'The normal placement changed during consumer execution.');
  const afterSelection = checkedInstallation(afterPlacement);
  assert.deepEqual(afterSelection.live_pointer, beforeSelection.live_pointer, 'The live Workshop pointer changed during consumer execution.');
  assert.deepEqual(afterSelection, beforeSelection, 'The sealed installed source binding changed during consumer execution.');
  return { placement: afterPlacement, selection: afterSelection };
}
const placementBefore = placement(), selectedBefore = checkedInstallation(placementBefore);
const { installation, installed } = selectedBefore;
const bindings = config.source_files.map(row => {
  const file = realpathSync(join(installed, row.path)); assert.ok(within(installed, file));
  const bytes = readFileSync(file); assert.equal(bytes.length, row.bytes); assert.equal(hash(bytes), row.sha256); assert.equal(gitBlob(bytes), row.blob);
  return { ...row, actual_file: file };
});
const { readFrameGrid } = await import(pathToFileURL(join(installed, 'tools/read-a-videos-shape/do-work/read-frame-grid.mjs')));
const { makeHashCodeHexFromBytes } = await import(pathToFileURL(join(installed, 'tools/content-identity/read-data/identity.mjs')));
const { FFMPEG } = await import(pathToFileURL(join(installed, 'tools/content-identity/read-data/ffmpeg.mjs')));
const calls = [], report = { protocol: 'installed-video-manual-consumers/2', expected_source_commit: expectedSource,
  installation, sealed_source_record_before_sha256: selectedBefore.record_sha256, source_files: bindings,
  live_place_entry_before: selectedBefore.live_pointer,
  real_video_used: false, protected_edits_changed: false, production_version_or_approval_created: false,
  test_interpreter_override: false, public_mixer_companion_verified_by_this_job: false, status: 'running', cases: [] };

function checkedInput(row) {
  assert.ok(Number.isSafeInteger(row.bytes) && row.bytes > 0, 'Each retained input needs its complete verified byte length.');
  assert.match(row.sha256 ?? '', /^[a-f0-9]{64}$/, 'Each retained input needs its complete verified SHA256.');
  assert.match(row.identity ?? '', /^1f:[a-f0-9]{64}$/, 'Each retained input needs its complete verified Files identity.');
  const path = realpathSync(row.path); assert.ok(within(config.retained_root, path));
  const before = lstatSync(path); assert.ok(before.isFile() && !before.isSymbolicLink());
  const bytes = readFileSync(path); const after = lstatSync(path);
  assert.equal(after.size, before.size); assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(bytes.length, row.bytes);
  assert.equal(hash(bytes), row.sha256, 'The retained input bytes must match their verified SHA256.');
  assert.equal(makeHashCodeHexFromBytes(bytes), row.identity, 'The retained input bytes must match their verified Files identity.');
  return bytes;
}
function boundInput(file, expectedIdentity) {
  const matches = inputBytes.filter(item => item.row.path === file);
  assert.equal(matches.length, 1, 'Use exactly one already verified retained input binding.');
  if (expectedIdentity !== undefined) assert.equal(matches[0].row.identity, expectedIdentity, 'The synthetic request must reference the independently verified input identity.');
  return matches[0].bytes;
}
function ff(args) {
  const ran = spawnSync(FFMPEG, ['-nostdin', '-v', 'error', ...args], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(ran.status, 0, 'The canonical FFmpeg reader must complete.'); return ran.stdout;
}
function pcm(file) {
  const b = ff(['-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
  return Array.from({ length: b.length / 4 }, (_, i) => b.readFloatLE(i * 4));
}
const rms = xs => Math.sqrt(xs.reduce((sum, x) => sum + x * x, 0) / Math.max(1, xs.length));
function amplitude(samples, start, end, hz) {
  const a = Math.round(start * 48000), b = Math.min(samples.length, Math.round(end * 48000)); let re = 0, im = 0;
  for (let k = a; k < b; k++) { re += samples[k] * Math.cos(2 * Math.PI * hz * k / 48000); im += samples[k] * Math.sin(2 * Math.PI * hz * k / 48000); }
  return 2 * Math.hypot(re, im) / Math.max(1, b - a);
}
function clock(file, frames, numerator, denominator) {
  const grid = readFrameGrid(file); assert.equal(grid.frames, frames); assert.equal(grid.fps_numerator, numerator); assert.equal(grid.fps_denominator, denominator);
  grid.timestamps_s.forEach((t, i) => assert.ok(Math.abs(t - i * denominator / numerator) <= .001));
  const ran = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=duration,avg_frame_rate,start_time', '-of', 'json', file], { encoding: 'utf8', timeout: 30000 });
  assert.equal(ran.status, 0); const video = JSON.parse(ran.stdout).streams[0];
  assert.equal(video.avg_frame_rate, `${numerator}/${denominator}`); assert.ok(Math.abs(Number(video.duration) - frames * denominator / numerator) < .0000011);
  return { ...grid, stream: video };
}
function invoke(label, relativeEntry, args, cwd, success = true) {
  const command = [process.execPath, join(installed, relativeEntry), ...args];
  const ran = spawnSync(command[0], command.slice(1), { cwd, env: process.env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
  const record = { label, command, cwd, exit: ran.status, signal: ran.signal, stdout: ran.stdout ?? '', stderr: ran.stderr ?? '' }; calls.push(record);
  writeFileSync(join(out, `${label}.json`), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  assert.equal(Boolean(ran.error), false, `${label} must start through its actual installed entrypoint.`);
  if (success) assert.equal(ran.status, 0, `${label} did not succeed; its exact output is retained.`); else assert.notEqual(ran.status, 0);
  let answer = null; try { answer = JSON.parse((ran.stdout ?? '').trim().split('\n').at(-1)); } catch { /* checked by the case */ }
  return { ...record, answer };
}
function writeJson(file, value) { writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); }
function preview(label, edit, cache) { return invoke(label, 'tools/play-an-edit-from-its-recipe/do-work/preview-segments.mjs', ['--edit', edit, '--cache', cache, '--root', dirname(edit)], dirname(edit)); }
function safeFlat(cache) { return readdirSync(cache).filter(name => name.startsWith('flat-') || name.startsWith('spine-sound-')); }
let inputBytes = [];
try {
  report.placement_before = placementBefore;
  inputBytes = config.inputs.map(row => ({ row, bytes: checkedInput(row) }));
  report.input_bindings = inputBytes.map(({ row, bytes }) => ({ ...row, observed_sha256: hash(bytes), observed_identity: makeHashCodeHexFromBytes(bytes),
    prior_complete_byte_readback_bound: true }));
  mkdirSync(out, { recursive: false });
  const nativePython = spawnSync('python3', ['-I', '-c', 'import json,sys;print(json.dumps({"executable":sys.executable,"version":sys.version_info[:3]}))'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(nativePython.status, 0, 'The manual card requires the real existing Python runtime. No fallback or setup is performed.');
  report.manual_python = JSON.parse(nativePython.stdout); report.node = { executable: process.execPath, version: process.version };

  const originalOperationsFile = config.continuation.operations_file, original = JSON.parse(boundInput(originalOperationsFile));
  assert.equal(original.piece, 'synthetic-append'); assert.equal(original.said?.person, 'fixture-person', 'Only the existing mathematical fixture request is used.');
  assert.deepEqual(original.ops.map(x => x.op), ['append-clip', 'add-placement']);
  const baseBytes = boundInput(original.base.edl, original.base.edl_identity), base = JSON.parse(baseBytes);
  const expectedBase = { encode: { width: 64, height: 48, fps: '12/1', crf: 14, preset: 'ultrafast' },
    spine: { segments: [{ id: 'core', kind: 'clip', source: join(config.retained_root, 'append-clip/blue.mp4'), identity: base.spine.segments[0].identity, in: 0, out: .5, frames: 6, muted: true }] },
    audio_graph: { narration: [{ artifact: join(config.retained_root, 'append-clip/old.wav'), artifact_identity: base.audio_graph.narration[0].artifact_identity,
      start: 0, in: 0, out: .5, role: 'voice', name: 'synthetic old tone' }] },
    safe_zone: { x0: 2, x1: 62, y0: 2, y1: 46 }, video_overlays: [] };
  assert.deepEqual(base, expectedBase);
  for (const row of [{ path: base.spine.segments[0].source, identity: base.spine.segments[0].identity },
    { path: base.audio_graph.narration[0].artifact, identity: base.audio_graph.narration[0].artifact_identity },
    { path: original.ops[0].source, identity: original.ops[0].identity }]) {
    boundInput(row.path, row.identity);
  }
  assert.equal(original.ops[0].source, join(config.retained_root, 'append-clip/red.mp4'));
  assert.equal(original.ops[0].span, 'pickup'); assert.equal(original.ops[0].in, 0); assert.equal(original.ops[0].out, .5); assert.equal(original.ops[0].muted, true);
  const prepared = structuredClone(original);
  prepared.ops[1].artifact = config.continuation.held_tail.path;
  prepared.ops[1].artifact_identity = config.continuation.held_tail.identity;
  assert.equal(prepared.ops[1].start, .5); assert.equal(prepared.ops[1].in, 0); assert.equal(prepared.ops[1].out, .5); assert.equal(prepared.ops[1].role, 'voice');
  boundInput(prepared.ops[1].artifact, prepared.ops[1].artifact_identity);
  const operationsFile = join(out, 'held-synthetic-tail-operations.json'); writeJson(operationsFile, prepared);
  report.synthetic_tail_choice = { original_operations_file: originalOperationsFile, original_operations_unchanged: true,
    unused_original_new_wav: 'Its retention is unknown; it is not read, transferred or retried.',
    chosen_held_tail: config.continuation.held_tail, expected_tail_hz: 3119, fixture_request_is_not_a_human_approval: true };
  const continued = join(out, 'continued');
  const made = invoke('continue', 'tools/continue-an-existing-cut/do-work/continue-cut.mjs', ['--job', operationsFile, '--phase', 'apply-operations', '--out', continued], config.retained_root);
  const receipt = JSON.parse(readFileSync(join(continued, 'operations-applied.json'), 'utf8')), edit = JSON.parse(readFileSync(receipt.edl.file, 'utf8'));
  assert.equal(receipt.approved, false); assert.equal(receipt.rendered, null); assert.deepEqual(receipt.made, []); assert.equal(receipt.timeline.length_s, 1);
  assert.deepEqual(edit.spine.segments.slice(0, base.spine.segments.length), base.spine.segments);
  assert.deepEqual(edit.audio_graph.narration.slice(0, base.audio_graph.narration.length), base.audio_graph.narration);
  assert.equal(readFileSync(original.base.edl).equals(baseBytes), true); assert.equal(makeHashCodeHexFromBytes(readFileSync(receipt.edl.file)), receipt.edl.identity);
  const appended = preview('continued-preview', receipt.edl.file, join(out, 'continued-cache')).answer?.result; assert.ok(appended?.out);
  const appendClock = clock(appended.out, 12, 12, 1), samples = pcm(appended.out);
  const old = amplitude(samples, .1, .4, 440), tail = amplitude(samples, .6, .9, 3119);
  assert.ok(old > .03 && old > 10 * amplitude(samples, .1, .4, 3119)); assert.ok(tail > .03 && tail > 10 * amplitude(samples, .6, .9, 440));
  const pixels = ff(['-i', appended.out, '-an', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']); assert.equal(pixels.length, 36);
  for (let i = 0; i < 6; i++) { assert.ok(pixels[3 * i + 2] > pixels[3 * i] + 100); assert.ok(pixels[3 * (i + 6)] > pixels[3 * (i + 6) + 2] + 100); }
  report.cases.push({ name: 'installed-continuation-and-preview', receipt, result: appended, clock: appendClock, old_tone_amplitude: old, new_tone_amplitude: tail, prefix_preserved: true, output_sha256: hash(readFileSync(appended.out)) });

  const stale = structuredClone(prepared); stale.base.edl_identity = `1f:${'0'.repeat(64)}`; const staleFile = join(out, 'stale-operations.json'); writeJson(staleFile, stale);
  const failed = invoke('stale-continuation-refused', 'tools/continue-an-existing-cut/do-work/continue-cut.mjs', ['--job', staleFile, '--phase', 'apply-operations', '--out', join(out, 'stale-output')], config.retained_root, false);
  assert.match(failed.stdout + failed.stderr, /prior edit changed/); assert.equal(existsSync(join(out, 'stale-output')), false);
  report.cases.push({ name: 'stale-prior-edit-refused', output_absent: true });

  const source = config.natural_source.path;
  const naturalEdit = { encode: { width: 64, height: 64, fps: '30/1' }, spine: { segments: [{ id: 'natural-source', kind: 'clip', source, in: 0, out: 1, frames: 30 }] } };
  const naturalFile = join(out, 'natural-source-edit.json'); writeJson(naturalFile, naturalEdit); const cache = join(out, 'natural-cache');
  const first = preview('natural-source-preview', naturalFile, cache).answer?.result; assert.ok(first?.out);
  const originalPcm = pcm(source), after = pcm(first.out), naturalClock = clock(first.out, 30, 30, 1);
  const beforeEnvelope = Array.from({ length: 100 }, (_, i) => rms(originalPcm.slice(i * 480, (i + 1) * 480)));
  const afterEnvelope = Array.from({ length: 100 }, (_, i) => rms(after.slice(i * 480, (i + 1) * 480)));
  const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length, a = beforeEnvelope.map(x => x - mean(beforeEnvelope)), b = afterEnvelope.map(x => x - mean(afterEnvelope));
  const correlation = a.reduce((s, x, i) => s + x * b[i], 0) / a.length / rms(a) / rms(b), gain = rms(after.slice(1440, 47040)) / rms(originalPcm.slice(1440, 47040));
  assert.ok(correlation > .98); assert.ok(gain > .94 && gain < 1.06); assert.ok(rms(after.slice(47520, 48000)) > .05); assert.ok(amplitude(after, .5, .8, 997) > .05);
  const keptHash = hash(readFileSync(first.out)), keptTime = statSync(first.out).mtimeMs;
  const again = preview('unchanged-preview-reuse', naturalFile, cache).answer?.result;
  assert.equal(again?.out, first.out); assert.equal(again.flat_reused, true); assert.equal(again.sound_made, false); assert.equal(again.segments_rendered, 0);
  assert.equal(hash(readFileSync(again.out)), keptHash); assert.equal(statSync(again.out).mtimeMs, keptTime);
  report.cases.push({ name: 'installed-natural-source-and-cache-reuse', result: first, again, clock: naturalClock, same_time_envelope_correlation: correlation, gain_ratio: gain, output_sha256: keptHash, input_audio_graph_absent: true });

  const badEdit = structuredClone(naturalEdit); badEdit.spine.segments[0].out = .5; badEdit.spine.segments[0].frames = 15;
  badEdit.tracks = [{ id: 'hidden', hidden: true }]; badEdit.spine.segments.push({ id: 'hidden-tail', kind: 'clip', source, in: .5, out: 1, frames: 15, track_id: 'hidden' });
  const badFile = join(out, 'unsupported-clock-edit.json'), badCache = join(out, 'unsupported-clock-cache'); writeJson(badFile, badEdit);
  const bad = invoke('clock-refusal', 'tools/play-an-edit-from-its-recipe/do-work/preview-segments.mjs', ['--edit', badFile, '--cache', badCache, '--root', out], out, false);
  assert.match(bad.stdout + bad.stderr, /canonical spine clock.*differs.*render-an-edit preview route/); assert.deepEqual(safeFlat(badCache), []);
  report.cases.push({ name: 'installed-clock-mismatch-refused', no_sound_or_flat_kept: true });
  for (const item of inputBytes) assert.equal(checkedInput(item.row).equals(item.bytes), true);
  const selectedAfter = checkedFinalInstallation(placementBefore, selectedBefore);
  report.placement_after = selectedAfter.placement;
  report.sealed_source_record_after_sha256 = selectedAfter.selection.record_sha256;
  report.live_place_entry_after = selectedAfter.selection.live_pointer;
  report.status = 'passed';
} catch (error) { report.status = 'failed'; report.error = { name: error.name, message: error.message }; process.exitCode = 1; }
if (existsSync(out)) writeFileSync(join(out, 'installed-manual-consumer-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
process.stdout.write(JSON.stringify({ status: report.status, cases: report.cases.length, report: join(out, 'installed-manual-consumer-report.json') }) + '\n');
