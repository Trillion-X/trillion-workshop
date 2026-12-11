// tools/better-auth-official/test/session-binding.test.mjs
//
// An offline grant outlives the browser session that approved it. Exercise the renewed pass at UserInfo as well as our standing check:
// a 200 from refresh alone hid the unusable expired-session sid fixed upstream in better-auth/better-auth#12723 (released in 1.7.26).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { startStore } from '../test-fixtures/embedded-store.mjs';

const dir = tempFolder(join(tmpdir(), 'session-binding-'));
const sharedSettings = JSON.parse(readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));
// This scratch resource also serves OIDC UserInfo. The shared MCP resource intentionally grants no openid scope.
const settings = { ...sharedSettings, mcp: { ...sharedSettings.mcp, resource_scopes: [...sharedSettings.mcp.resource_scopes, 'openid'] }, email_password: { require_verification: false }, disabled_paths: [] };
writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
process.env.BETTER_AUTH_SETTINGS = join(dir, 'settings.json');
const store = await startStore();
process.env.BETTER_AUTH_STORE_CONNECTION = await store.database();
process.env.BETTER_AUTH_SECRET = 'a-scratch-secret-for-this-test-only-0123456789';
const { auth, pool } = await import('../auth.mjs');
store.hold(pool);
test.after(() => store.stop());
const { getMigrations } = await import('better-auth/db/migration');
await (await getMigrations(auth.options)).runMigrations();
const { signedQuery } = await import('../pages/oauth-query.mjs');

const ORIGIN = settings.base_url;
const REDIRECT = 'http://127.0.0.1:9/callback';
let from = 0;
const call = (path, { body, cookie, form, bearer } = {}) => auth.handler(new Request(`${ORIGIN}${settings.base_path}${path}`, {
  method: body || form ? 'POST' : 'GET',
  headers: { origin: ORIGIN, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'x-forwarded-for': `198.51.100.${(from++ % 250) + 1}`, ...(cookie ? { cookie } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
  body: form ? new URLSearchParams(form) : body && JSON.stringify(body),
}));
const cookiesOf = answer => answer.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
let cookie;

async function newClient(name) {
  const answer = await call('/oauth2/create-client', { cookie, body: { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', application_type: 'native', client_name: name } });
  assert.equal(answer.status, 201);
  return (await answer.json()).client_id;
}
async function connect(clientId) {
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, scope: 'openid wake:* offline_access', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: settings.mcp.resource });
  const location = (await call(`/oauth2/authorize?${query}`, { cookie })).headers.get('location');
  const answered = await (await call('/oauth2/consent', { cookie, body: { accept: true, oauth_query: signedQuery(new URL(location, ORIGIN).search) } })).json();
  const code = new URL(answered.url).searchParams.get('code');
  return (await call('/oauth2/token', { form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: settings.mcp.resource } })).json();
}
const refresh = (clientId, token) => call('/oauth2/token', { form: { grant_type: 'refresh_token', refresh_token: token, client_id: clientId, resource: settings.mcp.resource } });
const { credentialStands } = await import('../credential-standing.mjs');
const claimsOf = pass => JSON.parse(Buffer.from(pass.split('.')[1], 'base64url').toString('utf8'));
const browserSessions = async userId => (await pool.query('select id, "expiresAt" from "session" where "userId" = $1 order by id', [userId])).rows;

let accounts = 0;
const renewalAfter = async ({ endSession, ended }) => {
  // Each case is a made-up account of its own, so ending one's session never ends another's.
  accounts += 1;
  const email = `bound${accounts}@example.test`;
  const signedUp = await call('/sign-up/email', { body: { email, password: 'scratch-password-123', name: 'Scratch' } });
  assert.equal(signedUp.status, 200);
  cookie = cookiesOf(signedUp);
  const client = await newClient('Binding AI');
  const first = await connect(client);
  assert.equal(typeof first.access_token, 'string');
  assert.equal(typeof first.refresh_token, 'string');
  const original = claimsOf(first.access_token);
  const sid = original.sid;
  assert.equal(typeof sid, 'string', 'the original pass names the approving browser session');
  const originalUse = await call('/oauth2/userinfo', { bearer: first.access_token });
  const originalUserInfo = await originalUse.json();
  assert.equal(originalUse.status, 200, `the original pass is usable before the session ends: ${originalUserInfo.error ?? ''} ${originalUserInfo.error_description ?? ''}`);
  await endSession(sid);
  const sessionsBefore = await browserSessions(original.sub);
  assert.equal((await call('/oauth2/userinfo', { bearer: first.access_token })).status, ended ? 401 : 200, 'a pass carrying an ended session is refused');
  const answer = await refresh(client, first.refresh_token);
  const body = await answer.json();
  assert.equal(answer.status, 200);
  assert.equal(body.error, undefined);
  assert.equal(typeof body.access_token, 'string');
  assert.equal(typeof body.refresh_token, 'string');
  const renewed = claimsOf(body.access_token);
  for (const claim of ['sub', 'aud', 'azp', 'client_id', 'scope']) assert.deepEqual(renewed[claim], original[claim], `${claim} remains within the approved grant`);
  assert.equal(body.scope, first.scope);
  const userInfo = await call('/oauth2/userinfo', { bearer: body.access_token });
  assert.equal(userInfo.status, 200, 'a successful refresh yields a pass that works on its first authenticated request');
  assert.equal((await userInfo.json()).sub, original.sub);
  for (const key of ['access_token', 'id_token']) {
    const claims = claimsOf(body[key]);
    // An ID token names the session only for clients that enable end-session support; an access token always names a live session.
    const keepsBinding = !ended && Object.hasOwn(claimsOf(first[key]), 'sid');
    assert.equal(Object.hasOwn(claims, 'sid'), keepsBinding, `${key}: an ended browser session is omitted, not replaced with another session`);
    if (keepsBinding) assert.equal(claims.sid, sid, `${key}: a live browser session keeps its binding`);
  }
  assert.deepEqual(await browserSessions(original.sub), sessionsBefore, 'renewal neither creates a browser session nor extends the ended one');
  const credential = `mcp-access:${original.sub}:${client}`;
  assert.equal(await credentialStands(auth, settings.credential_standing, credential), true, 'the independently approved offline connection still stands');
  return { client, body, email, credential };
};

test('an offline renewal retains a live session and produces a usable pass', async () => {
  await renewalAfter({ endSession: async () => {}, ended: false });
});

test('an offline renewal after browser-session expiry stays usable, and the person can still revoke that connection', async () => {
  const renewed = await renewalAfter({ endSession: sid => pool.query('update "session" set "expiresAt" = now() - interval \'1 day\' where id = $1', [sid]), ended: true });
  // The person signs in afresh to withdraw consent; the expired browser cookie is not an authorization to revoke.
  const signIn = await call('/sign-in/email', { body: { email: renewed.email, password: 'scratch-password-123' } });
  assert.equal(signIn.status, 200);
  const revoked = await call('/connected/revoke', { cookie: cookiesOf(signIn), body: { clientId: renewed.client } });
  assert.equal(revoked.status, 200);
  assert.equal(await credentialStands(auth, settings.credential_standing, renewed.credential), false);
  const refused = await refresh(renewed.client, renewed.body.refresh_token);
  assert.equal(refused.status, 400, 'withdrawn consent prevents any further renewal');
  assert.equal((await refused.json()).error, 'invalid_grant');
});

test('an offline renewal after the browser-session row is deleted stays usable without making a replacement session', async () => {
  await renewalAfter({ endSession: sid => pool.query('delete from "session" where id = $1', [sid]), ended: true });
});
