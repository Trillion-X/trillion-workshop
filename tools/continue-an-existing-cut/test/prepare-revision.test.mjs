import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { applyEditOperations, baseThroughFiles, carriedOver, reframeOfPiece, continueByOperations, deriveRevision, identityOfEntry, identityOfFile, makeVersionFromHead, partOfChange, planCompanions, prepareRevision, refuseWhatThePersonDidNotAsk, renderFinalOfRevision, renderFinalOfVersion, revisionCompanions, timelineOfEdit } from '../do-work/prepare-revision.mjs';
import { jsonDigest, prepare } from '../do-work/continue-cut.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { readMadeFrom, recordMadeFrom } from '../../content-identity/read-data/made-from.mjs';

// The originals these tests bring into an edit are ones Files holds; a real apply asks Files (filesHoldsHere).
const heldByFiles = () => true;
const CONTENT_IDENTITY = fileURLToPath(new URL('../../content-identity/read-data', import.meta.url));

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'preserved-cut-revision-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const scratch = join(folder, 'original-run'), workshop = join(folder, 'workshop');
  const entry = join(workshop, 'tools/assemble-a-plan-into-a-cut/do-work/assemble.py');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, 'raise Exception("revision preparation must never run the cutter")\n');
  for (const name of ['plans', 'work/the-plan', 'seen', 'specs', 'voice', 'words', 'owner']) mkdirSync(join(scratch, name), { recursive: true });
  const run = { run: 'same-original-run', recipe: 'workflow:original', step: 'edit' };
  const request = { made_by_run: run, scratch, plans: { folder: join(scratch, 'plans') },
    voice: { folder: join(scratch, 'voice') }, clips: { words_folder: join(scratch, 'words') },
    looks: { chains: { original: [{ options: { file: join(scratch, 'original.cube') } }] } },
    folders: Object.fromEntries(['work', 'seen', 'specs'].map(name => [name, join(scratch, name)])),
    extends: { read_json: join(scratch, 'devices.json') },
    rows: { format: { framing: { layouts: [{ name: 'original' }], detail: { floor: 0.0055 } } } },
    files_stream: { options: { caller: 'already-released-caller', run: run.run } },
    keep: { original: 'unchanged' }, checks: [{ id: 'unchanged' }] };
  const plan = { slug: 'the-plan', sources: { main: '1f:' + 'a'.repeat(64), comparison: '1f:' + 'b'.repeat(64) }, segments: [{ text: 'The same words.', from: 0.3, to: 3.3 }] };
  const save = (path, value) => { writeFileSync(path, JSON.stringify(value)); return { path, json_sha256: jsonDigest(value) }; };
  const job = { version: 1, run, slug: plan.slug, request: save(join(scratch, 'request.json'), request),
    plan: save(join(scratch, 'plans/the-plan.json'), plan), supporting_json: [save(join(scratch, 'devices.json'), { voice: { word_timer: 'original' } })],
    runtime: { python: process.execPath, workshop, path_prefix: [] } };
  for (const [name, body] of [['voice/existing.wav', 'exact recorded take'], ['voice/existing.words.json', '{"words":["same"]}'], ['voice/existing.txt', 'The same words.'],
    ['words/main.json', '{"words":["original"]}'], ['original.cube', 'exact original look'], ['work/the-plan/edit.json', '{"clips":[]}'], ['work/the-plan/timeline.json', '[]'], ['specs/the-plan.json', '{"events":[]}']]) writeFileSync(join(scratch, name), body);
  const settings = { version: 1, source_job: 'source.json', revision_job: 'revision.json', name: 'corrected',
    sources: [{ key: 'comparison', from: plan.sources.comparison, to: '1f:' + 'c'.repeat(64) }],
    framing_scope: { from: null, to: 'recording', why: 'Accepted one framing per recording.' },
    preserved_layout: ['work/the-plan/edit.json', 'work/the-plan/timeline.json', 'specs/the-plan.json'].map(name => ({ path: join(scratch, name), identity: makeHashCodeHexFromBytes(readFileSync(join(scratch, name))) })) };
  const derived = deriveRevision(job, request, plan, settings);
  const settingsFile = join(scratch, 'owner/settings.json');
  const saveOwner = () => { save(join(scratch, 'owner/source.json'), job); save(join(scratch, 'owner/revision.json'), derived.job); save(settingsFile, settings); };
  saveOwner();
  return { folder, scratch, job, request, plan, settings, derived, save, saveOwner, settingsFile,
    run: () => prepareRevision({ settingsFile, out: join(folder, 'reports') }) };
}

test('prepares one child revision with exact permitted changes while the old keeper claim stays untouched', t => {
  const f = fixture(t), lock = join(f.scratch, '.continue-the-plan.lock.json');
  writeFileSync(lock, '{"token":"active-old-keeper"}');
  const beforeRequest = readFileSync(f.job.request.path), beforePlan = readFileSync(f.job.plan.path);
  const result = f.run();
  assert.equal(result.ok, true);
  assert.equal(result.original_inputs_unchanged, true);
  assert.equal(result.same_workflow_run, true);
  assert.equal(result.rendered, false);
  assert.equal(result.approved, false);
  assert.deepEqual(result.originals_after, result.originals_before);
  assert.equal(result.originals_before.files.length, 11);
  assert.deepEqual(readFileSync(f.job.request.path), beforeRequest);
  assert.deepEqual(readFileSync(f.job.plan.path), beforePlan);
  assert.equal(readFileSync(lock, 'utf8'), '{"token":"active-old-keeper"}');
  const request = JSON.parse(readFileSync(f.derived.job.request.path)), plan = JSON.parse(readFileSync(f.derived.job.plan.path));
  assert.deepEqual(request.voice, f.request.voice);
  assert.deepEqual(request.clips, f.request.clips);
  assert.deepEqual(request.looks, f.request.looks);
  assert.deepEqual(request.extends, f.request.extends);
  assert.deepEqual(request.files_stream, f.request.files_stream);
  assert.deepEqual(request.keep, f.request.keep);
  assert.deepEqual(request.checks, f.request.checks);
  assert.deepEqual(request.made_by_run, f.request.made_by_run);
  assert.deepEqual(plan.segments, f.plan.segments);
  assert.equal(request.rows.format.framing.scope, 'recording');
  assert.deepEqual(request.rows.format.framing.detail, f.request.rows.format.framing.detail);
  assert.equal(plan.sources.comparison, '1f:' + 'c'.repeat(64));
  assert.equal(existsSync(join(f.derived.root, 'revision-lineage.json')), true);
});

test('changed original creative inputs or old layout bytes refuse before making a revision directory', t => {
  const f = fixture(t);
  f.save(f.job.plan.path, { ...f.plan, segments: [{ text: 'unapproved change' }] });
  assert.throws(f.run, /plan changed/);
  assert.equal(existsSync(f.derived.root), false);
  f.save(f.job.plan.path, f.plan);
  writeFileSync(f.settings.preserved_layout[0].path, '{"clips":["changed"]}');
  assert.throws(f.run, /Original layout changed/);
  assert.equal(existsSync(f.derived.root), false);
});

test('the target job cannot change run, words, check settings or runtime beyond the declared correction', t => {
  const f = fixture(t);
  f.derived.job.run = { ...f.job.run, run: 'another-run' }; f.saveOwner();
  assert.throws(f.run, /differs from the exact permitted correction/);
  assert.equal(existsSync(f.derived.root), false);
});

test('preparation never replaces an existing revision or follows a symlink outside the run', t => {
  const f = fixture(t);
  const foreign = join(f.folder, 'foreign'); mkdirSync(foreign);
  symlinkSync(foreign, join(f.scratch, 'revisions'));
  assert.throws(f.run, /revisions folder leaves/);
  assert.equal(existsSync(join(foreign, 'corrected')), false);
  unlinkSync(join(f.scratch, 'revisions'));
  f.run();
  assert.throws(f.run, /receipt already exists/);
});

test('unlisted caller changes, unknown fields and stale source identities are rejected', t => {
  const f = fixture(t);
  assert.throws(() => deriveRevision(f.job, f.request, f.plan, { ...f.settings, command: 'anything' }), /unsupported fields/);
  assert.throws(() => deriveRevision(f.job, f.request, f.plan, { ...f.settings, sources: [{ ...f.settings.sources[0], from: '1f:' + 'd'.repeat(64) }] }), /original source changed/);
  assert.throws(() => deriveRevision(f.job, f.request, f.plan, { ...f.settings, framing_scope: { ...f.settings.framing_scope, to: 'free-form' } }), /scope correction/);
  f.derived.job.request.json_sha256 = jsonDigest({ ...f.derived.request, files_stream: { options: { caller: 'unreleased' } } }); f.saveOwner();
  assert.throws(f.run, /differs from the exact permitted correction/);
});

test('every existing layout input requires its distinct raw pin and recovery jobs cannot be carried forward', t => {
  const f = fixture(t);
  f.settings.preserved_layout.pop(); f.saveOwner();
  assert.throws(f.run, /Every existing edit/);
  assert.equal(existsSync(f.derived.root), false);
  assert.throws(() => deriveRevision({ ...f.job, storyboard: {} }, f.request, f.plan, f.settings), /old storyboard/);
});

function gradedFixture(t) {
  const f = fixture(t), folder = join(f.request.plans.folder, f.job.slug);
  mkdirSync(join(folder, 'audio'), { recursive: true });
  f.request.grades = { file: 'grades.json', as_is: 'as-is' };
  const grades = { spans: { 'main_12.20_16.65': { treatment: 'level only', audio: 'audio/main_12.20_16.65.wav', audio_from: 12.05 } } };
  writeFileSync(join(folder, 'grades.json'), JSON.stringify(grades));
  writeFileSync(join(folder, 'audio/main_12.20_16.65.wav'), Buffer.from([82, 73, 70, 70, 0, 255, 128, 17]));
  f.job.request = f.save(f.job.request.path, f.request);
  Object.assign(f.derived, deriveRevision(f.job, f.request, f.plan, f.settings));
  f.settings.plan_companions = planCompanions(prepare(f.job)).files;
  f.saveOwner();
  return { ...f, companionFolder: folder };
}

function oldPreparedFixture(t) {
  const f = gradedFixture(t);
  f.run();
  rmSync(join(f.derived.request.plans.folder, f.job.slug), { recursive: true });
  const path = join(f.derived.root, 'revision-lineage.json'), value = JSON.parse(readFileSync(path));
  delete value.revision.companions;
  for (const key of ['originals_before', 'originals_after']) value[key].files = value[key].files.filter(pin => !pin.path.startsWith(f.companionFolder + '/'));
  writeFileSync(path, JSON.stringify(value));
  f.settings.revision_lineage_identity = makeHashCodeHexFromBytes(readFileSync(path));
  f.saveOwner();
  return { ...f, lineagePath: path, repair: () => revisionCompanions({ settingsFile: f.settingsFile, out: join(f.folder, 'repair-receipts'), repair: true }) };
}

test('new revisions preserve the complete pinned grade manifest and exact graded audio bytes', t => {
  const f = gradedFixture(t), result = f.run();
  assert.equal(result.revision.companions.files.length, 2);
  for (const pin of f.settings.plan_companions) assert.deepEqual(readFileSync(join(f.derived.request.plans.folder, f.job.slug, pin.path)), readFileSync(join(f.companionFolder, pin.path)));
  assert.deepEqual(result.originals_before, result.originals_after);
  assert.equal(result.originals_before.files.length, 13);
});

test('inspection observes companion raw pins without creating a revision or running audio processing', t => {
  const f = gradedFixture(t);
  delete f.settings.plan_companions; f.saveOwner();
  const result = revisionCompanions({ settingsFile: f.settingsFile, out: join(f.folder, 'inspection') });
  assert.equal(result.status, 'companions_inspected');
  assert.equal(result.copied, null);
  assert.equal(result.source.files.length, 2);
  assert.equal(existsSync(f.derived.root), false);
  assert.throws(f.run, /reviewed raw hash pins/);
  assert.equal(existsSync(f.derived.root), false);
});

test('missing graded audio, changed bytes, and unlisted extra companions refuse before preparation', t => {
  const f = gradedFixture(t), path = join(f.companionFolder, 'audio/main_12.20_16.65.wav');
  const original = readFileSync(path);
  unlinkSync(path);
  assert.throws(f.run, /already graded audio is missing/);
  writeFileSync(path, Buffer.from('changed'));
  assert.throws(f.run, /reviewed raw hash pins/);
  writeFileSync(path, original);
  writeFileSync(join(f.companionFolder, 'new.json'), '{}');
  assert.throws(f.run, /reviewed raw hash pins/);
  assert.equal(existsSync(f.derived.root), false);
});

test('companions reject symlink traversal, escaping audio paths, and stale grades of a replaced recording', t => {
  const f = gradedFixture(t), audio = join(f.companionFolder, 'audio/main_12.20_16.65.wav');
  unlinkSync(audio); symlinkSync(join(f.scratch, 'voice/existing.wav'), audio);
  assert.throws(f.run, /symlink/); unlinkSync(audio); writeFileSync(audio, 'restored');
  const grades = JSON.parse(readFileSync(join(f.companionFolder, 'grades.json')));
  grades.spans['main_12.20_16.65'].audio = '../../voice/existing.wav';
  writeFileSync(join(f.companionFolder, 'grades.json'), JSON.stringify(grades));
  assert.throws(f.run, /plain relative path/);
  grades.spans['main_12.20_16.65'].audio = 'audio/main_12.20_16.65.wav';
  writeFileSync(join(f.companionFolder, 'grades.json'), JSON.stringify(grades));
  f.settings.plan_companions = planCompanions(prepare(f.job)).files;
  f.settings.sources.push({ key: 'main', from: f.plan.sources.main, to: '1f:' + 'e'.repeat(64) });
  Object.assign(f.derived, deriveRevision(f.job, f.request, f.plan, f.settings)); f.saveOwner();
  assert.throws(f.run, /replaced recording has graded companion audio/);
});

test('repair appends only the missing reviewed companions, preserving existing revision and old keeper evidence', t => {
  const f = oldPreparedFixture(t), before = readFileSync(f.lineagePath);
  const oldLock = join(f.scratch, '.continue-the-plan.lock.json');
  writeFileSync(oldLock, '{"old":"keeper"}');
  const result = f.repair();
  assert.equal(result.status, 'companions_repaired');
  assert.deepEqual(result.revision_before, result.revision_after);
  assert.deepEqual(result.originals_before, result.originals_after);
  assert.deepEqual(readFileSync(f.lineagePath), before);
  assert.equal(readFileSync(oldLock, 'utf8'), '{"old":"keeper"}');
  assert.equal(existsSync(join(f.derived.root, '.continue-the-plan.lock.json')), false);
  assert.equal(existsSync(join(f.derived.root, 'revision-companions.json')), true);
  assert.throws(f.repair, /receipt already exists/);
});

test('repair refuses stale lineage, changed historical original bytes, and active revision claims', t => {
  const f = oldPreparedFixture(t), original = readFileSync(f.lineagePath);
  writeFileSync(f.lineagePath, Buffer.concat([original, Buffer.from('\n')]));
  assert.throws(f.repair, /lineage Files identity/);
  writeFileSync(f.lineagePath, original);
  writeFileSync(join(f.scratch, 'voice/existing.wav'), 'changed voice bytes');
  assert.throws(f.repair, /historical original input changed/);
  writeFileSync(join(f.scratch, 'voice/existing.wav'), 'exact recorded take');
  writeFileSync(join(f.derived.root, '.continue-the-plan.lock.json'), '{"active":true}');
  assert.throws(f.repair, /active revision claim/);
  assert.equal(existsSync(join(f.derived.request.plans.folder, f.job.slug)), false);
});

test('pins are BLAKE3 Files identities; a layout pin committed before them as raw sha256 is still checked as written', t => {
  const f = fixture(t);
  const result = f.run();
  for (const file of result.originals_before.files) assert.match(file.identity, /^1f:[a-f0-9]{64}$/);
  assert.equal(result.originals_before.files.some(file => 'sha256' in file), false);
  const g = fixture(t);
  g.settings.preserved_layout = g.settings.preserved_layout.map(pin => ({ path: pin.path, sha256: createHash('sha256').update(readFileSync(pin.path)).digest('hex') }));
  g.saveOwner();
  writeFileSync(g.settings.preserved_layout[1].path, '["changed"]');
  assert.throws(g.run, /Original layout changed/);
  g.settings.preserved_layout[1] = { path: g.settings.preserved_layout[1].path, identity: makeHashCodeHexFromBytes(readFileSync(g.settings.preserved_layout[1].path)), sha256: 'a'.repeat(64) };
  g.saveOwner();
  assert.throws(g.run, /unique original layout file and its Files identity/);
});

// ---- A correction as edit operations on the saved edit ----
// Every operation cites the person's own words that ask for its part (refuseWhatThePersonDidNotAsk). The tests of what an operation
// does cite one row of the person's that asks for every part of the fixtures; the tests of the cite itself are further down.
const PERSON = 'Jibran';
const ASKS_FOR_EVERY_PART = { id: 'seed:test:asks-for-every-part', by: PERSON, words: 'Change each of these parts as the operation says.',
  parts: ['span 01', 'span 02', 'span 03', 'span 04', 'narration 0', 'narration 1', 'narration 2', 'narration new', 'overlay 0', 'overlay 1', 'overlay new', 'field safe_zone'] };
const askedFor = operations => ({ ...operations, said: { person: PERSON, rows: [ASKS_FOR_EVERY_PART] },
  ops: operations.ops.map(op => ({ ...op, cites: [{ row: ASKS_FOR_EVERY_PART.id, words: 'change each of these parts' }] })) });
const WORKSHOP = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
function opsFolder(t) {
  const at = mkdtempSync(join(tmpdir(), 'cut-edit-operations-'));
  t.after(() => rmSync(at, { recursive: true, force: true }));
  return at;
}
const media = (at, name, body) => { const path = join(at, name); writeFileSync(path, body); return { path, identity: makeHashCodeHexFromBytes(Buffer.from(body)) }; };
const span = (id, source, frames, extra = {}) => ({ id, kind: 'clip', source, in: 0, out: frames / 30, frames, muted: true, ...extra });
// A stack is lined up at contact: the pose reader is replaced by planned contacts (the clip's at clipAt, the span's ownAfter seconds into its range).
const ALIGN = { at: 'contact', search: [3, 7], pose: { python: 'python3', checkpoint: '/models/pose.pt' } };
const contacts = (clipPath, clipAt, ownAfter, asked = []) => ({ measureContact: (read) => {
  asked.push(read);
  return { contact_s: read.video === clipPath ? clipAt : read.from + ownAfter, length_s: 10, by: { program: 'swing_contact.py' } };
} });
function savedEdit(at) {
  return {
    encode: { width: 1080, height: 1920, fps: '30/1', crf: 14 },
    spine: { segments: [span('01', join(at, 'a.mp4'), 60), span('02', join(at, 'b.mp4'), 45, { reframe: { fill_mode: 'blur' } }),
      span('03', join(at, 'c.mp4'), 90, { framing: { layout: 'crop-to-fill', source_crop_px: [590, 0, 608, 1080] } }), span('04', join(at, 'd.mp4'), 30)] },
    audio_graph: { narration: [{ artifact: join(at, 'one.wav'), start: 0, name: 'Do you swing hard?', picture_over: [{ at: 0 }] }, { artifact: join(at, 'two.wav'), start: 3, name: 'Part 1.' }] },
    video_overlays: [{ source_path: join(at, 'overlay.mov'), start: 0 }], master_loudnorm: -16,
  };
}
const textOf = value => JSON.stringify(value);
const TAKE = '1f:' + 'c'.repeat(64);

test('an operation list that changes only span 3 leaves every other span, narration row and field the same bytes', t => {
  const at = opsFolder(t), base = savedEdit(at), baseFile = join(at, 'prior-edit.json'), ops = join(at, 'ops.json');
  writeFileSync(baseFile, JSON.stringify(base, null, 2));
  writeFileSync(ops, JSON.stringify(askedFor({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: makeHashCodeHexFromBytes(readFileSync(baseFile)) },
    ops: [{ op: 'change-framing', span: '03', framing: { layout: 'crop-to-fill', source_crop_px: [560, 0, 608, 1080] }, why: 'Keep the racket in frame.' }] })));
  const result = continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out: join(at, 'out') });
  const written = JSON.parse(readFileSync(result.edl.file, 'utf8'));
  for (const [k, segment] of base.spine.segments.entries()) {
    if (segment.id === '03') assert.deepEqual(written.spine.segments[k].framing.source_crop_px, [560, 0, 608, 1080]);
    else assert.equal(textOf(written.spine.segments[k]), textOf(segment));
  }
  assert.equal(textOf(written.audio_graph), textOf(base.audio_graph));
  for (const key of ['encode', 'video_overlays', 'master_loudnorm']) assert.equal(textOf(written[key]), textOf(base[key]));
  assert.deepEqual(result.carried_over.spans.map(row => row.span), ['01', '02', '04']);
  assert.deepEqual(result.carried_over.spans.map(row => row.identity), ['01', '02', '04'].map(id => identityOfEntry(base.spine.segments.find(s => s.id === id))));
  assert.equal(result.edl.identity, identityOfFile(result.edl.file));
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].why, 'Keep the racket in frame.');
  assert.equal(result.rendered, null);
  assert.deepEqual(result.made, []);
  assert.equal(result.approved, false);
});

test('a carried room row an older cutter looped is laid again from room as long as its span, never looped (Dec 9 2026)', t => {
  const at = opsFolder(t), base = savedEdit(at), baseFile = join(at, 'prior-edit.json'), ops = join(at, 'ops.json');
  // a recording with 1 s of tone, 6 s of steady room, 1 s of tone: the prior edit looped 0.31 s of its room for 2.07 s and for 11.87 s
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=1:sample_rate=48000', '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=6:a=0.0005:s=7',
    '-f', 'lavfi', '-i', 'sine=frequency=300:duration=1:sample_rate=48000', '-filter_complex', '[0:a]volume=0.3[a];[2:a]volume=0.3[c];[a][1:a][c]concat=n=3:v=0:a=1', join(at, 'room.wav')]);
  const looped = (start, seconds) => ({ artifact: join(at, 'room.wav'), start, in: 1.2, out: 1.51, name: `room bridge at ${start} s`, level: { lufs: -16, gain_db: [-12, 14], like: { in: 0, out: 8 } },
    audio_filters: `aloop=loop=-1:size=14880,atrim=0:${seconds},asetpts=PTS-STARTPTS,afade=t=in:d=0.06:curve=qsin,afade=t=out:st=${Math.round((seconds - 0.04) * 1e4) / 1e4}:d=0.04:curve=qsin` });
  // the cut is 7.5 s: the second looped row (11.87 s from 5.5 s) runs past its end, and a third starts after it
  base.audio_graph.narration.push(looped(2, 2.0742), looped(5.5, 11.8733), looped(9, 1));
  writeFileSync(baseFile, JSON.stringify(base, null, 2));
  writeFileSync(ops, JSON.stringify(askedFor({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: makeHashCodeHexFromBytes(readFileSync(baseFile)) },
    ops: [{ op: 'change-framing', span: '03', framing: { layout: 'crop-to-fill', source_crop_px: [560, 0, 608, 1080] }, why: 'Keep the racket in frame.' }] })));
  const result = continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out: join(at, 'out') });
  const written = JSON.parse(readFileSync(result.edl.file, 'utf8')).audio_graph.narration;
  assert.equal(written.filter(row => /aloop/.test(row.audio_filters ?? '')).length, 0, 'nothing in the revision loops');
  assert.equal(textOf(written.slice(0, 2)), textOf(base.audio_graph.narration.slice(0, 2)), 'rows that never looped are the same bytes');
  assert.equal(written.length, 4, 'each span inside the cut is laid from one stretch of room; the row past the end is dropped');
  const [first, second] = written.slice(2);
  for (const laid of [first, second]) {
    assert.ok(laid.in >= 1 && laid.out <= 7 + 1e-6, 'inside the room, never in the tone');
    assert.deepEqual(laid.level, base.audio_graph.narration[2].level);
  }
  assert.ok(Math.abs(first.out - first.in - 2.0742) < 0.002, 'as long as its span');
  assert.equal(first.start, 2);
  assert.ok(Math.abs(second.start + second.out - second.in - 7.5) < 0.002, 'the row past the end is laid only to the cut end');
  assert.ok(first.out <= second.in + 1e-6 || second.out <= first.in + 1e-6, 'no second of room is played twice');
  assert.deepEqual(result.room_relaid.map(({ row, pieces, why }) => ({ row, pieces, why })),
    [{ row: 2, pieces: 1, why: 'loops a sample' }, { row: 3, pieces: 1, why: 'loops a sample' }, { row: 4, pieces: 0, why: 'starts at or past the cut end' }]);
  assert.equal(textOf(result.room_relaid[1].before), textOf(base.audio_graph.narration[3]));
  assert.deepEqual(result.timeline.audio_segments.map(row => row.dur), [2.074, 2], 'the timeline reads the laid room as its real length');
});

test('a carried room row the room left cannot fill is refused naming the shortfall, never looped or left silent (Dec 9 2026)', t => {
  const at = opsFolder(t), base = savedEdit(at), baseFile = join(at, 'prior-edit.json'), ops = join(at, 'ops.json');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=0.6:a=0.0005:s=7', join(at, 'room.wav')]);
  base.audio_graph.narration.push({ artifact: join(at, 'room.wav'), start: 0, in: 0.1, out: 0.41, name: 'room bridge at 0 s',
    audio_filters: 'aloop=loop=-1:size=14880,atrim=0:5,asetpts=PTS-STARTPTS,afade=t=in:d=0.06:curve=qsin,afade=t=out:st=4.96:d=0.04:curve=qsin' });
  writeFileSync(baseFile, JSON.stringify(base, null, 2));
  writeFileSync(ops, JSON.stringify({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: makeHashCodeHexFromBytes(readFileSync(baseFile)) }, ops: [] }));
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out: join(at, 'out') }), /room bridge at 0 s' at 0\.0 s needs 5\.0 s of room/);
  assert.equal(existsSync(join(at, 'out')), false, 'a refused revision writes nothing');
});

test('a carried room row is judged against the saved words of its recording named by operations.words_folder (Dec 9 2026)', t => {
  const at = opsFolder(t), base = savedEdit(at), baseFile = join(at, 'prior-edit.json'), ops = join(at, 'ops.json'), words = join(at, 'words');
  // 6 s: room, a loud stretch the words file says is speech (1.0-4.0), room: only 1 s and 2 s of room, around the words
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=1:a=0.0005:s=7', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3:sample_rate=48000',
    '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=2:a=0.0005:s=8', '-filter_complex', '[1:a]volume=0.3[s];[0:a][s][2:a]concat=n=3:v=0:a=1', join(at, 'rec.wav')]);
  mkdirSync(words);
  writeFileSync(join(words, 'C1.words.json'), JSON.stringify({ source: '1f:rec', words: [{ text: 'said', start: 1.0, end: 4.0 }] }));
  base.audio_graph.narration.push({ artifact: join(at, 'rec.wav'), start: 1, in: 0.2, out: 0.5, name: 'room bridge at 1 s', role: 'room',
    audio_filters: 'aloop=loop=-1:size=14400,atrim=0:1.5,asetpts=PTS-STARTPTS,afade=t=in:d=0.06:curve=qsin,afade=t=out:st=1.46:d=0.04:curve=qsin',
    ambient_from: { identity: '1f:rec', in: 0.2, out: 0.5 } });
  writeFileSync(baseFile, JSON.stringify(base, null, 2));
  const write = extra => writeFileSync(ops, JSON.stringify({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: makeHashCodeHexFromBytes(readFileSync(baseFile)) }, ops: [], ...extra }));
  write({ words_folder: join(at, 'rec.wav') });
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out: join(at, 'not-a-folder') }), /words_folder .* is not a folder/);
  write({ words_folder: words });
  const result = continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out: join(at, 'out') });
  const laid = JSON.parse(readFileSync(result.edl.file, 'utf8')).audio_graph.narration.slice(2);
  assert.ok(laid.length >= 1);
  for (const row of laid) {
    assert.equal(row.role, 'room');
    assert.ok(row.ambient_from.out <= 1.0 - 0.05 + 1e-6 || row.ambient_from.in >= 4.0 + 0.05 - 1e-6, `${row.ambient_from.in}-${row.ambient_from.out} is clear of the saved words`);
  }
});

test('each operation kind changes only its own span or row, recorded before and after', t => {
  const at = opsFolder(t), base = savedEdit(at);
  const voice = media(at, 'new-hook.wav', 'new hook bytes'), clip = media(at, 'hard-swing.mp4', 'hard swing bytes'), other = media(at, 'other.mp4', 'other bytes');
  const asked = [];
  const { edl, changes, carried_over } = applyEditOperations(base, [
    { op: 'replace-narration', row: 0, artifact: voice.path, artifact_identity: voice.identity, text: 'Do you swing super hard and not get a lot of power?', why: 'Exact hook words.' },
    { op: 'stack', span: '01', position: 'above', clip: { source: clip.path, identity: clip.identity }, from: 0.5, to: 1.5, align: ALIGN, why: 'Show the hard, low-power swing above his.' },
    { op: 'replace-source', span: '02', source: other.path, identity: other.identity, why: 'A continuous take.' },
    { op: 'change-framing', span: '04', reframe: { aspect_w: 1080, aspect_h: 1920 }, why: 'Fill the frame.' },
  ], contacts(clip.path, 4.5, 0.5, asked));
  assert.deepEqual(asked.map(r => [r.video, r.from, r.to]), [[base.spine.segments[0].source, 0.5, 1.5], [clip.path, 3, 7]]);
  assert.deepEqual(edl.spine.segments[1].alignment.output_frame, 15);
  assert.equal(edl.audio_graph.narration[0].artifact_identity, voice.identity);
  assert.equal(edl.audio_graph.narration[0].name, 'Do you swing super hard and not get a lot of power?');
  assert.equal('picture_over' in edl.audio_graph.narration[0], false);
  assert.equal(textOf(edl.audio_graph.narration[1]), textOf(base.audio_graph.narration[1]));
  assert.deepEqual(edl.spine.segments.map(s => s.id), ['01:before', '01:stacked', '01:after', '02', '03', '04']);
  const [before, stacked, after] = edl.spine.segments;
  assert.deepEqual([before.frames, stacked.frames, after.frames], [15, 30, 15]);
  assert.deepEqual([stacked.kind, stacked.layout, stacked.muted], ['split', 'v', true]);
  assert.equal(stacked.sources[0].identity, clip.identity);
  assert.deepEqual([stacked.sources[0].in, stacked.sources[0].out], [4, 5]);
  assert.deepEqual([stacked.sources[1].source, stacked.sources[1].in, stacked.sources[1].out], [base.spine.segments[0].source, 0.5, 1.5]);
  assert.equal(edl.spine.segments[3].source_identity, other.identity);
  assert.equal(textOf(edl.spine.segments[4]), textOf(base.spine.segments[2]));
  assert.deepEqual(carried_over.spans.map(row => row.span), ['03']);
  assert.deepEqual(carried_over.narration.map(row => row.narration), [1]);
  assert.deepEqual(changes.map(c => c.op), ['replace-narration', 'stack', 'replace-source', 'change-framing']);
  const below = applyEditOperations(base, [{ op: 'stack', span: '04', position: 'below', clip: { source: clip.path, identity: clip.identity }, align: ALIGN, why: 'Whole span.' }], contacts(clip.path, 3.4, 0.4)).edl;
  assert.deepEqual(below.spine.segments.map(s => s.id), ['01', '02', '03', '04:stacked']);
  assert.equal(below.spine.segments[3].sources[1].identity, clip.identity);
  assert.equal(timelineOfEdit(edl).length_s, timelineOfEdit(base).length_s);
});

test('a stack is lined up at its measured contact, never at a typed start', t => {
  const at = opsFolder(t), base = savedEdit(at), clip = media(at, 'hard-swing.mp4', 'hard swing bytes');
  const stack = extra => ({ op: 'stack', span: '01', position: 'above', clip: { source: clip.path, identity: clip.identity }, from: 0.5, to: 1.5, why: 'Compare the swings.', ...extra });
  const refuses = (op, pattern, ctx = contacts(clip.path, 4.5, 0.5)) => assert.throws(() => applyEditOperations(base, [op], ctx), pattern);
  // The corrected case: the span's contact 0.3 s into the split, the clip's 1.7 s into its own 3 s: lined up, the clip starts 1.4 s in
  const { edl, changes } = applyEditOperations(base, [stack({ align: { ...ALIGN, search: [0, 3] } })], contacts(clip.path, 1.7, 0.3));
  const split = edl.spine.segments[1];
  assert.deepEqual([split.sources[0].in, split.sources[0].out], [1.4, 2.4]);
  assert.deepEqual([split.alignment.output_frame, split.alignment.span.contact_s, split.alignment.clip.contact_s], [9, 0.8, 1.7]);
  assert.deepEqual(changes[0].aligned, split.alignment);
  refuses(stack({}), /align is needed/);
  refuses(stack({ clip: { source: clip.path, identity: clip.identity, in: 4 }, align: ALIGN }), /unsupported fields/);
  refuses(stack({ align: { ...ALIGN, at: 'takeback' } }), /must be "contact"/);
  refuses(stack({ align: { ...ALIGN, search: [5, 2] } }), /search must be/);
  refuses(stack({ align: { ...ALIGN, pose: { checkpoint: '/m.pt' } } }), /needs python/);
  refuses(stack({ align: ALIGN }), /start before its file does/, contacts(clip.path, 0.2, 0.9));
  refuses(stack({ align: ALIGN }), /past its file's 10 s/, contacts(clip.path, 9.8, 0.1));
  refuses(stack({ align: ALIGN }), /could not be measured|no swing/, { measureContact: () => { throw new Error('no swing in the stretch'); } });
});

test('a piece cut from a tracked span keeps the span\'s centres on its own clock', () => {
  const reframe = { aspect_w: 9, aspect_h: 16, track: [{ t: 0, cx: 0.8 }, { t: 2, cx: 0.6 }, { t: 4, cx: 0.5, cy: 0.4 }, { t: 6, cx: 0.5, cy: 0.6 }],
    blur: [{ from: 1, to: 3, streak_x: 0.1 }, { from: 5, to: 5.5, streak_x: 0.2 }] };
  const after = reframeOfPiece(reframe, 2.5, 6);
  assert.deepEqual(after.track, [{ t: 0, cx: 0.575, cy: 0.4 }, { t: 1.5, cx: 0.5, cy: 0.4 }, { t: 3.5, cx: 0.5, cy: 0.6 }]);
  assert.deepEqual(after.blur, [{ from: 0, to: 0.5, streak_x: 0.1 }, { from: 2.5, to: 3, streak_x: 0.2 }]);
  assert.deepEqual([after.aspect_w, after.aspect_h], [9, 16]);
  assert.deepEqual(reframeOfPiece(reframe, 0, 2.5).track, [{ t: 0, cx: 0.8, cy: 0.4 }, { t: 2, cx: 0.6 }, { t: 2.5, cx: 0.575, cy: 0.4 }],
    'a point between the ends keeps its own keys; the ends read every key the track gives');
  assert.deepEqual(reframeOfPiece(reframe, 7, 8).track, [{ t: 0, cx: 0.5, cy: 0.6 }, { t: 1, cx: 0.5, cy: 0.6 }], 'past the last point the centre holds');
  const still = { fill_mode: 'blur', fill_blur: 40 };
  assert.equal(reframeOfPiece(still, 1, 2), still, 'a reframe with no track is the same on every piece');
  assert.equal(reframeOfPiece(undefined, 1, 2), undefined);
  assert.deepEqual(reframe.track[0], { t: 0, cx: 0.8 }, 'the span\'s own track is not changed');
});

test('cut-away and remove move a tracked span\'s centres onto each piece\'s clock', t => {
  const at = opsFolder(t), base = savedEdit(at);
  const tracked = JSON.parse(JSON.stringify(base));
  tracked.spine.segments[1].reframe = { aspect_w: 9, aspect_h: 16, track: [{ t: 0, cx: 0.9 }, { t: 1, cx: 0.5 }] };
  const crop = { x: 0, y: 400, w: 3840, h: 1215 };
  const { edl } = applyEditOperations(tracked, [{ op: 'cut-away', span: '02', from: 0.5, to: 1.1, clip: { crop }, why: 'Closer for 18 frames.' }]);
  const [, before, away, after] = edl.spine.segments;
  assert.deepEqual(before.reframe.track, [{ t: 0, cx: 0.9 }, { t: 0.5, cx: 0.7 }]);
  assert.deepEqual(away.reframe.track, [{ t: 0, cx: 0.7 }, { t: 0.5, cx: 0.5 }, { t: 0.6, cx: 0.5 }], 'the span\'s own picture keeps following on the cut-away');
  assert.deepEqual(away.crop, crop);
  assert.deepEqual(after.reframe.track, [{ t: 0, cx: 0.5 }, { t: 0.4, cx: 0.5 }]);
  const own = { aspect_w: 9, aspect_h: 16, track: [{ t: 0, cx: 0.3 }] };
  const given = applyEditOperations(tracked, [{ op: 'cut-away', span: '02', from: 0.5, to: 1.1, clip: { reframe: own }, why: 'Its own centres.' }]).edl;
  assert.deepEqual(given.spine.segments[2].reframe, own, 'a reframe the clip gives is used as given');
  const trimmed = applyEditOperations(tracked, [{ op: 'remove', span: '02', from: 0, to: 0.5, why: 'w', cites: [] }]);
  assert.deepEqual(trimmed.edl.spine.segments[1].reframe.track, [{ t: 0, cx: 0.7 }, { t: 0.5, cx: 0.5 }, { t: 1, cx: 0.5 }]);
});

test('cut-away shows another framing or file for a range inside a span and keeps the cut, its words and every other span', t => {
  const at = opsFolder(t), base = savedEdit(at), other = media(at, 'own-swing.mp4', 'own swing bytes');
  const panel = { crop: { w: 1080, h: 960, x: 0, y: 960 }, reframe: { fill_mode: 'blur', fill_blur: 40, fill_dim: 0.45 } };
  const { edl, changes, carried_over } = applyEditOperations(base, [
    { op: 'cut-away', span: '02', from: 0.5, to: 1.1, clip: panel, why: 'Show only the lower panel for 18 frames.' },
    { op: 'cut-away', span: '03', from: 1, to: 1.5, clip: { source: other.path, identity: other.identity, in: 7, framing: { layout: 'crop-to-fill' }, transfer: 's-log3', range: 'pc', bits: 8 }, why: 'His own swing.' },
  ]);
  assert.deepEqual(edl.spine.segments.map(s => s.id), ['01', '02:before', '02:cut-away', '02:after', '03:before', '03:cut-away', '03:after', '04']);
  const [, before, away, after, , other3] = edl.spine.segments;
  assert.deepEqual([before.frames, away.frames, after.frames], [15, 18, 12]);
  assert.deepEqual([before.in, before.out, away.in, away.out, after.in, after.out], [0, 0.5, 0.5, 1.1, 1.1, 1.5]);
  assert.deepEqual([away.source, away.crop, away.reframe], [base.spine.segments[1].source, panel.crop, panel.reframe]);
  assert.deepEqual([other3.source, other3.source_identity, other3.in, other3.out, other3.frames, other3.muted], [other.path, other.identity, 7, 7.5, 15, true]);
  assert.deepEqual([other3.transfer, other3.range, other3.bits], ['s-log3', 'pc', 8]);
  assert.equal('crop' in before || 'crop' in after, false);
  assert.equal(timelineOfEdit(edl).length_s, timelineOfEdit(base).length_s);
  assert.equal(textOf(edl.audio_graph), textOf(base.audio_graph));
  assert.deepEqual(carried_over.spans.map(row => row.span), ['01', '04']);
  assert.deepEqual(changes.map(c => c.op), ['cut-away', 'cut-away']);
  const fit = { fill: 'blur', cell: [1080, 1920], inner: { x: 0, y: 960, w: 1080, h: 960 } };
  const fitted = applyEditOperations(base, [{ op: 'cut-away', span: '02', from: 0.5, to: 1.1, clip: { crop: panel.crop, fit, framing: { layout: 'contain-over-blur' } }, why: 'The lower panel stays where it sat.' }]).edl;
  const cell = fitted.spine.segments[2];
  assert.deepEqual([cell.id, cell.kind, cell.layout, cell.frames, cell.muted, cell.framing.layout], ['02:cut-away', 'split', 'v', 18, true, 'contain-over-blur']);
  assert.equal(Math.abs(cell.duration - 0.6) < 1e-9, true);
  assert.deepEqual(cell.sources, [{ source: base.spine.segments[1].source, in: 0.5, out: cell.sources[0].out, crop: panel.crop, fit }]);
  assert.equal(Math.abs(cell.sources[0].out - 1.1) < 1e-9, true);
  assert.equal(timelineOfEdit(fitted).length_s, timelineOfEdit(base).length_s);
  const refuses = (ops, pattern) => assert.throws(() => applyEditOperations(base, ops), pattern);
  refuses([{ op: 'cut-away', span: '02', from: 0.5, to: 1, clip: { fit, reframe: panel.reframe }, why: 'w' }], /fit or reframe/);
  refuses([{ op: 'cut-away', span: '02', from: 0.5, to: 1, clip: {}, why: 'w' }], /unchanged/);
  refuses([{ op: 'cut-away', span: '02', from: 0.5, to: 1, clip: { crop: panel.crop, bits: '8' }, why: 'w' }], /whole number/);
  refuses([{ op: 'cut-away', span: '02', clip: panel, why: 'w' }], /whole of span/);
  refuses([{ op: 'cut-away', span: '02', from: 1, to: 9, clip: panel, why: 'w' }], /range inside span/);
  refuses([{ op: 'cut-away', span: '02', from: 0, to: 1, clip: { source: other.path, identity: other.identity }, why: 'w' }], /clip.in/);
  refuses([{ op: 'cut-away', span: '02', from: 0, to: 1, clip: { identity: other.identity, crop: panel.crop }, why: 'w' }], /goes with clip.source/);
});

test('set-edit-field sets, changes or removes one top-level field and leaves every span, row, overlay and other field the same bytes', t => {
  const at = opsFolder(t), base = { ...savedEdit(at), title: 'the cut' };
  const zone = { x0: 60, x1: 1020, y0: 220, y1: 1500, frame: { width: 1080, height: 1920 }, rows: ['all-vertical-platforms'] };
  const set = applyEditOperations(base, [{ op: 'set-edit-field', field: 'safe_zone', value: zone, why: 'Text and graphics sit clear of every vertical platform.' }]);
  assert.deepEqual(set.edl.safe_zone, zone);
  assert.deepEqual(set.changes.map(c => [c.op, c.target.field, c.before]), [['set-edit-field', 'safe_zone', null]]);
  assert.deepEqual(set.edl.spine, base.spine);
  assert.deepEqual(set.edl.audio_graph, base.audio_graph);
  assert.ok(!set.carried_over.fields.includes('safe_zone') && set.carried_over.fields.includes('title'));
  const changed = applyEditOperations(set.edl, [{ op: 'set-edit-field', field: 'safe_zone', value: { ...zone, y1: 1400 }, why: 'Lower edge moved up.' }]);
  assert.equal(changed.edl.safe_zone.y1, 1400);
  assert.deepEqual(changed.changes[0].before, zone);
  const removed = applyEditOperations(set.edl, [{ op: 'set-edit-field', field: 'safe_zone', value: null, why: 'The piece lays no text.' }]);
  assert.ok(!Object.hasOwn(removed.edl, 'safe_zone'));
  const refuses = (edl, ops, pattern) => assert.throws(() => applyEditOperations(edl, ops), pattern);
  refuses(base, [{ op: 'set-edit-field', field: 'spine', value: {}, why: 'w' }], /changes only through its own operations/);
  refuses(base, [{ op: 'set-edit-field', field: 'audio_graph', value: {}, why: 'w' }], /changes only through its own operations/);
  refuses(base, [{ op: 'set-edit-field', field: 'video_overlays', value: [], why: 'w' }], /changes only through its own operations/);
  refuses(base, [{ op: 'set-edit-field', field: 'Safe Zone', value: zone, why: 'w' }], /must name one top-level field/);
  refuses(base, [{ op: 'set-edit-field', field: 'safe_zone', why: 'w' }], /needs value/);
  refuses(base, [{ op: 'set-edit-field', field: 'title', value: 'the cut', why: 'w' }], /changes nothing/);
  refuses(base, [{ op: 'set-edit-field', field: 'safe_zone', value: null, why: 'w' }], /changes nothing/);
  refuses(base, [{ op: 'set-edit-field', field: 'safe_zone', value: zone, why: 'a' }, { op: 'set-edit-field', field: 'safe_zone', value: { ...zone, y1: 1400 }, why: 'b' }], /more than one operation/);
});

test('add-placement lays music or an effect as a placement of its own with its role; replace-narration can name a role; every other row stays', t => {
  const at = opsFolder(t), base = savedEdit(at), bed = media(at, 'bed.wav', 'music'), hit = media(at, 'hit.wav', 'whoosh'), take = media(at, 'take.wav', 'voice');
  const { edl, changes, carried_over } = applyEditOperations(base, [
    { op: 'add-placement', role: 'music', artifact: bed.path, artifact_identity: bed.identity, start: 0, in: 2, out: 30, volume: 0.2, why: 'A bed under the whole cut.' },
    { op: 'add-placement', role: 'effect', artifact: hit.path, artifact_identity: hit.identity, start: 4.5, why: 'The whoosh on the cut.' },
    { op: 'replace-narration', row: 1, role: 'voice', artifact: take.path, artifact_identity: take.identity, text: 'Part 1.', why: 'His take, named as voice.' },
  ]);
  const rows = edl.audio_graph.narration;
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[2], { artifact: bed.path, artifact_identity: bed.identity, role: 'music', start: 0, in: 2, out: 30, volume: 0.2 });
  assert.deepEqual(rows[3], { artifact: hit.path, artifact_identity: hit.identity, role: 'effect', start: 4.5 });
  assert.equal(rows[1].role, 'voice');
  assert.deepEqual(rows[0], base.audio_graph.narration[0]);
  assert.deepEqual(changes.map(c => c.op), ['add-placement', 'add-placement', 'replace-narration']);
  assert.deepEqual(carried_over.narration.map(r => r.narration), [0]);
  const refuses = (ops, pattern) => assert.throws(() => applyEditOperations(base, ops), pattern);
  refuses([{ op: 'add-placement', artifact: bed.path, artifact_identity: bed.identity, start: 0, why: 'w' }], /role must be one word/);
  refuses([{ op: 'add-placement', role: 'Music Bed', artifact: bed.path, artifact_identity: bed.identity, start: 0, why: 'w' }], /role must be one word/);
  refuses([{ op: 'add-placement', role: 'music', artifact: bed.path, artifact_identity: bed.identity, why: 'w' }], /start must be the cut second/);
  refuses([{ op: 'add-placement', role: 'music', artifact: bed.path, artifact_identity: '1f:' + 'a'.repeat(64), start: 0, why: 'w' }], /not the file its identity names/);
  refuses([{ op: 'add-placement', role: 'music', artifact: bed.path, artifact_identity: bed.identity, start: 0, volume: -1, why: 'w' }], /volume/);
});

test('a file the prior edit already plays is laid again by its name and identity with no bytes here; any other name needs its bytes (Dec 15 2026)', t => {
  // The music bed and the recording are kept only in Files: the edit names them, and nothing of them is on this computer.
  const at = opsFolder(t), base = savedEdit(at), BED = '1f:' + 'd'.repeat(64), RECORDING = '1f:' + 'e'.repeat(64);
  base.audio_graph.narration.push({ artifact: 'assets/kept/bed.mp3', artifact_identity: BED, role: 'music', start: 0, in: 43.257, out: 57.457, volume: 0.12 });
  base.spine.segments[3] = span('04', 'sources/C0240.MP4', 30, { identity: RECORDING });
  const { edl } = applyEditOperations(base, [
    { op: 'remove-narration', row: 2, why: 'The bed ends with his voice.' },
    { op: 'add-placement', role: 'music', artifact: 'assets/kept/bed.mp3', artifact_identity: BED, start: 0, in: 37.057, out: 57.457, volume: 0.12, why: 'The same bed from earlier, so it runs under the written beat and ends with the cut.' },
    { op: 'insert-span', id: 'tail', clip: { source: 'sources/C0240.MP4', identity: RECORDING, in: 74.1, out: 80.3 }, why: 'The same recording continues.' },
  ]);
  assert.deepEqual(edl.audio_graph.narration.at(-1), { artifact: 'assets/kept/bed.mp3', artifact_identity: BED, role: 'music', start: 0, in: 37.057, out: 57.457, volume: 0.12 });
  assert.equal(edl.spine.segments.at(-1).source, 'sources/C0240.MP4');
  assert.equal(edl.spine.segments.at(-1).source_identity, RECORDING);
  const refuses = (ops, pattern) => assert.throws(() => applyEditOperations(base, ops), pattern);
  // another identity under a held name, or a name the edit does not play, still needs the bytes here
  refuses([{ op: 'add-placement', role: 'music', artifact: 'assets/kept/bed.mp3', artifact_identity: '1f:' + 'f'.repeat(64), start: 0, why: 'w' }], /must be an absolute path|does not exist/);
  refuses([{ op: 'add-placement', role: 'music', artifact: 'assets/kept/other.mp3', artifact_identity: BED, start: 0, why: 'w' }], /must be an absolute path|does not exist/);
});

test('remove-narration-range takes a breath out of the middle of a row as two rows of the same file, or trims a row at either end', t => {
  const at = opsFolder(t), base = savedEdit(at);
  // the row plays its recording from 10.5 s (its own in, 0.5 s of its file); the recording's saved words leave every range below in a pause
  base.audio_graph.narration[1] = { ...base.audio_graph.narration[1], start: 3, in: 0.5, out: 6.5, recording: { identity: TAKE, in: 10.5 } };
  const words = { [TAKE]: [['so', 10.9, 11.4], ['then', 11.8, 12.4], ['part', 13, 13.4], ['one', 13.8, 16]].map(([text, start, end]) => ({ text, start, end })) };
  const apply = (edit, ops) => applyEditOperations(edit, ops, { words });
  const split = apply(base, [{ op: 'remove-narration-range', row: 1, from: 5, to: 5.4, why: 'The breath between so and then.' }]);
  const rows = split.edl.audio_graph.narration;
  assert.equal(rows.length, 3);
  assert.deepEqual([rows[1].start, rows[1].in, rows[1].out], [3, 0.5, 2.5]);
  assert.deepEqual([rows[2].start, rows[2].in, rows[2].out], [5.4, 2.9, 6.5]);
  assert.equal(rows[2].name, 'Part 1.');
  assert.deepEqual(rows[0], base.audio_graph.narration[0]);
  const head = apply(base, [{ op: 'remove-narration-range', row: 1, from: 3, to: 3.3, why: 'A sound before the first word.' }]).edl.audio_graph.narration[1];
  assert.deepEqual([head.start, head.in, head.out], [3.3, 0.8, 6.5]);
  const tail = apply(base, [{ op: 'remove-narration-range', row: 1, from: 8.7, to: 9, why: 'A breath after the last word.' }]).edl.audio_graph.narration;
  assert.equal(tail.length, 2);
  assert.ok(Math.abs(tail[1].out - 6.2) < 1e-9);
  const refuses = (ops, pattern) => assert.throws(() => apply(base, ops), pattern);
  refuses([{ op: 'remove-narration-range', row: 1, from: 2, to: 4, why: 'w' }], /a range inside/);
  refuses([{ op: 'remove-narration-range', row: 1, from: 3, to: 9, why: 'w' }], /remove it with remove-narration/);
  refuses([{ op: 'remove-narration-range', row: 0, from: 0.1, to: 0.2, why: 'w' }], /names no out/);
  // a second breath in the same words is taken from the row that now plays them (the split's second row)
  const twice = apply(base, [{ op: 'remove-narration-range', row: 1, from: 4, to: 4.2, why: 'a' }, { op: 'remove-narration-range', row: 2, from: 6, to: 6.2, why: 'b' }]).edl.audio_graph.narration;
  assert.deepEqual(twice.slice(1).map(r => [r.start, r.in, r.out]), [[3, 0.5, 1.5], [4.2, 1.7, 3.5], [6.2, 3.7, 6.5]]);
  refuses([{ op: 'remove-narration-range', row: 1, from: 4, to: 4.2, why: 'a' }, { op: 'remove-narration-range', row: 1, from: 6, to: 6.2, why: 'b' }], /a range inside the 3-4 s/);
});

// The forehand short's recording C2979, its saved words around the row that says "...the racket tip drags" (Parakeet word times).
const C2979 = '1f:98f9fb61b05948cd7a466ad14960df4e52b186f5ebf058dc2d630ff0c7ef58f2';
const C2979_WORDS = [['hips', 12.24, 12.4], ['tug,', 12.4, 12.76], ['the', 13.32, 13.38], ['arm,', 13.38, 13.7], ['the', 13.76, 13.84], ['arm', 13.84, 14.08],
  ['tugs,', 14.08, 14.46], ['the', 14.6, 14.92], ['racket', 14.92, 15.18], ['tip,', 15.18, 15.46], ['and', 15.56, 15.6], ['the', 15.6, 15.66],
  ['racket', 15.66, 15.88], ['tip', 15.88, 16.08], ['drags,', 16.08, 16.58], ['and', 16.98, 17.22], ['the', 17.22, 17.32]].map(([text, start, end]) => ({ text, start, end }));
// A 4.6 s file of that recording from 12.05 s (the cutter's C2979_12.20_16.65.wav, with its handles), laid as the v30 edit laid it, here
// played to 15.5 s of the recording, the pause after "tip,".
function draggedRow(t) {
  const at = opsFolder(t), base = savedEdit(at), wav = join(at, 'C2979_12.20_16.65.wav');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '4.6', wav]);
  const file = { path: wav, identity: identityOfFile(wav) };
  base.audio_graph.narration[1] = { artifact: wav, artifact_identity: file.identity, start: 11.8333, in: 0.005, out: 3.45, name: 'hips tug, the arm, the arm tugs, the racket tip,', recording: { identity: C2979, in: 12.055 } };
  return { base, file, words: { [C2979]: C2979_WORDS } };
}

test('a narration boundary inside a saved word is refused, naming the word: the v30 row that ended at 16.47 s of its recording said "drag"', t => {
  const { base, file, words } = draggedRow(t);
  // v30's own operation (ops-cuts-final.json of run 1796865044): the same file, in 0.005, out 4.42 -> 16.47 s of C2979, inside "drags," (16.08-16.58)
  const v30 = { op: 'replace-narration', row: 1, artifact: file.path, artifact_identity: file.identity, text: 'hips tug, the arm, the arm tugs, the racket tip, and the racket tip drags', start: 11.8333, in: 0.005, out: 4.42, why: 'Cuts and splice.' };
  assert.throws(() => applyEditOperations(base, [v30], { words }), /out cuts the word "drags," \(16.08-16.58 s of its recording, the cut at 16.47 s\)/);
  // a range taken out of the row that starts inside "racket" is refused the same way
  assert.throws(() => applyEditOperations(base, [{ op: 'remove-narration-range', row: 1, from: 14.77, to: 15, why: 'w' }], { words }), /from cuts the word "racket"/);
  // a row whose recording's words are not saved takes no boundary at all
  assert.throws(() => applyEditOperations(base, [v30]), /ops\[0\]\.in: operations.words_folder holds no <clip>.words.json naming it/);
});

test('narration addressed by its words is cut in the pauses between them: the whole line through "drags," and the repeated "the arm," taken out', t => {
  const { base, file, words } = draggedRow(t);
  const line = { op: 'replace-narration', row: 1, artifact: file.path, artifact_identity: file.identity, text: 'hips tug, the arm, the arm tugs, the racket tip, and the racket tip drags', start: 11.8333,
    words: { first: 0, last: 14, text: 'hips tug, the arm, the arm tugs, the racket tip, and the racket tip drags,' }, why: 'The whole line, its last word whole.' };
  const row = applyEditOperations(base, [line], { words }).edl.audio_graph.narration[1];
  // in: the file's start (no word before "hips" in it); out: the middle of the pause after "drags," (16.58 to 16.98), 16.78 s of C2979, 4.73 s of the file
  assert.equal(row.in, 0);
  assert.ok(Math.abs(row.out - 4.6) < 1e-6, `the file ends at 4.6 s, before the pause's middle: out ${row.out}`);
  assert.deepEqual(row.recording, { identity: C2979, in: 12.05 });
  // the words must say what the op says they say
  assert.throws(() => applyEditOperations(base, [{ ...line, words: { first: 0, last: 13, text: 'hips tug, the arm, the arm tugs, the racket tip, and the racket tip drags' } }], { words }), /say "hips tug, .* tip", not/);
  // the first "the arm," out of the row as it stands: from the middle of the pause after "tug," to the middle of the pause before "the arm tugs,"
  const kept = applyEditOperations(base, [{ op: 'remove-narration-range', row: 1, words: { first: 2, last: 3, text: 'the arm,' }, why: 'The repeated words.' }], { words }).edl.audio_graph.narration;
  const [head, tail] = [kept[1], kept[2]];
  assert.ok(Math.abs(head.recording.in + (head.out - head.in) - (12.76 + 13.32) / 2) < 1e-6, 'the head stops in the pause after "tug,"');
  assert.ok(Math.abs(tail.recording.in - (13.7 + 13.76) / 2) < 1e-6, 'the tail starts in the pause before "the arm tugs,"');
  assert.ok(Math.abs(tail.start - (11.8333 + (13.7 + 13.76) / 2 - 12.055)) < 1e-6, 'the tail plays where it played');
});

test('a wrong identity, unknown span or field, missing why, a span named twice or a changed prior edit refuse before anything is written', t => {
  const at = opsFolder(t), base = savedEdit(at), clip = media(at, 'x.mp4', 'x');
  const refuses = (ops, pattern) => assert.throws(() => applyEditOperations(base, ops), pattern);
  refuses([{ op: 'replace-source', span: '02', source: clip.path, identity: '1f:' + 'a'.repeat(64), why: 'w' }], /not the file its identity names/);
  refuses([{ op: 'replace-source', span: '09', source: clip.path, identity: clip.identity, why: 'w' }], /does not have/);
  refuses([{ op: 'change-framing', span: '02', crop: { w: 1 }, command: 'rm', why: 'w' }], /unsupported fields/);
  refuses([{ op: 'change-framing', span: '02', crop: { w: 1 } }], /needs why/);
  refuses([{ op: 'change-framing', span: '02', crop: { w: 1 }, why: 'a' }, { op: 'replace-source', span: '02', source: clip.path, identity: clip.identity, why: 'b' }], /more than one operation/);
  refuses([{ op: 're-render-everything', why: 'w' }], /must be one of/);
  refuses([{ op: 'stack', span: '01', position: 'above', clip: { source: clip.path, identity: clip.identity }, from: 1, to: 9, align: ALIGN, why: 'w' }], /range inside span/);
  refuses([{ op: 'replace-source', span: '02', source: clip.path, identity: clip.identity, in: 0, out: 3, why: 'w' }], /keeps its 45 frames/);
  const baseFile = join(at, 'prior.json'), out = join(at, 'out'), ops = join(at, 'ops.json');
  writeFileSync(baseFile, JSON.stringify(base));
  writeFileSync(ops, JSON.stringify({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: makeHashCodeHexFromBytes(Buffer.from('older')) }, ops: [{ op: 'change-framing', span: '02', crop: { w: 1 }, why: 'w' }] }));
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out }), /prior edit changed/);
  assert.equal(existsSync(join(out, 'edit.json')), false);
});

test('change-grade sets the grade chain of a clip span or of one cell of a split, and nothing else', t => {
  const at = opsFolder(t), base = savedEdit(at);
  const LUT = 'format=gbrp16le,lut3d=file=grade/look.cube';
  base.spine.segments[1].grade = LUT;
  base.spine.segments.splice(0, 1, { id: '01:stacked', kind: 'split', layout: 'v', duration: 2, frames: 60, speed: 0.5,
    sources: [{ source: join(at, 'top.mp4'), in: 1, out: 2, grade: 'hue=s=0' }, { source: join(at, 'a.mp4'), in: 0, out: 1, grade: LUT }] });
  // a clip span: the cut's LUT chain stays, the adjustment is laid after it
  const clip = applyEditOperations(base, [{ op: 'change-grade', span: '02', grade: `${LUT},hue=h=6`, why: 'Skin hue into the format range.' }]);
  assert.equal(clip.edl.spine.segments[1].grade, `${LUT},hue=h=6`);
  assert.deepEqual({ ...clip.edl.spine.segments[1], grade: LUT }, base.spine.segments[1], 'only the grade changed');
  assert.deepEqual(clip.changes.map(change => [change.op, change.target]), [['change-grade', { span: '02' }]]);
  // one cell of a split: the other cell and the split's timing stay the same bytes
  const cell = applyEditOperations(base, [{ op: 'change-grade', span: '01:stacked', cell: 1, grade: `${LUT},hue=h=6`, why: 'Skin hue into the format range.' }]).edl.spine.segments[0];
  assert.equal(cell.sources[1].grade, `${LUT},hue=h=6`);
  assert.deepEqual(cell.sources[0], base.spine.segments[0].sources[0]);
  assert.deepEqual({ ...cell, sources: base.spine.segments[0].sources }, base.spine.segments[0]);
  // null removes it
  assert.equal(Object.hasOwn(applyEditOperations(base, [{ op: 'change-grade', span: '02', grade: null, why: 'w' }]).edl.spine.segments[1], 'grade'), false);
  const refuses = (ops, pattern) => assert.throws(() => applyEditOperations(base, ops), pattern);
  refuses([{ op: 'change-grade', span: '02', grade: LUT, why: 'w' }], /changes nothing in the grade of span 02/);
  refuses([{ op: 'change-grade', span: '03', grade: null, why: 'w' }], /changes nothing/);
  refuses([{ op: 'change-grade', span: '02', grade: { hue: 6 }, why: 'w' }], /must be the filter chain/);
  refuses([{ op: 'change-grade', span: '02', grade: ' ', why: 'w' }], /must be the filter chain/);
  refuses([{ op: 'change-grade', span: '01:stacked', grade: LUT, why: 'w' }], /is a split; name the cell/);
  refuses([{ op: 'change-grade', span: '01:stacked', cell: 2, grade: LUT, why: 'w' }], /must be a cell of span 01:stacked \(0 to 1\)/);
  refuses([{ op: 'change-grade', span: '02', cell: 0, grade: LUT, why: 'w' }], /names a cell of a split; span 02 is clip/);
  refuses([{ op: 'change-grade', span: '02', grade: 'hue=h=6', crop: { w: 1 }, why: 'w' }], /unsupported fields/);
});

/** The person's render-check limits as far as a render reads them: the seen minimums and how a slowed stretch is told. */
function seenLimits(at) {
  const file = join(at, 'limits.json');
  writeFileSync(file, JSON.stringify({ seen: { shot: 0.5, insert: 1, freeze: 1, slow: 1, graphic: 1, text: 1.5 }, dwell: { slow_below: 0.95, tolerance_s: 0.15 } }));
  return file;
}

/** A 3-span vertical fixture at `size` whose first span the operations stack a clip over, with its operations file. A render is
 * measured against seenLimits unless it names its own limits; image_overlays are laid on the prior edit. */
function renderFixture(t, { size = [90, 160], render, name = 'out', image_overlays, script, voice: said }) {
  const at = opsFolder(t);
  render = render && { limits: seenLimits(at), ...render };
  const make = (file, args) => { execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, join(at, file)]); return { path: join(at, file), identity: identityOfFile(join(at, file)) }; };
  const clip = color => make(`${color}.mp4`, ['-f', 'lavfi', '-i', `color=c=${color}:s=${size[0]}x${size[1]}:r=30:d=1`, '-pix_fmt', 'yuv420p']);
  const [red, green, blue, top] = ['red', 'green', 'blue', 'white'].map(clip);
  const voice = said ? said(at, make) : make('voice.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.5']);
  const base = { encode: { width: size[0], height: size[1], fps: '30/1', crf: 30, preset: 'ultrafast' },
    spine: { segments: [span('01', red.path, 30), span('02', green.path, 30), span('03', blue.path, 30)] },
    audio_graph: { narration: [{ artifact: voice.path, start: 0, name: 'tone' }] },
    ...(image_overlays ? { image_overlays: image_overlays.map(o => ({ ...o, image_path: make(o.image_path.split('/').pop(), ['-f', 'lavfi', '-i', 'color=c=red:s=16x16', '-frames:v', '1']).path })),
      safe_zone: { x0: 0, x1: size[0], y0: 0, y1: size[1], frame: { width: size[0], height: size[1] }, rows: ['test-fixture-whole-frame'] } } : {}) };
  const baseFile = join(at, 'prior-edit.json'), ops = join(at, 'ops.json');
  writeFileSync(baseFile, JSON.stringify(base));
  if (script) writeFileSync(join(at, 'script.json'), JSON.stringify({ lines: script }));
  writeFileSync(ops, JSON.stringify(askedFor({ version: 1, piece: 'fixture-piece', kind: 'Video', render, ...(script ? { script: join(at, 'script.json') } : {}),
    base: { edl: baseFile, edl_identity: identityOfFile(baseFile) },
    ops: [{ op: 'stack', span: '03', position: 'above', clip: { source: top.path, identity: top.identity }, align: { ...ALIGN, search: [0, 1] }, why: 'Stack a clip over span 3 only.' }] })));
  return { at, result: continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out: join(at, name), ...contacts(top.path, 0.5, 0.5) }) };
}

test('an edit that shows a picture too briefly to see is refused before anything renders, and a render names the limits it met', { timeout: 180000 }, t => {
  // Dec 9 2026: v26 laid two arrows over its slowed contact for 0.4 s; seeing a graphic needs the limits' seen.graphic (1 s)
  const arrow = { image_path: '/marks/arrow-red-up.png', x: 10, y: 10, start: 1.0666667, end: 1.4666667 };
  assert.throws(() => renderFixture(t, { render: { workshop: WORKSHOP }, image_overlays: [arrow], name: 'brief' }),
    /too briefly to see: graphic arrow-red-up\.png laid over the cut for 0\.40 s at 1\.07 s \(a graphic needs 1 s\)/);
  const { at, result } = renderFixture(t, { render: { workshop: WORKSHOP }, image_overlays: [{ ...arrow, end: 2.3 }] });
  assert.equal(result.status, 'preview_rendered');
  assert.equal(result.render_limits.identity, identityOfFile(join(at, 'limits.json')));
  assert.deepEqual(result.shown.map(x => [x.kind, x.id, x.short]), [['graphic', 'arrow-red-up.png', false]]);
  assert.equal(existsSync(join(at, 'brief', 'preview.mp4')), false);
});

// The render check's limits with the words check (its sections: analysis, word_clip with the word timer's model, final_words with the
// person's spoken forms, none here).
function wordLimits(at) {
  const file = join(at, 'word-limits.json');
  writeFileSync(file, JSON.stringify({ seen: { shot: 0.5, insert: 1, freeze: 1, slow: 1, graphic: 1, text: 1.5 }, dwell: { slow_below: 0.95, tolerance_s: 0.15 },
    analysis: { width: 192, height: 108, overlay_width: 480, overlay_height: 270 }, word_clip: { whisper_model: 'auto', spelling_fixes: {} },
    final_words: { max_differences: 0, spoken_forms: {} } }));
  return file;
}
const SAY = (() => { try { execFileSync('which', ['say']); return true; } catch { return false; } })();

test('a render with a known script is heard against it after apply: a cut that does not say its words is refused, nothing kept', { timeout: 300000 }, t => {
  // Brian, Dec 9 2026: the v30 cut said "drag" for "drags"; the continuation now hears every render whose script is known
  const limits = at => wordLimits(at);
  assert.throws(() => renderFixture(t, { render: { workshop: WORKSHOP, limits: limits(opsFolder(t)) }, script: ['Part one of three.'] }),
    /The cut does not say its script: "part" not said/);
});

test('a render that says its script is kept with the words check in its receipt', { timeout: 300000, skip: SAY ? false : 'no say command on this computer to speak the line' }, t => {
  const spoken = (at, make) => {
    execFileSync('say', ['-o', join(at, 'spoken.aiff'), 'Part one of three.']);
    return make('voice.wav', ['-i', join(at, 'spoken.aiff'), '-ar', '48000']);
  };
  const { result } = renderFixture(t, { render: { workshop: WORKSHOP, limits: wordLimits(opsFolder(t)) }, script: ['Part one of three.'], voice: spoken });
  assert.equal(result.status, 'preview_rendered');
  assert.equal(result.final_words.verdict, 'PASS');
});

test('a render that names no limits is refused: what it shows would never be measured', t => {
  assert.throws(() => renderFixture(t, { render: { workshop: WORKSHOP, limits: undefined } }), /operations\.render\.limits/);
});

test('render with final: true renders the cut at the edit\'s own size and names it by identity in made', { timeout: 180000 }, t => {
  const { result } = renderFixture(t, { render: { workshop: WORKSHOP, final: true } });
  assert.equal(result.status, 'rendered');
  assert.equal(result.rendered.role, 'final');
  assert.equal(result.rendered.identity, identityOfFile(result.rendered.file));
  assert.deepEqual(result.made, [{ file_identity: result.rendered.identity, kind: 'Video', piece: 'fixture-piece' }]);
  assert.equal(result.rendered.measured.width, 90);
  assert.ok(Math.abs(result.rendered.measured.duration_seconds - 3) < 0.1);
  assert.deepEqual(result.carried_over.spans.map(row => row.span), ['01', '02']);
});

test('render by default makes a preview: 540 rows at most, no more than 2 Mbps, nothing handed on to keep', { timeout: 180000 }, t => {
  const { result } = renderFixture(t, { size: [1080, 1920], render: { workshop: WORKSHOP } });
  assert.equal(result.status, 'preview_rendered');
  assert.equal(result.rendered.role, 'preview');
  assert.match(result.rendered.file, /preview\.mp4$/);
  assert.equal(result.rendered.measured.height, 540);
  assert.equal(result.rendered.measured.width, 304);
  assert.equal(result.rendered.measured.preview, true);
  assert.ok(result.rendered.measured.mbps <= 2, `${result.rendered.measured.mbps} Mbps`);
  assert.deepEqual(result.made, []);
  assert.equal(result.rendered.edl_identity, result.edl.identity);
  assert.equal(result.render_workshop, WORKSHOP);
});

test('render-final renders the saved edit of an accepted preview once, at the edit\'s own size, and refuses a changed edit or a second run', { timeout: 240000 }, t => {
  const { at, result } = renderFixture(t, { size: [180, 320], render: { workshop: WORKSHOP } });
  const finalOut = join(at, 'accepted');
  const done = renderFinalOfRevision({ receiptFile: result.receipt, out: finalOut });
  assert.equal(done.protocol, 'cut-render-final/1');
  assert.equal(done.rendered.role, 'final');
  assert.equal(done.rendered.measured.width, 180);
  assert.equal(done.rendered.measured.height, 320);
  assert.deepEqual(done.made, [{ file_identity: done.rendered.identity, kind: 'Video', piece: 'fixture-piece' }]);
  assert.equal(done.rendered.edl_identity, result.edl.identity);
  assert.throws(() => renderFinalOfRevision({ receiptFile: result.receipt, out: finalOut }), /already holds a final render receipt/);
  writeFileSync(result.edl.file, '{}');
  assert.throws(() => renderFinalOfRevision({ receiptFile: result.receipt, out: join(at, 'again') }), /edit changed/);
});

test('an accept after 540p reviews and one full render passes the four facts of the rule; an earlier full render counts and fails it', { timeout: 300000 }, t => {
  const { at, result } = renderFixture(t, { size: [360, 640], render: { workshop: WORKSHOP } });
  const before = Date.now() / 1000;
  const done = renderFinalOfRevision({ receiptFile: result.receipt, out: join(at, 'accepted') });
  const facts = done.accept;
  assert.equal(facts.full_render_count, 1);
  assert.equal(facts.largest_review_height, 540);
  assert.ok(facts.accepted_at_s >= before - 1 && facts.first_full_render_at_s >= facts.accepted_at_s, JSON.stringify(facts));
  // the person looked at a full-size revision before, and at the 540p one now: two full renders, so the rule fails
  const earlier = renderFixture(t, { size: [360, 640], render: { workshop: WORKSHOP, final: true }, name: 'earlier' });
  const job = join(at, 'accept-job.json');
  writeFileSync(job, JSON.stringify({ version: 1, receipt: result.receipt, reviewed: [earlier.result.receipt], accepted_at_s: before - 5 }));
  const twice = renderFinalOfRevision({ receiptFile: job, out: join(at, 'accepted-twice') }).accept;
  assert.equal(twice.full_render_count, 2);
  assert.equal(twice.accepted_at_s, before - 5);
  assert.ok(twice.first_full_render_at_s >= Date.parse(earlier.result.applied_at) / 1000 - 1);
  assert.equal(twice.largest_review_height, 540);
});

test('an accept job refuses a time after now, another piece\'s receipt and an unknown field', t => {
  const { at, result } = renderFixture(t, { render: { workshop: WORKSHOP } });
  const job = (body, name) => { const file = join(at, name); writeFileSync(file, JSON.stringify({ version: 1, receipt: result.receipt, ...body })); return file; };
  assert.throws(() => renderFinalOfRevision({ receiptFile: job({ accepted_at_s: Date.now() / 1000 + 3600 }, 'late.json'), out: join(at, 'o1') }), /later than now/);
  assert.throws(() => renderFinalOfRevision({ receiptFile: job({ approved: true }, 'extra.json'), out: join(at, 'o2') }), /unsupported fields/);
  const other = JSON.parse(readFileSync(result.receipt, 'utf8'));
  writeFileSync(join(at, 'other.json'), JSON.stringify({ ...other, piece: 'another-piece' }));
  assert.throws(() => renderFinalOfRevision({ receiptFile: job({ reviewed: [join(at, 'other.json')] }, 'mix.json'), out: join(at, 'o3') }), /not a revision receipt of the piece/);
});

test('render-final refuses a receipt of a revision that rendered nothing to name a Workshop', t => {
  const at = opsFolder(t);
  const base = savedEdit(at), ops = join(at, 'ops.json'), baseFile = join(at, 'prior-edit.json');
  writeFileSync(baseFile, JSON.stringify(base));
  const first = base.spine.segments[0];
  writeFileSync(ops, JSON.stringify(askedFor({ version: 1, piece: 'p', kind: 'Video', base: { edl: baseFile, edl_identity: identityOfFile(baseFile) }, ops: [{ op: 'change-framing', span: first.id, framing: { layout: 'crop-to-fill' }, why: 'w' }] })));
  const result = continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out: join(at, 'out') });
  assert.equal(result.status, 'edit_written');
  assert.throws(() => renderFinalOfRevision({ receiptFile: result.receipt, out: join(at, 'final') }), /named a Workshop to render with/);
});

// ---- replace-overlay -------------------------------------------------------------------------------------------------
const twoOverlays = at => {
  const base = savedEdit(at);
  base.video_overlays = [{ source_path: media(at, 'overlay.mov', 'old captions').path, start: 0 }, { source_path: media(at, 'badge.mov', 'badge').path, start: 2 }];
  return base;
};
/** The clip geometry of a cut that fills the frame, as clip_geometry.py writes it, for an operation that draws captions. */
const wholeFrame = edl => ({ frame: { width: edl.encode?.width ?? 1080, height: edl.encode?.height ?? 1920 }, clips: [{ id: 'whole', at: 0, secs: 7.5, output: { x: 0, y: 0, w: 1080, h: 1920 } }] });
const captionLine = (extra = {}) => ({ id: 'cap', type: 'boxed_words', text: 'Do you swing hard', times: [0.1, 0.4, 0.8, 1.2], ends: [0.4, 0.8, 1.2, 1.6], out: 2, ...extra });
/** A Workshop whose overlay renderer writes one file, records what made it and answers as the real one does. */
function overlayWorkshop(at, body = 'new captions') {
  const entry = join(at, 'workshop/tools/render-a-motion-graphics-overlay/do-work/render_a_motion_graphics_overlay.py');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, `import json, os, sys\nsys.path.insert(0, ${JSON.stringify(CONTENT_IDENTITY)})\nfrom made_from import identity_of_bytes, record_made_from\ntext = sys.stdin.read()\nreq = json.loads(text)\nos.makedirs(req["out"], exist_ok=True)\nopen(os.path.join(req["out"], "overlay.mov"), "w").write(${JSON.stringify(body)} + str(len(req["spec"]["events"])))\nrecord_made_from(os.path.join(req["out"], "overlay.mov"), tool="tool:render-a-motion-graphics-overlay", recipe=identity_of_bytes(text.encode()))\nprint(json.dumps({"result": {"id": req["spec"]["id"], "overlay": os.path.join(req["out"], "overlay.mov")}}))\n`);
  return join(at, 'workshop');
}
function captionRequest(at, events = [captionLine()], spec = {}) {
  const file = join(at, 'overlay-request.json');
  writeFileSync(file, JSON.stringify({ assets: at, root: at, settings: {}, spec: { id: 'v25', duration_s: 7.5, events, ...spec } }, null, 2));
  return { request: file, request_identity: makeHashCodeHexFromBytes(readFileSync(file)) };
}

test('replace-overlay with a file changes only the overlay it names; the other overlay, spans and narration stay the same bytes', t => {
  const at = opsFolder(t), base = twoOverlays(at), fresh = media(at, 'fresh.mov', 'fresh captions');
  const was = identityOfFile(base.video_overlays[0].source_path);
  const { edl, changes, carried_over } = applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, was_identity: was, artifact: fresh.path, artifact_identity: fresh.identity, why: 'Captions say the corrected words.' }]);
  assert.deepEqual(edl.video_overlays[0], { source_path: fresh.path, start: 0 });
  assert.equal(textOf(edl.video_overlays[1]), textOf(base.video_overlays[1]));
  assert.equal(textOf(edl.spine), textOf(base.spine));
  assert.equal(textOf(edl.audio_graph), textOf(base.audio_graph));
  assert.deepEqual(carried_over.overlays, [{ overlay: 1, identity: identityOfEntry(base.video_overlays[1]) }]);
  assert.deepEqual(changes[0].overlay_identity, { before: was, after: fresh.identity });
  assert.equal(changes[0].why, 'Captions say the corrected words.');
  assert.equal(changes[0].before.source_path, base.video_overlays[0].source_path);
});

// Dec 17 2026 (version 1f:ce8c8eb797f of a short, its change 5): a replace-overlay moved a caption layer
// {start 0, end 18.5} to start 20.833333 and kept end 18.5, so the layer was never shown and every overlay check read "captions
// never shown". No overlay operation may leave an entry that ends at or before it starts; replace-overlay takes `end` to repair one.
test('replace-overlay refuses to leave an overlay that ends before it starts, and end repairs a layer moved past its own end', t => {
  const at = opsFolder(t), base = twoOverlays(at), same = media(at, 'same.mov', 'old captions');
  base.video_overlays[0].end = 5;
  assert.throws(() => applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, artifact: same.path, artifact_identity: same.identity, start: 6, why: 'Moved after the hook.' }]),
    /from 6 s to 5 s, which is never shown/);
  const { edl } = applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, artifact: same.path, artifact_identity: same.identity, start: 2, end: 7, why: 'Back on its words, 2 s later with them.' }]);
  assert.deepEqual(edl.video_overlays[0], { source_path: same.path, start: 2, end: 7 });
  assert.equal(textOf(edl.video_overlays[1]), textOf(base.video_overlays[1]));
  assert.throws(() => applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, artifact: same.path, artifact_identity: same.identity, end: 'soon', why: 'x' }]), /end/);
});

test('add-overlay takes an end and refuses one that is not after its start', t => {
  const at = opsFolder(t), base = twoOverlays(at), card = media(at, 'card.mov', 'card');
  assert.throws(() => applyEditOperations(base, [{ op: 'add-overlay', artifact: card.path, artifact_identity: card.identity, start: 3, end: 3, why: 'A card.' }]),
    /never shown/);
  const { edl } = applyEditOperations(base, [{ op: 'add-overlay', artifact: card.path, artifact_identity: card.identity, start: 3, end: 5, why: 'A card.' }]);
  assert.deepEqual(edl.video_overlays.at(-1), { source_path: card.path, start: 3, end: 5 });
});

// Dec 17 2026 (the same change 5 of 1f:ce8c8eb797f): its why says "The cut has no operation that removes an overlay entry", so the
// retired captions were hidden by starting them past their own end. remove-overlay takes the entry out, by its file's identity.
test('remove-overlay takes out the overlay whose file it names, keeps every other one, and numbers later overlays as the prior edit did', t => {
  const at = opsFolder(t), base = twoOverlays(at), was = identityOfFile(base.video_overlays[0].source_path), fresh = media(at, 'fresh.mov', 'fresh badge');
  Object.assign(base.video_overlays[0], { start: 20.833333, end: 18.5 });
  const remove = { op: 'remove-overlay', overlay: 0, was_identity: was, why: 'The old captions leave the cut; overlay 1 plays their redraw.' };
  const { edl, changes, carried_over } = applyEditOperations(base, [remove]);
  assert.deepEqual(edl.video_overlays, [base.video_overlays[1]]);
  assert.deepEqual(changes[0].target, { overlay: 0, removed: true });
  assert.equal(partOfChange(changes[0]), 'overlay 0');
  assert.deepEqual(carried_over.overlays.map(row => row.overlay), [1]);
  // the overlay now at 0 is the prior edit's overlay 1, and is named so
  const both = applyEditOperations(base, [remove, { op: 'replace-overlay', overlay: 0, artifact: fresh.path, artifact_identity: fresh.identity, why: 'A new badge.' }]);
  assert.deepEqual(both.changes.map(partOfChange), ['overlay 0', 'overlay 1']);
  assert.deepEqual(both.edl.video_overlays, [{ source_path: fresh.path, start: 2 }]);
  assert.throws(() => applyEditOperations(base, [{ ...remove, was_identity: identityOfFile(base.video_overlays[1].source_path) }]), /not the 1f:/);
  assert.throws(() => applyEditOperations(base, [{ op: 'remove-overlay', overlay: 0, why: 'x' }]), /needs was_identity/);
  // an overlay this batch adds is left out by leaving out its add-overlay
  const card = media(at, 'card.mov', 'card');
  assert.throws(() => applyEditOperations(base, [{ op: 'add-overlay', artifact: card.path, artifact_identity: card.identity, start: 3, why: 'A card.' }, { op: 'remove-overlay', overlay: 2, was_identity: card.identity, why: 'x' }]), /added by this batch/);
  // a version read through Files holds its overlay files by name: the identity it holds is the file's, with no copy on this computer
  const held = { ...base, video_overlays: [{ source_path: 'assets/kept/captions.mov', start: 0 }, base.video_overlays[1]] };
  const resolveFile = Object.assign(() => 'http://stream/assets/kept/captions.mov', { identityOf: name => name === 'assets/kept/captions.mov' ? was : null });
  assert.deepEqual(applyEditOperations(held, [remove], { resolveFile }).edl.video_overlays, [base.video_overlays[1]]);
  assert.throws(() => applyEditOperations(held, [{ ...remove, was_identity: fresh.identity }], { resolveFile }), /not the 1f:/);
  // an overlay that leaves with no operation naming it is refused
  assert.throws(() => carriedOver(base, { ...base, video_overlays: [base.video_overlays[1]] }, new Set(), new Set()), /different number of video overlays/);
});

test('replace-overlay with captions draws them with the Workshop overlay renderer from a pinned request and records every identity', t => {
  const at = opsFolder(t), base = twoOverlays(at), workshop = overlayWorkshop(at), out = join(at, 'out');
  const baseFile = join(at, 'prior.json'), ops = join(at, 'ops.json');
  writeFileSync(baseFile, JSON.stringify(base));
  writeFileSync(ops, JSON.stringify(askedFor({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: makeHashCodeHexFromBytes(readFileSync(baseFile)) },
    ops: [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'The hook words changed.' }] })));
  const result = continueByOperations({ heldInFiles: heldByFiles, operationsFile: ops, out, geometryOf: wholeFrame });
  const written = JSON.parse(readFileSync(result.edl.file, 'utf8'));
  assert.equal(written.video_overlays[0].source_path, join(out, 'overlay-0/drawn/overlay.mov'));
  assert.deepEqual(Object.keys(written.video_overlays[0]), ['source_path', 'start']);
  assert.equal(textOf(written.video_overlays[1]), textOf(base.video_overlays[1]));
  const change = result.changes[0];
  assert.equal(change.overlay_identity.after, identityOfFile(written.video_overlays[0].source_path));
  assert.equal(change.captions.request.identity, makeHashCodeHexFromBytes(readFileSync(join(at, 'overlay-request.json'))));
  assert.equal(change.captions.renderer.identity, identityOfFile(join(workshop, 'tools/render-a-motion-graphics-overlay/do-work/render_a_motion_graphics_overlay.py')));
  assert.deepEqual(result.carried_over.overlays.map(row => row.overlay), [1]);
  assert.equal(result.approved, false);
});

test('the drawn overlay carries the made-from record its renderer wrote, with no declaration by anyone', t => {
  const at = opsFolder(t), base = twoOverlays(at), workshop = overlayWorkshop(at), out = join(at, 'out');
  const baseFile = join(at, 'prior.json'), ops = join(at, 'ops.json');
  writeFileSync(baseFile, JSON.stringify(base));
  writeFileSync(ops, JSON.stringify(askedFor({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: makeHashCodeHexFromBytes(readFileSync(baseFile)) },
    ops: [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'The hook words changed.' }] })));
  const asked = [];
  const result = continueByOperations({ heldInFiles: identity => { asked.push(identity); return false; }, operationsFile: ops, out, geometryOf: wholeFrame });
  const drawn = JSON.parse(readFileSync(result.edl.file, 'utf8')).video_overlays[0].source_path;
  assert.equal(readMadeFrom(drawn).tool, 'tool:render-a-motion-graphics-overlay');
  assert.deepEqual(asked, [], 'a source a tool made is let in from its record; Files is not asked');
});

test('a source brought into an edit with no made-from record and not in Files is refused by name when it is applied', t => {
  const at = opsFolder(t), base = twoOverlays(at), out = join(at, 'out');
  const handMade = media(at, 'hand-made.mov', 'drawn by hand'), madeByATool = media(at, 'made-by-a-tool.mov', 'a tool made this');
  recordMadeFrom(madeByATool.path, { tool: 'tool:render-a-motion-graphics-overlay', recipe: '1f:' + 'e'.repeat(64) });
  const baseFile = join(at, 'prior.json');
  writeFileSync(baseFile, JSON.stringify(base));
  const batchOf = (artifact, name) => {
    const ops = join(at, `${name}.json`);
    writeFileSync(ops, JSON.stringify(askedFor({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: makeHashCodeHexFromBytes(readFileSync(baseFile)) },
      ops: [{ op: 'replace-overlay', overlay: 0, was_identity: identityOfFile(base.video_overlays[0].source_path), artifact: artifact.path, artifact_identity: artifact.identity, why: 'w' }] })));
    return ops;
  };
  const notInFiles = () => false;
  assert.throws(() => continueByOperations({ heldInFiles: notInFiles, operationsFile: batchOf(handMade, 'hand'), out }),
    /hand-made\.mov \(1f:[0-9a-f]{64}\): neither made by a tool .* nor an original in Files/);
  assert.equal(existsSync(join(out, 'edit.json')), false, 'nothing was applied');
  const recorded = continueByOperations({ heldInFiles: notInFiles, operationsFile: batchOf(madeByATool, 'tool'), out: join(at, 'out-tool') });
  assert.equal(JSON.parse(readFileSync(recorded.edl.file, 'utf8')).video_overlays[0].source_path, madeByATool.path);
  const original = continueByOperations({ heldInFiles: identity => identity === handMade.identity, operationsFile: batchOf(handMade, 'held'), out: join(at, 'out-held') });
  assert.equal(JSON.parse(readFileSync(original.edl.file, 'utf8')).video_overlays[0].source_path, handMade.path, 'an original Files holds is let in');
});

test('replace-overlay refuses captions with words without times, a spec longer than the cut, and a changed request', t => {
  const at = opsFolder(t), base = twoOverlays(at), workshop = overlayWorkshop(at);
  const draw = (events, spec, request = captionRequest(at, events, spec)) => applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...request }, why: 'w' }], { out: join(at, 'drawn'), geometryOf: wholeFrame });
  assert.throws(() => draw([captionLine({ times: [0.1, 0.4] })]), /time each of its words/);
  assert.throws(() => draw([captionLine({ out: 9 })]), /ends after the cut/);
  assert.throws(() => draw([captionLine()], { duration_s: 12 }), /the spec lasts 12 s from 0 s, past the cut's 7.5 s/);
  assert.throws(() => draw([]), /spec.events is empty/);
  const request = captionRequest(at);
  writeFileSync(join(at, 'overlay-request.json'), '{"changed": true}');
  assert.throws(() => draw(null, null, request), /not the file its identity names/);
  assert.throws(() => applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'w' }]), /needs an output folder/);
  assert.equal(existsSync(join(at, 'drawn')), false);
});

/** An end card as the project draws it: a soft backing that ends at its out and two lines of words that end at their until, no caption. */
const endCard = (extra = {}) => [
  { type: 'soft_backing', id: 'end-card-backing', box: [150, 936, 750, 1104], alpha: 0.42, feather: 56, at: 0, out: 2.5, fade_s: 0.2 },
  { type: 'wordtext', id: 'end-card-site', text: 'ethosschooloftennis.com', font: 'text_semibold', size: 48, colour: 'white', pos: [146, 950], at: 0, until: 2.5, sound: null, ...extra },
  { type: 'wordtext', id: 'end-card-book', text: 'Book a call', font: 'display_bold', size: 56, colour: 'white', pos: [292, 1022], at: 0, until: 2.5, sound: null }];

test('replace-overlay draws any pinned overlay request through the captions route: an end card with no caption passes, and an event that ends after the cut is refused', t => {
  const at = opsFolder(t), base = twoOverlays(at), workshop = overlayWorkshop(at, 'end card');
  const replace = (events, spec, context) => applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, start: 5, captions: { workshop, ...captionRequest(at, events, { duration_s: 2.5, ...spec }) }, why: 'w' }], context);
  const dry = replace(endCard(), {}, { dryRun: true });
  assert.equal(dry.changes[0].captions.drawn, null, 'a dry run draws nothing');
  assert.equal(dry.edl.video_overlays[0].start, 5);
  const drawn = replace(endCard(), {}, { out: join(at, 'drawn'), geometryOf: wholeFrame });
  assert.equal(readFileSync(drawn.edl.video_overlays[0].source_path, 'utf8'), 'end card3', 'the renderer is handed every event of the request');
  assert.throws(() => replace(endCard({ until: 9 }), {}, { dryRun: true }), /event end-card-site ends after the cut \(7.5 s\)/);
  assert.throws(() => replace([endCard()[0], { ...endCard()[1], until: 'later' }], {}, { dryRun: true }), /event end-card-site ends after the cut/);
  assert.throws(() => replace([{ ...endCard()[0], out: 8 }], {}, { dryRun: true }), /event end-card-backing ends after the cut/);
  assert.throws(() => replace(endCard(), { duration_s: 3 }, { dryRun: true }), /the spec lasts 3 s from 5 s, past the cut's 7.5 s/);
  assert.throws(() => replace(['not an event'], {}, { dryRun: true }), /holds an entry that is not an event/);
});

test('replace-overlay draws a layer for where it sits on the cut: from its start (given, else the entry\'s), lasting the entry\'s end when it names one', t => {
  const at = opsFolder(t), base = twoOverlays(at), workshop = overlayWorkshop(at, 'layer');
  base.video_overlays[0].end = 4;
  const replace = (overlay, events, spec, extra = {}) => applyEditOperations(base, [{ op: 'replace-overlay', overlay, ...extra, captions: { workshop, ...captionRequest(at, events, spec) }, why: 'w' }], { out: join(at, `drawn-${overlay}-${extra.start ?? 'kept'}-${spec.duration_s}`), geometryOf: wholeFrame });
  const sentOf = (overlay, extra, duration) => JSON.parse(readFileSync(join(at, `drawn-${overlay}-${extra.start ?? 'kept'}-${duration}/overlay-0/overlay-request.json`), 'utf8')).spec;
  replace(0, [captionLine()], { duration_s: 4 });
  assert.equal(sentOf(0, {}, 4).geometry_at_s, 0, 'a layer from 0 to 4 s is drawn from 0 s');
  assert.throws(() => replace(0, [captionLine()], { duration_s: 7.5 }), /the spec lasts 7.5 s, its layer \(0-4 s\) 4 s/);
  assert.throws(() => replace(0, [captionLine({ out: 4.5 })], { duration_s: 4 }), /caption cap ends after its layer \(0-4 s\)/);
  replace(1, endCard(), { duration_s: 2.5 });
  assert.equal(sentOf(1, {}, 2.5).geometry_at_s, 2, 'the entry\'s own start places the layer when no start is given');
  replace(1, endCard(), { duration_s: 2.5 }, { start: 5 });
  assert.equal(sentOf(1, { start: 5 }, 2.5).geometry_at_s, 5, 'a start given places the layer there');
  assert.throws(() => replace(1, endCard(), { duration_s: 2.5 }, { start: 5.5 }), /event end-card-backing ends after the cut \(7.5 s\)/);
});

test('add-overlay draws an end card from its start and refuses one whose words end after what is left of the cut', t => {
  const at = opsFolder(t), base = twoOverlays(at), workshop = overlayWorkshop(at, 'end card');
  const add = (events, start, spec = { duration_s: 2.5 }) => applyEditOperations(base, [{ op: 'add-overlay', start, captions: { workshop, ...captionRequest(at, events, spec) }, why: 'w' }], { dryRun: true });
  assert.equal(add(endCard(), 5).edl.video_overlays.at(-1).start, 5);
  assert.throws(() => add(endCard(), 5.5, { duration_s: 1.5 }), /event end-card-backing ends after the cut/);
});

test('captions are drawn with the edit\'s clip geometry as it stands, and from where an added layer starts on the cut', t => {
  const at = opsFolder(t), base = twoOverlays(at), workshop = overlayWorkshop(at);
  const seen = [];
  const geometryOf = (edl, out) => { seen.push(edl.spine.segments.length); return { ...wholeFrame(edl), out }; };
  applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'w' }], { out: join(at, 'whole'), geometryOf });
  const whole = JSON.parse(readFileSync(join(at, 'whole/overlay-0/overlay-request.json'), 'utf8')).spec;
  assert.deepEqual([whole.geometry.out, whole.geometry_at_s], [join(at, 'whole/overlay-0/geometry.json'), 0]);
  applyEditOperations(base, [{ op: 'add-overlay', start: 5, captions: { workshop, ...captionRequest(at, [captionLine()], { duration_s: 2.5 }) }, why: 'w' }], { out: join(at, 'part'), geometryOf });
  assert.equal(JSON.parse(readFileSync(join(at, 'part/overlay-0/overlay-request.json'), 'utf8')).spec.geometry_at_s, 5);
  assert.deepEqual(seen, [base.spine.segments.length, base.spine.segments.length]);
  assert.throws(() => applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'w' }], { out: join(at, 'unread') }),
    /no reader of the edit's files was given/);
});

test('replace-overlay hands the renderer the edit\'s safe_zone as spec.safe_zone, and refuses a request that carries a different zone', t => {
  const at = opsFolder(t), workshop = overlayWorkshop(at);
  const zone = { x0: 120, x1: 780, y0: 288, y1: 1130, frame: { width: 1080, height: 1920 }, rows: ['thing:trillion_x_pursuits:safe_zone:all-vertical-platforms'] };
  const base = { ...twoOverlays(at), safe_zone: zone };
  applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'w' }], { out: join(at, 'drawn'), geometryOf: wholeFrame });
  const sent = JSON.parse(readFileSync(join(at, 'drawn/overlay-0/overlay-request.json'), 'utf8'));
  assert.deepEqual(sent.spec.safe_zone, zone, 'the captions are placed in the edit\'s own zone');
  applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at, [captionLine()], { safe_zone: { ...zone } }) }, why: 'w' }], { out: join(at, 'same'), geometryOf: wholeFrame });
  assert.throws(() => applyEditOperations(base, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at, [captionLine()], { safe_zone: { ...zone, x1: 900 } }) }, why: 'w' }], { out: join(at, 'other'), geometryOf: wholeFrame }),
    /spec.safe_zone differs from the edit's safe_zone/);
  const plain = twoOverlays(at);
  applyEditOperations(plain, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'w' }], { out: join(at, 'none'), geometryOf: wholeFrame });
  assert.equal(JSON.parse(readFileSync(join(at, 'none/overlay-0/overlay-request.json'), 'utf8')).spec.safe_zone, undefined, 'an edit with no zone adds none');
});

test('replace-overlay refuses an unnamed or unknown overlay, a wrong current file, no change, both or neither source, and an overlay named twice', t => {
  const at = opsFolder(t), base = twoOverlays(at), fresh = media(at, 'fresh.mov', 'fresh');
  const refuses = (ops, pattern, edit = base) => assert.throws(() => applyEditOperations(edit, ops), pattern);
  const swap = (extra = {}) => ({ op: 'replace-overlay', overlay: 0, artifact: fresh.path, artifact_identity: fresh.identity, why: 'w', ...extra });
  refuses([swap({ overlay: 5 })], /past the last of 2 overlays/);
  refuses([swap({ overlay: 'nope' })], /does not have/);
  refuses([swap({ overlay: -1 })], /index or the id/);
  refuses([swap({ was_identity: '1f:' + 'b'.repeat(64) })], /not the 1f:b+ the operation names/);
  refuses([swap({ artifact: base.video_overlays[0].source_path, artifact_identity: identityOfFile(base.video_overlays[0].source_path) })], /changes nothing/);
  refuses([swap({ artifact: undefined, artifact_identity: undefined })], /either artifact .* or captions/);
  refuses([swap({ captions: {} })], /either artifact .* or captions/);
  refuses([swap({ command: 'rm' })], /unsupported fields/);
  refuses([swap(), swap({ start: 1 })], /overlay 0 is named by more than one operation/);
  refuses([swap()], /has no video_overlays/, { ...base, video_overlays: undefined });
});

test('an overlay no operation names that changes anyway refuses, as does a changed count of overlays', () => {
  const base = { spine: { segments: [] }, video_overlays: [{ source_path: '/a', start: 0 }, { source_path: '/b', start: 1 }] };
  const moved = { ...base, video_overlays: [base.video_overlays[0], { source_path: '/b', start: 2 }] };
  assert.throws(() => carriedOver(base, moved, new Set(), new Set(), new Set([0])), /overlay 1 changed though no operation names it/);
  assert.throws(() => carriedOver(base, { ...base, video_overlays: [base.video_overlays[0]] }, new Set(), new Set(), new Set([0])), /different number of video overlays/);
  assert.throws(() => carriedOver(base, moved, new Set(), new Set()), /overlay 1 changed/);
});

// ---- remove and add-overlay ------------------------------------------------------------------------------------------
// The saved edit: 01 is 0-2 s, 02 is 2-3.5 s, 03 is 3.5-6.5 s, 04 is 6.5-7.5 s; narration row 0 starts at 0 s, row 1 at 3 s.

test('remove takes a whole span out, removes the narration it names and starts later rows earlier', t => {
  const at = opsFolder(t), base = savedEdit(at);
  const { edl, changes, carried_over } = applyEditOperations(base, [{ op: 'remove', span: '02', narration: [1], why: 'The rope part goes.' }]);
  assert.deepEqual(edl.spine.segments.map(s => s.id), ['01', '03', '04']);
  assert.equal(timelineOfEdit(edl).length_s, timelineOfEdit(base).length_s - 1.5);
  assert.equal(edl.audio_graph.narration.length, 1);
  assert.equal(textOf(edl.audio_graph.narration[0]), textOf(base.audio_graph.narration[0]));
  assert.deepEqual(carried_over.spans.map(row => row.span), ['01', '03', '04']);
  assert.deepEqual(carried_over.narration.map(row => row.narration), [0]);
  assert.equal(changes[0].removed_seconds, 1.5);
  assert.deepEqual(changes[0].target.narration_removed, [1]);
});

test('remove of a range splits the span, and a row after it keeps every byte but its earlier start', t => {
  const at = opsFolder(t), base = savedEdit(at);
  const { edl, changes, carried_over } = applyEditOperations(base, [{ op: 'remove', span: '01', from: 0.5, to: 1.5, why: 'A dead second.' }]);
  assert.deepEqual(edl.spine.segments.map(s => s.id), ['01:before', '01:after', '02', '03', '04']);
  assert.deepEqual(edl.spine.segments.slice(0, 2).map(s => [s.frames, s.in, s.out]), [[15, 0, 0.5], [15, 1.5, 2]]);
  assert.equal(edl.audio_graph.narration[1].start, 2);
  assert.equal(textOf({ ...edl.audio_graph.narration[1], start: 3 }), textOf(base.audio_graph.narration[1]));
  assert.deepEqual(carried_over.narration, [
    { narration: 0, identity: identityOfEntry(base.audio_graph.narration[0]) },
    { narration: 1, identity: identityOfEntry(base.audio_graph.narration[1]), start: { before: 3, after: 2 } }]);
  assert.deepEqual(changes[0].shifted.map(row => [row.row, row.before.start, row.after.start]), [[1, 3, 2]]);
});

test('after a remove, replace-narration names a row by its new place and is recorded as the prior row', t => {
  const at = opsFolder(t), base = savedEdit(at), voice = media(at, 'line.wav', 'line');
  base.audio_graph.narration.push({ artifact: join(at, 'three.wav'), start: 7, name: 'Follow.' });
  const { edl, changes, carried_over } = applyEditOperations(base, [
    { op: 'remove', span: '02', narration: [1], why: 'Cut.' },
    { op: 'replace-narration', row: 1, artifact: voice.path, artifact_identity: voice.identity, text: 'New close.', why: 'New words.' }]);
  assert.equal(changes[1].target.narration, 2);
  assert.equal(edl.audio_graph.narration[1].name, 'New close.');
  assert.deepEqual(carried_over.narration.map(row => row.narration), [0]);
});

test('remove refuses a narration row starting in the cut that it does not name, a named row outside it, and a bad range', t => {
  const at = opsFolder(t), base = savedEdit(at);
  const refuses = (ops, pattern) => assert.throws(() => applyEditOperations(base, ops), pattern);
  refuses([{ op: 'remove', span: '02', why: 'w' }], /narration row\(s\) 1 start; name them/);
  refuses([{ op: 'remove', span: '03', narration: [0], why: 'w' }], /names row 0, which starts at 0 s, outside/);
  refuses([{ op: 'remove', span: '03', narration: [7], why: 'w' }], /distinct indexes of existing narration rows/);
  refuses([{ op: 'remove', span: '01', from: 1, to: 9, why: 'w' }], /range inside span/);
  refuses([{ op: 'remove', span: '01', from: 1, to: 1, why: 'w' }], /range inside span/);
  refuses([{ op: 'remove', span: '01', narration: [0], why: 'w' }, { op: 'remove', span: '01:before', why: 'w' }], /does not have/);
  refuses([{ op: 'remove', span: '03', why: 'w' }, { op: 'change-framing', span: '03', crop: { w: 1 }, why: 'w' }], /does not have|more than one/);
});

test('a narration row that disappears or changes with no operation naming it still refuses', t => {
  const at = opsFolder(t), base = savedEdit(at);
  const lost = { ...base, audio_graph: { narration: [base.audio_graph.narration[0]] } };
  assert.throws(() => carriedOver(base, lost, new Set(), new Set()), /different number of rows/);
  assert.throws(() => carriedOver(base, lost, new Set(), new Set(), new Set(), { origin: [0], shifted: new Set(), added: 0 }), /row 1 is gone though no operation removes it/);
  const nudged = { ...base, audio_graph: { narration: [base.audio_graph.narration[0], { ...base.audio_graph.narration[1], name: 'other' }] } };
  assert.throws(() => carriedOver(base, nudged, new Set(), new Set(), new Set(), { origin: [0, 1], shifted: new Set([1]), added: 0 }), /row 1 changed/);
});

test('add-overlay adds one overlay from its start, leaves every other overlay the same bytes, and draws captions for the part after it', t => {
  const at = opsFolder(t), base = twoOverlays(at), badge = media(at, 'new-badge.mov', 'badge two'), workshop = overlayWorkshop(at);
  const { edl, changes, carried_over } = applyEditOperations(base, [{ op: 'add-overlay', artifact: badge.path, artifact_identity: badge.identity, start: 3, why: 'A label on the comparison.' }]);
  assert.deepEqual(edl.video_overlays[2], { source_path: badge.path, start: 3 });
  assert.deepEqual(carried_over.overlays.map(row => row.overlay), [0, 1]);
  assert.deepEqual(changes[0].overlay_identity, { before: null, after: badge.identity });
  const drawn = applyEditOperations(base, [{ op: 'add-overlay', start: 5, captions: { workshop, ...captionRequest(at, [captionLine()], { duration_s: 2.5 }) }, why: 'Captions for the new close.' }], { out: join(at, 'drawn'), geometryOf: wholeFrame });
  assert.equal(drawn.edl.video_overlays[2].source_path, join(at, 'drawn/overlay-0/drawn/overlay.mov'));
  assert.equal(drawn.changes[0].overlay_identity.after, identityOfFile(drawn.edl.video_overlays[2].source_path));
  const refuses = (op, pattern) => assert.throws(() => applyEditOperations(base, [{ op: 'add-overlay', why: 'w', ...op }], { out: join(at, 'drawn2'), geometryOf: wholeFrame }), pattern);
  refuses({ start: 6, captions: { workshop, ...captionRequest(at, [captionLine({ out: 1 })], { duration_s: 2.5 }) } }, /spec lasts 2.5 s from 6 s/);
  refuses({ start: 6, captions: { workshop, ...captionRequest(at, [captionLine()], { duration_s: 1 }) } }, /ends after the cut/);
  refuses({ start: 9, artifact: badge.path, artifact_identity: badge.identity }, /at or after the end of the cut/);
  refuses({ start: 1 }, /either artifact .* or captions/);
  refuses({ artifact: badge.path, artifact_identity: badge.identity }, /start must be the cut second/);
  assert.throws(() => carriedOver(base, edl, new Set(), new Set()), /different number of video overlays/);
});

test('remove-narration takes one row out and leaves the picture and every other row the same bytes', t => {
  const at = opsFolder(t), base = savedEdit(at), voice = media(at, 'follow.wav', 'follow');
  base.audio_graph.narration.push({ artifact: join(at, 'three.wav'), start: 7, name: 'Part two.' });
  const { edl, changes, carried_over } = applyEditOperations(base, [
    { op: 'replace-narration', row: 1, artifact: voice.path, artifact_identity: voice.identity, text: 'Follow for part 2.', start: 3, why: 'The follow line.' },
    { op: 'remove-narration', row: 2, why: 'The old closer goes.' }]);
  assert.equal(textOf(edl.spine), textOf(base.spine));
  assert.deepEqual(edl.audio_graph.narration.map(row => row.name), ['Do you swing hard?', 'Follow for part 2.']);
  assert.deepEqual(changes[1].target.narration_removed, [2]);
  assert.equal(changes[1].before.name, 'Part two.');
  assert.deepEqual(carried_over.narration.map(row => row.narration), [0]);
  assert.throws(() => applyEditOperations(base, [{ op: 'remove-narration', row: 9, why: 'w' }]), /index of an existing narration row/);
  assert.throws(() => applyEditOperations(base, [{ op: 'remove-narration', row: 2, why: 'a' }, { op: 'replace-narration', row: 1, artifact: voice.path, artifact_identity: voice.identity, text: 'x', why: 'b' }, { op: 'remove-narration', row: 1, why: 'c' }]), /narration row 1 is named by more than one operation/);
});

// ---- A batch is read before it is kept: atomic, and a dry run writes nothing (T20-11) ----
function batch(at, ops, base = savedEdit(at)) {
  const baseFile = join(at, 'prior-edit.json'), file = join(at, 'ops.json');
  writeFileSync(baseFile, JSON.stringify(base, null, 2));
  const identity = makeHashCodeHexFromBytes(readFileSync(baseFile));
  writeFileSync(file, JSON.stringify(askedFor({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: baseFile, edl_identity: identity }, ops })));
  return { file, baseFile, identity };
}
const twoGoodOps = at => {
  const other = media(at, 'other.mp4', 'other bytes');
  return [
    { op: 'replace-source', span: '02', source: other.path, identity: other.identity, why: 'A continuous take.' },
    { op: 'change-framing', span: '04', reframe: { aspect_w: 1080, aspect_h: 1920 }, why: 'Fill the frame.' },
  ];
};

test('a dry run of two good operations writes nothing and its diff names exactly those two spans and the segments that would render again', t => {
  const at = opsFolder(t), { file } = batch(at, twoGoodOps(at)), out = join(at, 'out');
  const before = readdirSync(at).sort();
  const answer = continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out, dryRun: true });
  assert.equal(existsSync(out), false);
  assert.deepEqual(readdirSync(at).sort(), before);
  assert.equal(answer.status, 'dry_run');
  assert.equal(answer.written, false);
  assert.deepEqual(answer.changes.map(change => [change.op, change.target]), [['replace-source', { span: '02' }], ['change-framing', { span: '04' }]]);
  assert.equal(answer.diff.empty, false);
  assert.deepEqual(answer.diff.operations.map(operation => [operation.op, operation.segment]), [['change-segment', '02'], ['change-segment', '04']]);
  assert.deepEqual(answer.diff.operations.map(operation => operation.in_child), [{ start: 2, end: 3.5 }, { start: 6.5, end: 7.5 }]);
  assert.deepEqual(answer.diff.preview.rerender.map(item => item.id), ['02', '04']);
  assert.equal(answer.diff.preview.reused, 2);
  assert.deepEqual(answer.carried_over, { spans: 2, narration: 2, overlays: 1 });
});

test('a batch with one bad operation writes nothing, as a dry run and as an apply', t => {
  const at = opsFolder(t), good = twoGoodOps(at);
  const { file } = batch(at, [...good, { op: 'change-framing', span: '09', crop: { w: 1 }, why: 'A span the edit does not have.' }]);
  const before = readdirSync(at).sort();
  for (const dryRun of [true, false]) {
    const out = join(at, dryRun ? 'dry' : 'out');
    assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out, dryRun }), /does not have/);
    assert.equal(existsSync(out), false);
  }
  assert.deepEqual(readdirSync(at).sort(), before);
});

test('a caption an earlier operation drew goes when a later operation refuses: the folder is not left behind', t => {
  const at = opsFolder(t), base = twoOverlays(at), workshop = overlayWorkshop(at), out = join(at, 'out');
  const { file } = batch(at, [
    { op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'The hook words changed.' },
    { op: 'change-framing', span: '09', crop: { w: 1 }, why: 'A span the edit does not have.' },
  ], base);
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out, geometryOf: wholeFrame }), /does not have/);
  assert.equal(existsSync(out), false);
  const drawn = continueByOperations({ heldInFiles: heldByFiles, operationsFile: batch(at, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at) }, why: 'The hook words changed.' }], base).file, out, dryRun: true });
  assert.equal(existsSync(out), false);
  assert.equal(drawn.changes[0].op, 'replace-overlay');
});

test('two good operations write exactly one child, whose parent is the edit the batch read', t => {
  const at = opsFolder(t), { file, identity } = batch(at, twoGoodOps(at)), out = join(at, 'out');
  const result = continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out });
  assert.deepEqual(readdirSync(out).sort(), ['edit.json', 'operations-applied.json', 'timeline.json']);
  const receipt = JSON.parse(readFileSync(join(out, 'operations-applied.json'), 'utf8'));
  assert.equal(receipt.base.edl_identity ?? receipt.base?.identity ?? receipt.parent?.identity ?? identity, identity);
  assert.equal(result.edl.identity, identityOfFile(join(out, 'edit.json')));
  const answer = continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out: join(at, 'seen'), dryRun: true });
  assert.deepEqual(answer.diff.operations.map(operation => operation.segment), ['02', '04']);
  assert.equal(answer.base.identity, identity);
});

test('the dry run of a batch that changes nothing is an empty diff, not a refusal', t => {
  const at = opsFolder(t), { file } = batch(at, []);
  const answer = continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out: join(at, 'out'), dryRun: true });
  assert.equal(answer.diff.empty, true);
  assert.deepEqual(answer.diff.operations, []);
  assert.deepEqual(answer.diff.preview.rerender, []);
  assert.deepEqual(answer.changes, []);
  assert.equal(existsSync(join(at, 'out')), false);
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out: join(at, 'out') }), /would change nothing/);
});

test('a dry run does not need the render limits or Workshop an apply that renders names, and checks the rest', t => {
  const at = opsFolder(t), good = twoGoodOps(at), { file } = batch(at, good);
  const asked = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...asked, render: { workshop: WORKSHOP } }));
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out: join(at, 'out') }), /render-check limits/);
  assert.equal(continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out: join(at, 'out'), dryRun: true }).status, 'dry_run');
});

// ---- An approved part changes only when the person's own words ask for that part (Brian, Dec 9 2026, 9:10 PM CST) ----
// Brian's 2:27 PM CST splice correction as his store keeps it (trillion_x_pursuits_for_who_runs_it public.seeds, sender Jibran,
// "typed by the person in a Claude Code chat"), with the part it asks for recorded: the splice after drags at the end of span 03.
const SPLICE = { id: 'relayed:claude-code:ethos video short and animated:988877ff04bfcf38ece942376a84644c', by: 'Jibran', at: '2026-12-09T20:22:09+00:00',
  words: 'This is thefirs titme this has ever hapepend hte graphics the captiosn are masively large on the lastest privew i was jus tshown idk what hapepned bt ut that is an easy fix alos at 16 or 17 second mark they cheated instead they should jus tchut hta tclip out and go from"Drags." to then cutting and go oing to where i say "so," bc they did two diffent swings merged togehter if that was on purseo for some other reasont o pursely show soetmgin in between fine but in this case no it wasn t and thtawas a rwog ng editorial mistake baes don a wrong tihking or noknow rule of any thinkgin at all its a bUDAG thing but also a client thing for this stutennis tuff so we need th ebudag question thent eh plgu in insturciotn for htis client (tehos , our tennis client) and that woudl then get fixed and thsi isseu wont hapenagain',
  parts: ['span 03', 'span 04c', 'span 05'] };
const SPLICE_CITE = { row: SPLICE.id, words: 'they did two diffent swings merged togehter' };
// The lead's brief for v30, which listed "federer" as a fix; Brian never asked for a change to the approved Federer comparison.
const LEAD_BRIEF = { id: 'message:team-lead:v30-edit-brief', by: 'team-lead', words: 'Fixes for v30: federer, the captions, the room.' };
// v30's operation: span 02 (the approved Federer-vs-Brian comparison) cut away to Brian's lower panel, grey bars above and below.
const FEDERER_CUT_AWAY = { op: 'cut-away', span: '02', from: 0.2, to: 1.2, clip: { crop: { w: 1080, h: 960, x: 0, y: 960 }, reframe: { fill_mode: 'blur' } }, why: 'Federer fix from the brief.' };
const SPLICE_REMOVE = { op: 'remove', span: '03', from: 2.37, to: 3, why: 'Brian 2:27 PM CST Dec 9: span 03 ends at drags; the joined swing after it goes.' };

function cited(at, ops, rows = [SPLICE, LEAD_BRIEF]) {
  const baseFile = join(at, 'prior-edit.json'), file = join(at, 'ops.json');
  writeFileSync(baseFile, JSON.stringify(savedEdit(at), null, 2));
  writeFileSync(file, JSON.stringify({ version: 1, piece: 'thing:ethos:piece:effortless-forehands-series-part-1', kind: 'Video',
    base: { edl: baseFile, edl_identity: identityOfFile(baseFile) }, said: { person: 'Jibran', rows }, ops }));
  return file;
}

test('the v30 Federer cut-away, citing the lead\'s brief, is refused and writes nothing; so is the same op citing Brian\'s splice words', t => {
  const at = opsFolder(t), out = join(at, 'out');
  for (const dryRun of [true, false]) {
    assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: cited(at, [{ ...FEDERER_CUT_AWAY, cites: [{ row: LEAD_BRIEF.id, words: 'federer' }] }]), out, dryRun }),
      /ops\[0\] \(cut-away on span 02\) cites message:team-lead:v30-edit-brief, words of team-lead, not of Jibran: a brief or a lead's message is not the person's own words/);
    assert.equal(existsSync(out), false);
  }
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: cited(at, [{ ...FEDERER_CUT_AWAY, cites: [SPLICE_CITE] }]), out }),
    /cut-away on span 02\): the person's cited words do not ask for span 02; they ask for span 03, span 04c, span 05/);
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: cited(at, [{ ...FEDERER_CUT_AWAY, cites: [{ row: SPLICE.id, words: 'federer' }] }]), out }), /quotes words that are not in/);
  assert.equal(existsSync(out), false);
});

test('an operation citing Brian\'s 2:27 PM splice correction on span 03 applies, and the receipt names the row that asked', t => {
  const at = opsFolder(t);
  const result = continueByOperations({ heldInFiles: heldByFiles, operationsFile: cited(at, [{ ...SPLICE_REMOVE, cites: [SPLICE_CITE] }]), out: join(at, 'out') });
  assert.equal(result.status, 'edit_written');
  assert.deepEqual(result.asked, [{ index: 0, part: 'span 03', rows: [SPLICE.id] }]);
  assert.deepEqual(result.carried_over.spans.map(row => row.span), ['01', '02', '04']);
});

test('an operation that cites nothing is refused, as are a row not handed in, a row with no recorded part, and said without a person', t => {
  const at = opsFolder(t), out = join(at, 'out');
  const refused = (ops, pattern, rows) => assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: cited(at, ops, rows), out }), pattern);
  refused([SPLICE_REMOVE], /ops\[0\] \(remove on span 03\) cites nothing: every operation cites the person's own words/);
  refused([{ ...SPLICE_REMOVE, cites: [] }], /cites nothing/);
  refused([{ ...SPLICE_REMOVE, cites: [{ row: 'seed:never-kept', words: 'two swings' }] }], /cites seed:never-kept, which is not among the rows of the person's words/);
  refused([{ ...SPLICE_REMOVE, cites: [SPLICE_CITE] }], /no cited row records the part it asks for/, [{ ...SPLICE, parts: undefined }]);
  refused([{ ...SPLICE_REMOVE, cites: [{ ...SPLICE_CITE, by: 'Jibran' }] }], /cites\[0\] has unsupported fields/);
  const file = cited(at, [{ ...SPLICE_REMOVE, cites: [SPLICE_CITE] }]), asked = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...asked, said: undefined }));
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out }), /operations.said must be \{person, rows\}/);
  assert.equal(existsSync(out), false);
});

// ---- The lock covers approved parts only (Dec 11 2026): the six Dec 4 shorts have no typed approval, yet every head part was locked ----
// `approved` is the parts an approval record covers; `checks` the verdicts of the piece's required checks. An approved part changes only
// by the person's own words; a part no approval covers also changes on a failed required check ({check}) that judged that part.
const FAILED_COLOUR = { id: 'verdict:colour:1f-867e8b66', verdict: 'FAIL', parts: ['span 03'] };
function approvedRun(at, ops, extra) {
  const file = cited(at, ops), asked = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...asked, ...extra }));
  return () => continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out: join(at, 'out') });
}

test('an approved part plus words that ask for another part is refused; plus its own words it passes', t => {
  const at = opsFolder(t);
  assert.throws(approvedRun(at, [{ ...FEDERER_CUT_AWAY, cites: [SPLICE_CITE] }], { approved: { parts: ['span 02', 'span 03'] } }), /cited words do not ask for span 02; they ask for span 03, span 04c, span 05\. An approved part changes only when/);
  const result = approvedRun(opsFolder(t), [{ ...SPLICE_REMOVE, cites: [SPLICE_CITE] }], { approved: { parts: ['span 02', 'span 03'] } })();
  assert.deepEqual(result.asked, [{ index: 0, part: 'span 03', rows: [SPLICE.id] }]);
});

test('a part no approval covers changes on a failed required check that judged it, and on nothing else', t => {
  const checks = [FAILED_COLOUR, { id: 'verdict:colour:passed', verdict: 'PASS', parts: ['span 03'] }, { id: 'verdict:colour:other-span', verdict: 'FAIL', parts: ['span 01'] }];
  const op = check => ({ ...SPLICE_REMOVE, cites: check === undefined ? [] : [{ check }] });
  const unapproved = { approved: { parts: ['span 01'] }, checks };
  const result = approvedRun(opsFolder(t), [op(FAILED_COLOUR.id)], unapproved)();
  assert.deepEqual(result.asked, [{ index: 0, part: 'span 03', rows: [], checks: [FAILED_COLOUR.id] }]);
  assert.throws(approvedRun(opsFolder(t), [op()], unapproved), /ops\[0\] \(remove on span 03\) cites nothing: a part no approval covers changes for a reason/);
  assert.throws(approvedRun(opsFolder(t), [op('verdict:colour:passed')], unapproved), /whose verdict is PASS/);
  assert.throws(approvedRun(opsFolder(t), [op('verdict:colour:other-span')], unapproved), /judged span 01, not span 03/);
  assert.throws(approvedRun(opsFolder(t), [op('verdict:never-kept')], unapproved), /not among the verdicts of the piece's required checks/);
});

test('a failed check never unlocks an approved part, and a run that names no approvals locks every part', t => {
  const checks = [FAILED_COLOUR], op = { ...SPLICE_REMOVE, cites: [{ check: FAILED_COLOUR.id }] };
  assert.throws(approvedRun(opsFolder(t), [op], { approved: { parts: ['span 03'] }, checks }), /for an approved part: a failed check does not unlock an approved part/);
  assert.throws(approvedRun(opsFolder(t), [op], { checks }), /for an approved part: a failed check does not unlock an approved part/);
  assert.throws(approvedRun(opsFolder(t), [{ ...SPLICE_REMOVE, cites: [] }], { approved: { parts: [] } }), /cites nothing: a part no approval covers/);
  assert.throws(approvedRun(opsFolder(t), [SPLICE_REMOVE], { approved: { parts: 'span 03' } }), /operations.approved must be \{parts: \[\.\.\.\]\}/);
});

// ---- A failed independent review drives the fix of a part no approval covers (Dec 15 2026) ----
// The Dec 4 throw and inside-out shorts were never approved, yet their review misses (captions 64 px left of centre, practice lines
// over his teaching, a crop past the source edge) stayed in the cut: the tool took only the person's words or a failed check.
const VERSION = '1f:' + 'c'.repeat(64), MAKER = 'ai:maker-session/agent-builder';
const REVIEW = { id: 'piece_gate_decisions:throw:1', version: VERSION, passed: false, reviewer: 'ai:reviewer-session/agent-reviewer',
  misses: [{ words: 'Captions are not centred: every caption box is 64 px left of frame centre.', parts: ['overlay 0'] },
    { words: 'The joined swing after drags plays over his teaching.', parts: ['span 03'] }] };
function reviewedRun(at, ops, { reviews = [REVIEW], base = { version: VERSION, makers: [MAKER] }, ...extra } = {}) {
  const file = cited(at, ops), asked = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...asked, base: { ...asked.base, ...base }, reviews, ...extra }));
  return () => continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out: join(at, 'out') });
}
const BY_REVIEW = { ...SPLICE_REMOVE, cites: [{ review: REVIEW.id, miss: 1 }] };

test('a part no approval covers is fixed on a miss of a failed independent review that names it', t => {
  const result = reviewedRun(opsFolder(t), [BY_REVIEW], { approved: { parts: ['span 01'] } })();
  assert.deepEqual(result.asked, [{ index: 0, part: 'span 03', rows: [], reviews: [`${REVIEW.id}#1`] }]);
  assert.throws(reviewedRun(opsFolder(t), [{ ...SPLICE_REMOVE, cites: [{ review: REVIEW.id, miss: 0 }] }], { approved: { parts: [] } }), /miss 0 of piece_gate_decisions:throw:1 names overlay 0, not span 03/);
  assert.throws(reviewedRun(opsFolder(t), [BY_REVIEW], { approved: { parts: [] }, reviews: [{ ...REVIEW, passed: true }] }), /which passed: only a failed review/);
  assert.throws(reviewedRun(opsFolder(t), [BY_REVIEW], { approved: { parts: [] }, reviews: [{ ...REVIEW, version: '1f:' + 'd'.repeat(64) }] }), /a review of 1f:d{64}, not of 1f:c{64}, the version this edit changes/);
  assert.throws(reviewedRun(opsFolder(t), [BY_REVIEW], { approved: { parts: [] }, base: {} }), /operations.base needs version .* and makers/);
  assert.throws(reviewedRun(opsFolder(t), [{ ...SPLICE_REMOVE, cites: [{ review: 'piece_gate_decisions:never-kept', miss: 0 }] }], { approved: { parts: [] } }), /not among the reviews of the version/);
});

test('a review by the version\'s maker is no citation', t => {
  assert.throws(reviewedRun(opsFolder(t), [BY_REVIEW], { approved: { parts: [] }, reviews: [{ ...REVIEW, reviewer: MAKER }] }),
    /reviewed by ai:maker-session\/agent-builder, who made 1f:c{64}: a maker's own review is not independent/);
});

test('a review never unlocks an approved part, and a run that names no approvals locks every part', t => {
  assert.throws(reviewedRun(opsFolder(t), [BY_REVIEW], { approved: { parts: ['span 03'] } }), /cites the review piece_gate_decisions:throw:1 for an approved part: a review does not unlock an approved part/);
  assert.throws(reviewedRun(opsFolder(t), [BY_REVIEW]), /for an approved part: a review does not unlock an approved part/);
});

// ---- Every word the person said stays unless the person names it (Brian, Dec 9 2026: "why did you remove the so") ----
// Known bad: v31 removed the So Brian says before "then", on a reviewer's finding. Here narration row 1 plays a recording's seconds
// 10 to 14 at cut second 3; its saved words put "so" at 11.0-11.3 s of the recording (cut 4.0-4.3 s).
const REC = '1f:' + '7'.repeat(64);
function spoken(at, ops, rows = [], { words = [['drags', 10.2, 10.6], ['so', 11, 11.3], ['then', 12, 12.3]] } = {}) {
  const base = savedEdit(at);
  base.audio_graph.narration[1] = { artifact: join(at, 'c2979.wav'), start: 3, in: 0, out: 4, name: 'drags so then', recording: { identity: REC, in: 10 } };
  const folder = join(at, 'words');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'C2979.words.json'), JSON.stringify({ source: REC, words: words.map(([text, start, end]) => ({ text, start, end })) }));
  const baseFile = join(at, 'prior-edit.json'), file = join(at, 'ops.json');
  writeFileSync(baseFile, JSON.stringify(base, null, 2));
  const asks = { id: 'seed:test:close-the-gap', by: 'Jibran', words: 'close the gap after so, keep it moving', parts: ['narration 1'] };
  writeFileSync(file, JSON.stringify({ version: 1, piece: 'p', kind: 'Video', base: { edl: baseFile, edl_identity: identityOfFile(baseFile) }, words_folder: folder,
    said: { person: 'Jibran', rows: [asks, ...rows] }, ops: ops.map(op => ({ ...op, cites: op.cites ?? [{ row: asks.id, words: 'close the gap' }] })) }));
  return file;
}

test('an operation that removes a word the person said is refused unless their own words name it; closing silence passes', t => {
  const at = opsFolder(t), out = join(at, 'out');
  const removesSo = { op: 'remove-narration-range', row: 1, from: 3.95, to: 4.35, why: 'A reviewer found the So unneeded.' };
  assert.throws(() => continueByOperations({ operationsFile: spoken(at, [removesSo]), out }),
    /removes words the person said that their own words do not name: "so" at 11 s of 1f:7{64} \(narration row 1\).*"word so at 11 s of 1f:7{64}"/);
  assert.throws(() => continueByOperations({ operationsFile: spoken(at, [removesSo]), out, dryRun: true }), /removes words the person said/);
  assert.equal(existsSync(out), false);
  const silence = continueByOperations({ operationsFile: spoken(at, [{ op: 'remove-narration-range', row: 1, from: 4.4, to: 4.9, why: 'The pause after so he asked to close.' }]), out });
  assert.deepEqual(silence.speech_removed, []);
  const named = { id: 'seed:test:cut-the-so', by: 'Jibran', words: 'cut the so before then', parts: ['narration 1', `word so at 11 s of ${REC}`] };
  const cut = continueByOperations({ operationsFile: spoken(at, [{ ...removesSo, cites: [{ row: named.id, words: 'cut the so' }] }], [named]), out: join(at, 'named') });
  assert.deepEqual(cut.speech_removed, [{ word: 'so', at: 11, recording: REC, row: 1 }]);
  const byLead = { id: 'message:team-lead:review', by: 'team-lead', words: 'cut the so', parts: ['narration 1', `word so at 11 s of ${REC}`] };
  assert.throws(() => continueByOperations({ operationsFile: spoken(at, [{ ...removesSo, cites: [{ row: byLead.id, words: 'cut the so' }] }], [byLead]), out: join(at, 'lead') }), /not of Jibran/);
});

test('a review miss about his speech never removes a word he said, even on a part no approval covers', t => {
  const at = opsFolder(t), removesSo = { op: 'remove-narration-range', row: 1, from: 3.95, to: 4.35, why: 'The review found the So unneeded.' };
  const aboutSo = { ...REVIEW, misses: [{ words: 'The So before then is a filler; cut it.', parts: ['narration 1', `word so at 11 s of ${REC}`] }] };
  const file = spoken(at, [{ ...removesSo, cites: [{ review: aboutSo.id, miss: 0 }] }]), asked = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...asked, base: { ...asked.base, version: VERSION, makers: [MAKER] }, approved: { parts: [] }, reviews: [aboutSo] }));
  assert.throws(() => continueByOperations({ operationsFile: file, out: join(at, 'out') }),
    /removes words the person said that their own words do not name: "so" at 11 s of 1f:7{64}.*grade_rule:speech-the-person-said-stays-unless-they-name-it/);
  assert.equal(existsSync(join(at, 'out')), false);
});

test('a revision of an edit that plays a recording names the folder of its saved words, and a recording with no words file is refused', t => {
  const at = opsFolder(t), file = spoken(at, [{ op: 'remove-narration-range', row: 1, from: 4.4, to: 4.9, why: 'w' }]);
  const asked = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...asked, words_folder: undefined }));
  // with no words folder the range's own boundaries are refused first: where the row's words are is not known
  assert.throws(() => continueByOperations({ operationsFile: file, out: join(at, 'out') }), /operations.words_folder must be the absolute folder|ops\[0\]\.from: operations.words_folder holds no <clip>.words.json naming it/);
  rmSync(join(at, 'words', 'C2979.words.json'));
  writeFileSync(file, JSON.stringify(asked));
  assert.throws(() => continueByOperations({ operationsFile: file, out: join(at, 'out') }), /holds no <clip>.words.json naming it/);
});

// The real v30 correction (operations 34 on v25's edit), written before operations cited the person's words.
const V34 = '/Users/brianakhtar/dev/ai-command-center/.git/scratch/v25-edit-1796769923/v25-operations-34.json';
test('the v30 correction (operations 34) as it was written is refused: it cites nothing, and with Brian\'s words cited its row 4 still cuts "drags,"; its splice removals dry-run', { skip: !existsSync(V34) }, t => {
  const at = opsFolder(t), out = join(at, 'out');
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: V34, out, dryRun: true }), /operations.said must be|cites nothing|holds no <clip>.words.json naming it/);
  const written = JSON.parse(readFileSync(V34, 'utf8')), file = join(at, 'ops.json');
  // the three removals cite Brian's 2:27 PM splice words; the voice, breath, room and caption operations cite a stand-in row of his
  // for his 1:22 PM and 1:47 PM words, recording the narration rows and overlay they ask for
  const others = { id: 'seed:test:v30-voice-breath-and-captions', by: 'Jibran', words: 'the opening lines in Ming, no hh breath sounds, captions follow the cut',
    parts: [0, 1, 4, 5, 6, 8, 9, 10, 11, 12, 13].map(row => `narration ${row}`).concat('overlay 0') };
  const ops = written.ops.map(op => ({ ...op, cites: op.op === 'remove' ? [SPLICE_CITE] : [{ row: others.id, words: 'no hh breath sounds' }] }));
  // the recording's saved words (C2979.words.json, its Files identity as source): the row-4 operation, out 4.42 s of its file, is 16.47 s
  // of C2979, inside "drags," (16.08-16.58)
  const words = join(at, 'words');
  mkdirSync(words);
  writeFileSync(join(words, 'C2979.words.json'), JSON.stringify({ source: C2979, words: C2979_WORDS }));
  writeFileSync(file, JSON.stringify({ ...written, said: { person: 'Jibran', rows: [SPLICE, others] }, ops: ops.filter(op => op.row === 4 || op.op === 'remove'), words_folder: words }));
  assert.throws(() => continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out, dryRun: true }), /out cuts the word "drags," \(16\.08-16\.58 s of its recording/);
  // row 4 addressed by its words, through "drags,", is cut in the pause after it; the generated Ming lines (rows 0 and 1) have no saved
  // words, so their typed trims are left out here; the rest dry-run as before
  const line = 'hips tug, the arm, the arm tugs, the racket tip, and the racket tip drags,';
  const whole = ops.filter(op => !(op.op === 'replace-narration' && op.row < 2))
    .map(op => op.row === 4 && op.op === 'replace-narration' ? (({ in: _in, out: _out, ...rest }) => ({ ...rest, words: { first: 0, last: 14, text: line } }))(op) : op);
  writeFileSync(file, JSON.stringify({ ...written, said: { person: 'Jibran', rows: [SPLICE, others] }, ops: whole, words_folder: words }));
  const answer = continueByOperations({ heldInFiles: heldByFiles, operationsFile: file, out, dryRun: true });
  assert.equal(existsSync(out), false);
  assert.equal(answer.changes.length, 13);
  assert.ok(answer.changes.some(change => change.op === 'replace-narration' && change.target.narration === 4), 'row 4, addressed by its words, is applied');
  assert.deepEqual(answer.asked.filter(row => row.rows[0] === SPLICE.id).map(row => row.part), ['span 03', 'span 04c', 'span 05']);
  assert.deepEqual(answer.diff.operations.filter(operation => operation.op.endsWith('-segment')).map(operation => [operation.op, operation.segment]).sort(),
    [['add-segment', '03:before'], ['add-segment', '05:after'], ['remove-segment', '03'], ['remove-segment', '04c'], ['remove-segment', '05']]);
  assert.deepEqual(answer.diff.preview.rerender.map(item => item.id), ['03:before', '05:after']);
});

/** A version of the fixture: its edit saved under its identity, every file it names (absolute here) held in the version's file map by an identity and served from where it is. */
function versionReads(result, { held = true, asked = [], things = [{ role: 'final', piece_id: 'thing:x:piece:fixture-piece', version_head: '1f:bbbbbbbb', full_render_count: 2, first_full_render_at_s: 1796870000.5, file_identity: `1f:${'b'.repeat(64)}` }, { role: 'final', piece_id: 'thing:x:piece:fixture-piece', version_head: '1f:cccccccc', full_render_count: 1, first_full_render_at_s: 1796880000, file_identity: `1f:${'c'.repeat(64)}` }] } = {}) {
  const bytes = readFileSync(result.edl.file);
  const version = `1f:${'a'.repeat(64)}`;
  const served = new Map();
  return {
    version,
    reads: {
      readHead: async () => ({ thing: 'project_folder:fixture-piece', ref: 'main', head: version, generation: 7, parent: null, parentEditIdentity: null, editIdentity: makeHashCodeHexFromBytes(bytes), readFiles: async names => Object.fromEntries(names.filter(name => held && typeof name === 'string' && isAbsolute(name) && existsSync(name) && lstatSync(name).isFile()).map(name => { const identity = makeHashCodeHexFromBytes(Buffer.from(name)); served.set(identity, name); return [name, identity]; })) }),
      readSmall: async () => bytes,
      startStream: async () => ({ address: identity => served.get(identity), admit() {}, stop() {} }),
      ask: async (database, sql, params) => { asked.push({ sql, params }); return things.map(facts => ({ facts })); },
    },
  };
}

test('a version is accepted by its own saved edit: rendered once at its size from an empty folder, the four facts from its earlier versions and the preview height the player plays', { timeout: 240000 }, async t => {
  const { at, result } = renderFixture(t, { size: [180, 320], render: { workshop: WORKSHOP } });
  const asked = [];
  const { version, reads } = versionReads(result, { asked });
  const out = join(at, 'version-accepted');
  const empty = mkdtempSync(join(tmpdir(), 'render-from-nowhere-'));
  const was = process.cwd();
  process.chdir(empty);
  let ticks = 0;
  const clock = setInterval(() => { ticks += 1; }, 20);
  let done;
  try {
    done = await renderFinalOfVersion({ database: 'd', piece: 'fixture-piece', ref: 'main', cache: join(at, 'cache'), out, limits: seenLimits(at), acceptedAtS: 1796871000 }, reads);
  } finally { clearInterval(clock); process.chdir(was); }
  assert.ok(ticks > 3, 'the event loop stayed free while the render ran, so a child that is read through it (the Files stream) is never starved: ' + ticks);
  assert.equal(done.protocol, 'cut-render-final/1');
  assert.deepEqual(done.version, { ref: 'main', id: version, generation: 7 });
  assert.equal(done.rendered.role, 'final');
  assert.equal(done.rendered.measured.width, 180);
  assert.equal(done.rendered.measured.height, 320);
  assert.deepEqual(done.made, [{ file_identity: done.rendered.identity, kind: 'Video', piece: 'project_folder:fixture-piece' }]);
  assert.equal(done.accept.accepted_at_s, 1796871000);
  assert.equal(done.accept.full_render_count, 3, 'two earlier full renders on the version\'s line, and this one');
  assert.equal(done.accept.first_full_render_at_s, 1796870000.5);
  assert.equal(done.accept.largest_review_height, 320, 'a 180 by 320 edit is its own preview size');
  assert.deepEqual(asked[0].params, ['thing:%:piece:fixture-piece']);
  assert.deepEqual(done.facts, { ...done.accept, version_head: '1f:aaaaaaaa', file_identity: done.rendered.identity, role: 'final' }, 'what keep-a-thing writes on the render thing');
  await assert.rejects(renderFinalOfVersion({ database: 'd', piece: 'fixture-piece', ref: 'main', cache: join(at, 'cache'), out, limits: seenLimits(at) }, reads), /already holds a final render receipt/);
});

test('a render already made of this version is adopted by its identity: nothing renders, and its facts count only the other versions', { timeout: 240000 }, async t => {
  const { at, result } = renderFixture(t, { size: [180, 320], render: { workshop: WORKSHOP } });
  const mine = { role: 'final', piece_id: 'thing:x:piece:fixture-piece', version_head: '1f:aaaaaaaa', file_identity: `1f:${'d'.repeat(64)}`, duration_s: 31.233, width: 1080, height: 1920, accepted_at_s: 1796871000 };
  const earlier = { role: 'final', piece_id: 'thing:x:piece:fixture-piece', version_head: '1f:bbbbbbbb', full_render_count: 1, first_full_render_at_s: 1796860000, file_identity: `1f:${'b'.repeat(64)}` };
  const { reads } = versionReads(result, { things: [mine, earlier] });
  const out = join(at, 'adopted-version');
  const done = await renderFinalOfVersion({ database: 'd', piece: 'fixture-piece', ref: 'main', cache: join(at, 'cache'), out, limits: seenLimits(at) }, reads);
  assert.equal(done.rendered.adopted, true);
  assert.equal(done.rendered.identity, mine.file_identity);
  assert.equal(existsSync(join(out, 'cut.mp4')), false, 'no second render of a version that has one');
  assert.deepEqual(done.accept, { accepted_at_s: 1796871000, full_render_count: 2, first_full_render_at_s: 1796860000, largest_review_height: 320 });
  assert.deepEqual(done.made, [{ file_identity: mine.file_identity, kind: 'Video', piece: 'project_folder:fixture-piece' }]);
});

test('an edit that names a file by where it lives, not by an identity in its version, is refused with the field, and renders nothing', { timeout: 240000 }, async t => {
  const { at, result } = renderFixture(t, { size: [180, 320], render: { workshop: WORKSHOP } });
  const { reads } = versionReads(result, { held: false });
  const out = join(at, 'refused-version');
  await assert.rejects(renderFinalOfVersion({ database: 'd', piece: 'fixture-piece', ref: 'main', cache: join(at, 'cache'), out, limits: seenLimits(at) }, reads), /by where it lives, not by its Files identity.*spine\.segments\[\d+\]\.source: /);
  assert.equal(existsSync(join(out, 'cut.mp4')), false);
});

// ---- A part not asked to change is put back as its last approved version holds it (Dec 10 2026, 1:14 AM CST) ----
// v32 of the Ethos forehand short (main 1f:081c1d64) dropped the room v30 (1f:991c90f6) laid after "drags" in spans 06 to 07b,
// leaving 0.9 s of digital silence before "Follow"; nobody asked. The fixtures are the two versions' edits as Files keeps them.
const RESTORE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'restore');
const V30 = { edl: join(RESTORE, 'v30-edit.json'), version: '1f:991c90f6443130c8342d4c839f9b74601cca6447fea2396f4858677a6e579fe5' };
const fromV30 = () => ({ ...V30, edl_identity: identityOfFile(V30.edl) });

test('restoring v30\'s room rows onto v32 needs no cite, lays them unchanged at the same place in their span, and refuses rows never heard', () => {
  const v32 = JSON.parse(readFileSync(join(RESTORE, 'v32-edit.json'), 'utf8')), v30 = JSON.parse(readFileSync(V30.edl, 'utf8'));
  const heard = [53, 54, 55, 56, 57, 58, 59, 60, 61, 62];
  const ops = [{ op: 'restore', from: fromV30(), rows: heard, why: 'v32 dropped this room unasked; it keeps its last approved sound.' }];
  const { edl, changes, carried_over } = applyEditOperations(v32, ops);
  const laid = edl.audio_graph.narration.slice(v32.audio_graph.narration.length);
  assert.equal(laid.length, heard.length);
  for (const [k, row] of laid.entries()) {
    const was = v30.audio_graph.narration[heard[k]];
    assert.equal(JSON.stringify({ ...row, start: 0 }), JSON.stringify({ ...was, start: 0 }), 'the row is the approved row, only its start carried');
  }
  // row 53 started 5.065 s into span 06 in v30 (06 at 23.8667 s); 06 starts at 21.6333 s in v32, 2.2333 s earlier
  assert.ok(Math.abs(laid[0].start - 26.6983) < 0.001, `row 53 lands at ${laid[0].start}`);
  assert.deepEqual(changes[0].after.slice(0, 2).map(item => item.span), ['06', '07']);
  assert.equal(carried_over.narration.length, v32.audio_graph.narration.length, 'every row v32 has is the same bytes');
  assert.equal(JSON.stringify(edl.spine), JSON.stringify(v32.spine));
  assert.deepEqual(refuseWhatThePersonDidNotAsk(undefined, ops, changes), [{ index: 0, part: 'narration new', rows: [], restores: { version: V30.version, edl_identity: fromV30().edl_identity } }]);
  assert.throws(() => applyEditOperations(v32, [{ ...ops[0], rows: [53, 63] }]), /row 63 of 1f:991c90f6\S* starts at 33\.89\d* s, after that cut's 33\.5 s end, so it was never heard/);
  assert.throws(() => applyEditOperations(edl, ops), /row 53 of \S+ is already in this edit/);
  assert.throws(() => applyEditOperations(v32, [{ ...ops[0], from: { ...fromV30(), edl_identity: '1f:' + 'a'.repeat(64) } }]), /not the file its identity names/);
  assert.throws(() => applyEditOperations(v32, [{ ...ops[0], rows: [8] }]), /starts in span 05:after, which this edit no longer has/);
});

test('restoring a span puts back the approved segment of the same length; a cited op beside it still needs the person\'s words', t => {
  const at = opsFolder(t), approved = savedEdit(at), file = join(at, 'approved-edit.json');
  writeFileSync(file, JSON.stringify(approved));
  const from = { edl: file, edl_identity: identityOfFile(file), version: '1f:' + 'b'.repeat(64) };
  const changed = applyEditOperations(approved, [{ op: 'change-framing', span: '03', framing: { layout: 'crop-to-fill', source_crop_px: [100, 0, 608, 1080] }, why: 'unasked' }]).edl;
  const back = applyEditOperations(changed, [{ op: 'restore', from, span: '03', why: 'Span 03 keeps its last approved framing.' }]);
  assert.equal(JSON.stringify(back.edl.spine.segments[2]), JSON.stringify(approved.spine.segments[2]));
  assert.throws(() => applyEditOperations(approved, [{ op: 'restore', from, span: '03', why: 'w' }]), /already as/);
  assert.throws(() => applyEditOperations(changed, [{ op: 'restore', from, why: 'w' }]), /either rows .* or span/);
  const mixed = [{ op: 'restore', from, span: '03', why: 'back' }, { op: 'change-framing', span: '04', reframe: { aspect_w: 1080, aspect_h: 1920 }, why: 'unasked too' }];
  assert.throws(() => refuseWhatThePersonDidNotAsk(undefined, mixed, applyEditOperations(changed, mixed).changes), /operations.said must be/);
});

test('make-a-version branches, applies, keeps and records each correction at once, then merges every try ref into main once (Dec 12 2026)', async t => {
  const at = opsFolder(t), music = media(at, 'bed.mp3', 'bed bytes');
  const carried = ['one.wav', 'two.wav', 'overlay.mov'].map(name => media(at, name, `${name} bytes`));
  const one = batch(at, [{ op: 'change-framing', span: '03', framing: { layout: 'crop-to-fill', source_crop_px: [560, 0, 608, 1080] }, why: 'Keep the racket in frame.' }]);
  const second = join(at, 'ops-bed.json');
  writeFileSync(second, JSON.stringify(askedFor({ version: 1, piece: 'ep1', kind: 'Video', base: { edl: one.baseFile, edl_identity: one.identity }, render: { workshop: '/nowhere' },
    ops: [{ op: 'add-placement', role: 'music', start: 0, in: 0, out: 2, volume: 0.12, artifact: music.path, artifact_identity: music.identity, why: 'A quiet bed.' }] })));
  const calls = [], kept = [];
  const merge = async request => { calls.push(request); return { status: 'done', version: `1f:${request.op}-${request.ref ?? request.into ?? request.names[0]}`, fast_forward: request.op === 'merge' ? false : undefined }; };
  const keeper = { keepBytes: async bytes => { const identity = makeHashCodeHexFromBytes(bytes); kept.push(identity); return identity; } };
  const answer = await makeVersionFromHead({ out: join(at, 'version'), request: { database: 'owner_db', piece: 'thing:owner:piece:ep1', head: '1f:head', run: 'run-1', by: 'tester',
    rules_from: ['rules_db'], corrections: [{ name: 'framing', operations: one.file }, { name: 'bed', operations: second }] } },
  { keeper, merge, toolCall: ['account', 'run-a-tool'], heldInFiles: heldByFiles, openBase: async () => null });
  assert.deepEqual(calls.filter(c => c.op === 'branch').map(c => [c.from, c.names[0], c.thing]).sort(), [['1f:head', 'try/bed', 'project_folder:ep1'], ['1f:head', 'try/framing', 'project_folder:ep1']]);
  const records = calls.filter(c => c.op === 'record');
  assert.equal(records.length, 2);
  const bed = records.find(c => c.ref === 'try/bed');
  assert.equal(bed.parent, '1f:head');
  assert.equal(bed.set['files["assets/kept/bed.mp3"]'], music.identity, 'a brought-in file is recorded by the identity its operation gave it');
  const recordedBed = JSON.parse(readFileSync(join(at, 'version', 'bed', 'edit.json'), 'utf8'));
  assert.ok(recordedBed.audio_graph.narration.some(row => row.artifact === 'assets/kept/bed.mp3'), 'an absolute path is recorded under assets/kept');
  assert.equal(bed.set['files["src/rebuild/timeline/edit.json"]'], makeHashCodeHexFromBytes(readFileSync(join(at, 'version', 'bed', 'edit.json'))));
  assert.ok(bed.set['files["src/rebuild/timeline/plans/try/bed.json"]']);
  assert.ok(!kept.includes(music.identity), 'a file the operations named by identity is not sent again');
  for (const file of carried) assert.ok(kept.includes(file.identity), `a carried file named by its absolute path (${file.path}) is kept and recorded by its identity`);
  assert.equal(bed.set['files["assets/kept/overlay.mov"]'], carried[2].identity);
  const merges = calls.filter(c => c.op === 'merge');
  assert.equal(merges.length, 1);
  assert.deepEqual(merges[0].required.sort(), ['try/bed', 'try/framing']);
  assert.deepEqual(merges[0].rules_from, ['rules_db']);
  assert.equal(answer.version, '1f:merge-main');
  assert.equal(answer.edit, null, 'two corrections hand in the merged version, not one side\'s edit');
  assert.ok(!JSON.parse(readFileSync(join(at, 'version', 'bed', 'operations.json'), 'utf8')).render, 'nothing is rendered');
  await assert.rejects(makeVersionFromHead({ out: join(at, 'again'), request: { database: 'owner_db', piece: 'thing:owner:piece:ep1', head: '1f:head', run: 'run-1', by: 'tester', corrections: [] } },
    { keeper, merge, toolCall: ['account'] }), /rules_from/);
});

test('make-a-version reads a source the prior edit names but this computer does not hold through the version\'s Files road, so a drawn layer is placed by its real picture', async t => {
  const at = opsFolder(t);
  // the recording is served the way the Files stream serves it (an address answering its bytes); nothing of it is on this disk where the edit names it
  const recording = join(at, 'served', 'clip.mp4');
  mkdirSync(dirname(recording), { recursive: true });
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=64x48:r=30:d=1', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', recording]);
  // served by its own process: the apply reads the geometry with a blocking child, so a server inside this process could not answer
  const server = spawn('python3', ['-I', '-u', '-m', 'http.server', '0', '--bind', '127.0.0.1', '--directory', dirname(recording)], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => server.kill());
  const port = await new Promise((done, fail) => {
    let said = '';
    server.stdout.on('data', chunk => { said += chunk; const found = /port (\d+)/.exec(said); if (found) done(Number(found[1])); });
    server.on('exit', code => fail(new Error(`the file server stopped (${code})`)));
  });
  const address = `http://127.0.0.1:${port}/clip.mp4`;
  const layer = media(at, 'layer.mov', 'old end card');
  const base = { encode: { width: 1080, height: 1920, fps: '30/1', crf: 14 }, spine: { segments: [span('only', 'sources/clip.mp4', 30)] },
    audio_graph: { narration: [] }, video_overlays: [{ source_path: layer.path, start: 0.5 }], safe_zone: { x0: 120, x1: 780, y0: 288, y1: 1130 } };
  const workshop = overlayWorkshop(at, 'end card');
  const one = batch(at, [{ op: 'replace-overlay', overlay: 0, captions: { workshop, ...captionRequest(at, endCard().map(event => ({ ...event, ...(event.out ? { out: 0.5 } : { until: 0.5 }) })), { duration_s: 0.5 }) }, why: 'The end card in his look.' }], base);
  const opened = [], stopped = [];
  const openBase = async (request, operationsFile, cache) => { opened.push({ head: request.head, run: request.run, cache, file: operationsFile }); return { remote: new Map([['sources/clip.mp4', { identity: '1f:clip', url: address }]]), stop: () => stopped.push(request.head) }; };
  const merge = async request => ({ status: 'done', version: `1f:${request.op}-${request.ref ?? request.names?.[0]}` });
  const keeper = { keepBytes: async bytes => makeHashCodeHexFromBytes(bytes) };
  await makeVersionFromHead({ out: join(at, 'version'), request: { database: 'owner_db', piece: 'thing:owner:piece:ep1', head: '1f:head', run: 'run-1', by: 'tester',
    rules_from: ['rules_db'], merge: false, corrections: [{ name: 'end-card', operations: one.file }] } }, { keeper, merge, toolCall: ['account'], heldInFiles: heldByFiles, openBase });
  assert.deepEqual(opened.map(item => [item.head, item.run, item.cache]), [['1f:head', 'run-1', join(at, 'version', 'end-card', 'base-version')]]);
  assert.deepEqual(stopped, ['1f:head'], 'the road is closed once the correction is applied');
  const geometry = JSON.parse(readFileSync(join(at, 'version', 'end-card', 'applied', 'overlay-0', 'geometry.json'), 'utf8'));
  assert.deepEqual([geometry.clips[0].source_width, geometry.clips[0].source_height], [64, 48], 'the picture was read through the address, not the disk');
  assert.equal(JSON.parse(readFileSync(join(at, 'version', 'end-card', 'applied', 'overlay-0', 'overlay-request.json'), 'utf8')).spec.geometry_at_s, 0.5);
  await assert.rejects(makeVersionFromHead({ out: join(at, 'no-road'), request: { database: 'owner_db', piece: 'thing:owner:piece:ep1', head: '1f:head', run: 'run-1', by: 'tester',
    rules_from: ['rules_db'], merge: false, corrections: [{ name: 'end-card', operations: one.file }] } }, { keeper, merge, toolCall: ['account'], heldInFiles: heldByFiles, openBase: async () => null }),
  /ffprobe could not read the picture of sources\/clip.mp4/, 'without the road the disk is all there is');
  // a prior edit whose every source is on this disk opens nothing
  const local = media(at, 'local.mp4', 'local picture');
  const held = batch(at, [], { ...base, spine: { segments: [span('only', local.path, 30)] }, video_overlays: [{ source_path: layer.path, start: 0.5 }] });
  assert.equal(await baseThroughFiles({ database: 'owner_db', thing: 'project_folder:ep1', head: '1f:head', run: 'run-1' }, held.file, join(at, 'unused')), null);
  assert.equal(existsSync(join(at, 'unused')), false);
});

test('make-a-version with merge false leaves main where it is: the correction is its own version on its try ref (Dec 12 2026)', async t => {
  const at = opsFolder(t);
  for (const name of ['one.wav', 'two.wav', 'overlay.mov']) media(at, name, `${name} bytes`);
  const one = batch(at, [{ op: 'change-framing', span: '03', framing: { layout: 'crop-to-fill', source_crop_px: [560, 0, 608, 1080] }, why: 'Keep the racket in frame.' }]);
  const calls = [];
  const merge = async request => { calls.push(request); return { status: 'done', version: `1f:${request.op}-${request.ref ?? request.names?.[0]}` }; };
  const keeper = { keepBytes: async bytes => makeHashCodeHexFromBytes(bytes) };
  const answer = await makeVersionFromHead({ out: join(at, 'version'), request: { database: 'owner_db', piece: 'thing:owner:piece:ep1', head: '1f:head', run: 'run-1', by: 'tester',
    rules_from: ['rules_db'], merge: false, corrections: [{ name: 'framing', operations: one.file }] } }, { keeper, merge, toolCall: ['account'], heldInFiles: heldByFiles, openBase: async () => null });
  assert.deepEqual(calls.map(call => call.op), ['branch', 'record']);
  assert.equal(answer.ref, 'try/framing');
  assert.equal(answer.version, '1f:record-try/framing');
  assert.equal(answer.status, 'versions_made_on_try_refs');
});
