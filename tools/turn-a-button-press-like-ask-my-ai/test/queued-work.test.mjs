// tool:read-a-button-press (src/read-a-press.mjs readAButtonPress): one press of each shape a job row takes, read into the
// job's words with its identity; and the fit rule a page uses before it draws a button or sends a press (largestPress,
// runInputOf), against the one fact field a run's input travels in.
import test from 'node:test';
import assert from 'node:assert/strict';
import rows from '../src/queued-work.json' with { type: 'json' };
import { readAButtonPress, readPress, largestPress, runInputOf, QueuedWorkError } from '../src/read-a-press.mjs';
import * as queuedWork from '../src/queued-work.mjs';

const FIELD = 1024;
const row = id => rows.jobs.find(job => job.id === id);

test('a press with one-line context reads into the row\'s job words, said words and identity', () => {
  const read = readAButtonPress({ job_id: 'fix-post', context: { post_id: 'post_42' }, press_key: 'k1' });
  assert.match(read.asked_id, /^asked:[0-9a-f]{24}$/);
  assert.equal(read.job_id, 'fix-post');
  assert.equal(read.label, row('fix-post').label);
  assert.match(read.job, /post post_42/);
  assert.equal(read.said, 'Fix a post so it is ready everywhere it is going');
  assert.deepEqual(read.context, { post_id: 'post_42' });
  assert.equal('steps' in read, false);
  assert.equal(readAButtonPress({ job_id: 'fix-post', context: { post_id: 'post_42' }, press_key: 'k1' }).asked_id, read.asked_id, 'the same press is the same identity');
  assert.notEqual(readAButtonPress({ job_id: 'fix-post', context: { post_id: 'post_42' }, press_key: 'k2' }).asked_id, read.asked_id, 'a new key is new work');
});

test('a row with optional context takes it empty; a row with multiline context takes paragraphs', () => {
  const optional = readAButtonPress({ job_id: 'hand-corrected-transcript', context: { audio_file: 'a.m4a', transcript_file: 'a.txt' }, press_key: 'k' });
  assert.equal(optional.context.source_reference, '');
  const multiline = readAButtonPress({ job_id: 'canvas-follow-up', context: { source_id: 's1', source_kind: 'note', words: 'first line\nsecond line' }, press_key: 'k' });
  assert.match(multiline.job, /first line\nsecond line/);
});

test('a row with no context reads from the press key alone', () => {
  const read = readAButtonPress({ job_id: 'set-up-free-models', context: {}, press_key: 'k' });
  assert.deepEqual(read.context, {});
  assert.match(read.asked_id, /^asked:/);
});

test('steps are kept and added to the job\'s words, and never change the identity', () => {
  const press = { job_id: 'fix-post', context: { post_id: 'p' }, press_key: 'k' };
  const steps = [{ at: '2026-12-16T10:00:00.000Z', kind: 'open', label: 'Posts', where: '/posts' }, { at: 'not a time', kind: 'x', label: 'y', where: 'z' }];
  const read = readAButtonPress({ ...press, steps });
  assert.deepEqual(read.steps, [steps[0]], 'a step that is not one is left out');
  assert.match(read.job, new RegExp(rows.steps.heading.replace(/[()]/g, '\\$&')));
  assert.equal(read.asked_id, readAButtonPress(press).asked_id);
});

test('a job with no row, or context that does not fit its row, is refused in the row\'s own words', () => {
  assert.throws(() => readAButtonPress({ job_id: 'no-such-job', context: {}, press_key: 'k' }), error => error instanceof QueuedWorkError && error.status === 404 && error.message === rows.words.unknown_job);
  assert.throws(() => readAButtonPress({ job_id: 'fix-post', context: {}, press_key: 'k' }), /context\.post_id is required/);
  assert.throws(() => readAButtonPress({ job_id: 'fix-post', context: { post_id: 'a\nb' }, press_key: 'k' }), /one line of text/);
  assert.throws(() => readAButtonPress({ job_id: 'fix-post', context: { post_id: 'p' }, press_key: '' }), /press_key is required/);
});

test('the row entry never hands the run\'s host to readPress as its rows', () => {
  const host = { files: {}, run: () => {} };
  const press = { job_id: 'fix-post', context: { post_id: 'p' }, press_key: 'k' };
  assert.deepEqual(readAButtonPress(press, host), readPress(press));
});

test('queued-work.mjs still exports the same reading, so its callers are unchanged', () => {
  assert.equal(queuedWork.readPress, readPress);
  assert.equal(queuedWork.readAButtonPress, readAButtonPress);
  assert.equal(typeof queuedWork.queuedWork, 'function');
});

test('the fit rule: a row whose largest press fits the fact field can have a button; a row that cannot fit has none', () => {
  // look-into-goal: two names at 300, a key of 100 and 200 bytes around them.
  assert.equal(largestPress(row('look-into-goal')), 300 + 300 + 100 + 200);
  assert.ok(largestPress(row('look-into-goal')) <= FIELD);
  // ask-my-ai: three names at 2000 each can never fit one field.
  assert.ok(largestPress(row('ask-my-ai')) > FIELD);
  const fitting = rows.jobs.filter(job => largestPress(job) <= FIELD).map(job => job.id);
  assert.ok(fitting.includes('fix-post') && fitting.includes('make-funnel') && !fitting.includes('write-in-page'));
});

test('the run input keeps the steps only while they fit, and refuses a press too long without them', () => {
  const steps = Array.from({ length: 40 }, (_, n) => ({ at: '2026-12-16T10:00:00.000Z', kind: 'open', label: `Screen ${n}`, where: `/screen/${n}` }));
  const read = readAButtonPress({ job_id: 'fix-post', context: { post_id: 'p' }, press_key: 'k', steps: steps.slice(0, 2) });
  assert.deepEqual(runInputOf(read, 'k', FIELD), { job_id: 'fix-post', context: { post_id: 'p' }, press_key: 'k', steps: read.steps });
  const many = readAButtonPress({ job_id: 'fix-post', context: { post_id: 'p' }, press_key: 'k', steps });
  assert.deepEqual(runInputOf(many, 'k', FIELD), { job_id: 'fix-post', context: { post_id: 'p' }, press_key: 'k' }, 'steps left out when they would not fit');
  const long = readAButtonPress({ job_id: 'ask-my-ai', context: { title: 't', request: 'r'.repeat(1500), page: 'p' }, press_key: 'k' });
  assert.throws(() => runInputOf(long, 'k', FIELD), error => error.message === rows.words.too_long);
});
