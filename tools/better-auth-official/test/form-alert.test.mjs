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
    assert.match(client, new RegExp(`'?${next}'?: \\((?:retry)?\\) =>`), `${next} has its doing`);
  }
});

test('every password sign-in refusal Better Auth gives has plain words', () => {
  for (const code of ['INVALID_EMAIL_OR_PASSWORD', 'EMAIL_NOT_VERIFIED']) assert.ok(words.password_errors[code], code);
});

test('a code is sent once: one send at a time per form, and after a sign-in went through no later answer is shown as trouble', () => {
  assert.match(client, /const sending = new WeakSet\(\);/);
  assert.match(client, /if \(signedIn \|\| sending\.has\(form\)\) return;/);
  assert.match(client, /function fail\(text, next, focus, recovery = \{\}\) \{\n  if \(signedIn\) return;/);
});

// Exercise the actual shared capture/alert/retry code with only its DOM and
// authentication effect replaced. Chromium qualification separately measures
// real click/keyboard dispatch and alert geometry at narrow/wide viewports.
function retryFixture({ script = '', effects = {} } = {}) {
  const start = client.indexOf('let lastControl = null;');
  const end = client.indexOf('// Any answer that failed goes through here:', start);
  assert.ok(start >= 0 && end > start, 'the real capture and alert action are available');
  const capture = new Map();
  let currentAlert, focusedControl, alertProps, requests = 0, passkeys = 0, unrelated = 0, reads = 0;
  const clicksInProgress = new Set();
  const section = { querySelector: () => null, append: item => { currentAlert = item; } };
  const dispatch = (type, target) => capture.get(type)?.({ type, target });
  const control = (kind, effect = () => {}, inAlert = false) => {
    const item = {
      isConnected: true, hidden: false, matches: selector => selector === kind,
      closest: selector => selector === 'button, input, form' ? item : selector === '[data-form-alert]' ? (inAlert ? currentAlert ?? true : null) : selector === '.page-section' ? section : selector === '[hidden]' ? (item.hidden ? item : null) : null,
      focus() { focusedControl = item; },
      addEventListener(type, fn) { if (type === 'click') effect = fn; },
      click() { if (clicksInProgress.has(item)) return; clicksInProgress.add(item); try { dispatch('click', item); effect(); } finally { clicksInProgress.delete(item); } },
    };
    return item;
  };
  const form = control('form');
  form.action = '/sign-in/way'; form.fields = { way: 'password', sign_in_email: 'owner@example.test', password: 'synthetic-password' };
  form.querySelector = selector => selector.startsWith('input:not(') ? input : ({ value: form.fields[selector.match(/name="([^"]+)"/)?.[1]] ?? '' });
  form.requestSubmit = () => { dispatch('submit', form); requests++; };
  const input = control('input'); input.form = form;
  const passkey = control('button', () => { passkeys++; });
  const other = control('button', () => { unrelated++; });
  const document = {
    body: section, addEventListener: (type, listener) => capture.set(type, listener),
    querySelector: selector => selector === '.page-section:not([hidden])' ? section : null,
    querySelectorAll: selector => selector === '[data-form-alert]' && currentAlert ? [currentAlert] : [],
    createElement: () => ({ set innerHTML(markup) {
      const button = control('button', undefined, true);
      const alert = { dataset: {}, textContent: alertProps?.title, querySelector: () => button, focus() { focusedControl = alert; }, remove() { button.isConnected = false; currentAlert = undefined; } };
      this.firstElementChild = alert;
    } }),
  };
  const api = runInNewContext(client.slice(start, end) + script + '\n({ fail, retryForm, invoke: typeof invoke === \"undefined\" ? undefined : invoke });', {
    document, readCurrentPage: () => { reads++; }, signedIn: false,
    words: { failed: 'Failed', unavailable: 'Unavailable', not_sent: 'Not sent', password_errors: {}, alert_actions: { 'try-again': 'Try again' } }, renderToStaticMarkup: element => { alertProps = element.props; return ''; }, createElement: (component, props) => ({ component, props }), FormAlert: () => null, ...effects,
  });
  return { form, input, passkey, other, dispatch, invoke: api.invoke, begin: () => api.retryForm(form), fail: recovery => api.fail('busy', 'try-again', undefined, recovery), retry: () => currentAlert.querySelector('button'), alert: () => currentAlert, focused: () => focusedControl, counts: () => ({ requests, passkeys, unrelated, reads }) };
}
const settled = () => new Promise(resolve => setImmediate(resolve));

test('Try again replays the explicitly failed sign-in form once', async () => {
  const f = retryFixture(); const recovery = f.begin(); f.form.requestSubmit(); f.fail(recovery); f.retry().click(); await settled();
  assert.deepEqual(f.counts(), { requests: 2, passkeys: 0, unrelated: 0, reads: 0 });
});
test('Try again after keyboard input retains the initiating form', async () => {
  const f = retryFixture(); const recovery = f.begin(); f.dispatch('keydown', f.input); f.fail(recovery);
  f.dispatch('keydown', f.retry()); f.retry().click(); await settled();
  assert.deepEqual(f.counts(), { requests: 1, passkeys: 0, unrelated: 0, reads: 0 });
});
test('a delayed response cannot retarget retry to an unrelated control touched while pending', async () => {
  const f = retryFixture(); const recovery = f.begin(); f.form.requestSubmit(); f.other.click(); f.fail(recovery); f.retry().click(); await settled();
  assert.deepEqual(f.counts(), { requests: 2, passkeys: 0, unrelated: 1, reads: 0 });
});
test('an unconfirmed mutation retries the read and never the last button', async () => {
  const f = retryFixture(); f.passkey.click(); f.fail(); f.other.click(); f.retry().click(); await settled();
  assert.deepEqual(f.counts(), { requests: 0, passkeys: 1, unrelated: 1, reads: 1 });
});
test('a detached failed form is read again without another submission', async () => {
  const f = retryFixture(); const recovery = f.begin(); f.form.requestSubmit(); f.fail(recovery); f.form.isConnected = false; f.retry().click(); await settled();
  assert.deepEqual(f.counts(), { requests: 1, passkeys: 0, unrelated: 0, reads: 1 });
});
test('a hidden or cancelled failed form cannot be resubmitted', async () => {
  const f = retryFixture(); const recovery = f.begin(); f.form.requestSubmit(); f.fail(recovery); f.form.hidden = true; f.retry().click(); await settled();
  assert.deepEqual(f.counts(), { requests: 1, passkeys: 0, unrelated: 0, reads: 1 });
});
test('two clicks on one retry perform only one action', async () => {
  const f = retryFixture(); const recovery = f.begin(); f.form.requestSubmit(); f.fail(recovery); const button = f.retry(); button.click(); button.click(); await settled();
  assert.deepEqual(f.counts(), { requests: 2, passkeys: 0, unrelated: 0, reads: 0 });
});
test('an old removed alert cannot repeat an operation after a replacement error', async () => {
  const f = retryFixture(); f.fail(f.begin()); const stale = f.retry(); f.fail(); stale.click(); await settled();
  assert.deepEqual(f.counts(), { requests: 0, passkeys: 0, unrelated: 0, reads: 0 });
});
const refusalSource = client.slice(client.indexOf('const refusal = '), client.indexOf('const field = '));
const submitSource = client.slice(client.indexOf('async function submit(form)'), client.indexOf('// Each passkey button'));
const submitScript = '\n' + refusalSource + submitSource + '\nconst invoke = submit;';
const authEffects = overrides => ({
  URL, location: { origin: 'https://auth.example.test' }, email: '',
  field: (form, name) => form.fields[name] ?? '',
  isBusy: status => status === 429 || status >= 500, busyWords: () => 'Busy', busySentence: '', siteName: 'Fixture',
  afterSignIn: () => {}, go: () => {}, ...overrides,
});

test('the actual password handler binds retry before its pending response arrives', async () => {
  let answer;
  const f = retryFixture({ script: submitScript, effects: authEffects({ client: { signIn: { email: () => new Promise(resolve => { answer = resolve; }) } } }) });
  f.form.requestSubmit(); const pending = f.invoke(f.form); f.other.click(); answer({ error: { status: 503 } }); await pending;
  f.retry().click(); await settled();
  assert.deepEqual(f.counts(), { requests: 2, passkeys: 0, unrelated: 1, reads: 0 });
});

test('the actual OTP-send handler retries its original form once after a returned refusal', async () => {
  const f = retryFixture({ script: submitScript, effects: authEffects({ client: { emailOtp: { sendVerificationOtp: async () => ({ error: { status: 429 } }) } } }) });
  f.form.action = '/sign-in/way/send'; f.form.requestSubmit(); await f.invoke(f.form); const button = f.retry(); button.click(); button.click(); await settled();
  assert.equal(f.counts().requests, 2);
  assert.equal(f.counts().reads, 0);
});

test('a successful password reset followed by transport failure never repeats the reset', async () => {
  let resets = 0, signIns = 0;
  const f = retryFixture({ script: submitScript, effects: authEffects({ client: {
    emailOtp: { resetPassword: async () => { resets++; return {}; } },
    signIn: { email: async () => { signIns++; throw new Error('response unavailable'); } },
  } }) });
  Object.assign(f.form.fields, { way: 'email-code', reset: '1', new_password: 'synthetic-new-password', code: '123456' });
  f.form.requestSubmit(); await f.invoke(f.form).catch(() => f.fail()); f.retry().click(); await settled();
  assert.equal(resets, 1); assert.equal(signIns, 1); assert.equal(f.counts().requests, 1); assert.equal(f.counts().reads, 1);
});

test('the actual team handler rereads after a failed refresh instead of repeating its acknowledged write', async () => {
  const source = client.slice(client.indexOf('async function teamAction('), client.indexOf('// /grants:', client.indexOf('async function teamAction(')));
  let writes = 0, refreshes = 0, f;
  f = retryFixture({ script: '\n' + source + '\nconst invoke = teamAction;', effects: {
    teamRequest: () => ({ path: '/organization/create', body: {} }),
    authBase: '/api/auth', crypto: { getRandomValues: values => values }, TEAM_ACTIONS: { invite: 'invite' },
    post: async () => { writes++; return { ok: true, data: {} }; },
    teamsPage: async () => { refreshes++; if (refreshes === 1) f.fail(); },
    readCurrentPage: async () => { refreshes++; },
  } });
  f.form.requestSubmit(); await f.invoke('makeTeam', {}, {}); f.retry().click(); await settled();
  assert.equal(writes, 1); assert.equal(refreshes, 2); assert.equal(f.counts().requests, 1);
});

const readScript = '\n' + client.slice(client.indexOf('async function readCurrentPage(')) + '\nconst invoke = readCurrentPage;';
test('read recovery checks an uncertain sign-in without resending it or clearing input', async () => {
  let sessions = 0, finishes = 0;
  const f = retryFixture({ script: readScript, effects: { location: { pathname: '/sign-in/way' },
    connectedPage() {}, accountPage() {}, teamsPage() {}, grantsPage() {}, devicePage() {},
    client: { getSession: async () => { sessions++; return { data: null }; } }, afterSignIn: () => { finishes++; },
  } });
  const before = { ...f.form.fields }; await f.invoke();
  assert.equal(sessions, 1); assert.equal(finishes, 0); assert.equal(f.counts().requests, 0); assert.deepEqual(f.form.fields, before);
  assert.equal(f.alert()?.textContent, 'Unavailable', 'an unconfirmed session is not presented as recovered');
});
test('read recovery recognizes a completed sign-in after a lost response', async () => {
  let finishes = 0;
  const f = retryFixture({ script: readScript, effects: { location: { pathname: '/sign-in/way' },
    connectedPage() {}, accountPage() {}, teamsPage() {}, grantsPage() {}, devicePage() {},
    client: { getSession: async () => ({ data: { user: {} } }) }, afterSignIn: () => { finishes++; },
  } });
  await f.invoke(); assert.equal(finishes, 1); assert.equal(f.counts().requests, 0);
});
for (const pathname of ['/consent', '/sign-in/add-passkey', '/sign-in/your-name', '/sign-in/change-email', '/sign-in/key']) {
  test(`confirmed session recovery clears the alert and focuses the original control on ${pathname}`, async () => {
    let sessions = 0, consents = 0, finishes = 0;
    const location = { pathname };
    const f = retryFixture({ script: readScript, effects: { location,
      connectedPage() {}, accountPage() {}, teamsPage() {}, grantsPage() {}, devicePage() {},
      consentPage: () => { consents++; }, connectPage: () => { consents++; },
      client: { getSession: async () => { sessions++; return { data: { user: {} } }; } }, afterSignIn: () => { finishes++; },
    } });
    const before = { ...f.form.fields };
    f.passkey.click(); f.fail();
    assert.equal(f.alert()?.textContent, 'busy');
    const retry = f.retry();
    assert.equal(f.focused(), retry);
    f.other.click(); retry.click(); await settled();
    assert.equal(f.alert(), undefined, 'a successful session read must not leave an unavailable alert');
    assert.equal(f.focused(), f.passkey, 'recovery returns focus without invoking the original action');
    assert.equal(sessions, 1); assert.equal(consents, 0); assert.equal(finishes, 0);
    assert.equal(location.pathname, pathname); assert.deepEqual(f.form.fields, before);
    assert.deepEqual(f.counts(), { requests: 0, passkeys: 1, unrelated: 1, reads: 0 });
  });
}
test('confirmed session recovery returns focus to the first field when the failed origin was a form', async () => {
  const f = retryFixture({ script: readScript, effects: { location: { pathname: '/sign-in/your-name' },
    connectedPage() {}, accountPage() {}, teamsPage() {}, grantsPage() {}, devicePage() {},
    client: { getSession: async () => ({ data: { user: {} } }) }, afterSignIn() {},
  } });
  f.form.requestSubmit(); f.fail({ control: f.form }); f.retry().click(); await settled();
  assert.equal(f.alert(), undefined); assert.equal(f.focused(), f.input);
  assert.equal(f.counts().requests, 1, 'checking the session does not submit the form again');
});
test('confirmed session recovery does not focus a control removed while the session check was pending', async () => {
  let answer;
  const f = retryFixture({ script: readScript, effects: { location: { pathname: '/sign-in/add-passkey' },
    connectedPage() {}, accountPage() {}, teamsPage() {}, grantsPage() {}, devicePage() {},
    client: { getSession: () => new Promise(resolve => { answer = resolve; }) }, afterSignIn() {},
  } });
  f.passkey.click(); f.fail(); f.retry().click(); await settled();
  f.passkey.isConnected = false; f.other.focus(); answer({ data: { user: {} } }); await settled();
  assert.equal(f.alert(), undefined); assert.equal(f.focused(), f.other);
  assert.equal(f.counts().passkeys, 1);
});

test('the shared FormAlert explicitly aligns text at the same leading edge as its action, even inside a centered sign-in page', () => {
  assert.match(alertSource, /textAlign:\s*'start'/);
  assert.match(alertSource, /minHeight:\s*'max\(var\(--control-height-lg, 0px\), 2\.75rem\)'/);
});

