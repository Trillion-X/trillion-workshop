import test from 'node:test';
import assert from 'node:assert/strict';
import { cimdOptions } from '../cimd-options.mjs';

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
