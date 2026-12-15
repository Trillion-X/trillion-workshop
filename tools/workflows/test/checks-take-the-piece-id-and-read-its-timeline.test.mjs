// tools/workflows/test/checks-take-the-piece-id-and-read-its-timeline.test.mjs
// workflow:make-one-piece-checks takes the piece by input.piece_id, the name the content workflow, the edit and fix-once use,
// and reads the piece's timeline from its row (Dec 15 2026). A content run's input names no input.piece, so before this the
// checks' version preview skipped and gather answered cut null after every failed review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { changeAtPath, correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/make-one-piece-checks-before-piece-id.json', import.meta.url), 'utf8'));
const record = correction('checks-take-the-piece-id-and-read-its-timeline');
const before = fixture.definition;
const stepOf = (definition, id) => definition.steps.find(step => step.id === id);
// The fixture is the observed row with names, home paths and database names replaced, so its step bytes differ from the
// live row's. The record's own hashes are the live row's, and the corrector checks them when it applies the record; here
// the same changes are pinned to the fixture's steps, and nothing else of the record is altered.
const pinned = { ...record, steps: record.steps.map(part => {
  if (!part.changes) return part;
  const step = structuredClone(stepOf(before, part.step)), original = hash(step);
  part.changes.forEach(change => changeAtPath(step, change));
  return { ...part, original_step_sha256: original, corrected_step_sha256: hash(step) };
}) };
const after = correctedDefinition(before, pinned).definition;
const edgesFrom = (definition, id) => definition.edges.filter(edge => edge.from === id);

// The content run's input shape: the piece named only by its row, never input.piece.
const PIECE_ID = 'thing:fixture:piece:a-short';
const TIMELINE = 'project_folder:a-short';
const VERSION = '1f:' + 'b'.repeat(64);
const DATABASE = 'fixture_for_who_runs_it';
const READ_TIMELINE = { from: 'steps', key: 'checks#piece', path: 'output.rows.0.timeline' };

const bindings = (value, keep, found = []) => {
  if (Array.isArray(value)) value.forEach(item => bindings(item, keep, found));
  else if (value && typeof value === 'object') {
    if (value.$kind === 'binding' && keep(value.select ?? {})) found.push(value.select);
    Object.values(value).forEach(item => bindings(item, keep, found));
  }
  return found;
};
const inputPaths = definition => bindings(definition, select => select.from === 'input').map(select => select.path);

test('the record applies once to the observed row and reads no input.piece afterwards', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.equal(correctedDefinition(before, pinned).changed, true);
  assert.equal(correctedDefinition(after, pinned).changed, false, 'a second apply changes nothing');
  for (const part of record.steps.filter(part => part.added_step)) assert.equal(hash(part.added_step), part.corrected_step_sha256);
  for (const part of record.steps.filter(part => part.changes))
    for (const key of ['original_step_sha256', 'corrected_step_sha256']) assert.match(part[key], /^[0-9a-f]{64}$/, `${part.step} ${key}`);
  assert.throws(() => correctedDefinition(before, { ...record, steps: record.steps.filter(part => part.step === 'checks#gather') }),
    /step_changed/, 'a row whose step is not the reviewed original is refused, never overwritten');
  assert.equal(inputPaths(before).filter(path => path === 'piece').length, 6);
  assert.deepEqual(inputPaths(after).filter(path => path === 'piece'), []);
  assert.deepEqual(stepOf(after, 'checks#buyer-words').config.inputs.piece.select, { from: 'input', path: 'piece_id' });
  const starts = after.steps.map(step => step.id).filter(id => !after.edges.some(edge => edge.to === id));
  assert.deepEqual(starts, ['checks#piece'], 'the checks start by reading the piece row');
  // Every place that read input.piece as the timeline now reads the one answer checks#piece gives.
  for (const [id, count] of [['checks#version-preview', 2], ['checks#gather', 2], ['checks#verdicts', 1]])
    assert.equal(bindings(stepOf(after, id), select => select.key === 'checks#piece').length, count, id);
  for (const select of bindings(after, select => select.key === 'checks#piece')) assert.deepEqual(select, READ_TIMELINE);
});

test('checks#piece reads the timeline of the piece row and finds nothing for a missing row, a row with no timeline or no id', async () => {
  const piece = stepOf(after, 'checks#piece');
  assert.equal(piece.config.name, 'tool:run-sql-in-my-database');
  assert.deepEqual(bindings(piece.config.input.params, () => true).map(select => select.path), [undefined, 'piece_id']);
  assert.deepEqual(piece.config.input.database, stepOf(after, 'checks#verdicts').config.input.database, 'the piece database the verdicts use');
  const db = new PGlite();
  await db.exec(`create table public.things (id text primary key, kind text not null, facts jsonb not null default '{}'::jsonb);
    insert into public.things values
      ('${PIECE_ID}', 'piece', '{"timeline":"${TIMELINE}"}'),
      ('thing:fixture:piece:no-timeline', 'piece', '{}'),
      ('thing:fixture:piece:empty-timeline', 'piece', '{"timeline":""}'),
      ('thing:fixture:script:a-short', 'script', '{"timeline":"${TIMELINE}"}');`);
  const read = async id => (await db.query(piece.config.input.sql, [id])).rows;
  assert.deepEqual(await read(PIECE_ID), [{ id: PIECE_ID, timeline: TIMELINE }]);
  for (const id of ['thing:fixture:piece:missing', 'thing:fixture:piece:no-timeline', 'thing:fixture:piece:empty-timeline', 'thing:fixture:script:a-short', ''])
    assert.deepEqual(await read(id), [], id || 'no piece_id');
  await db.close();
});

test('no timeline found leads only to checks#piece#none, which fails the run naming the piece_id and database', () => {
  const out = edgesFrom(after, 'checks#piece');
  assert.deepEqual(out.map(edge => [edge.to, edge.kind]).sort(), [['checks#buyer-words', 'on_result'], ['checks#piece#none', 'on_result']]);
  const found = out.find(edge => edge.to === 'checks#buyer-words').config, none = out.find(edge => edge.to === 'checks#piece#none').config;
  // An edge condition reads only its step's own answer (the owner database's save trigger refuse_edges_that_read_steps
  // refuses any select.from but "input" anywhere in it). The SQL answers a row only for a non-empty timeline, so the
  // row count decides: none is row_count = 0, found is the same test negated.
  for (const config of [found, none]) {
    assert.deepEqual(bindings(config, () => true).map(select => select.from), ['input']);
    assert.deepEqual(config.select, { from: 'input', path: 'output.row_count' });
    assert.deepEqual(config.transform[0], { op: 'op:core.eq', args: { value: 0 } });
  }
  assert.equal(none.transform.length, 1);
  assert.deepEqual(found.transform.slice(1), [{ op: 'op:core.not' }]);
  for (const edge of after.edges) assert.deepEqual(bindings(edge, select => select.from !== 'input'), [], `${edge.from} -> ${edge.to}`);
  const stop = stepOf(after, 'checks#piece#none');
  assert.equal(stop.kind, 'fail');
  assert.deepEqual(edgesFrom(after, 'checks#piece#none'), [], 'the run ends there: nothing reaches the version preview');
  const words = stop.config.error.transform[0].args.values;
  assert.equal(stop.config.error.transform[0].op, 'op:core.concat');
  assert.match(words[0], /^The checks need the piece's timeline, and input\.piece_id $/);
  assert.deepEqual(words[1].transform[0].args.values.map(value => value.select?.path ?? value), ['piece_id', '(none given)']);
  assert.match(words[2], /names no piece row with facts\.timeline in/);
  assert.deepEqual(words[3], stepOf(after, 'checks#verdicts').config.input.database);
  assert.match(words[4], /workflow:keep-a-thing, then reopen the run\.$/);
});

const previewProgram = definition => stepOf(definition, 'checks#version-preview').config.input.argv[2];
const runPreview = (program, given) => {
  const done = spawnSync('python3', ['-I', '-c', program], { input: JSON.stringify(given), encoding: 'utf8', env: { PATH: process.env.PATH } });
  return { code: done.status, answer: JSON.parse(done.stdout.trim().split('\n').at(-1)) };
};

test('with the timeline checks#piece answers, the version preview does not skip for a missing piece', () => {
  const stdin = stepOf(after, 'checks#version-preview').config.input.stdin.transform[0].args.values[0];
  assert.deepEqual(stdin.piece.select, READ_TIMELINE);
  // What the preview's stdin holds for a content run once checks#piece found the row: piece from that answer, the version
  // the edit answered, the run's database.
  const preview = runPreview(previewProgram(after), { piece: TIMELINE, version: VERSION, database: DATABASE });
  assert.equal(preview.answer.skipped, undefined, JSON.stringify(preview.answer));
  // With a version, a piece and a database the program goes on to make the preview; here it stops only for the work place.
  assert.equal(preview.code, 1);
  assert.match(preview.answer.error, /WF_WORKSHOP_PLACE/);
});

test('the observed row, given a content run input, hands the preview no piece and it skips (the failure this corrects)', () => {
  const stdin = stepOf(before, 'checks#version-preview').config.input.stdin.transform[0].args.values[0];
  assert.deepEqual(stdin.piece.select, { from: 'input', path: 'piece' });
  // A content run's input holds piece_id and no piece, so this binding (omit_if_missing) leaves piece out.
  assert.equal(stdin.piece.omit_if_missing, true);
  const preview = runPreview(previewProgram(before), { version: VERSION, database: DATABASE });
  assert.equal(preview.code, 0);
  assert.match(preview.answer.skipped, /piece/);
});
