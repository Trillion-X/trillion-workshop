// tools/better-auth-official/test/account-page.test.mjs
//
// /account is the one page where a signed-in person sees their name, email and how they sign in, changes each through the page that
// changes it, and deletes their account. The page is the shared shell around its two sections (pages/sections/account.html and
// account-delete.html); the script fills the rows from Better Auth (passkey list, account list), and the delete step calls Better Auth's
// delete-user with the password when the account has one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pageAnswer, pageOf, table } from '../pages.mjs';
import { chromium } from 'playwright';

const dir = new URL('../pages/', import.meta.url);
const page = pageOf('/account');
const html = String(page);
const client = readFileSync(new URL('sign-in-client.mjs', dir), 'utf8');
const bundle = readFileSync(new URL('assets/sign-in.min.js', dir), 'utf8');

test('/account is a route that answers the shared page with its title and description', () => {
  const route = table.routes.find(({ path }) => path === '/account');
  assert.ok(route, '/account is in routes.json');
  assert.deepEqual(route.sections, ['account', 'account-delete']);
  assert.equal(pageAnswer('/account').status, 200);
  assert.match(html, /<title>Your account<\/title>/);
  assert.match(html, /<meta name="description" content="Your name, your email and how you sign in to Example, and deleting your account\."/);
});

test('/account lists name, email and sign-in methods, each with its change page', () => {
  assert.match(html, /data-fill-list="account"/);
  for (const words of ['account_name', 'account_email', 'account_passkeys', 'account_authenticator', 'account_password', 'account_other']) assert.ok(client.includes(`words.${words}`), words);
  for (const href of ['/sign-in/your-name', '/sign-in/change-email', '/sign-in/add-passkey']) assert.ok(client.includes(`href: '${href}'`), href);
});

test('/account names the account\'s delete step: one button opens a confirm step, and the confirm step posts to /account/delete', () => {
  assert.match(html, /data-delete-start[^>]*>Delete my account</);
  assert.match(html, /data-step="confirm" hidden/);
  assert.match(html, /<form class="page-choices" method="post" action="\/account\/delete">/);
  assert.match(html, /name="password"[^>]*type="password"/);
  assert.match(html, /data-delete-cancel[^>]*>Keep my account</);
  assert.match(html, /data-step="deleted" hidden/);
});

test('the delete step is confirmed before anything is deleted, and calls Better Auth\'s delete-user', () => {
  assert.match(client, /function deleteStart\(\)/);
  assert.match(client, /client\.deleteUser\(accountHasPassword \? \{ password: box\.value \} : \{\},/);
  assert.match(client, /if \(action === '\/account\/delete'\) return deleteAccount\(form\);/);
  assert.match(client, /SESSION_EXPIRED/, 'a sign-in too old to delete goes to sign-in and back');
  assert.match(client, /INVALID_PASSWORD/);
  assert.match(bundle, /\/delete-user/, 'the built bundle calls delete-user (npm run build-pages)');
});

test('no inline style, no script in the sections, and no stand-in name typed into the sections (the site block supplies it)', () => {
  for (const name of ['account.html', 'account-delete.html']) {
    const text = readFileSync(new URL(`sections/${name}`, dir), 'utf8');
    assert.doesNotMatch(text, /\sstyle=/, name);
    assert.doesNotMatch(text, /<script/, name);
    assert.doesNotMatch(text, /Example/, name);
  }
  assert.doesNotMatch(client.slice(client.indexOf('// /account:'), client.indexOf('// /device:')), /style\.|\.style\b/, 'the account script sets classes, not styles');
});

test('a sign-in too old to list where else it is signed in is asked to sign in again and come back, not told it failed', () => {
  assert.match(client, /if \(listed\.status === 403\) \{/);
  assert.match(client, /again\.href = `\/sign-in\?\$\{new URLSearchParams\(\{ next: location\.pathname \+ location\.search \}\)\}`/);
  const words = JSON.parse(readFileSync(new URL('words.json', dir), 'utf8'));
  assert.ok(words.account_sessions_confirm && words.account_sessions_confirm_action);
  assert.match(bundle, /account_sessions_confirm_action/, 'the built bundle carries it (npm run build-pages)');
});

test('the Account controls render at matching sizes and preserve their actions', async () => {
  const user = { id: 'proof', name: 'Sample Member', email: 'member@example.test' };
  const session = { token: 'here' };
  const replies = {
    '/api/auth/get-session': { user, session },
    '/api/auth/list-accounts': [],
    '/api/auth/list-sessions': [session, { token: 'there' }, { token: 'elsewhere' }],
    '/api/auth/api-key/list': { apiKeys: [] },
    '/api/auth/passkey/list-user-passkeys': [{ id: 'test-passkey', name: 'Example passkey' }],
  };
  const browser = await chromium.launch();
  try {
    for (const width of [390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const calls = [];
      await page.route('https://example.test/**', route => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() === 'POST') {
          calls.push({ path, body: route.request().postDataJSON() });
          return route.fulfill({ json: { status: true } });
        }
        if (Object.hasOwn(replies, path)) return route.fulfill({ json: replies[path] });
        return route.fulfill(pageAnswer(path) ?? { status: 404 });
      });
      await page.goto('https://example.test/account');
      const sessions = page.locator('[data-fill-list="sessions"]');
      const signOut = sessions.getByRole('button', { name: 'Sign out', exact: true });
      await signOut.last().waitFor({ timeout: 8000 });
      assert.equal(await signOut.count(), 2);
      const first = await signOut.first().boundingBox();
      const last = await signOut.last().boundingBox();
      assert.deepEqual([first.width, first.height], [last.width, last.height]);
      assert.equal((await sessions.getByText('This device', { exact: true }).boundingBox()).height, first.height);
      assert.equal(await sessions.locator('li').last().evaluate(node => getComputedStyle(node).borderBottomWidth), '0px');
      assert.equal(await signOut.first().getAttribute('data-button-face'), 'secondary');
      const remove = page.getByRole('button', { name: 'Remove', exact: true });
      assert.equal(await remove.getAttribute('data-button-face'), 'danger-hover');
      assert.equal(await remove.locator('svg').count(), 1);
      await remove.click();
      await remove.waitFor({ state: 'detached', timeout: 8000 });
      assert.deepEqual(calls, [{ path: '/api/auth/passkey/delete-passkey', body: { id: 'test-passkey' } }]);
      const deleteAccount = page.getByRole('button', { name: 'Delete my account' });
      assert.equal(await deleteAccount.getAttribute('data-button-face'), 'danger');
      await deleteAccount.click();
      assert.equal(await page.locator('[data-step="confirm"] [data-delete-email]').textContent(), user.email);
      await page.locator('#delete-email').fill('someone-else@example.test');
      await page.getByRole('button', { name: 'Delete account', exact: true }).click();
      await page.getByText('Type the email address shown above to confirm.').first().waitFor({ timeout: 4000 });
      assert.equal(calls.length, 1);
      await page.getByRole('button', { name: 'Keep my account' }).click();
      assert.equal(await deleteAccount.isVisible(), true);
      assert.equal(calls.length, 1);
      await deleteAccount.click();
      assert.equal(await page.locator('#delete-email').inputValue(), '');
      await page.locator('#delete-email').fill(user.email);
      const sent = page.waitForRequest(request => request.url().endsWith('/delete-user'), { timeout: 5000 });
      await page.getByRole('button', { name: 'Delete account', exact: true }).click();
      assert.equal((await sent).headers()['x-confirmed-account'], user.id);
      await page.route('https://example.test/api/auth/list-sessions', route => route.fulfill({ status: 403, json: {} }));
      await page.goto('https://example.test/account');
      await page.locator('[data-fill-list="sessions"] a').waitFor({ timeout: 5000 });
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.waitForURL('https://example.test/sign-in', { timeout: 5000 });
      assert.equal(calls.at(-1).path, '/api/auth/sign-out');
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
