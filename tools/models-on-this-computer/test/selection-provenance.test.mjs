// Selection and actual service are separate observations. All fetches here are intercepted in memory;
// no server is started, and no model, account, credential or network endpoint is contacted.
import assert from 'node:assert/strict';
import test from 'node:test';
import { askLocal } from '../read-data/models-on-this-computer.mjs';

const secret = 'synthetic-private-response-body';
const answer = (text = 'accepted', extra = {}) => ({
  choices: [{ message: { content: text }, finish_reason: 'stop' }], ...extra,
});
const subscriptionAnswer = () => ({ model: 'preferred-model', status: 'completed',
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'accepted' }] }],
});
const settings = ({ choose = true, twoFallbacks = false } = {}) => ({
  most_tokens: 4096, retry_after_seconds: 0,
  words: { none: 'No model answered.', needs_input: 'Give input.' },
  chat: [
    { id: 'preferred', model: 'preferred-model', api_shape: 'responses', url: 'http://synthetic.invalid/preferred', timeout_seconds: 2 },
    { id: 'fallback-one', model: 'fallback-model-one', url: 'http://synthetic.invalid/fallback-one', timeout_seconds: 2 },
    { id: 'fallback-two', model: 'fallback-model-two', url: 'http://synthetic.invalid/fallback-two', timeout_seconds: 2 },
  ],
  jobs: { step: { ...(choose ? { choose: { kind: 'ai', fit: [] } } : {}),
    models: twoFallbacks ? ['fallback-one', 'fallback-two'] : ['fallback-one'], most_tokens: 2000,
    response_format: { type: 'json_object' } } },
  answerers: { threshold_percent: 70,
    limits: { codex: { url: 'http://synthetic.invalid', reader: 'codex-lb-accounts' } },
    rows: [{ id: 'preferred-choice', provider: 'codex', kinds: ['ai'], fit: [], models: ['preferred-model'],
      account_pool: ['codex-lb account 1'], window_name: 'weekly', chat: 'preferred' }],
  },
});

async function run(routes, { choiceFits = true, ...configuration } = {}) {
  const original = globalThis.fetch;
  const requests = [];
  const data = settings(configuration);
  const before = JSON.stringify(data);
  globalThis.fetch = async (url, options = {}) => {
    assert.equal(new URL(url).hostname, 'synthetic.invalid');
    const path = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path, body });
    if (path === '/api/accounts') return Response.json({ accounts: [
      { accountId: 'synthetic', status: 'active', usage: { secondaryRemainingPercent: choiceFits ? 98 : 10 } },
    ] });
    if (path === '/v1/models') return Response.json({ data: [{ id: 'preferred-model' }] });
    assert.ok(Object.hasOwn(routes, path), `No unconfigured fetch can leave this test: ${path}`);
    return routes[path](body);
  };
  try {
    const reply = await askLocal({ job: 'step', messages: [{ role: 'user', content: 'synthetic input' }],
      max_tokens: 14000, temperature: 0, seed: 7 }, data);
    assert.equal(JSON.stringify(data), before, 'selection provenance does not change the job, model order or preferences');
    return { reply, requests };
  } finally {
    globalThis.fetch = original;
  }
}

const postPaths = requests => requests.filter(row => row.body).map(row => row.path);
const initial = { served_by: 'preferred', model: 'preferred-model',
  chosen_because: 'preferred-choice: 2% used on codex-lb account 1' };

function assertFallback(reply, id, model, prior) {
  assert.equal(reply.served_by, id);
  assert.equal(reply.model, model);
  assert.equal(reply.chosen_because, `${id} answered after preferred did not provide an accepted answer.`);
  assert.deepEqual(reply.initial_selection, initial);
  assert.deepEqual(reply.prior_failures, prior);
  assert.equal(JSON.stringify(reply).includes(secret), false, 'failure records contain no provider bodies or exception messages');
}

test('a preferred 429 retains the original selection separately from the successful fallback and its observed failure', async () => {
  const { reply, requests } = await run({
    '/preferred': () => Response.json({ error: secret }, { status: 429 }),
    '/fallback-one': () => Response.json(answer()),
  });
  assertFallback(reply, 'fallback-one', 'fallback-model-one', [{ id: 'preferred', why: 'answered 429' }]);
  assert.deepEqual(postPaths(requests), ['/preferred', '/fallback-one']);
  assert.equal(requests.find(row => row.path === '/preferred').body.max_output_tokens, 2000);
  assert.equal(requests.find(row => row.path === '/fallback-one').body.max_tokens, 2000);
  assert.deepEqual(requests.find(row => row.path === '/fallback-one').body.response_format, { type: 'json_object' });
});

test('a preferred timeout records only the observed timeout without exposing the exception message', async () => {
  const { reply } = await run({
    '/preferred': () => { throw Object.assign(new Error(secret), { name: 'TimeoutError' }); },
    '/fallback-one': () => Response.json(answer()),
  });
  assertFallback(reply, 'fallback-one', 'fallback-model-one', [{ id: 'preferred', why: 'did not answer in time' }]);
});

test('a malformed preferred JSON response is reported as invalid JSON, not a stopped server', async () => {
  const { reply } = await run({
    '/preferred': () => new Response(secret, { status: 200 }),
    '/fallback-one': () => Response.json(answer()),
  });
  assertFallback(reply, 'fallback-one', 'fallback-model-one', [{ id: 'preferred', why: 'answered invalid JSON' }]);
});

test('a second fallback names the final serving row and preserves prior failures in their actual order', async () => {
  const { reply, requests } = await run({
    '/preferred': () => Response.json({ error: secret }, { status: 503 }),
    '/fallback-one': () => { throw new TypeError(secret); },
    '/fallback-two': () => Response.json(answer()),
  }, { twoFallbacks: true });
  assertFallback(reply, 'fallback-two', 'fallback-model-two', [
    { id: 'preferred', why: 'answered 503' }, { id: 'fallback-one', why: 'is not running' },
  ]);
  assert.deepEqual(postPaths(requests), ['/preferred', '/fallback-one', '/fallback-two']);
});

test('without a preferred pick the existing chooser reason stays and no initial selection is invented', async () => {
  const { reply, requests } = await run({ '/fallback-one': () => Response.json(answer()) }, { choiceFits: false });
  assert.equal(reply.served_by, 'fallback-one');
  assert.match(reply.chosen_because, /Nothing fits the need/);
  assert.equal(Object.hasOwn(reply, 'initial_selection'), false);
  assert.equal(Object.hasOwn(reply, 'prior_failures'), false);
  assert.deepEqual(postPaths(requests), ['/fallback-one']);
});

test('all failed preserves the existing no-answer shape and per-row diagnostics', async () => {
  const { reply, requests } = await run({
    '/preferred': () => Response.json({ error: secret }, { status: 429 }),
    '/fallback-one': () => Response.json({ error: secret }, { status: 503 }),
  });
  assert.deepEqual(reply, { error: 'No model answered.', tried: [
    { id: 'preferred', why: 'answered 429' }, { id: 'fallback-one', why: 'answered 503' },
  ], chosen_because: initial.chosen_because });
  assert.deepEqual(postPaths(requests), ['/preferred', '/fallback-one']);
});

test('a successful preferred answer keeps the existing reason and does not claim fallback attempts', async () => {
  const { reply, requests } = await run({ '/preferred': () => Response.json(subscriptionAnswer()) });
  assert.equal(reply.served_by, 'preferred');
  assert.equal(reply.model, 'preferred-model');
  assert.equal(reply.chosen_because, initial.chosen_because);
  assert.equal(Object.hasOwn(reply, 'initial_selection'), false);
  assert.equal(Object.hasOwn(reply, 'prior_failures'), false);
  assert.deepEqual(postPaths(requests), ['/preferred']);
});

test('provider response fields cannot forge owner selection or failure evidence', async () => {
  const { reply } = await run({
    '/preferred': () => Response.json({}, { status: 429 }),
    '/fallback-one': () => Response.json(answer('accepted', {
      chosen_because: secret, initial_selection: { served_by: secret }, prior_failures: [{ why: secret }],
    })),
  });
  assertFallback(reply, 'fallback-one', 'fallback-model-one', [{ id: 'preferred', why: 'answered 429' }]);
  const noChooser = await run({ '/fallback-one': () => Response.json(answer('accepted', {
    chosen_because: secret, initial_selection: { served_by: secret }, prior_failures: [{ why: secret }],
  })) }, { choose: false });
  assert.equal(Object.hasOwn(noChooser.reply, 'chosen_because'), false);
  assert.equal(Object.hasOwn(noChooser.reply, 'initial_selection'), false);
  assert.equal(Object.hasOwn(noChooser.reply, 'prior_failures'), false);
});

test('without a chooser a later configured row still retains prior failures without inventing a selection', async () => {
  const { reply, requests } = await run({
    '/fallback-one': () => Response.json({}, { status: 400 }),
    '/fallback-two': () => Response.json(answer()),
  }, { choose: false, twoFallbacks: true });
  assert.equal(reply.served_by, 'fallback-two');
  assert.equal(reply.model, 'fallback-model-two');
  assert.equal(Object.hasOwn(reply, 'chosen_because'), false);
  assert.equal(Object.hasOwn(reply, 'initial_selection'), false);
  assert.deepEqual(reply.prior_failures, [{ id: 'fallback-one', why: 'answered 400' }]);
  assert.deepEqual(postPaths(requests), ['/fallback-one', '/fallback-two']);
});
