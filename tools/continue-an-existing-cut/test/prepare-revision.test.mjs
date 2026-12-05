import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { deriveRevision, prepareRevision } from '../do-work/prepare-revision.mjs';
import { jsonDigest } from '../do-work/continue-cut.mjs';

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
    preserved_layout: ['work/the-plan/edit.json', 'work/the-plan/timeline.json', 'specs/the-plan.json'].map(name => ({ path: join(scratch, name), sha256: createHash('sha256').update(readFileSync(join(scratch, name))).digest('hex') })) };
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
