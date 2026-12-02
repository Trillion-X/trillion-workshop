import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const origin = 'https://sign-in.example.test';
const path = '/native/client.json';
const document = { client_id: origin + path, client_name: 'Native app', redirect_uris: ['example://callback'] };
const run = (configured, statements) => {
  const folder = mkdtempSync(join(tmpdir(), 'auth-client-documents-'));
  const settings = join(folder, 'settings.json');
  writeFileSync(settings, JSON.stringify({ base_url: origin, oauth_client_documents: configured }));
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { pageAnswer } from ${JSON.stringify(new URL('../pages.mjs', import.meta.url).href)};
    const path = ${JSON.stringify(path)};
    const document = ${JSON.stringify(document)};
    ${statements}
  `], { encoding: 'utf8', env: { ...process.env, BETTER_AUTH_SETTINGS: settings } });
};

test('the sign-in listener answers only its declared OAuth client routes with stable client IDs', () => {
  const answer = run({ [path]: document }, `
    const answer = pageAnswer(path);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(answer.body), document);
    assert.equal(pageAnswer(path + '/extra'), null);
    assert.equal(pageAnswer(path.replace('/native/', '/other/')), null);
    assert.equal(pageAnswer('/sign-in').status, 200);
    assert.deepEqual(JSON.parse(pageAnswer(path + '?x=y').body), document);
  `);
  assert.equal(answer.status, 0, answer.stderr);
});

test('a foreign client ID and an ambiguous route stop startup before serving documents', () => {
  for (const [route, data] of [[path, { ...document, client_id: 'https://other.example.test' + path }], ['//native/client.json', document]]) {
    const answer = run({ [route]: data }, 'throw new Error("invalid document was accepted");');
    assert.notEqual(answer.status, 0);
    assert.match(answer.stderr, /must name its exact public client ID/);
  }
});

test('the front door uses exact paths and the sign-in pool', () => {
  const route = readFileSync(new URL('../on-a-computer/caddy-route-better-auth-client-documents.caddy', import.meta.url), 'utf8');
  assert.match(route, /path \{auth_client_paths\}/);
  assert.match(route, /\{auth_proxy\}/);
  assert.doesNotMatch(route, /\*|file_server/);
});
