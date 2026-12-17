// The agent-socket road (agent-socket.mjs): one POST /call per call over a unix socket, no Authorization header, the
// door's host as Host, the engine's answer on 200 and its own words thrown otherwise; tool:your-files calls keep
// toolCaller's (name, args) shape.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { accountOver, agentSocketCall, agentSocketOf, filesOver, runToolOver } from '../agent-socket.mjs';

async function engine(answer) {
  const folder = mkdtempSync(join(tmpdir(), 'agent-socket-'));
  const socket = join(folder, 'engine.sock');
  const seen = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', part => { text += part; });
    request.on('end', () => {
      const body = JSON.parse(text);
      seen.push({ path: request.url, method: request.method, host: request.headers.host, authorization: request.headers.authorization, body });
      const [status, reply] = answer(body);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply));
    });
  });
  await new Promise(resolve => server.listen(socket, resolve));
  return { socket, seen, close: async () => { await new Promise(resolve => server.close(resolve)); rmSync(folder, { recursive: true, force: true }); } };
}

test('the road comes only from the environment the starting program wrote', () => {
  assert.deepEqual(agentSocketOf({ ENGINE_AGENT_SOCKET: '/x/engine.sock', ENGINE_AGENT_HOST: 'door.example' }), { socket: '/x/engine.sock', host: 'door.example' });
  for (const env of [{}, { ENGINE_AGENT_SOCKET: '/x/engine.sock' }, { ENGINE_AGENT_HOST: 'door.example' }, { ENGINE_AGENT_SOCKET: 'relative.sock', ENGINE_AGENT_HOST: 'door.example' }, { ENGINE_AGENT_SOCKET: '/x', ENGINE_AGENT_HOST: 'bad host/' }]) {
    assert.equal(agentSocketOf(env), null, JSON.stringify(env));
  }
});

test('a call is one POST /call with the door host and no key, and the account and files calls read their answers', async () => {
  const fake = await engine(body => body.method === 'account:identify' ? [200, { account_id: 'account-1' }]
    : [200, { exit_code: 0, result: { found: body.input.call ?? body.input.tool } }]);
  try {
    const call = agentSocketCall({ socket: fake.socket, host: 'door.example' });
    assert.equal(await accountOver(call), 'account-1');
    assert.deepEqual(await filesOver(call)('find_file', { name_or_identity: 'a.txt' }), { found: { name: 'find_file', arguments: { name_or_identity: 'a.txt' } } });
    assert.deepEqual(await runToolOver(call)('tool:some-tool', { a: 1 }, 'key-1'), { found: 'tool:some-tool' });
    assert.ok(fake.seen.every(one => one.path === '/call' && one.method === 'POST' && one.host === 'door.example' && one.authorization === undefined));
    assert.deepEqual(fake.seen[0].body.address, '@account');
    assert.equal(fake.seen[1].body.input.tool, 'tool:your-files');
    assert.equal(fake.seen[2].body.request_key, 'key-1');
  } finally { await fake.close(); }
});

test('a refusal throws with its status and the engine\'s own words, and a failed run throws its words', async () => {
  const fake = await engine(body => body.method === 'account:identify' ? [403, { error: 'not this peer' }] : [200, { exit_code: 1, error: 'the tool said no' }]);
  try {
    const call = agentSocketCall({ socket: fake.socket, host: 'door.example' });
    await assert.rejects(accountOver(call), error => error.status === 403 && /not this peer/.test(error.message));
    await assert.rejects(filesOver(call)('find_file', {}), /the tool said no/);
  } finally { await fake.close(); }
});
