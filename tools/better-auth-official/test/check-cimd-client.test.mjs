import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCimdClient } from '../check-cimd-client.mjs';

const clientId = 'https://accountlinking.google.com/clientidmetadata/cimd-probe-test';
const jwksUri = 'https://www.gstatic.com/cimd-probe-test/jwks.json';
const serverOrigin = 'https://sign-in.example.test';
const settings = { trusted_origins: [serverOrigin], cimd: { cross_origin_jwks: [{ client_origin: 'https://accountlinking.google.com', jwks_origin: 'https://www.gstatic.com' }] } };

function resources(extra = {}) {
  return new Map([
    [clientId, { client_id: clientId, token_endpoint_auth_method: 'private_key_jwt', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/test'], jwks_uri: jwksUri, access_token: 'MUST_NOT_BE_PRINTED', ...extra }],
    [jwksUri, { keys: [{ kty: 'EC', kid: 'public-test-key' }] }],
    [`${serverOrigin}/.well-known/oauth-authorization-server`, { issuer: serverOrigin, client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ['private_key_jwt'] }],
    [`${serverOrigin}/.well-known/oauth-protected-resource`, { resource: `${serverOrigin}/mcp` }],
    [`${serverOrigin}/.well-known/oauth-protected-resource/mcp`, { resource: `${serverOrigin}/mcp` }],
  ]);
}
const standIn = values => async url => values.has(url) ? Response.json(values.get(url)) : new Response(null, { status: 404 });

test('the probe reports public origins and discovery without leaking metadata fields or registering anything', async () => {
  const asked = [];
  const response = standIn(resources());
  const report = await checkCimdClient({ clientId, serverOrigin, settings, fetchResource: async (url, options) => { asked.push(url); assert.equal(options.method, undefined); return response(url); } });
  assert.equal(report.client.client_id_matches, true);
  assert.equal(report.keys.allowed_by, 'exact_cross_origin_pair');
  assert.equal(report.keys.jwk_set_present, true);
  assert.equal(report.discovery[2].cimd_supported, true);
  assert.equal(report.oauth_sign_in_tested, false);
  assert.ok(!JSON.stringify(report).includes('MUST_NOT_BE_PRINTED'));
  assert.ok(asked.every(url => !url.includes('/oauth2/')));
});

test('the probe does not fetch an untrusted key origin or accept mismatched client metadata', async () => {
  for (const extra of [{ jwks_uri: 'https://other.example/keys.json' }, { client_id: 'https://other.example/client.json' }]) {
    const asked = [];
    const response = standIn(resources(extra));
    const report = await checkCimdClient({ clientId, serverOrigin, settings, fetchResource: url => { asked.push(url); return response(url); } });
    assert.ok(!asked.includes('https://other.example/keys.json'));
    assert.ok(!asked.includes(jwksUri));
    assert.ok(!report.keys?.allowed_by);
  }
});

test('a discovery 404 remains identified by its actual path', async () => {
  const values = resources();
  values.delete(`${serverOrigin}/.well-known/oauth-authorization-server`);
  const report = await checkCimdClient({ clientId, serverOrigin, settings, fetchResource: standIn(values) });
  assert.equal(report.discovery[2].path, '/.well-known/oauth-authorization-server');
  assert.equal(report.discovery[2].status, 404);
});
