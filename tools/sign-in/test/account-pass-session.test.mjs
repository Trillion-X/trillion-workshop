// tools/sign-in/test/account-pass-session.test.mjs
//
// The workspace page's one account (show/workspace/account-pass.ts): the session is read once and shared by every
// caller, a person with no session goes to sign in on the page's own origin, an address on another origin is refused,
// and nothing here ever asks the sign-in tool for an OAuth pass (so no client metadata document is fetched). Until
// Dec 16 2026 the Calendar asked this file for a pass of its own, and two opens in one second were refused with
// "metadata document fetch is within the per-client minimum interval".
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';

const source = await readFile(new URL('../show/workspace/account-pass.ts', import.meta.url), 'utf8');
const { code } = await transform(source, { loader: 'ts', format: 'esm' });
const load = () => import(`data:text/javascript;base64,${Buffer.from(`${code}\n// ${Math.random()}`).toString('base64')}`);

const ORIGIN = 'https://workspace.example.test';
let asked;
let replaced;
const page = (dataset) => {
  globalThis.document = { documentElement: { dataset } };
  globalThis.location = { origin: ORIGIN, pathname: '/calendar', search: '?day=1', hash: '', replace: (url) => { replaced.push(String(url)); } };
};
const answering = (status, body) => {
  globalThis.fetch = async (url, init) => {
    asked.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
};
beforeEach(() => { asked = []; replaced = []; page({ accountSession: '/api/auth/get-session?disableCookieCache=true', signIn: '/sign-in' }); });

test('the session is read once per page, and every caller gets its person', async () => {
  answering(200, { user: { id: 'made-up-person-1' } });
  const { signedIn } = await load();
  const [a, b, c] = await Promise.all([signedIn(), signedIn(), signedIn()]);
  assert.deepEqual([a.id, b.id, c.id], ['made-up-person-1', 'made-up-person-1', 'made-up-person-1']);
  assert.equal((await signedIn()).id, 'made-up-person-1');
  assert.equal(asked.length, 1, 'one session read for every caller');
  assert.equal(asked[0].url, `${ORIGIN}/api/auth/get-session?disableCookieCache=true`);
  assert.equal(asked[0].init.credentials, 'same-origin');
});

test('nothing is ever asked of the sign-in tool\'s OAuth addresses', async () => {
  answering(200, { user: { id: 'made-up-person-1' } });
  const { signedIn, frontDoorHeaders } = await load();
  await signedIn();
  assert.ok(asked.every(({ url }) => !/oauth2|client\.json/.test(url)));
  assert.deepEqual({ ...frontDoorHeaders }, { 'x-account-page': '1' });
  assert.equal('authorization' in frontDoorHeaders, false);
});

test('a person with no session goes to sign in on the page\'s own origin, coming back to the address asked for', async () => {
  answering(401, {});
  const { signedIn } = await load();
  let answered = false;
  void signedIn().then(() => { answered = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(answered, false);
  assert.deepEqual(replaced, [`${ORIGIN}/sign-in?next=%2Fcalendar%3Fday%3D1`]);
});

test('a session answered with no person also goes to sign in', async () => {
  answering(200, null);
  const { signedIn } = await load();
  void signedIn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replaced.length, 1);
});

test('a failed read is refused, and the next caller reads again', async () => {
  answering(503, {});
  const { signedIn } = await load();
  await assert.rejects(signedIn(), /Account unavailable/);
  answering(200, { user: { id: 'made-up-person-2' } });
  assert.equal((await signedIn()).id, 'made-up-person-2');
  assert.equal(asked.length, 2);
});

test('a session or sign-in address on another origin is refused, never followed', async () => {
  page({ accountSession: 'https://elsewhere.example.test/api/auth/get-session', signIn: '/sign-in' });
  answering(200, { user: { id: 'x' } });
  let loaded = await load();
  await assert.rejects(loaded.signedIn(), /Account unavailable/);
  assert.equal(asked.length, 0);
  page({ accountSession: '/api/auth/get-session', signIn: 'https://elsewhere.example.test/sign-in' });
  answering(401, {});
  loaded = await load();
  await assert.rejects(loaded.signedIn(), /Sign in unavailable/);
  assert.deepEqual(replaced, []);
});

test('a page that names no session address is refused', async () => {
  page({});
  answering(200, { user: { id: 'x' } });
  const { signedIn } = await load();
  await assert.rejects(signedIn(), /Account unavailable/);
  assert.equal(asked.length, 0);
});
