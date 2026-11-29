// The progress of a page asked one step at a time is one piece per step, never one continuous bar (show/step-pieces.ts and
// FormSteps StepPieces), on the form page and on the booking page; and a new step opens at the top of the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';
import { MAX_PIECES, opensAtTop, piecesOf, runsOf } from '../show/step-pieces.ts';

const piecesIn = (html: string) => [...html.matchAll(/data-step-piece="(\w+)"/g)].map(match => match[1][0]).join('');

test('one piece per step: the steps before are done, the step in view is current, the rest are ahead', () => {
  assert.deepEqual(piecesOf(0, 4), ['current', 'ahead', 'ahead', 'ahead']);
  assert.deepEqual(piecesOf(2, 4), ['done', 'done', 'current', 'ahead']);
  assert.deepEqual(piecesOf(3, 4), ['done', 'done', 'done', 'current']);
  assert.deepEqual(piecesOf(4, 4), ['done', 'done', 'done', 'done'], 'at the end every piece is done');
  assert.deepEqual(piecesOf(9, 4), ['done', 'done', 'done', 'done']);
  assert.deepEqual(piecesOf(-1, 3), ['current', 'ahead', 'ahead']);
  assert.deepEqual(piecesOf(0, 0), [], 'a page with no steps draws no pieces');
});

const letters = (pieces: string[]) => pieces.map(piece => piece[0]).join('');

test('a long form draws at most 30 pieces, and a 25-step form still draws 25', () => {
  assert.equal(MAX_PIECES, 30);
  assert.equal(piecesOf(0, 124).length, 30);
  assert.equal(piecesOf(60, 124).length, 30);
  assert.equal(piecesOf(124, 124).length, 30);
  assert.equal(piecesOf(0, 31).length, 30);
  assert.equal(piecesOf(0, 30).length, 30);
  assert.equal(piecesOf(10, 25).length, 25);
  assert.equal(piecesOf(0, 1000).length, 30);
});

test('past 30 steps a piece is done when every step in its run is done, current when its run holds the current step', () => {
  // 60 steps: each piece is a run of exactly 2 steps (0-1, 2-3, ...).
  assert.equal(letters(piecesOf(0, 60)), 'c' + 'a'.repeat(29));
  assert.equal(letters(piecesOf(1, 60)), 'c' + 'a'.repeat(29), 'the second step of a run is still inside that run');
  assert.equal(letters(piecesOf(2, 60)), 'dc' + 'a'.repeat(28), 'the run before is done once the current step leaves it');
  assert.equal(letters(piecesOf(59, 60)), 'd'.repeat(29) + 'c');
  assert.equal(letters(piecesOf(60, 60)), 'd'.repeat(30), 'at the end every piece is done');
  assert.equal(letters(piecesOf(500, 60)), 'd'.repeat(30));
  assert.equal(letters(piecesOf(-4, 60)), 'c' + 'a'.repeat(29));
  // 124 steps (the assessment): runs of 4 or 5 steps that tile the steps once each.
  const runs = Array.from({ length: 30 }, (_, piece) => Math.floor(((piece + 1) * 124) / 30) - Math.floor((piece * 124) / 30));
  assert.equal(runs.reduce((sum, run) => sum + run, 0), 124);
  assert.ok(runs.every(run => run === 4 || run === 5));
  for (let at = 0; at < 124; at += 1) {
    const pieces = piecesOf(at, 124);
    assert.equal(pieces.filter(piece => piece === 'current').length, 1, `exactly one current piece at ${at}`);
    const current = pieces.indexOf('current');
    assert.ok(pieces.slice(0, current).every(piece => piece === 'done') && pieces.slice(current + 1).every(piece => piece === 'ahead'), `done, current, ahead in order at ${at}`);
  }
  assert.equal(piecesOf(123, 124)[29], 'current');
  assert.equal(piecesOf(0, 124)[0], 'current');
});

test('each piece names the steps it stands for: one each up to 30, equal runs past it that cover every step once', () => {
  assert.deepEqual(runsOf(3), [{ first: 0, last: 0 }, { first: 1, last: 1 }, { first: 2, last: 2 }]);
  const long = runsOf(125);
  assert.equal(long.length, MAX_PIECES);
  assert.equal(long[0].first, 0);
  assert.equal(long.at(-1)?.last, 124);
  for (let index = 1; index < long.length; index += 1) assert.equal(long[index].first, long[index - 1].last + 1);
  assert.deepEqual(runsOf(0), []);
});

test('a new step opens at the top of the page; the first step and the same step again do not move it', () => {
  assert.equal(opensAtTop(null, 'email'), false);
  assert.equal(opensAtTop('email', 'question:0'), true);
  assert.equal(opensAtTop('question:0', 'question:1'), true);
  assert.equal(opensAtTop('question:1', 'question:1'), false);
  assert.equal(opensAtTop('question:21', 'time'), true);
});

const words = { intro_title: 'Find your level', intro_lead: '{count} short questions.', start: 'Begin', question_of: 'Question {number} of {count}', answer_label: 'Your answer', next: 'Next', result_title: 'Your result' };
const info = { title: 'Assessment', words, questions: 3, keep_on: null, signed_in: false };

test('the form page draws its progress as pieces: the intro, each question, the review, the result', async () => {
  const entry = new URL('../show/FormPage.tsx', import.meta.url).pathname;
  const intro = await renderAView(entry, { screen: { kind: 'intro', resumable: false }, info });
  assert.equal(piecesIn(intro), 'caaaaa');
  const second = await renderAView(entry, { screen: { kind: 'question', next: { key: 'q1', kind: 'question', position: 1, prompt: 'How long?', required: true, question: { questionId: 'q1', questionTypeId: 'text' } } }, info });
  assert.equal(piecesIn(second), 'ddcaaa');
  assert.match(second, /role="progressbar"/);
  assert.doesNotMatch(second, /width:\s*\d+%;\s*height:\s*100%/, 'no continuous bar filled to a width');
});

test('the booking page draws its progress as pieces: the welcome, the email, each question, the review, the time, the confirmation', async () => {
  const entry = new URL('../../take-a-booking-one-step-at-a-time/show/BookingPage.tsx', import.meta.url).pathname;
  const html = await renderAView(entry, { page: 'p', title: 'A call', timezone: 'America/Chicago', duration_minutes: 15, questions: [{ position: 0, prompt: 'Why?', required: true }, { position: 1, prompt: 'When?', required: false }] });
  assert.equal(piecesIn(html), 'caaaaaa');
  assert.match(html, /<button[^>]*aria-label="Welcome"[^>]*aria-current="step"|<button[^>]*aria-current="step"[^>]*aria-label="Welcome"/);
  assert.equal((html.match(/aria-disabled="true"/g) ?? []).length, 7, 'nothing is reached yet: no piece takes a press');
  assert.doesNotMatch(html, /width:\s*\d+%;\s*height:\s*100%/, 'no continuous bar filled to a width');
});
