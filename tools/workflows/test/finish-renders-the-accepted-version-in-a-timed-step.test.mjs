// tools/workflows/test/finish-renders-the-accepted-version-in-a-timed-step.test.mjs
// The full-size render of an accepted version was done inside workflow:finish-an-accepted-version-for-each-account's work ask, so no
// program timed it and grade_rule:a-short-renders-in-minutes (render_seconds_per_second) could not be read for it. The render is now its
// own program step (continue-cut.mjs --phase render-final-of-version) that writes {kind: program, step: render, timing_ms} to the run's
// timings, after render#limits reads the format's render-check limits; keep keeps what it made.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { correction, hash } from '../do-work/correct-checks-read-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const record = correction('finish-renders-the-accepted-version-in-a-timed-step');
const added = id => record.steps.find(part => part.step === id).added_step;
const version = '1f:' + 'a'.repeat(64), variant = '1f:' + 'b'.repeat(64);
const PIECE_THING = 'project_folder:a-short';

test('the record changes work, adds render#limits, render and keep after it, and every hash is the reviewed step', () => {
  assert.equal(record.recipe, 'workflow:finish-an-accepted-version-for-each-account');
  assert.deepEqual(record.steps.map(part => part.step), ['work', 'render#limits', 'render', 'keep', 'edges']);
  for (const id of ['render#limits', 'render', 'keep']) assert.equal(hash(added(id)), record.steps.find(part => part.step === id).corrected_step_sha256);
  const [doText, submit] = record.steps[0].changes;
  assert.match(doText.text_after, /^previews at 540p only: the full render is the next steps'/);
  assert.deepEqual(submit.value_after.required, submit.value_before.required, 'did and places stay required');
  assert.equal(submit.value_after.properties.variants.items.properties.version.pattern, '^1f:[0-9a-f]{64}$');
  assert.deepEqual(record.steps.at(-1).edges_changed.map(change => [change.after.from, change.after.to]),
    [['work', 'render#limits'], ['render#limits', 'render'], ['render', 'keep']]);
  assert.equal(added('render').config.name, 'python3');
  assert.equal(added('render#limits').config.name, 'tool:run-sql-in-my-database');
});

test('render#limits reads the limits of the format the piece names, else the one format whose frame is the piece frame', async () => {
  const db = new PGlite();
  await db.exec(`create table public.things (id text primary key, kind text not null, facts jsonb not null default '{}'::jsonb);
    create table public.format_references (format_id text primary key, reference jsonb);
    create table public.coach_settings (id text primary key, settings jsonb);
    insert into public.format_references values ('format:short', '{"frame":{"width":1080,"height":1920}}'), ('format:long', '{"frame":{"width":1920,"height":1080}}'),
      ('format:square', '{"frame":{"width":1080,"height":1080}}'), ('format:square-2', '{"frame":{"width":1080,"height":1080}}');
    insert into public.coach_settings values
      ('record:setting:check-a-rendered-video~format~short', '{"value":{"settings":{"limits":{"seen":{"shot":0.5},"name":"short"}}}}'),
      ('record:setting:check-a-rendered-video~format~long', '{"value":{"settings":{"limits":{"seen":{"shot":0.5},"name":"long"}}}}'),
      ('record:setting:check-a-rendered-video~format~square', '{"value":{"settings":{"limits":{"name":"square"}}}}');
    insert into public.things values
      ('thing:f:piece:framed', 'piece', '{"timeline":"project_folder:framed","picture_format":{"frame":{"width":1080,"height":1920}}}'),
      ('thing:f:piece:chosen', 'piece', '{"timeline":"project_folder:chosen","chosen_format":"format:long","picture_format":{"frame":{"width":1080,"height":1920}}}'),
      ('thing:f:piece:two', 'piece', '{"timeline":"project_folder:two","picture_format":{"frame":{"width":1080,"height":1080}}}'),
      ('thing:f:piece:none', 'piece', '{"timeline":"project_folder:none"}');`);
  const sql = added('render#limits').config.input.sql;
  const read = async timeline => (await db.query(sql, [timeline])).rows;
  assert.deepEqual((await read('project_folder:framed')).map(row => [row.format, row.limits.name]), [['short', 'short']]);
  assert.deepEqual((await read('project_folder:chosen')).map(row => [row.format, row.limits.name]), [['long', 'long']], 'the named format wins over the frame');
  assert.deepEqual(await read('project_folder:two'), [], 'two formats share the frame: none is guessed');
  assert.deepEqual(await read('project_folder:none'), []);
  assert.deepEqual(await read('project_folder:missing'), []);
});

function fakeWorkshop(at, { fail = false } = {}) {
  const program = path.join(at, 'workshop', 'tools', 'continue-an-existing-cut', 'do-work', 'continue-cut.mjs');
  fs.mkdirSync(path.dirname(program), { recursive: true });
  fs.writeFileSync(program, `import fs from 'node:fs';
const args = process.argv.slice(2), job = JSON.parse(fs.readFileSync(args[1], 'utf8'));
fs.appendFileSync(${JSON.stringify(path.join(at, 'calls.jsonl'))}, JSON.stringify({ args, job }) + '\\n');
${fail ? "console.log(JSON.stringify({ error: 'The edit shows something too briefly to see' })); process.exit(1);" : ''}
await new Promise(done => setTimeout(done, 120));
console.log(JSON.stringify({ result: { ok: true, receipt: args[5] + '/final-rendered.json', facts: { role: 'final', version_head: job.ref.slice(0, 11) },
  rendered: { file: args[5] + '/cut.mp4', identity: '1f:' + 'c'.repeat(64), seconds: 0.12, adopted: false, measured: { duration_seconds: 2, width: 1080, height: 1920 } } } }));
`);
  return path.join(at, 'workshop');
}

function render(at, given, workshop) {
  const timings = path.join(at, 'runs', 'run-1', 'timings.jsonl');
  fs.mkdirSync(path.dirname(timings), { recursive: true });
  const done = spawnSync('python3', added('render').config.input.argv, { input: JSON.stringify(given), encoding: 'utf8',
    env: { PATH: process.env.PATH, WF_WORKSHOP_PLACE: workshop, WF_WORK_PLACE: path.join(at, 'place'), WF_TIMINGS: timings } });
  const lines = fs.existsSync(timings) ? fs.readFileSync(timings, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const calls = fs.existsSync(path.join(at, 'calls.jsonl')) ? fs.readFileSync(path.join(at, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { status: done.status, answer: JSON.parse(done.stdout.trim().split('\n').pop() || '{}'), lines, calls, stderr: done.stderr };
}

test('render runs render-final-of-version once per variant, else for the accepted version, and times each in the run timings', t => {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-render-'));
  t.after(() => fs.rmSync(at, { recursive: true, force: true }));
  const workshop = fakeWorkshop(at);
  const limits = { seen: { shot: 0.5 }, dwell: { slow_below: 0.95 } };
  const base = { piece: PIECE_THING, database: 'fixture_db', version, accepted_at: '2026-12-17 13:00:00+00', limits };
  const one = render(at, base, workshop);
  assert.equal(one.status, 0, one.stderr);
  assert.deepEqual(one.answer.renders.map(r => [r.account, r.version, r.identity]), [[null, version, '1f:' + 'c'.repeat(64)]]);
  assert.equal(one.lines.length, 1);
  assert.equal(one.lines[0].kind, 'program');
  assert.equal(one.lines[0].step, 'render');
  assert.ok(one.lines[0].timing_ms >= 100, JSON.stringify(one.lines[0]));
  assert.equal(one.lines[0].piece_s, 2);
  assert.equal(one.calls[0].args.slice(2, 4).join(' '), '--phase render-final-of-version');
  assert.equal(one.calls[0].job.piece, 'a-short');
  assert.equal(one.calls[0].job.ref, version);
  assert.equal(one.calls[0].job.acceptedAtS, Date.parse('2026-12-17T13:00:00Z') / 1000);
  assert.deepEqual(JSON.parse(fs.readFileSync(one.calls[0].job.limits, 'utf8')), limits);
  assert.ok(!('timing_ms' in one.answer.renders[0]), 'a time is a timings line, never the answer');
  // The rule's own measure reads the line by step: render_seconds_per_second with step render.
  const measured = spawnSync('python3', ['-I', '-c', `import json, sys
sys.path.insert(0, ${JSON.stringify(path.resolve(new URL('../../check-a-rendered-video/do-work', import.meta.url).pathname))})
import render_and_grade
print(json.dumps(render_and_grade.render_seconds_per_second({'step': 'render'}, render_and_grade.timing_rows(sys.argv[1]), 2)))`,
    path.join(at, 'runs', 'run-1', 'timings.jsonl')], { encoding: 'utf8' });
  const [perSecond, detail] = JSON.parse(measured.stdout);
  assert.equal(detail.step, 'render');
  assert.equal(detail.lines, 1);
  assert.equal(perSecond, Math.round(one.lines[0].timing_ms / 1000 / 2 * 1000) / 1000);
  const two = render(at, { ...base, variants: [{ account: 'instagram', version: variant }, { account: 'tiktok', version: variant }] }, workshop);
  assert.equal(two.status, 0, two.stderr);
  assert.deepEqual(two.answer.renders.map(r => r.account), ['instagram', 'tiktok']);
  assert.equal(two.lines.filter(line => line.step === 'render').length, 3, 'one more line per variant render');
});

test('render refuses without limits, and a render the program refuses is not answered', t => {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-render-'));
  t.after(() => fs.rmSync(at, { recursive: true, force: true }));
  const base = { piece: PIECE_THING, database: 'fixture_db', version };
  const none = render(at, base, fakeWorkshop(at));
  assert.equal(none.status, 1);
  assert.match(none.answer.error, /no render-check limits row/);
  assert.deepEqual(none.calls, []);
  const refused = render(at, { ...base, limits: { seen: {} } }, fakeWorkshop(at, { fail: true }));
  assert.equal(refused.status, 1);
  assert.match(refused.answer.error, /accepted: The edit shows something too briefly to see/);
  assert.deepEqual(refused.lines, [], 'a failed render writes no timing line');
});

test('the engine hands render the accepted version, the variants, the limits and the database from the run', async () => {
  const seeds = [
    { id: 'seed', kind: 'return', config: { value: { row_count: 1, rows: [{ thing: PIECE_THING, version, at: '2026-12-17T13:00:00Z' }] } } },
    { id: 'work', kind: 'return', config: { value: { did: 'laid the cues', places: [{ where: 'variant/instagram', what: 'music bed' }], variants: [{ account: 'instagram', version: variant }] } } },
    { id: 'render#limits', kind: 'return', config: { value: { row_count: 1, rows: [{ format: 'short', limits: { seen: { shot: 0.5 } } }] } } },
    structuredClone(added('render')),
  ];
  const definition = { id: 'workflow:disposable-finish-render', name: 'Disposable finish render binding', kind: 'workflow', is_active: true, version: 1,
    steps: seeds, edges: seeds.slice(0, -1).map((step, i) => ({ from: step.id, to: seeds[i + 1].id, kind: 'always' })) };
  const run = await runWorkflow({ definitions: [definition], workflow_id: definition.id, input: { fact: { where: 'fixture_for_who_runs_it-connection' } }, partition: 'disposable-finish-render' });
  assert.equal(run.status, 'paused', JSON.stringify(run).slice(0, 1500));
  assert.equal(run.waiting[0].step_id, 'render');
  const stdin = run.waiting[0].input.stdin;
  assert.deepEqual(stdin, { piece: PIECE_THING, version, accepted_at: '2026-12-17T13:00:00Z', database: 'fixture_for_who_runs_it',
    variants: [{ account: 'instagram', version: variant }], limits: { seen: { shot: 0.5 } } });
});
