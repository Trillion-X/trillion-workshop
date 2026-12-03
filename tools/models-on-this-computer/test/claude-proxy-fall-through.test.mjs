// A job that lists codex-lb first and the local Claude proxy after it is answered by the proxy when codex-lb answers 429,
// the proxy is asked with its key in the Authorization header only (read from the descriptor the row names, never from the
// body, the address, an error or the answer), and a row whose descriptor holds nothing is passed over in words.
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { askLocal, localModelSettings, placed } from '../read-data/models-on-this-computer.mjs';

const words = { none: 'No model on this computer answered.', needs_input: 'Give messages or state and questions.' };
const KEY = 'test-key-not-a-real-secret';

function door({ status = 200, reply, seen = [] } = {}) {
  return new Promise(resolve => {
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        seen.push({ url: request.url, authorization: request.headers.authorization, body });
        response.statusCode = status;
        response.setHeader('content-type', 'application/json');
        response.end(status === 200 ? JSON.stringify(reply ?? { choices: [{ message: { content: '{"ok":true}' } }] }) : '{}');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
const at = (server, path) => `http://127.0.0.1:${server.address().port}${path}`;

// A real descriptor holding the key, as the run's `key` hands it to the program.
function keyDescriptor(text = KEY) {
  const file = join(mkdtempSync(join(tmpdir(), 'key-')), 'key');
  writeFileSync(file, text);
  return openSync(file, 'r');
}

const settingsFor = (codex, claude, descriptor) => ({
  most_tokens: 2000, retry_after_seconds: 60, words, classify: [],
  chat: [
    { id: 'codex', url: at(codex, '/v1/responses'), model: 'gpt-big', api_shape: 'responses', timeout_seconds: 5 },
    { id: 'claude', url: at(claude, '/v1/chat/completions'), model: 'claude-test', api_shape: 'chat', key_descriptor: descriptor, timeout_seconds: 5 },
  ],
  jobs: { step: { models: ['codex', 'claude'], most_tokens: 2000 } },
});
const ask = { job: 'step', messages: [{ role: 'user', content: 'Answer with one JSON object.' }] };

test('codex-lb answering 429 falls through to the Claude row, which answers', async () => {
  const codexSeen = [], claudeSeen = [];
  const codex = await door({ status: 429, seen: codexSeen });
  const claude = await door({ seen: claudeSeen });
  const descriptor = keyDescriptor();
  try {
    const reply = await askLocal(ask, settingsFor(codex, claude, descriptor));
    assert.equal(reply.served_by, 'claude');
    assert.equal(reply.choices[0].message.content, '{"ok":true}');
    assert.equal(codexSeen.length, 1);
    assert.equal(claudeSeen.length, 1);
    assert.equal(reply.prior_failures?.[0]?.id, 'codex');
  } finally { codex.close(); claude.close(); closeSync(descriptor); }
});

test('the key goes only in the Authorization header: not in the body, the address, the answer, and not to codex-lb', async () => {
  const codexSeen = [], claudeSeen = [];
  const codex = await door({ status: 429, seen: codexSeen });
  const claude = await door({ seen: claudeSeen });
  const descriptor = keyDescriptor();
  try {
    const reply = await askLocal(ask, settingsFor(codex, claude, descriptor));
    assert.equal(claudeSeen[0].authorization, `Bearer ${KEY}`);
    assert.ok(!claudeSeen[0].body.includes(KEY));
    assert.ok(!claudeSeen[0].url.includes(KEY));
    assert.ok(!JSON.stringify(reply).includes(KEY));
    assert.equal(codexSeen[0].authorization, undefined);
  } finally { codex.close(); claude.close(); closeSync(descriptor); }
});

test('a row whose descriptor holds no key is passed over in words, asked nothing, and its words never name the key', async () => {
  const codexSeen = [], claudeSeen = [];
  const codex = await door({ status: 429, seen: codexSeen });
  const claude = await door({ seen: claudeSeen });
  const descriptor = keyDescriptor('');
  try {
    const reply = await askLocal(ask, settingsFor(codex, claude, descriptor));
    assert.equal(claudeSeen.length, 0);
    assert.deepEqual(reply.tried.map(row => row.id), ['codex', 'claude']);
    assert.equal(reply.tried[1].why, 'has no key to ask with');
  } finally { codex.close(); claude.close(); closeSync(descriptor); }
});

test('the shipped rows list the Claude row after codex-lb in every job that lists codex-lb, behind the claude-proxy door and the key descriptor the run row names', async () => {
  const settings = localModelSettings();
  const row = settings.chat.find(item => item.id === 'claude-proxy-chat');
  assert.equal(row.door, 'claude-proxy');
  assert.equal(row.api_shape, 'chat');
  for (const [name, job] of Object.entries(settings.jobs)) {
    const models = job.models ?? [];
    if (!models.includes('codex-lb-responses')) continue;
    assert.equal(models[models.indexOf('codex-lb-responses') + 1], 'claude-proxy-chat', `job ${name} falls through to the Claude row`);
  }
  const { default: rows } = await import('../what-this-tool-does-and-how-to-run-it.json', { with: { type: 'json' } });
  const run = rows.records.map(record => record.payload).find(payload => payload.id === 'tool:ask-a-model').invoke;
  assert.deepEqual(run.key, [{ secret_name: 'claude-proxy-client-key', fd: row.key_descriptor }]);
  assert.ok(run.local_doors.some(door => door?.name === 'claude-proxy' && door.required === false));
  assert.equal(placed(settings, {}).chat.find(item => item.id === row.id).not_reported.length > 0, true);
});
