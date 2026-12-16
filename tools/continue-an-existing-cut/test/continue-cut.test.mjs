import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { continueCut, jsonDigest, prepare } from '../do-work/continue-cut.mjs';

const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
const fakeCutter = `import json, os, pathlib, sys
request = pathlib.Path(sys.argv[sys.argv.index('--request') + 1])
req = json.loads(request.read_text())
phase, slug = sys.argv[1], sys.argv[-1]
pathlib.Path(req['scratch'], 'called.json').write_text(json.dumps({'phase': phase, 'slug': slug, 'request': str(request), 'run': req['made_by_run']}))
pathlib.Path(req['scratch'], 'model-environment.json').write_text(json.dumps({key: os.environ.get(key) for key in ['HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_DATASETS_OFFLINE']}))
if req.get('fixture_error'):
 print(json.dumps({'error': 'existing cutter refused this take'}))
 sys.exit(1)
answer = {'slug': slug, 'seconds': 3.0, 'timeline': []}
if phase == 'build':
 out = pathlib.Path(req['folders']['seen'], slug + '.mp4')
 out.write_bytes(b'fixture cut')
 answer.update({'cut': str(out), 'seconds_made': 3.0, 'checks': [{'id': 'fixture', 'passed': True}]})
print('a progress line')
print(json.dumps({'result': answer}))
`;

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'continue-cut-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const scratch = join(folder, 'original-run');
  const workshop = join(folder, 'workshop');
  const file = join(workshop, 'tools/assemble-a-plan-into-a-cut/do-work/assemble.py');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, fakeCutter);
  for (const name of ['plans', 'voice', 'work', 'seen', 'specs']) mkdirSync(join(scratch, name), { recursive: true });
  const run = { run: 'original-run-12', recipe: 'workflow:original', step: 'edit' };
  const req = { made_by_run: run, scratch, plans: { folder: join(scratch, 'plans') }, voice: { folder: join(scratch, 'voice') },
    folders: Object.fromEntries(['work', 'seen', 'specs'].map(name => [name, join(scratch, name)])), extends: { read_json: join(scratch, 'devices.json') } };
  const plan = { slug: 'the-plan', segments: [{ kind: 'teach', text: 'Keep these words.' }] };
  const devices = { voice: { word_timer: { argv: ['existing-timer'] } }, rules: { room_after_s: 0.15 } };
  const save = (path, value) => { writeFileSync(path, JSON.stringify(value)); return { path, json_sha256: jsonDigest(value) }; };
  const job = { version: 1, run, slug: plan.slug, request: save(join(scratch, 'request.json'), req),
    plan: save(join(scratch, 'plans/the-plan.json'), plan), supporting_json: [save(join(scratch, 'devices.json'), devices)],
    runtime: { python, workshop, path_prefix: [] } };
  const jobFile = join(folder, 'job.json');
  const saveJob = () => writeFileSync(jobFile, JSON.stringify(job));
  saveJob();
  return { folder, scratch, req, plan, job, jobFile, saveJob, save, run: phase => continueCut({ jobFile, phase, out: join(folder, 'reports', phase) }) };
}

test('inspect checks original identity and inventories artifacts without starting the cutter', t => {
  const f = fixture(t);
  writeFileSync(join(f.req.folders.seen, 'the-plan.mp4'), 'already made');
  const result = f.run('inspect');
  assert.equal(result.status, 'inspected');
  assert.equal(result.final.exists, true);
  assert.equal(existsSync(join(f.scratch, 'called.json')), false);
  assert.deepEqual(result.run, f.job.run);
  assert.equal(JSON.parse(readFileSync(result.report)).ok, true);
});

test('canonical pins tolerate JSON formatting and refuse changed creative content before effects', t => {
  const f = fixture(t);
  writeFileSync(f.job.plan.path, `${JSON.stringify(f.plan, null, 2)}\n`);
  assert.equal(prepare(f.job).plan.value.slug, 'the-plan');
  writeFileSync(f.job.plan.path, JSON.stringify({ ...f.plan, segments: [{ text: 'New unapproved words' }] }));
  assert.throws(() => f.run('timeline'), /plan changed/);
  assert.equal(existsSync(join(f.scratch, 'called.json')), false);
});

test('a different original run and an unpinned extension are refused', t => {
  const f = fixture(t);
  f.job.run = { ...f.job.run, run: 'replacement-run' };
  assert.throws(() => prepare(f.job), /different run/);
  f.job.run = f.req.made_by_run;
  f.job.supporting_json = [];
  assert.throws(() => prepare(f.job), /unpinned JSON/);
});

test('latent voice generation and caller command fields are refused', t => {
  const f = fixture(t);
  f.job.request = f.save(f.job.request.path, { ...f.req, voice: { ...f.req.voice, say: { argv: ['new-voice'] } } });
  assert.throws(() => prepare(f.job), /existing voice takes/);
  assert.throws(() => prepare({ ...f.job, command: 'anything' }), /unsupported fields: command/);
  assert.throws(() => prepare({ ...f.job, runtime: { ...f.job.runtime, argv: ['anything'] } }), /unsupported fields: argv/);
});

test('timeline calls only the installed cutter with the original request and retains its result and logs', t => {
  const f = fixture(t);
  const result = f.run('timeline');
  assert.equal(result.status, 'timeline_measured');
  assert.equal(result.answer.result.seconds, 3);
  const called = JSON.parse(readFileSync(join(f.scratch, 'called.json')));
  assert.deepEqual(called, { phase: 'timeline', slug: 'the-plan', request: f.job.request.path, run: f.job.run });
  assert.match(readFileSync(result.process.stdout, 'utf8'), /a progress line/);
  assert.equal(result.final.exists, false);
});

test('an explicit offline model policy disables model-network lookups without changing the original request', t => {
  const f = fixture(t);
  const before = readFileSync(f.job.request.path);
  f.job.runtime.offline_models = true;
  f.saveJob();
  const result = f.run('timeline');
  assert.equal(result.ok, true);
  assert.equal(result.runtime.offline_models, true);
  assert.deepEqual(JSON.parse(readFileSync(join(f.scratch, 'model-environment.json'))), {
    HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_DATASETS_OFFLINE: '1'
  });
  assert.deepEqual(readFileSync(f.job.request.path), before);
  f.job.runtime.offline_models = 'true';
  assert.throws(() => prepare(f.job), /offline_models must be a boolean/);
});

test('build refuses an existing final without invoking the cutter or changing it', t => {
  const f = fixture(t);
  const final = join(f.req.folders.seen, 'the-plan.mp4');
  writeFileSync(final, 'already made');
  const result = f.run('build');
  assert.equal(result.ok, false);
  assert.match(result.error, /final already exists/);
  assert.equal(readFileSync(final, 'utf8'), 'already made');
  assert.equal(existsSync(join(f.scratch, 'called.json')), false);
});

test('a successful build keeps the original run and request and releases its own claim', t => {
  const f = fixture(t);
  const before = readFileSync(f.job.request.path, 'utf8');
  const result = f.run('build');
  assert.equal(result.status, 'built');
  assert.equal(result.ok, true);
  assert.equal(result.final.exists, true);
  assert.equal(readFileSync(f.job.request.path, 'utf8'), before);
  assert.equal(existsSync(join(f.scratch, '.continue-the-plan.lock.json')), false);
});

test('an existing claim is retained and a cutter refusal remains a failed phase', t => {
  const f = fixture(t);
  const lock = join(f.scratch, '.continue-the-plan.lock.json');
  writeFileSync(lock, '{"token":"somebody-else"}');
  assert.match(f.run('timeline').error, /already holds/);
  assert.equal(readFileSync(lock, 'utf8'), '{"token":"somebody-else"}');
  rmSync(lock);
  f.job.request = f.save(f.job.request.path, { ...f.req, fixture_error: true });
  f.saveJob();
  const result = f.run('build');
  assert.equal(result.ok, false);
  assert.equal(result.process.exit, 1);
  assert.match(result.answer.error, /refused this take/);
  assert.equal(existsSync(lock), false);
});

test('a changed installed entrypoint is refused when the owner pinned its observed source', t => {
  const f = fixture(t);
  f.job.runtime.entrypoint_sha256 = '0'.repeat(64);
  assert.throws(() => prepare(f.job), /entrypoint changed/);
});

test('layout uses the existing cutter layout operation and claims derived work without making a final', t => {
  const f = fixture(t);
  const result = f.run('lay-out');
  assert.equal(result.status, 'laid_out');
  assert.equal(result.final.exists, false);
  assert.equal(JSON.parse(readFileSync(join(f.scratch, 'called.json'))).phase, 'lay-out');
  assert.equal(existsSync(join(f.scratch, '.continue-the-plan.lock.json')), false);
});

test('a storyboard refuses any existing final before its sampling program can start', t => {
  const f = fixture(t);
  const final = join(f.req.folders.seen, 'the-plan.mp4');
  writeFileSync(final, 'existing final bytes');
  const result = f.run('storyboard');
  assert.equal(result.ok, false);
  assert.match(result.error, /final already exists/);
  assert.equal(readFileSync(final, 'utf8'), 'existing final bytes');
  assert.equal(existsSync(join(f.folder, 'reports/storyboard/storyboard-artifacts')), false);
});

test('keep-only storyboard recovery requires bounded exact file pins and rejects executable fields', t => {
  const f = fixture(t);
  assert.throws(() => f.run('keep-storyboard'), /requires reviewed storyboard file pins/);
  const raw = path => ({ path: join(f.folder, path), sha256: 'a'.repeat(64) });
  f.job.storyboard = { manifest: raw('storyboard.json'), keep_list: raw('keep-list.jsonl'), sample_edit: raw('sample-edit.json'),
    storyboard_entrypoint_sha256: 'b'.repeat(64), artifacts: [{ path: join(f.folder, 'frame-001.jpg'), identity: '1f:' + 'c'.repeat(64), bytes: 123 }] };
  assert.equal(prepare(f.job).job.storyboard.artifacts.length, 1);
  f.job.storyboard.argv = ['anything'];
  assert.throws(() => prepare(f.job), /unsupported fields: argv/);
  delete f.job.storyboard.argv;
  f.job.storyboard.artifacts.push(f.job.storyboard.artifacts[0]);
  assert.throws(() => prepare(f.job), /own path/);
  f.job.storyboard.artifacts.pop();
  f.job.storyboard.artifacts[0].bytes = 0;
  assert.throws(() => prepare(f.job), /positive byte count/);
});

test('quality resume requires the reviewed wanted file and worker source hashes', t => {
  const f = fixture(t);
  assert.throws(() => f.run('resume-quality'), /requires the reviewed wanted file/);
  f.job.quality = { wanted: { path: join(f.scratch, 'work/the-plan/upscale-wanted.json'), sha256: 'a'.repeat(64) },
    entrypoint_sha256: 'b'.repeat(64), worker_sha256: 'c'.repeat(64) };
  assert.equal(prepare(f.job).job.quality.worker_sha256, 'c'.repeat(64));
  f.job.quality.command = 'anything';
  assert.throws(() => prepare(f.job), /unsupported fields: command/);
  delete f.job.quality.command;
  f.job.quality.worker_sha256 = 'unpinned';
  assert.throws(() => prepare(f.job), /reviewed raw SHA256/);
});

test('runtime preparation is bounded and later execution verifies it before starting the cutter', t => {
  const f = fixture(t);
  const source = join(f.folder, 'held-workshop');
  const dependency = join(source, 'node_modules/fixture-hash');
  mkdirSync(dependency, { recursive: true });
  for (const root of [source, f.job.runtime.workshop]) {
    writeFileSync(join(root, 'package.json'), '{"name":"fixture-workshop"}');
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"node_modules/fixture-hash":{"version":"1.0.0"}}}');
  }
  writeFileSync(join(dependency, 'package.json'), '{"name":"fixture-hash","version":"1.0.0","main":"index.js"}');
  writeFileSync(join(dependency, 'index.js'), 'throw new Error("must not be executed");');
  f.job.runtime.node_dependencies = { source_workshop: source, specifiers: ['fixture-hash'] };
  f.saveJob();
  const before = readFileSync(f.job.request.path);
  const missing = f.run('lay-out');
  assert.equal(missing.ok, false);
  assert.match(missing.error, /run prepare-runtime/);
  assert.equal(existsSync(join(f.scratch, 'called.json')), false);
  const ready = f.run('prepare-runtime');
  assert.equal(ready.status, 'runtime_prepared');
  assert.equal(ready.runtime.node_dependencies.linked, true);
  assert.equal(existsSync(join(f.scratch, 'called.json')), false);
  assert.equal(f.run('timeline').ok, true);
  assert.deepEqual(readFileSync(f.job.request.path), before);
  writeFileSync(join(f.job.runtime.workshop, 'package-lock.json'), '{}');
  const refused = f.run('build');
  assert.match(refused.error, /different package-lock.json/);
  assert.equal(refused.final.exists, false);
  assert.equal(existsSync(join(f.scratch, '.continue-the-plan.lock.json')), false);
});

test('the registered continuation phases and required input stay bounded', () => {
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url)));
  const row = card.records[0].payload;
  assert.equal(row.id, 'tool:continue-an-existing-cut');
  assert.equal(row.invoke.kind, 'on-your-computer');
  assert.deepEqual(row.input_schema.properties.phase.enum, ['inspect', 'prepare-runtime', 'inspect-streams', 'timeline', 'lay-out', 'storyboard', 'storyboard-samples', 'keep-storyboard', 'resume-quality', 'build', 'build-checkpoint', 'render-checkpoint', 'keep-checkpoint', 'apply-operations', 'make-a-version', 'render-final']);
  assert.deepEqual(row.input_schema.required, ['job', 'phase', 'out']);
  assert.equal(row.input_schema.additionalProperties, false);
});

test('a compiled checkpoint cannot accidentally restart source planning or relayout', t => {
  const f = fixture(t);
  const manifest = join(f.scratch, 'checkpoint-lineage.json');
  const content = Buffer.from('{"protocol":"fixture"}');
  writeFileSync(manifest, content);
  f.job.checkpoint = { manifest: { path: manifest, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') } };
  f.saveJob();
  for (const phase of ['timeline', 'lay-out', 'build', 'resume-quality']) assert.throws(() => f.run(phase), /must not replan or relayout/);
  assert.throws(() => f.run('keep-checkpoint'), /exact existing render receipt/);
  assert.equal(existsSync(join(f.scratch, 'called.json')), false);
});

test('sample-only storyboard refuses an existing final before starting any helper', t => {
  const f = fixture(t);
  const final = join(f.req.folders.seen, 'the-plan.mp4');
  writeFileSync(final, 'existing final');
  const result = f.run('storyboard-samples');
  assert.equal(result.ok, false);
  assert.match(result.error, /final already exists/);
  assert.equal(readFileSync(final, 'utf8'), 'existing final');
  assert.equal(existsSync(join(f.scratch, 'called.json')), false);
});

test('render-only checkpoint passes its explicit flag and never reports kept or final completion', t => {
  for (const claimedKept of [false, true]) {
    const f = fixture(t);
    const manifest = join(f.scratch, 'checkpoint-lineage.json');
    const bytes = Buffer.from('{"protocol":"fixture"}');
    writeFileSync(manifest, bytes);
    f.job.checkpoint = { manifest: { path: manifest, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };
    const interpreter = join(f.folder, 'fixture-interpreter');
    writeFileSync(interpreter, `#!${python}\nimport json, pathlib, sys
assert sys.argv[-1] == '--render-only'
job = json.loads(pathlib.Path(sys.argv[sys.argv.index('--job') + 1]).read_text())
req = json.loads(pathlib.Path(job['request']['path']).read_text())
out = pathlib.Path(sys.argv[sys.argv.index('--out') + 1]); out.mkdir(parents=True)
unfinished = pathlib.Path(req['folders']['work'], job['slug'], job['slug'] + '.mp4')
unfinished.parent.mkdir(parents=True, exist_ok=True); unfinished.write_bytes(b'already rendered fixture')
final = str(pathlib.Path(req['folders']['seen'], job['slug'] + '.mp4'))
receipt = out / 'render-receipt.json'
receipt.write_text(json.dumps({'protocol':'compiled-cut-render/1','slug':job['slug'],'run':job['run'],
 'checkpoint':job['checkpoint']['manifest'],'unfinished':str(unfinished),'final':final,'wholeness':{'whole':True}}))
print(json.dumps({'result':{'slug':job['slug'],'rendered':True,'kept':${claimedKept ? 'True' : 'False'},'approved':False,
 'unfinished':str(unfinished),'render_receipt':str(receipt),'next_phase':'keep-checkpoint'}}))
`);
    chmodSync(interpreter, 0o700);
    f.job.runtime.python = interpreter; f.saveJob();
    const result = f.run('render-checkpoint');
    assert.equal(result.ok, !claimedKept);
    assert.equal(result.status, claimedKept ? 'failed' : 'checkpoint_rendered_not_kept');
    assert.equal(result.final.exists, false);
    assert.equal(existsSync(join(f.scratch, '.continue-the-plan.lock.json')), false);
  }
});

test('sample recovery accepts only a bounded unchanged raw manifest pin', t => {
  const f = fixture(t);
  const path = join(f.folder, 'recovery.json');
  const content = '{"protocol":"existing-storyboard-sample-recovery/1"}';
  writeFileSync(path, content);
  f.job.sample_recovery = { path, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') };
  assert.equal(prepare(f.job).job.sample_recovery.path, path);
  f.job.sample_recovery.argv = ['unreviewed'];
  assert.throws(() => prepare(f.job), /unsupported fields/);
  delete f.job.sample_recovery.argv;
  writeFileSync(path, content + ' ');
  assert.throws(() => prepare(f.job), /recovery manifest changed/);
  assert.equal(existsSync(join(f.scratch, 'called.json')), false);
});
