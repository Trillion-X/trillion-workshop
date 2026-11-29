import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';

const entry = new URL('../show/FormPage.tsx', import.meta.url).pathname;
const words = {
  intro_title: 'Find your level', intro_lead: '{count} short questions.', start: 'Begin', resume: 'Go on', start_over: 'Start again',
  question_of: 'Question {number} of {count}', answer_label: 'Your answer', next: 'Next', skip: 'Skip', optional: 'You may skip this.',
  pick_one: 'Pick one.', pick_many: 'Pick all that fit.', next_steps: 'What to do next', keep_title: 'Keep your answers', keep_lead: 'Give your email.',
  email_label: 'Email', keep_button: 'Keep', kept_lead: 'Your answers are kept.', open_kept: 'Open them', result_title: 'Your result',
};
const info = { title: 'Assessment', words, questions: 3, keep_on: 'https://members.example', signed_in: false };
const question = (extra: Record<string, unknown> = {}) => ({ kind: 'question', next: { key: 'q1', kind: 'question', position: 1, prompt: 'How long have you played?', required: true, question: { questionId: 'q1', questionTypeId: 'text' }, ...extra } });

test('the intro fills the count into its lead and offers a start; a resumable sitting offers go on and start again', async () => {
  const fresh = await renderAView(entry, { screen: { kind: 'intro', resumable: false }, info });
  assert.match(fresh, /Find your level/);
  assert.match(fresh, /3 short questions\./);
  assert.match(fresh, />Begin</);
  assert.doesNotMatch(fresh, /Go on/);
  assert.doesNotMatch(fresh, /data-ui="timeline"/, 'a row that names no point draws none');
  const again = await renderAView(entry, { screen: { kind: 'intro', resumable: true }, info });
  assert.match(again, /Go on/);
  assert.match(again, /Start again/);
});

test('the intro lists the points its row names, each an icon beside one line, the count filled in; a point not named is not drawn', async () => {
  const pointed = { ...info, words: { ...words, intro_lead: '', intro_count: '{count} questions about your game.', intro_saved: 'We save each answer as you give it.', intro_result: 'At the end you see your next step.' } };
  const html = await renderAView(entry, { screen: { kind: 'intro', resumable: false }, info: pointed });
  assert.match(html, /<ul[^>]*data-ui="timeline"[^>]*data-connected="false"/);
  assert.deepEqual([...html.matchAll(/data-timeline-item="([^"]+)"/g)].map(match => match[1]), ['count', 'saved', 'result']);
  assert.match(html, /3 questions about your game\./);
  assert.match(html, /<svg[^>]*lucide-list-checks/);
});

test('a question shows its place, its prompt, and Next waits for a required answer', async () => {
  const empty = await renderAView(entry, { screen: question(), info });
  assert.match(empty, /Question 2 of 3/);
  assert.match(empty, /How long have you played\?/);
  assert.match(empty, /<button[^>]*disabled=""[^>]*>Next</);
  const typed = await renderAView(entry, { screen: question(), info, answer: 'Ten years' });
  assert.doesNotMatch(typed, /<button[^>]*disabled=""[^>]*>Next</);
  assert.match(typed, /value="Ten years"/);
});

test('a question has Back on the left and Next on the right; an optional one offers Skip beside Next and no small help line', async () => {
  const html = await renderAView(entry, { screen: question({ required: false }), info });
  assert.match(html, /data-step-actions[\s\S]*>Back<[\s\S]*>Skip<[\s\S]*>Next</);
  assert.doesNotMatch(html, /You may skip this\./);
  assert.doesNotMatch(html, /Your answer</, 'the question is the heading; the field label is for a screen reader only');
  assert.match(html, /class="sr-only"[^>]*>How long have you played\?</);
});

test('a pick-several question says so under its heading in the body size; a pick-one question says nothing', async () => {
  const many = await renderAView(entry, { screen: question({ question: { questionId: 'q1', questionTypeId: 'picks', multiple: true, options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }] } }), info });
  assert.match(many, /Alpha/);
  assert.match(many, /Beta/);
  assert.match(many, /<h1[^>]*>How long have you played\?<\/h1><p[^>]*>Pick all that fit\.<\/p>/);
  const examples = await renderAView(entry, { screen: question({ question: { questionId: 'q1', questionTypeId: 'long-text', help: 'For example:\nOne\nTwo' } }), info });
  assert.match(examples, /<h1[^>]*>How long have you played\?<\/h1><p[^>]*>For example:<\/p>/, 'the first line of a help is the heading\'s second line');
  assert.match(examples, /data-slot="card"[^>]*data-step-lead-more[\s\S]*<ul[^>]*data-ui="timeline"[\s\S]*>One<[\s\S]*>Two</, 'the examples are a list in a card, never a grey paragraph');
  const one = await renderAView(entry, { screen: question({ question: { questionId: 'q1', questionTypeId: 'picks', options: [{ value: 'a', label: 'Alpha' }] } }), info });
  assert.doesNotMatch(one, /Pick one\./);
});

test('the review lists every answer in words with Edit, and goes on to the result', async () => {
  const answers = [
    { next: { key: 'q0', kind: 'question', position: 0, prompt: 'Surface?', question: { questionId: 'q0', questionTypeId: 'picks', options: [{ value: 'clay', label: 'Clay' }] } }, value: { picked: ['clay'] } },
    { next: { key: 'q1', kind: 'question', position: 1, prompt: 'Anything else?', question: { questionId: 'q1', questionTypeId: 'text' } }, value: '' },
  ];
  const html = await renderAView(entry, { screen: { kind: 'review' }, info, answers, reached: 4 });
  assert.match(html, /Check your answers/);
  assert.match(html, /Surface\?[\s\S]*Clay[\s\S]*aria-label="Edit: Surface\?"/);
  assert.match(html, /Anything else\?[\s\S]*Skipped/);
  assert.match(html, />Back<[\s\S]*>See my result</);
});

test('a visitor\'s result asks for an email to keep the answers; a kept result links to where they are kept', async () => {
  const result = { segment: { id: 's', title: 'Intermediate', meaning: 'You play well.', next_step: 'Take a lesson' }, follow_up: [{ id: 'f', label: 'Read the guide' }], kept: false, keep_at: null };
  const visitor = await renderAView(entry, { screen: { kind: 'result', result }, info, email: 'a@example.com' });
  assert.match(visitor, /Intermediate/);
  assert.match(visitor, /Take a lesson/);
  assert.match(visitor, /Read the guide/);
  assert.match(visitor, /<ol[^>]*data-ui="timeline"[^>]*data-connected="true"[\s\S]*Take a lesson[\s\S]*Read the guide/, 'the next steps in order on the rail');
  assert.doesNotMatch(visitor, /list-decimal/, 'order is the rail, never a drawn number');
  assert.match(visitor, /name="email"/);
  const kept = await renderAView(entry, { screen: { kind: 'result', result: { ...result, kept: true, keep_at: '/members' } }, info });
  assert.match(kept, /href="\/members"/);
  assert.doesNotMatch(kept, /name="email"/);
});

test('a closed form says why; loading draws nothing; an error shows as an alert', async () => {
  assert.match(await renderAView(entry, { screen: { kind: 'closed', message: 'This form is closed.' }, info: null }), /This form is closed\./);
  assert.doesNotMatch(await renderAView(entry, { screen: { kind: 'loading' }, info: null }), /data-form-step/);
  assert.match(await renderAView(entry, { screen: { kind: 'intro', resumable: false }, info, error: 'Try again.' }), /role="alert"[\s\S]*?<strong[^>]*>Try again\./);
});

test('the screen is pure: it draws no script', async () => {
  const html = await renderAView(entry, { screen: question(), info });
  assert.doesNotMatch(html, /<script/);
});

test('the self-driving screen draws the intro of the page it is given from plain JSON props, and fetches nothing while it renders', async () => {
  const screen = new URL('../show/FormPageScreen.tsx', import.meta.url).pathname;
  const props = JSON.parse(JSON.stringify({ page: 'assessment', title: 'Assessment', words, questions: 3, keep_on: 'https://members.example' }));
  const html = await renderAView(screen, props);
  assert.match(html, /Find your level/);
  assert.match(html, /3 short questions\./);
  assert.match(html, />Begin</);
  assert.doesNotMatch(html, /Go on/);
});

test('a notice from the site is drawn on the intro as its error line, and the intro can still be started', async () => {
  const screen = new URL('../show/FormPageScreen.tsx', import.meta.url).pathname;
  const html = await renderAView(screen, { page: 'assessment', title: 'Assessment', words, questions: 3, notice: 'The sign-in did not answer. Try again in a minute.' });
  assert.match(html, /role="alert"[\s\S]*?<strong[^>]*>The sign-in did not answer\. Try again in a minute\./);
  assert.match(html, /<button[^>]*>Begin</);
  assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>Begin</);
});

test('a rating question (a 1 to 10 scale) draws a number box bounded by its range, not a text box, and the check takes a number in range', async () => {
  const rating = { questionId: 'q1', questionTypeId: 'rating', min: 1, max: 10 };
  const html = await renderAView(entry, { screen: question({ question: rating }), info, answer: '7' });
  assert.match(html, /<input[^>]*type="number"[^>]*>/);
  assert.match(html, /<input[^>]*min="1"[^>]*max="10"[^>]*>|<input[^>]*max="10"[^>]*min="1"[^>]*>/);
  assert.match(html, /placeholder="1–10"/);
  assert.doesNotMatch(html, /<textarea/);
  // The booking page draws its questions with this same AnswerControl (take-a-booking-one-step-at-a-time/show/BookingPage.tsx).
  // The server's own check: the form's rows say rating 1..10; a number in range is taken, words or 11 are refused.
  const { checkAnswers } = await import('../do-work/check-answers.mjs');
  const asked = [{ questionId: 'q1', questionTypeId: 'rating', label: 'Rate your forehand', required: true, validation: { min: 1, max: 10 } }];
  assert.equal(checkAnswers({ questions: asked, answers: { q1: '7' } }).all_valid, true);
  for (const bad of ['very good', '11', '0']) assert.equal(checkAnswers({ questions: asked, answers: { q1: bad } }).all_valid, false, bad);
});

test('a number takes any number its bounds allow (a UTR of 8.36 under a top of 16.5); a rating takes whole steps', async () => {
  const utr = { questionId: 'utr', questionTypeId: 'number', min: 1, max: 16.5 };
  const html = await renderAView(entry, { screen: question({ question: utr }), info, answer: '8.36' });
  assert.match(html, /<input[^>]*type="number"[^>]*>/);
  assert.match(html, /<input[^>]*step="any"[^>]*>/);
  assert.match(html, /<input[^>]*inputMode="decimal"[^>]*>|<input[^>]*inputmode="decimal"[^>]*>/);
  const rating = await renderAView(entry, { screen: question({ question: { questionId: 'q1', questionTypeId: 'rating', min: 1, max: 10 } }), info });
  assert.match(rating, /<input[^>]*step="1"[^>]*>/);
  const { checkAnswers } = await import('../do-work/check-answers.mjs');
  const asked = [{ questionId: 'utr', questionTypeId: 'number', label: 'UTR', required: true, validation: { min: 1, max: 16.5 } }];
  assert.equal(checkAnswers({ questions: asked, answers: { utr: '8.36' } }).all_valid, true);
  assert.equal(checkAnswers({ questions: asked, answers: { utr: '16.6' } }).all_valid, false);
});

test('a choice draws its answers and answers the one picked as its value, which the check takes', async () => {
  const choice = { questionId: 'q1', questionTypeId: 'choice', options: [{ value: 'clay', label: 'Clay' }, { value: 'grass', label: 'Grass' }] };
  const html = await renderAView(entry, { screen: question({ question: choice }), info, answer: 'clay' });
  assert.match(html, /Clay/);
  assert.match(html, /Grass/);
  assert.doesNotMatch(html, /Pick one\./);
  assert.doesNotMatch(html, /<textarea/);
  const { checkAnswers } = await import('../do-work/check-answers.mjs');
  assert.equal(checkAnswers({ questions: [{ questionId: 'q1', questionTypeId: 'choice', label: 'Surface', required: true }], answers: { q1: 'clay' } }).all_valid, true);
});

test('a type with no control, or one the types file does not hold, says so and draws no box', async () => {
  for (const questionTypeId of ['evidence-reference', 'made-up-type']) {
    const html = await renderAView(entry, { screen: question({ question: { questionId: 'q1', questionTypeId } }), info, answer: 'typed' });
    assert.match(html, new RegExp(`No control for type ${questionTypeId}\\.`));
    assert.doesNotMatch(html, /<textarea/);
    assert.doesNotMatch(html, /<input[^>]*id="[^"]*q1/);
  }
});
