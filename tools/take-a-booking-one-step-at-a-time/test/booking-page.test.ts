import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';
import { readBookingPage } from '../reads/read-a-booking-page.ts';

const entry = new URL('../show/BookingPage.tsx', import.meta.url).pathname;
const props = JSON.parse(JSON.stringify({
  page: 'application', title: 'Program application', timezone: 'America/Chicago', duration_minutes: 30,
  questions: [{ position: 0, prompt: 'What is your goal?', required: true }, { position: 1, prompt: 'Anything else?', required: false }],
}));

test('the server draws the first step: the welcome, its points each an icon beside one line, with Start', async () => {
  const html = await renderAView(entry, props);
  assert.match(html, /Before your call, tell us about yourself/);
  assert.match(html, /<ul[^>]*data-ui="timeline"[^>]*data-connected="false"/);
  assert.match(html, /You answer 2 questions, one on each screen\./);
  assert.match(html, /We save each answer as soon as you give it\./);
  assert.match(html, />Start</);
  assert.doesNotMatch(html, /name="email"/);
  assert.doesNotMatch(html, />Back</, 'the welcome is the first step: nothing to go back to');
  assert.doesNotMatch(html, /<script/);
});

test('words given by the page replace the defaults; how to go on later is drawn only in the site\'s own words', async () => {
  assert.doesNotMatch(await renderAView(entry, props), /go on later/);
  assert.equal((await renderAView(entry, props)).match(/data-timeline-item=/g)?.length, 2, 'a point the page leaves empty is not drawn');
  const html = await renderAView(entry, { ...props, words: { welcome_title: 'Hello there', start: 'Go on', welcome_later: 'To go on later, sign in with this email.' } });
  assert.match(html, /To go on later, sign in with this email\./);
  assert.doesNotMatch(html, /Sign in to pick up where you left off/, 'no sign-in link unless the site gives where it goes');
  const linked = await renderAView(entry, { ...props, continue_href: '/sign-in?next=%2Fbook' });
  assert.match(linked, /data-welcome-actions[\s\S]*>Start<[\s\S]*<a[^>]*data-button-face="secondary"[^>]*href="\/sign-in\?next=%2Fbook"[^>]*>Sign in to pick up where you left off<\/a>/, 'the way back in is a secondary button under Start');
  assert.match(html, /Hello there/);
  assert.match(html, />Go on</);
  assert.doesNotMatch(html, /Before your call, tell us about yourself/);
});

const pageRow = { slug: 'application', title: 'Program application', duration_minutes: 30, timezone: 'America/Chicago', windows: [{ days: [1] }], horizon_days: 14, min_notice_minutes: 60, form_id: 'f1' };
const rowsFor = (pages: Record<string, unknown>[], form: unknown) => async (sql: string) => (/from booking_pages/.test(sql) ? pages : form === undefined ? [] : [{ value: form }]);

test('a live page with windows and a form answers its questions in the form\'s order, required unless the form says not', async () => {
  const answer = await readBookingPage({ database: 'd', page: 'application' }, rowsFor([pageRow], { questions: [{ label: 'Goal' }, { label: 'More', required: false }] }));
  assert.deepEqual(answer.questions, [{ position: 0, prompt: 'Goal', required: true }, { position: 1, prompt: 'More', required: false }]);
  assert.equal(answer.duration_minutes, 30);
  assert.equal(answer.timezone, 'America/Chicago');
  assert.equal(answer.horizon_days, 14);
});

test('a page that is not live, has no windows, or has no questions is refused by name', async () => {
  await assert.rejects(readBookingPage({ database: 'd', page: 'a' }, rowsFor([], undefined)), /not open/);
  await assert.rejects(readBookingPage({ database: 'd', page: 'a' }, rowsFor([{ ...pageRow, windows: [] }], { questions: [{ label: 'x' }] })), /no times to offer/);
  await assert.rejects(readBookingPage({ database: 'd', page: 'a' }, rowsFor([pageRow], { questions: [] })), /no questions/);
  await assert.rejects(readBookingPage({ database: 'd', page: '' }, rowsFor([pageRow], undefined)), /Give page/);
});

test('the read asks the page by its slug and only live pages', async () => {
  const asked: { sql: string; params: unknown[] | undefined }[] = [];
  await readBookingPage({ database: 'd', page: 'application' }, async (sql, params) => { asked.push({ sql, params }); return /booking_pages/.test(sql) ? [pageRow] : [{ value: { questions: [{ label: 'x' }] } }]; });
  assert.match(asked[0].sql, /where slug = \$1 and live/);
  assert.deepEqual(asked[0].params, ['application']);
  assert.deepEqual(asked[1].params, ['question-sequence:f1']);
});
