// The real sign-in configuration, with a temporary SQLite store and public metadata/key fixtures.
// Gemini hosts its client document on accountlinking.google.com and its keys on www.gstatic.com:
// https://github.com/better-auth/better-auth/issues/11916 . No real account or network is used here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet, jwtVerify } from 'jose';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';

const dir = tempFolder(join(tmpdir(), 'cimd-cross-origin-keys-'));
const standIn = new URL('../test-fixtures/cimd-stand-in.mjs', import.meta.url);
const shipped = JSON.parse(readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));
const settings = {
  ...shipped,
  email_password: { require_verification: false },
  disabled_paths: [],
  store: { ...shipped.store, module: 'node:sqlite', export: 'DatabaseSync', arguments: [':memory:'], close: 'close', migration_lock: null },
  cimd: { ...shipped.cimd, fetch_module: standIn.href },
};
writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
process.env.BETTER_AUTH_SETTINGS = join(dir, 'settings.json');
process.env.BETTER_AUTH_STORE_CONNECTION = ':memory:';
process.env.BETTER_AUTH_SECRET = 'scratch-only-cross-origin-key-test-0123456789';
const { auth, pool } = await import('../auth.mjs');
test.after(() => pool.close());
const { getMigrations } = await import('better-auth/db/migration');
await (await getMigrations(auth.options)).runMigrations();
const { documents } = await import(standIn.href);
const { signedQuery } = await import('../pages/oauth-query.mjs');
const origin = settings.base_url;
const tokenEndpoint = `${origin}${settings.base_path}/oauth2/token`;
const keyUri = 'https://www.gstatic.com/cimd-keys-test/jwks.json';
const originError = 'jwks_uri must belong to a trusted origin or the Client ID Metadata Document origin';
const handle = (path, init) => auth.handler(new Request(`${origin}${settings.base_path}${path}`, init));
const post = (path, body, cookie) => handle(path, {
  method: 'POST', headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
});
const signedUp = await post('/sign-up/email', { email: 'cross-origin-keys@example.test', password: 'scratch-password-123', name: 'Scratch' });
assert.equal(signedUp.status, 200);
const cookie = signedUp.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
const key = await generateKeyPair('ES256', { extractable: true });
const publicKey = { ...await exportJWK(key.publicKey), kid: 'scratch-google-key', alg: 'ES256', use: 'sig' };
documents.set(keyUri, { keys: [publicKey] });

function publish(name, clientOrigin = 'https://accountlinking.google.com', jwksUri = keyUri) {
  const clientId = `${clientOrigin}/clientidmetadata/cimd-keys-test-${name}`;
  const redirectUri = `https://oauth-redirect.googleusercontent.com/r/cimd-keys-test-${name}`;
  documents.set(clientId, {
    client_id: clientId, client_name: 'Google test client', redirect_uris: [redirectUri],
    token_endpoint_auth_method: 'private_key_jwt', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], jwks_uri: jwksUri,
  });
  return { clientId, redirectUri };
}

async function authorize(client, redirectUri = client.redirectUri) {
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ response_type: 'code', client_id: client.clientId, redirect_uri: redirectUri,
    scope: 'openid offline_access wake:* tools:list', state: 'scratch-state', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', resource: settings.mcp.resource });
  return { verifier, response: await handle(`/oauth2/authorize?${query}`, { headers: { cookie } }) };
}

async function grant(client) {
  const { verifier, response } = await authorize(client);
  assert.equal(response.status, 302, `authorization should reach consent: ${await response.clone().text()}`);
  let location = response.headers.get('location');
  assert.ok(location?.startsWith(settings.mcp.consent_page), 'the new client must receive explicit consent');
  const consent = await post('/oauth2/consent', { accept: true, oauth_query: signedQuery(new URL(location, origin).search) }, cookie);
  assert.equal(consent.status, 200);
  location = (await consent.json()).url;
  const code = new URL(location, origin).searchParams.get('code');
  assert.ok(code, 'the accepted consent returns a code');
  return { code, verifier };
}

async function assertion(clientId, privateKey = key.privateKey) {
  return new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: publicKey.kid }).setIssuer(clientId).setSubject(clientId)
    .setAudience(tokenEndpoint).setIssuedAt().setExpirationTime('5m').setJti(randomUUID()).sign(privateKey);
}

async function exchange(client, values, clientAssertion) {
  return handle('/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: client.clientId, resource: settings.mcp.resource, ...values,
      ...(clientAssertion ? { client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: clientAssertion } : {}) }) });
}

test('a Google client can consent, exchange its signed code and refresh through the cross-origin public keys', async () => {
  const client = publish('allowed');
  const { code, verifier } = await grant(client);
  const response = await exchange(client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: client.redirectUri }, await assertion(client.clientId));
  assert.equal(response.status, 200, await response.clone().text());
  const token = await response.json();
  assert.ok(token.access_token);
  assert.ok(token.refresh_token);
  const keys = createLocalJWKSet(await (await handle('/jwks')).json());
  const verified = await jwtVerify(token.access_token, keys, { issuer: settings.issuer, audience: settings.mcp.resource });
  assert.equal(verified.protectedHeader.alg, 'EdDSA', 'the library update preserves the configured server signing algorithm');
  assert.match(verified.payload.scope, /tools:list/);
  const refreshed = await exchange(client, { grant_type: 'refresh_token', refresh_token: token.refresh_token }, await assertion(client.clientId));
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  assert.ok((await refreshed.json()).access_token);
});

test('trusting the key origin does not allow unsigned token exchange or the wrong private key', async () => {
  const client = publish('must-sign');
  const { code, verifier } = await grant(client);
  const values = { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: client.redirectUri };
  const unsigned = await exchange(client, values);
  assert.equal(unsigned.status, 400);
  assert.equal((await unsigned.json()).error, 'invalid_client');
  const wrong = await generateKeyPair('ES256');
  const forged = await exchange(client, values, await assertion(client.clientId, wrong.privateKey));
  assert.equal(forged.status, 401);
  assert.equal((await forged.json()).error, 'invalid_client');
});

test('other client origins cannot use the Google key exception, including hostname lookalikes', async () => {
  for (const [name, host] of [['other', 'https://client.example.test'], ['suffix', 'https://accountlinking.google.com.attacker.example'], ['subdomain', 'https://other.accountlinking.google.com']]) {
    const { response } = await authorize(publish(name, host));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_client_metadata', error_description: originError });
  }
});

test('a Google document cannot select another key origin or an unsafe key URL', async () => {
  for (const [name, uri] of [
    ['other-key', 'https://keys.example.test/jwks.json'],
    ['suffix-key', 'https://www.gstatic.com.attacker.example/jwks.json'],
    ['subdomain-key', 'https://other.gstatic.com/jwks.json'],
    ['port-key', 'https://www.gstatic.com:444/jwks.json'],
    ['http-key', 'http://www.gstatic.com/jwks.json'],
    ['credential-key', 'https://user@www.gstatic.com/jwks.json'],
    ['fragment-key', 'https://www.gstatic.com/jwks.json#keys'],
    ['private-key', 'https://127.0.0.1/jwks.json'],
  ]) {
    const { response } = await authorize(publish(name, undefined, uri));
    assert.equal(response.status, 400, name);
    assert.ok(['invalid_client_metadata', 'invalid_client'].includes((await response.json()).error), name);
  }
});

test('the exception leaves app request-origin trust and client redirect validation in force', async () => {
  const context = await auth.$context;
  assert.equal(context.isTrustedOrigin('https://www.gstatic.com'), false);
  assert.equal(context.isTrustedOrigin('https://accountlinking.google.com'), false);
  assert.deepEqual(auth.options.trustedOrigins instanceof Array ? auth.options.trustedOrigins : settings.trusted_origins, shipped.trusted_origins);
  const client = publish('redirect');
  const { response } = await authorize(client, 'https://oauth-redirect.googleusercontent.com/r/another-client');
  assert.equal(response.status, 302);
  const refused = new URL(response.headers.get('location'), origin);
  assert.equal(refused.origin, origin, 'an unregistered callback is never visited');
  assert.equal(refused.searchParams.get('error'), 'invalid_redirect');
  assert.equal(refused.searchParams.has('code'), false);
  const crossSite = await handle('/sign-in/email', { method: 'POST', headers: { origin: 'https://www.gstatic.com', 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'cross-origin-keys@example.test', password: 'scratch-password-123' }) });
  assert.equal(crossSite.status, 403);
});
