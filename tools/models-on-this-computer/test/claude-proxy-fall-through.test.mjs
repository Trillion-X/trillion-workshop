// A job lists no model: the shared chooser ranks every answerer row that fits, and a refusal moves to the next one,
// whichever providers the rows name. These tests use made-up providers (alpha, beta, gamma) so the code is shown to name none.
// A route's key goes only in the header its row names, with the prefix its row names.
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { askLocal, chosenRow, localModelSettings } from '../read-data/models-on-this-computer.mjs';

const words = { none: 'No model on this computer answered.', needs_input: 'Give messages or state and questions.' };
const KEY = 'test-key-not-a-real-secret';

// A stand-in provider: answers `status` to a chat, lists its models (only to a request carrying `needs` in its header).
function provider({ status = 200, model, needs = null, seen = [] } = {}) {
  return new Promise(resolve => {
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        seen.push({ url: request.url, headers: request.headers, body });
        response.setHeader('content-type', 'application/json');
        if (needs && request.headers[needs.header] !== needs.value) { response.statusCode = 401; return response.end('{}'); }
        if (request.url === '/v1/models') return response.end(JSON.stringify({ data: [{ id: model }] }));
        response.statusCode = status;
        response.end(status === 200 ? JSON.stringify({ choices: [{ message: { content: `{"from":"${model}"}` } }] }) : '{}');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
const base = server => `http://127.0.0.1:${server.address().port}`;
function keyDescriptor(text = KEY) {
  const file = join(mkdtempSync(join(tmpdir(), 'key-')), 'key');
  writeFileSync(file, text);
  return openSync(file, 'r');
}

// One provider is one chat row, one answerer row and one limits source: DATA, no code.
const route = (name, server, extra = {}) => ({
  chat: { id: `${name}-chat`, url: `${base(server)}/v1/chat/completions`, model: `${name}-model`, api_shape: 'chat', timeout_seconds: 5, ...extra.chat },
  answerer: { id: `${name}-row`, provider: name, kinds: ['ai'], fit: [], models: [`${name}-model`], account_pool: [`${name} account`], window_name: 'weekly', weight: extra.weight ?? 1, chat: `${name}-chat`, ...extra.answerer },
  limit: { url: base(server), reader: `${name}-limits`, ...(extra.via ? { via: extra.via } : {}) },
});
function settingsOf(routes) {
  return {
    most_tokens: 2000, retry_after_seconds: 60, words, classify: [],
    chat: routes.map(item => item.chat),
    jobs: { step: { choose: { kind: 'ai', fit: [] }, most_tokens: 2000 } },
    answerers: { threshold_percent: 70, limits: Object.fromEntries(routes.map(item => [item.answerer.provider, item.limit])), rows: routes.map(item => item.answerer) },
  };
}
const reading = (name, used, state = 'ok') => async () => [{ provider: name, account: `${name} account`, window_name: 'weekly', used_percent: used, state }];
const ask = { job: 'step', messages: [{ role: 'user', content: 'Answer with one JSON object.' }] };

async function run(routes, readers) {
  const settings = settingsOf(routes);
  const picked = await chosenRow(settings.jobs.step, settings, { readers });
  return { settings, picked };
}

test('a refused call moves to the next provider the chooser ranks, and the answer names the route that served it', async () => {
  const alpha = await provider({ status: 429, model: 'alpha-model' });
  const beta = await provider({ model: 'beta-model' });
  try {
    const settings = settingsOf([route('alpha', alpha, { weight: 2 }), route('beta', beta)]);
    const readers = { 'alpha-limits': reading('alpha', 5), 'beta-limits': reading('beta', 5) };
    const picked = await chosenRow(settings.jobs.step, settings, { readers });
    assert.deepEqual([picked.row.id, ...picked.rest.map(item => item.id)], ['alpha-chat', 'beta-chat']);
    const reply = await askLocal(ask, settings, { readers });
    assert.equal(reply.served_by, 'beta-chat');
    assert.equal(reply.model, 'beta-model');
    assert.equal(reply.prior_failures[0].id, 'alpha-chat');
    assert.equal(reply.prior_failures[0].why, 'answered 429');
  } finally { alpha.close(); beta.close(); }
});

test('a provider at its limit is skipped, for any provider: the next one is picked and the one at its limit is not asked', async () => {
  const alpha = await provider({ model: 'alpha-model' });
  const beta = await provider({ model: 'beta-model' });
  try {
    const routes = [route('alpha', alpha, { weight: 2 }), route('beta', beta)];
    const overAlpha = await run(routes, { 'alpha-limits': reading('alpha', 95), 'beta-limits': reading('beta', 5) });
    assert.equal(overAlpha.picked.row.id, 'beta-chat');
    assert.deepEqual(overAlpha.picked.rest, []);
    const limitedBeta = await run(routes, { 'alpha-limits': reading('alpha', 5), 'beta-limits': reading('beta', 5, 'limited') });
    assert.equal(limitedBeta.picked.row.id, 'alpha-chat');
    assert.deepEqual(limitedBeta.picked.rest, []);
    const both = await run(routes, { 'alpha-limits': reading('alpha', 95), 'beta-limits': reading('beta', 95) });
    assert.equal(both.picked.row, null);
  } finally { alpha.close(); beta.close(); }
});

test('adding a third provider is one chat row, one answerer row and one limits source, and no code: it is ranked with the others', async () => {
  const servers = await Promise.all(['alpha', 'beta', 'gamma'].map(name => provider({ model: `${name}-model` })));
  try {
    const [alpha, beta, gamma] = servers;
    const readers = { 'alpha-limits': reading('alpha', 5), 'beta-limits': reading('beta', 5), 'gamma-limits': reading('gamma', 5) };
    const two = await run([route('alpha', alpha, { weight: 3 }), route('beta', beta, { weight: 2 })], readers);
    assert.deepEqual([two.picked.row.id, ...two.picked.rest.map(item => item.id)], ['alpha-chat', 'beta-chat']);
    const three = await run([route('alpha', alpha, { weight: 3 }), route('beta', beta, { weight: 2 }), route('gamma', gamma)], readers);
    assert.deepEqual([three.picked.row.id, ...three.picked.rest.map(item => item.id)], ['alpha-chat', 'beta-chat', 'gamma-chat']);
  } finally { servers.forEach(server => server.close()); }
});

test('the key goes only in the header its row names, with its prefix: not in the body, the address or the answer, and not to another route', async () => {
  const alphaSeen = [], betaSeen = [];
  const alpha = await provider({ status: 429, model: 'alpha-model', seen: alphaSeen });
  const beta = await provider({ model: 'beta-model', needs: { header: 'x-token', value: `Token ${KEY}` }, seen: betaSeen });
  const descriptor = keyDescriptor();
  try {
    const routes = [route('alpha', alpha, { weight: 2 }), route('beta', beta, { chat: { key: { descriptor, header: 'x-token', prefix: 'Token ' } }, via: 'beta-chat' })];
    const settings = settingsOf(routes);
    settings.answerers.limits.alpha.reader = settings.answerers.limits.beta.reader = undefined;
    for (const row of settings.answerers.rows) row.unmeasured = true;
    const reply = await askLocal(ask, settings, { readers: {} });
    assert.equal(reply.served_by, 'beta-chat');
    assert.equal(reply.choices[0].message.content, '{"from":"beta-model"}');
    const asked = betaSeen.filter(item => item.url.endsWith('/chat/completions'));
    assert.equal(asked[0].headers['x-token'], `Token ${KEY}`);
    assert.ok(betaSeen.every(item => !item.body.includes(KEY) && !item.url.includes(KEY)));
    assert.ok(!JSON.stringify(reply).includes(KEY));
    assert.ok(alphaSeen.every(item => !JSON.stringify(item.headers).includes(KEY)), 'another route never sees the key');
  } finally { alpha.close(); beta.close(); closeSync(descriptor); }
});

test('a route whose descriptor holds no key is not asked: no row of it is chosen, and no request is sent', async () => {
  const seen = [];
  const beta = await provider({ model: 'beta-model', seen });
  const descriptor = 987; // a descriptor the run did not hand over
  try {
    const settings = settingsOf([route('beta', beta, { chat: { key: { descriptor, header: 'authorization', prefix: 'Bearer ' } }, via: 'beta-chat' })]);
    settings.answerers.rows[0].unmeasured = true;
    settings.answerers.limits.beta.reader = undefined;
    const reply = await askLocal(ask, settings, { readers: {} });
    assert.equal(reply.error, words.none);
    assert.equal(seen.filter(item => item.url.endsWith('/chat/completions')).length, 0);
  } finally { beta.close(); }
});

test('the shipped DATA: choosing jobs list no model, every answerer row answers through a chat row, and no code names a provider', () => {
  const settings = localModelSettings();
  for (const [name, job] of Object.entries(settings.jobs)) if (job.choose) assert.equal(job.models, undefined, `job ${name} lists no model: the chooser ranks the answerer rows`);
  for (const row of settings.answerers.rows) {
    assert.ok(settings.chat.some(chat => chat.id === row.chat), `${row.id} answers through a chat row`);
    assert.ok(settings.answerers.limits[row.provider], `${row.provider} has a limits source`);
  }
  const keyed = settings.chat.filter(chat => chat.key);
  assert.deepEqual(keyed.map(chat => chat.id), ['claude-proxy-chat']);
  assert.deepEqual(keyed[0].key, { descriptor: 4, header: 'authorization', prefix: 'Bearer ' });
});
