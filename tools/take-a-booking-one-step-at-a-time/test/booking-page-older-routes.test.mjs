// The booking page in a real browser against step routes that answer only { attemptId, next } (the program behind a site is an
// older one: no `form` in the answer). The page must not stop at the email: it takes each answer one at a time, draws the question
// the reply names, lists the answers to check, and reaches the step that offers the times. Back, Edit and the progress pieces
// go back to an answer, and a changed answer is sent with the question it is for. Every email is invented; the routes are a stub on loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchChromium } from '../../../test-helpers/chromium.mjs';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const ROOT = new URL('../../../', import.meta.url).pathname;
const question = (position, id, prompt) => ({ key: `question:${position}`, kind: 'question', position, prompt, required: true, question: { questionId: id, questionTypeId: 'text' } });
const START = { attemptId: 'attempt-1', next: question(0, 'age', "Player's Age") };
const SECOND = { next: question(1, 'goal', 'What is your goal?') };
const SLOT = { next: { key: 'slot', kind: 'slot' } };
const SLOTS = { slots: [{ startIso: '2026-12-01T16:00:00.000Z', endIso: '2026-12-01T16:30:00.000Z' }] };

async function bundle() {
  const dir = mkdtempSync(join(tmpdir(), 'booking-older-'));
  const entry = join(dir, 'entry.ts');
  writeFileSync(entry, [
    "import { createElement } from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { View } from ${JSON.stringify(`${ROOT}tools/take-a-booking-one-step-at-a-time/show/BookingPage.tsx`)};`,
    "const host = document.createElement('div');",
    'document.body.append(host);',
    "createRoot(host).render(createElement(View, { page: 'call', title: 'A call', timezone: 'America/Chicago', duration_minutes: 30, questions: [{ position: 0, prompt: \"Player's Age\", required: true }, { position: 1, prompt: 'What is your goal?', required: true }], api_base: '/api' }));",
  ].join('\n'));
  const built = await esbuild.build({ entryPoints: [entry], bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error', absWorkingDir: ROOT, nodePaths: [`${ROOT}node_modules`] });
  return built.outputFiles[0].text;
}

test('answers with no form: the welcome, the email, every question, the review and the times are reached, one answer at a time; Back, Edit and the pieces go back to an answer and change it', async () => {
  const script = await bundle();
  const seen = [];
  const answered = new Set();
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const asked = body === '' ? {} : JSON.parse(body);
    if (request.method === 'POST') seen.push([request.url, asked]);
    // The step the sitting waits at is its first question not answered yet, as the site's steps say.
    if (request.url === '/api/book.answer') answered.add(asked.questionId);
    const waiting = answered.has('age') ? (answered.has('goal') ? SLOT : SECOND) : START;
    const reply = request.url === '/api/book.start' ? START : request.url === '/api/book.answer' ? waiting : request.url === '/api/book.slots' ? SLOTS : request.method === 'POST' ? {} : null;
    response.writeHead(200, { 'Content-Type': reply ? 'application/json' : 'text/html' });
    response.end(reply ? JSON.stringify(reply) : '');
  }).listen(0);
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.addScriptTag({ content: script });
    const heading = name => page.getByRole('heading', { name }).waitFor({ timeout: 10000 });
    const next = () => page.getByRole('button', { name: 'Next', exact: true }).click();
    const back = () => page.getByRole('button', { name: 'Back', exact: true }).click();
    const box = () => page.locator('[id^=book-answer-]').first();
    // The welcome says the answers are saved and how to go on later; Start opens the email step, which goes back to it.
    await heading('Welcome to your booking');
    assert.match(await page.locator('body').innerText(), /saved the moment you press Next/);
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await back();
    await heading('Welcome to your booking');
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await page.locator('input[name=email]').fill('invented.booker@example.test');
    await page.getByRole('button', { name: 'Continue' }).click();
    await heading("Player's Age");
    await box().fill('12');
    await next();
    await heading('What is your goal?');
    await box().fill('Win my league.');
    await next();
    // The review lists every answer, in order, each with Edit; nothing reads the times yet.
    await heading('Check your answers');
    const review = page.locator('[data-review]');
    assert.match(await review.innerText(), /Player's Age\s+12[\s\S]*What is your goal\?\s+Win my league\./);
    assert.equal(seen.filter(([url]) => url === '/api/book.slots').length, 0);
    // Back from the review: the last question with its answer, then the one before it.
    await back();
    await heading('What is your goal?');
    assert.equal(await box().inputValue(), 'Win my league.');
    await back();
    await heading("Player's Age");
    assert.equal(await box().inputValue(), '12');
    // A changed answer is sent with its question, and the next question already answered is drawn with its answer.
    await box().fill('13');
    await next();
    await heading('What is your goal?');
    assert.equal(await box().inputValue(), 'Win my league.');
    await next();
    await heading('Check your answers');
    // Edit from the review: once answered, back to the review, not on through the questions.
    await page.getByRole('button', { name: "Edit: Player's Age" }).click();
    await heading("Player's Age");
    await box().fill('14');
    await next();
    await heading('Check your answers');
    assert.match(await review.innerText(), /Player's Age\s+14/);
    // A piece names its step on hover and takes the person back to it; a piece past the furthest step reached takes no press.
    const pieces = page.locator('[data-step-piece]');
    await pieces.nth(2).hover();
    await page.getByRole('tooltip').filter({ hasText: "1. Player's Age" }).first().waitFor({ timeout: 5000 });
    await pieces.nth(2).click();
    await heading("Player's Age");
    assert.equal(await pieces.nth(5).getAttribute('aria-disabled'), 'true');
    await pieces.nth(5).click({ force: true });
    await heading("Player's Age");
    await pieces.nth(4).click();
    await heading('Check your answers');
    await page.getByRole('button', { name: 'Pick a time' }).click();
    await heading('Pick a time');
    assert.deepEqual(errors, []);
    const urls = seen.map(([url]) => url);
    assert.deepEqual(urls, ['/api/book.start', '/api/book.answer', '/api/book.answer', '/api/book.answer', '/api/book.answer', '/api/book.answer', '/api/book.slots']);
    assert.deepEqual(seen.filter(([url]) => url === '/api/book.answer').map(([, body]) => [body.questionId, body.value]), [['age', '12'], ['goal', 'Win my league.'], ['age', '13'], ['goal', 'Win my league.'], ['age', '14']]);
    assert.ok(seen.every(([url, body]) => url !== '/api/book.answer' || body.attemptId === 'attempt-1'));
  } finally {
    await browser.close();
    server.close();
  }
});
