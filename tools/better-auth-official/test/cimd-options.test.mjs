import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cimdOptions } from '../cimd-options.mjs';
import { publicOAuthCorsHeaders, oauthCorsHeaders } from '../loopback-cors.mjs';
import { readSettings } from '../settings.mjs';

const pair = { client_origin: 'https://accountlinking.google.com', jwks_origin: 'https://www.gstatic.com' };
const input = { clientId: `${pair.client_origin}/clientidmetadata/example`, jwksUri: `${pair.jwks_origin}/keys.json` };

test('cross-origin key exceptions are absent unless a complete pair is configured', () => {
  assert.equal(cimdOptions({}).isCrossOriginJwksUriAllowed(input), false);
  assert.equal(cimdOptions({ cimd: { cross_origin_jwks: [] } }).isCrossOriginJwksUriAllowed(input), false);
  const allowed = cimdOptions({ cimd: { cross_origin_jwks: [pair] } }).isCrossOriginJwksUriAllowed;
  assert.equal(allowed(input), true);
  assert.equal(allowed({ ...input, clientId: 'https://other.example/client.json' }), false);
  assert.equal(allowed({ ...input, jwksUri: 'https://other.example/keys.json' }), false);
});

test('invalid settings fail at startup instead of silently widening key trust', () => {
  for (const invalid of [{}, 'https://www.gstatic.com', [{ ...pair, jwks_origin: 'https://*.gstatic.com' }],
    [{ ...pair, client_origin: 'http://accountlinking.google.com' }], [{ ...pair, client_origin: 'https://accountlinking.google.com/client' }],
    [{ ...pair, jwks_origin: 'https://user@www.gstatic.com' }], [{ ...pair, jwks_origin: 'https://www.gstatic.com#' }],
    [{ ...pair, jwks_origin: 'https://www.gstatic.com?' }], [null], [{}]]) {
    assert.throws(() => cimdOptions({ cimd: { cross_origin_jwks: invalid } }), /settings\.cimd\.cross_origin_jwks/);
  }
});

const shipped = JSON.parse(readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));
const asked = (url, origin) => ({ url, headers: origin === undefined ? {} : { origin } });

test('publicOAuthCorsHeaders is off by default and answers public OAuth paths without credentials when enabled', () => {
  assert.equal(shipped.mcp.public_cors.enabled, false);
  assert.equal(publicOAuthCorsHeaders(asked('/.well-known/oauth-authorization-server', 'https://client.example.test'), shipped), null);
  assert.equal(oauthCorsHeaders(asked('/.well-known/oauth-authorization-server', 'http://127.0.0.1:8788'), shipped)['access-control-allow-origin'], 'http://127.0.0.1:8788');

  const enabled = { ...shipped, mcp: { ...shipped.mcp, public_cors: { ...shipped.mcp.public_cors, enabled: true } } };
  for (const path of [
    '/.well-known/oauth-authorization-server',
    `/.well-known/oauth-authorization-server${enabled.base_path}`,
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/openid-configuration',
    `${enabled.base_path}/oauth2/register`,
    `${enabled.base_path}/oauth2/token`,
    `${enabled.base_path}/jwks`,
  ]) {
    const headers = oauthCorsHeaders(asked(path, 'https://client.example.test'), enabled);
    assert.ok(headers, path);
    assert.equal(headers['access-control-allow-origin'], '*');
    assert.equal(headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
    assert.equal(headers['access-control-allow-headers'], 'Content-Type, Authorization, MCP-Protocol-Version');
    assert.equal(headers['access-control-allow-credentials'], undefined);
  }
  for (const blocked of [`${enabled.base_path}/get-session`, `${enabled.base_path}/oauth2/authorize`, `${enabled.base_path}/oauth2/consent`, '/sign-out', '/.well-known/webauthn']) {
    assert.equal(oauthCorsHeaders(asked(blocked, 'https://client.example.test'), enabled), null, blocked);
  }
});

test('readSettings validates dynamic_client_registration and public_cors and honors env overrides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dcr-settings-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  const keys = ['BETTER_AUTH_SETTINGS', 'BETTER_AUTH_ALLOW_DYNAMIC_CLIENT_REGISTRATION', 'BETTER_AUTH_ALLOW_UNAUTHENTICATED_CLIENT_REGISTRATION', 'BETTER_AUTH_PUBLIC_OAUTH_CORS'];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  const restore = () => { for (const k of keys) if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; };
  test.after(restore);

  const file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify(shipped));
  process.env.BETTER_AUTH_SETTINGS = file;
  process.env.BETTER_AUTH_ALLOW_DYNAMIC_CLIENT_REGISTRATION = 'true';
  process.env.BETTER_AUTH_ALLOW_UNAUTHENTICATED_CLIENT_REGISTRATION = 'true';
  process.env.BETTER_AUTH_PUBLIC_OAUTH_CORS = 'true';
  const { settings } = readSettings();
  assert.equal(settings.mcp.dynamic_client_registration.enabled, true);
  assert.equal(settings.mcp.dynamic_client_registration.allow_unauthenticated, true);
  assert.equal(settings.mcp.dynamic_client_registration.default_application_type, 'infer');
  assert.equal(settings.mcp.public_cors.enabled, true);

  process.env.BETTER_AUTH_ALLOW_DYNAMIC_CLIENT_REGISTRATION = 'invalid';
  assert.throws(() => readSettings(), /must be 'true' or 'false'/);
  restore();
});
