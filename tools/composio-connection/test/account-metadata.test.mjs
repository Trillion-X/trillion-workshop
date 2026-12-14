// Exact-account metadata uses synthetic identities and credentials only. No request leaves this test process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeComposioAccounts } from '../read-data/composio-accounts.mjs';
import { listConnectedAccounts } from '../do-work/list-connected-accounts.mjs';

const ACCOUNT = 'ca_synthetic_account';
const KEY = 'ak_synthetic_key_never_real';
const TOKEN = 'synthetic_provider_token_never_real';
const READ_AT = '2030-01-02T03:04:05.000Z';
const ENDPOINT = `https://backend.composio.dev/api/v3/connected_accounts/${ACCOUNT}`;
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => typeof body === 'string' ? body : JSON.stringify(body) });
const exact = () => ({ id: ACCOUNT, user_id: 'synthetic-owner', toolkit: { slug: 'syntheticapp' }, alias: 'synthetic account', status: 'ACTIVE', auth_config: { id: 'ac_synthetic_config' } });
const reader = body => makeComposioAccounts({ read: () => KEY, now: () => READ_AT, send: async () => reply(200, body) });

test('one exact-account read returns documented requested scopes with provenance and drops credential-bearing objects', async () => {
  const sent = [];
  const account = {
    ...exact(), requested_scopes: ['synthetic.read', 'https://example.invalid/auth/synthetic.write'], requested_user_scopes: ['synthetic.user'],
    auth_config: { id: 'ac_synthetic_config', credentials: { client_secret: TOKEN }, unknown: { token: TOKEN } },
    state: { authScheme: 'OAUTH2', val: { access_token: TOKEN, refresh_token: TOKEN, scope: 'synthetic.write' } },
    data: { access_token: TOKEN }, params: { authorization: TOKEN }, status_reason: TOKEN,
    test_request_endpoint: `https://example.invalid?access_token=${TOKEN}`, unknown: { secret: TOKEN },
    granted_scopes: ['synthetic.write'], read_at: '1900-01-01T00:00:00Z',
  };
  const read = makeComposioAccounts({ read: descriptor => { assert.equal(descriptor, 4); return KEY; }, now: () => READ_AT,
    send: async (url, init) => { sent.push({ url: String(url), init }); return reply(200, account); } });
  const result = await read({ accountId: ACCOUNT, toolkit: 'syntheticapp' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, ENDPOINT);
  assert.equal(sent[0].init.method, 'GET');
  assert.equal(sent[0].init.redirect, 'manual');
  assert.equal(sent[0].init.headers['x-api-key'], KEY);
  assert.deepEqual(result, [{
    id: ACCOUNT, user_id: 'synthetic-owner', toolkit: 'syntheticapp', alias: 'synthetic account', status: 'ACTIVE',
    auth_config_id: 'ac_synthetic_config', metadata_source: ENDPOINT, metadata_read_at: READ_AT,
    scopes: {
      requested: { status: 'reported', scopes: ['synthetic.read', 'https://example.invalid/auth/synthetic.write'], source: '$.requested_scopes' },
      requested_user: { status: 'reported', scopes: ['synthetic.user'], source: '$.requested_user_scopes' },
      granted: { status: 'unknown', scopes: null, source: null, reason: 'The documented account response does not establish provider-verified granted scopes.' },
    },
  }]);
  assert.equal(JSON.stringify(result).includes(KEY), false);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test('an exact-account reply must name the requested account and requested toolkit', async () => {
  await assert.rejects(reader({ ...exact(), id: 'ca_a_different_synthetic_account' })({ accountId: ACCOUNT }), /does not match the requested account/);
  await assert.rejects(reader({ items: [exact()] })({ accountId: ACCOUNT }), /does not match the requested account/);
  await assert.rejects(reader({ ...exact(), toolkit: { slug: 'anotherapp' } })({ accountId: ACCOUNT, toolkit: 'syntheticapp' }), /does not match the requested toolkit/);
});

test('missing or malformed scope snapshots remain unknown, while a reported empty snapshot stays distinct', async () => {
  const missing = (await reader(exact())({ accountId: ACCOUNT }))[0];
  assert.equal(missing.scopes.requested.status, 'unknown');
  assert.equal(missing.scopes.requested.scopes, null);
  assert.equal(missing.scopes.requested_user.status, 'unknown');
  const empty = (await reader({ ...exact(), requested_scopes: [] })({ accountId: ACCOUNT }))[0];
  assert.deepEqual(empty.scopes.requested, { status: 'reported', scopes: [], source: '$.requested_scopes' });
  for (const malformed of ['synthetic.read', ['synthetic.read', { access_token: TOKEN }], ['Bearer synthetic_token_value'], [`https://example.invalid?access_token=${TOKEN}`]]) {
    const row = (await reader({ ...exact(), requested_scopes: malformed })({ accountId: ACCOUNT }))[0];
    assert.deepEqual(row.scopes.requested, { status: 'unknown', scopes: null, source: '$.requested_scopes' });
    assert.equal(JSON.stringify(row).includes(TOKEN), false);
  }
});

test('active status, requested scopes and grant-looking unknown fields never become verified grants', async () => {
  const row = (await reader({ ...exact(), requested_scopes: ['synthetic.publish'], granted_scopes: ['synthetic.publish'],
    granted_scope_source: 'provider', scope: 'synthetic.publish', auth_config: { id: 'ac_synthetic_config', scopes: ['synthetic.publish'] },
    state: { authScheme: 'OAUTH2', val: { scope: 'synthetic.publish' } }, data: { scope: ['synthetic.publish'] },
  })({ accountId: ACCOUNT }))[0];
  assert.equal(row.scopes.requested.status, 'reported');
  assert.deepEqual(row.scopes.granted, { status: 'unknown', scopes: null, source: null, reason: 'The documented account response does not establish provider-verified granted scopes.' });
});

test('only scalar identity metadata is returned and secret-bearing text is removed', async () => {
  const row = (await reader({ ...exact(), user_id: { access_token: TOKEN }, toolkit: { slug: { access_token: TOKEN } },
    status: { authorization: TOKEN }, alias: `synthetic?access_token=${TOKEN}`, auth_config: { id: { token: TOKEN } },
  })({ accountId: ACCOUNT }))[0];
  assert.equal(row.user_id, null);
  assert.equal(row.toolkit, null);
  assert.equal(row.status, null);
  assert.equal(row.auth_config_id, null);
  assert.equal(row.alias, 'synthetic?access_token=[removed]');
  assert.equal(JSON.stringify(row).includes(TOKEN), false);
  const echoedKey = (await reader({ ...exact(), alias: KEY, requested_scopes: [KEY] })({ accountId: ACCOUNT }))[0];
  assert.equal(JSON.stringify(echoedKey).includes(KEY), false);
  assert.equal(echoedKey.scopes.requested.status, 'unknown');
});

test('exact-account validation happens before key reads or requests, without echoing invalid inputs', async () => {
  let reads = 0, sends = 0;
  const read = makeComposioAccounts({ read: () => { reads++; return KEY; }, send: async () => { sends++; return reply(200, exact()); } });
  for (const accountId of [null, '', 12, '../other', `${ACCOUNT}?access_token=${TOKEN}`, 'a'.repeat(129)]) {
    await assert.rejects(read({ accountId }), error => /account id/.test(error.message) && !error.message.includes(TOKEN));
  }
  await assert.rejects(read({ accountId: ACCOUNT, toolkit: `app?access_token=${TOKEN}` }), error => /lower-case slug/.test(error.message) && !error.message.includes(TOKEN));
  assert.equal(reads, 0);
  assert.equal(sends, 0);
  await assert.rejects(read({ accountId: `ca_${KEY}` }), error => !error.message.includes(KEY));
  assert.equal(sends, 0);
});

test('exact-account refusals omit raw response bodies, transport errors and credential resolver errors', async () => {
  const cases = [
    { read: () => KEY, send: async () => reply(401, { error: `Bearer ${TOKEN}`, key: KEY }) },
    { read: () => KEY, send: async () => { throw new Error(`${KEY} ${TOKEN}`); } },
    { read: () => KEY, send: async () => ({ ok: true, status: 200, text: async () => { throw new Error(TOKEN); } }) },
    { read: () => 'uak_synthetic_user_key', send: async () => reply(401, `${KEY} ${TOKEN}`) },
    { read: () => { throw new Error(`${KEY} ${TOKEN}`); }, send: async () => reply(200, exact()) },
    { read: () => KEY, send: async () => reply(200, `not JSON ${TOKEN}`) },
  ];
  for (const dependencies of cases) {
    await assert.rejects(makeComposioAccounts(dependencies)({ accountId: ACCOUNT }), error => {
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes(TOKEN), false);
      assert.equal(error.message.includes('uak_synthetic_user_key'), false);
      return true;
    });
  }
  await assert.rejects(makeComposioAccounts(cases[0])({ accountId: ACCOUNT }), /HTTP 401/);
});

test('the exact read reuses the existing held user-key project resolver before its one account GET', async () => {
  const sent = [];
  const read = makeComposioAccounts({ read: () => 'uak_synthetic_user_key', now: () => READ_AT, send: async (url, init) => {
    sent.push({ url: String(url), init });
    if (url.pathname.endsWith('/auth/session/info')) return reply(200, { project: { org: { id: 'ok_synthetic_org' } } });
    if (url.pathname.endsWith('/org/consumer/project/resolve')) return reply(200, { project_nano_id: 'pr_synthetic_project' });
    return reply(200, exact());
  } });
  const rows = await read({ accountId: ACCOUNT });
  assert.equal(rows[0].id, ACCOUNT);
  assert.deepEqual(sent.map(x => `${x.init.method} ${new URL(x.url).pathname}`), [
    'GET /api/v3.1/auth/session/info', 'POST /api/v3.1/org/consumer/project/resolve', `GET /api/v3/connected_accounts/${ACCOUNT}`,
  ]);
  assert.equal(sent[2].init.headers['x-project-id'], 'pr_synthetic_project');
  assert.equal(sent[2].init.headers['x-org-id'], 'ok_synthetic_org');
  assert.equal(sent[2].init.headers['x-user-api-key'], 'uak_synthetic_user_key');
  assert.ok(sent.every(x => x.init.redirect === 'manual'));
});

test('the existing tool forwards optional exact identity while preserving its list envelope', async () => {
  let supplied;
  const accounts = [{ id: ACCOUNT }];
  const answer = await listConnectedAccounts({ toolkit: 'syntheticapp', account_id: ACCOUNT, project_id: 'pr_synthetic_project' }, { list: async input => { supplied = input; return accounts; } });
  assert.deepEqual(supplied, { toolkit: 'syntheticapp', accountId: ACCOUNT, projectId: 'pr_synthetic_project' });
  assert.deepEqual(answer, { toolkit: 'syntheticapp', count: 1, accounts, pages_read: 0 });
});
