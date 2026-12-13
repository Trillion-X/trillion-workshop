// tools/better-auth-official/test/form-alert.test.mjs
//
// A failure is shown as the shared FormAlert (tools/ui/show/form-alert), never as a quiet grey line: it is an alert (role=alert) drawn next to
// the control that failed, the danger colour comes from Screen Look's error token, the one next action is a button, and no failure goes
// through the quiet status line, which is for news only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { pageOf } from '../pages.mjs';

const client = readFileSync(new URL('../pages/sign-in-client.mjs', import.meta.url), 'utf8');
const words = JSON.parse(readFileSync(new URL('../pages/words.json', import.meta.url), 'utf8'));
const shell = readFileSync(new URL('../pages/shell.html', import.meta.url), 'utf8');
const alertSource = readFileSync(new URL('../../ui/show/form-alert/FormAlert.tsx', import.meta.url), 'utf8');

test('the script draws the shared alert part, never its own markup for trouble', () => {
  assert.match(client, /from '\.\.\/\.\.\/ui\/show\/form-alert\/FormAlert\.tsx'/);
  assert.match(client, /renderToStaticMarkup\(createElement\(FormAlert/);
});

test('the shared part\'s danger colour is Screen Look\'s error colour on every page', () => {
  assert.match(shell, /--status-error:var\(--color-error\)/);
  assert.ok(String(pageOf('/sign-in')).includes('--status-error:var(--color-error)'));
});

test('the quiet status line is used only for news, and every action a failure names has its words and its doing', () => {
  const quiet = [...client.matchAll(/\bstatus\(([^)]*)\)/g)].map(found => found[1]).filter(argument => /words\./.test(argument));
  const news = ['words.email_change_sent', 'words.link_sent', 'words.key_made', 'words.disconnected', 'words.connected_limit_saved',
    // The account page's three endings, each said once it is done (f78d747e09, Nov 19 2026).
    'words.account_session_ended', 'words.account_passkey_removed', 'words.account_key_off_done'];
  for (const argument of quiet) assert.ok(news.some(word => argument.includes(word)), `status(${argument}) is trouble: use fail()`);
  for (const next of [...client.matchAll(/fail\([^;]*?, '([a-z-]+)'/g)].map(found => found[1])) {
    assert.ok(words.alert_actions[next], `${next} has its words`);
    assert.match(client, new RegExp(`'?${next}'?: \\((?:control)?\\) =>`), `${next} has its doing`);
  }
});

test('every password sign-in refusal Better Auth gives has plain words', () => {
  for (const code of ['INVALID_EMAIL_OR_PASSWORD', 'EMAIL_NOT_VERIFIED']) assert.ok(words.password_errors[code], code);
});

test('a code is sent once: one send at a time per form, and after a sign-in went through no later answer is shown as trouble', () => {
  assert.match(client, /const sending = new WeakSet\(\);/);
  assert.match(client, /if \(signedIn \|\| sending\.has\(form\)\) return;/);
  assert.match(client, /function fail\(text, next, focus\) \{\n  if \(signedIn\) return;/);
});

// Exercise the actual shared capture/alert/retry code with only its DOM and
// authentication effect replaced. Chromium qualification separately measures
// real click/keyboard dispatch and alert geometry at narrow/wide viewports.
function retryFixture() {
  const start = client.indexOf('let lastControl = null;');
  const end = client.indexOf('// Any answer that failed goes through here:', start);
  assert.ok(start >= 0 && end > start, 'the real capture and alert action are available');
  const capture = new Map();
  let currentAlert, requests = 0, passkeys = 0, unrelated = 0, reloads = 0;
  const clicksInProgress = new Set();
  const section = { querySelector: () => null, append: item => { currentAlert = item; } };
  const dispatch = (type, target) => capture.get(type)?.({ type, target });
  const control = (kind, effect = () => {}, inAlert = false) => {
    const item = {
      isConnected: true, matches: selector => selector === kind,
      closest: selector => selector === 'button, input, form' ? item : selector === '[data-form-alert]' ? (inAlert ? currentAlert ?? true : null) : selector === '.page-section' ? section : null,
      focus() {},
      addEventListener(type, fn) { if (type === 'click') effect = fn; },
      click() { if (clicksInProgress.has(item)) return; clicksInProgress.add(item); try { dispatch('click', item); effect(); } finally { clicksInProgress.delete(item); } },
    };
    return item;
  };
  const form = control('form');
  form.requestSubmit = () => { dispatch('submit', form); requests++; };
  const input = control('input'); input.form = form;
  const passkey = control('button', () => { passkeys++; });
  const other = control('button', () => { unrelated++; });
  const document = {
    body: section, addEventListener: (type, listener) => capture.set(type, listener),
    querySelector: selector => selector === '.page-section:not([hidden])' ? section : null,
    querySelectorAll: selector => selector === '[data-form-alert]' && currentAlert ? [currentAlert] : [],
    createElement: () => {
      const button = control('button', undefined, true);
      const alert = { dataset: {}, querySelector: () => button, focus() {}, remove() { button.isConnected = false; currentAlert = undefined; } };
      return { firstElementChild: alert };
    },
  };
  const fail = runInNewContext(client.slice(start, end) + '\nfail;', {
    document, location: { reload() { reloads++; } }, signedIn: false,
    words: { alert_actions: { 'try-again': 'Try again' } }, renderToStaticMarkup: () => '', createElement: () => ({}), FormAlert: () => null,
  });
  return { form, input, passkey, other, dispatch, fail: () => fail('busy', 'try-again'), retry: () => currentAlert.querySelector('button'), counts: () => ({ requests, passkeys, unrelated, reloads }) };
}

test('Try again replays a failed form once, not the alert button or a reload', () => {
  const f = retryFixture(); f.form.requestSubmit(); f.fail(); f.retry().click();
  assert.deepEqual(f.counts(), { requests: 2, passkeys: 0, unrelated: 0, reloads: 0 });
});
test('Try again after keyboard input retains the original form', () => {
  const f = retryFixture(); f.dispatch('keydown', f.input); f.fail();
  f.dispatch('keydown', f.retry()); f.retry().click();
  assert.deepEqual(f.counts(), { requests: 1, passkeys: 0, unrelated: 0, reloads: 0 });
});
test('Try again retains the failed button instead of the most recently touched control', () => {
  const f = retryFixture(); f.passkey.click(); f.fail(); f.other.click(); f.retry().click();
  assert.deepEqual(f.counts(), { requests: 0, passkeys: 2, unrelated: 1, reloads: 0 });
});
test('Try again reloads only when there is no connected failed control', () => {
  const f = retryFixture(); f.passkey.click(); f.fail(); f.passkey.isConnected = false; f.retry().click();
  assert.deepEqual(f.counts(), { requests: 0, passkeys: 1, unrelated: 0, reloads: 1 });
});
test('the shared FormAlert explicitly aligns text at the same leading edge as its action, even inside a centered sign-in page', () => {
  assert.match(alertSource, /textAlign:\s*'start'/);
  assert.match(alertSource, /minHeight:\s*'max\(var\(--control-height-lg, 0px\), 2\.75rem\)'/);
});
