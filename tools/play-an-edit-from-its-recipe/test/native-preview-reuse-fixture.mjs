// Explicit native integration fixture: four new program-only test runs in the existing wf owner and run records.
// It never starts, resumes, corrects or cancels any content workflow. No canonical recipe/task values are changed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { identityOfFileBytes } from '../../content-identity/read-data/made-from.mjs';
import { askTheReader, sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { correctedDefinition, correction, hash } from '../../workflows/do-work/correct-checks-read-bindings.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, out, ...extra] = process.argv.slice(2);
assert.match(commit ?? '', /^[a-f0-9]{40}$/);
assert.ok(isAbsolute(out ?? '') && !extra.length);
const actor = 'ai:chatgpt-ws8-engine-server-6c0a393d164d';
const task = 'record:calendar-task:finding-checks-reuse-a-preview-measure-after-its-bytes-change-2026-12-11';
const database = 'trillion_x_pursuits_for_who_runs_it';
const selected = ['tools/play-an-edit-from-its-recipe', 'tools/content-identity', 'tools/run-sql-in-my-database',
  'tools/workflows/do-work/correct-checks-read-bindings.mjs', 'tools/workflows/corrections/checks-preview-rereads-the-files-it-measures.json'];
const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
assert.equal(git(['rev-parse', 'HEAD']), commit);
assert.equal(git(['status', '--porcelain', '--untracked-files=all', '--', ...selected]), '');
const reader = sqlReader();
assert.ok(reader, 'The native computer must already have its SQL reader.');
const rows = async (sql, params = []) => {
  const result = await askTheReader(reader, { database, sql, params });
  assert.equal(result.exit_code, 0, result.error);
  assert.ok(Array.isArray(result.result?.rows));
  return result.result.rows;
};
const claim = await rows(`select t.id,t.taken_by,t.taken_at,t.details->'take_request'->>'key' as claim_key,
  a.live->>'seen_at' as heartbeat,clock_timestamp()::text as observed_at
  from public.calendar_tasks t join public.users a on a.id=t.taken_by
  where t.id=$1 and t.status='In progress' and t.taken_by=$2
    and a.live->>'how'='heartbeat' and (a.live->>'seen_at')::timestamptz <= clock_timestamp()
    and (a.live->>'seen_at')::timestamptz + (a.live->>'minutes')::numeric * interval '1 minute' > clock_timestamp()`, [task, actor]);
assert.equal(claim.length, 1, 'This native fixture belongs to the actual live original task claim.');
assert.equal(claim[0].claim_key, 'ws8-preview-take-20261212-6c0a393d164d-v1:take:' + task);
const kept = await rows('select definition,input_schema,source from public.workflow_recipes where recipe=$1', ['workflow:make-one-piece-checks']);
assert.equal(kept.length, 1);
const before = kept[0], rule = correction('checks-preview-rereads-the-files-it-measures');
const planned = correctedDefinition(before.definition, rule).definition;
const steps = new Map(planned.steps.map(step => [step.id, step]));
assert.equal(steps.get('checks#version-preview').config.context.fresh, true);
const binds = (value, step, path) => value && typeof value === 'object' &&
  ((value.$kind === 'binding' && value.select?.from === 'steps' && value.select.key === step && value.select.path === path)
    || Object.values(value).some(child => binds(child, step, path)));
assert.ok(binds(steps.get('checks#gather').config.input.stdin, 'checks#version-preview', 'output.cut'));
assert.ok(binds(steps.get('checks#gather').config.input.stdin, 'checks#version-preview', 'output.version_preview'));
assert.ok(binds(steps.get('checks#measure').config.input, 'checks#gather', 'output.request'));

const work = join(out, 'synthetic-preview-work');
mkdirSync(work, { recursive: true });
const proofPath = join(out, 'native-preview-reuse.json');
const proof = { protocol: 'native-preview-byte-reuse-fixture/1', ok: false, source: { commit,
  files: git(['ls-files', '--', ...selected]).split('\n').map(path => ({ path, git_blob: git(['rev-parse', `${commit}:${path}`]) })) },
  actor, original_task: task, claim: claim[0], canonical_before: hash(before), correction_rule_sha256: hash(rule),
  canonical_bindings_verified: true, canonical_values_changed: false, runs: [],
  scope: 'Synthetic program-only workflow fixture through installed wf; actual SQL reader and run recorder, current preview byte/composite owner, real ffmpeg pixel measurement. It validates closure invalidation/reuse with the same cut→gather→request binding shape. It is not a full canonical content workflow or production installation proof.' };
const save = () => writeFileSync(proofPath, JSON.stringify(proof, null, 2) + '\n');
save();
try {
  const wf = JSON.parse(execFileSync('wf', ['build-info'], { encoding: 'utf8', timeout: 10000 }));
  assert.match(wf.built_from ?? '', /^[0-9a-f]{40}$/);
  proof.workflow_host = wf;
  const red = join(work, 'red.mp4'), blue = join(work, 'blue.mp4'), flat = join(work, 'flat.mp4');
  for (const [file, color] of [[red, 'red'], [blue, 'blue']]) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=${color}:s=64x64:r=10:d=0.4`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file], { timeout: 10000 });
  const a = readFileSync(red), b = readFileSync(blue), length = Math.max(a.length, b.length) + 16;
  const when = new Date('2026-12-12T00:00:00.000Z');
  const replace = bytes => {
    const tail = Buffer.alloc(length - bytes.length); tail.writeUInt32BE(tail.length); tail.write('free', 4);
    writeFileSync(flat, Buffer.concat([bytes, tail])); utimesSync(flat, when, when);
  };
  replace(a);
  const original = { bytes: statSync(flat).size, mtime_ms: statSync(flat).mtimeMs, identity: identityOfFileBytes(flat) };
  const log = join(work, 'executed.jsonl'), program = join(root, 'tools/play-an-edit-from-its-recipe/test/preview-reuse-fixture-step.mjs');
  const code = ['tools/play-an-edit-from-its-recipe', 'tools/content-identity', 'tools/run-sql-in-my-database'];
  const read = { database, sql: 'select 50::integer as minimum_luma', params: [] };
  const binding = (key, path) => ({ $kind: 'binding', select: { from: 'steps', key, path } });
  const nested = value => ({ $kind: 'binding', resolve_nested_bindings: true, select: { from: 'literal', value } });
  const step = (id, stage, stdin, context) => ({ id, kind: 'ask', config: { name: 'node',
    input: { argv: [program, stage], stdin, submit: { type: 'object' } }, context: { step_id: id, code, ...context } } });
  const definition = { id: 'workflow:ws8-synthetic-preview-byte-reuse-fixture', name: 'WS8 synthetic preview byte reuse fixture',
    kind: 'workflow', version: 1, is_active: true, steps: [
      step('checks#version-preview', 'version-preview', { flat, cache: join(work, 'preview-cache'), proofs: join(work, 'checks'), log }, { fresh: true }),
      step('checks#gather', 'gather', nested({ cut: binding('checks#version-preview', 'output.cut'),
        version_preview: binding('checks#version-preview', 'output.version_preview'), database, log }), { reads: [read] }),
      step('checks#measure', 'measure', binding('checks#gather', 'output.request'), { reads: [read] }),
    ], edges: [{ from: 'checks#version-preview', to: 'checks#gather', kind: 'always' }, { from: 'checks#gather', to: 'checks#measure', kind: 'always' }] };
  const file = join(work, 'fixture.json');
  writeFileSync(file, JSON.stringify(definition, null, 2) + '\n', { flag: 'wx' });
  proof.fixture_definition_sha256 = hash(definition);
  proof.original_input = original;
  const count = () => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).reduce((sum, item) => ({ ...sum, [item.stage]: (sum[item.stage] ?? 0) + 1 }), {});
  const answers = folder => {
    const found = {};
    for (const line of readFileSync(join(folder, 'answers.jsonl'), 'utf8').trim().split('\n')) {
      const row = JSON.parse(line); if (row.removed) delete found[row.step]; else found[row.step] = row.answer;
    }
    return found;
  };
  const jsonAt = (folder, name) => existsSync(join(folder, name)) ? JSON.parse(readFileSync(join(folder, name), 'utf8')) : {};
  const start = label => {
    const result = spawnSync('wf', ['start', file, JSON.stringify({ work_place: work })], { cwd: root, encoding: 'utf8',
      env: { ...process.env, WF_ACTOR: actor, WF_WORKSHOP_PLACE: root, WF_WORKSHOP_COMMIT: commit }, timeout: 90000, maxBuffer: 4 << 20 });
    const record = { label, status: result.status, signal: result.signal, error_code: result.error?.code ?? null,
      stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    proof.runs.push(record); save();
    assert.equal(result.status, 0, `Native start failed; inspect this exact receipt before any further start: ${record.stderr}`);
    assert.equal(result.signal, null);
    const shown = JSON.parse(record.stdout);
    assert.equal(shown.status, 'completed', 'Only a completed program-only fixture can advance to its next test run.');
    const folder = shown.run;
    assert.ok(isAbsolute(folder ?? '') && basename(folder).endsWith('workflow_ws8-synthetic-preview-byte-reuse-fixture'));
    record.run = folder;
    record.answers = answers(folder); record.closures = jsonAt(folder, 'closures.json'); record.reused = jsonAt(folder, 'reused.json');
    record.counts = count(); record.started_by = jsonAt(folder, 'started_by.json'); record.tree = jsonAt(folder, 'workshop_tree.json');
    assert.equal(record.started_by, actor);
    save();
    return record;
  };
  const first = start('original red bytes'), same = start('same red bytes');
  assert.deepEqual(first.counts, { 'version-preview': 1, gather: 1, measure: 1 });
  assert.deepEqual(same.counts, { 'version-preview': 2, gather: 1, measure: 1 });
  assert.deepEqual(Object.keys(same.reused).sort(), ['checks#gather', 'checks#measure']);
  assert.equal(first.answers['checks#version-preview'].cut, same.answers['checks#version-preview'].cut);
  replace(b);
  proof.changed_input = { bytes: statSync(flat).size, mtime_ms: statSync(flat).mtimeMs, identity: identityOfFileBytes(flat) };
  assert.equal(proof.changed_input.bytes, original.bytes); assert.equal(proof.changed_input.mtime_ms, original.mtime_ms);
  assert.notEqual(proof.changed_input.identity, original.identity);
  const changed = start('blue bytes with unchanged size and mtime'), unchanged = start('same blue bytes');
  assert.deepEqual(changed.counts, { 'version-preview': 3, gather: 2, measure: 2 });
  assert.deepEqual(unchanged.counts, { 'version-preview': 4, gather: 2, measure: 2 });
  assert.deepEqual(Object.keys(changed.reused), []);
  assert.deepEqual(Object.keys(unchanged.reused).sort(), ['checks#gather', 'checks#measure']);
  for (const id of ['checks#gather', 'checks#measure']) {
    assert.equal(first.closures[id].closure, same.closures[id].closure);
    assert.notEqual(same.closures[id].closure, changed.closures[id].closure);
    assert.equal(changed.closures[id].closure, unchanged.closures[id].closure);
  }
  assert.equal(first.answers['checks#measure'].passes, true);
  assert.equal(changed.answers['checks#measure'].passes, false);
  assert.notEqual(first.answers['checks#measure'].cut, changed.answers['checks#measure'].cut);
  const runIds = proof.runs.map(run => basename(run.run));
  const recorded = await rows('select run_id,status,wf_built_from,started_by from public.wf_runs where run_id=any($1::text[]) order by run_id', [runIds]);
  assert.equal(recorded.length, 4, 'All four native runs must be read back through their existing canonical recorder.');
  assert.ok(recorded.every(row => row.status === 'completed'));
  proof.canonical_run_rows = recorded;
  const after = await rows('select definition,input_schema,source from public.workflow_recipes where recipe=$1', ['workflow:make-one-piece-checks']);
  assert.equal(hash(after[0]), hash(before), 'The fixture must not change the canonical workflow.');
  proof.canonical_unchanged_after = true;
  proof.ok = true;
} catch (error) {
  proof.failure = { name: error.name, message: error.message };
  process.exitCode = 1;
} finally { save(); process.stdout.write(JSON.stringify(proof) + '\n'); }
