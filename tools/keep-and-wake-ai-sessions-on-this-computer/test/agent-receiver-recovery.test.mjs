import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { deliverDue, RETRY_SECONDS, signDelivery } from '../src/agent-delivery.mjs';
import { receiverInbox } from '../harness/receiver-inbox.mjs';
import { installSite } from './support-site.mjs';

// The Trillion address these tests talk to is the one the caller gives; no address is built in.
process.env.TRILLION_ORIGIN ??= 'https://app.example.com';

const secret = 'ab'.repeat(32);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));

for (const offline of [false, true, 'unsent']) test(offline === 'unsent' ? 'recover an unsent finish only on the unchanged claim, then erase the local result' : offline ? 'read outages and lost finish replies across restart never repeat a completed command' : 'a failed agent command stays unfinished and the signed event recovers after restart', async () => {
  const home = installSite(tempFolder(join(tmpdir(), 'trillion-agent-receiver-')));
  const unsent = offline === 'unsent';
  const binding = '1f:' + 'b'.repeat(64);
  let readBinding = binding;
  let committed = false;
  let finishCount = 0;
  let takeCount = 0;
  let outages = 0;
  let confirmed = !offline;
  let generation = 3;
  const taken_at = '2026-12-14T12:00:00.000Z';
  const requests = [];
  const api = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const input = JSON.parse(raw || '{}');
    requests.push({ path: request.url, input });
    if (offline && request.url === '/mcp/api/handoffs/read' && input.handoff_id === 'h_recovery' && outages < RETRY_SECONDS.length + 2) {
      outages++;
      return response.writeHead(503).end(JSON.stringify({ error: 'offline' }));
    }
    if (offline && request.url === '/mcp/api/handoffs/finish') {
      if (unsent) assert.equal(input.finish_binding, binding);
      if (!unsent || !finishCount) {
        finishCount++;
        committed = !unsent;
        return response.destroy();
      }
      assert.equal(committed, false);
      committed = true;
    }
    const result = request.url === '/mcp/api/agents/publish' ? { agent: { delivery: input.delivery }, delivery_secret: secret }
      : request.url === '/mcp/api/agents/presence' ? { sending_again: 0 }
        : request.url === '/mcp/api/agents/capacity' ? { agent: {} }
          : request.url === '/mcp/api/handoffs/take' ? (++takeCount, { ...(unsent && input.recoverable_finish && { finish_binding: binding }), generation, handoff: { generation, state: 'taken', handoff_id: 'h_recovery', job: 'Say done', to_agent: 'proof-receiver', taken_at, taken_by: 'proof-receiver', input: { arrived: { source_id: 'codex:proof-chat' } } } })
            : request.url === '/mcp/api/handoffs/finish' ? (++finishCount, { handoff: { generation: input.generation, state: 'finished', handoff_id: input.handoff_id, taken_by: input.agent_id, taken_at, result: input.result } })
              : request.url === '/mcp/api/handoffs/read' ? { ...(unsent && input.recoverable_finish && { finish_binding: readBinding }), handoff: { generation, handoff_id: input.handoff_id, state: committed ? 'finished' : takeCount ? 'taken' : 'open', taken_at, taken_by: 'proof-receiver', result: confirmed ? 'done' : 'different', to_agent: 'proof-receiver', input: { arrived: { source_id: input.handoff_id === 'h_other_chat' ? 'codex:other-chat' : 'codex:proof-chat' } } } }
                : {};
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  });
  const apiPort = await listen(api);
  const reserve = createServer();
  const receiverPort = await listen(reserve);
  await close(reserve);
  const event = { event_id: 'ev_recovery', type: 'handoff.created', subject_id: 'h_recovery', to_agent: 'proof-receiver', refs: { handoff_id: 'h_recovery' } };
  const body = JSON.stringify(event);
  const start = (work, cadence = ['--presence-minutes', '0.001']) => {
    const child = spawn(process.execPath, ['harness/agent-receiver.mjs', '--agent-id', 'proof-receiver', '--name', 'Proof receiver', '--description', 'Runs a bounded job', '--port', String(receiverPort), '--public-url', 'https://example.invalid/receiver', '--origin', `http://127.0.0.1:${apiPort}`, '--source-id', 'codex:proof-chat', ...cadence, '--work', work], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end('test-key\n');
    const lines = [];
    const waiting = [];
    createInterface({ input: child.stdout }).on('line', raw => {
      try {
        const line = JSON.parse(raw);
        lines.push(line);
        for (const wait of [...waiting]) if (wait.match(line)) { waiting.splice(waiting.indexOf(wait), 1); wait.resolve(line); }
      } catch {}
    });
    const until = (match, ms = 10000) => {
      const found = lines.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const wait = { match, resolve };
        waiting.push(wait);
        setTimeout(() => reject(new Error(`receiver did not report expected event: ${JSON.stringify(lines.filter(line => line.did !== 'present').slice(-20))}`)), ms).unref();
      });
    };
    return { child, until };
  };
  let first;
  let second;
  try {
    first = offline ? start('echo done') : start('false', []);
    const listening = await first.until(line => line.did === 'listening');
    assert.equal(listening.presence_ms, offline ? 60 : 240_000);
    const wrong = { ...event, event_id: 'ev_wrong', to_agent: 'another-agent' };
    const wrongBody = JSON.stringify(wrong);
    const refused = await fetch(`http://127.0.0.1:${receiverPort}`, { method: 'POST', headers: { 'trillion-event-id': wrong.event_id, 'trillion-signature': signDelivery(secret, wrongBody) }, body: wrongBody });
    assert.equal(refused.status, 503);
    assert.equal(takeCount, 0);
    const other = { ...event, event_id: 'ev_other_chat', subject_id: 'h_other_chat', refs: { handoff_id: 'h_other_chat' } };
    const otherBody = JSON.stringify(other);
    const acceptedOther = await fetch(`http://127.0.0.1:${receiverPort}`, { method: 'POST', headers: { 'trillion-event-id': other.event_id, 'trillion-signature': signDelivery(secret, otherBody) }, body: otherBody });
    assert.equal(acceptedOther.status, 202);
    // Work for another chat is settled for good, never tried again (df9d5373).
    await first.until(line => line.did === 'not for this receiver' && line.event_id === other.event_id);
    assert.equal(takeCount, 0);
    const response = await fetch(`http://127.0.0.1:${receiverPort}`, { method: 'POST', headers: { 'trillion-event-id': event.event_id, 'trillion-signature': signDelivery(secret, body) }, body });
    assert.equal(response.status, 202);
    if (offline) {
      await first.until(line => line.did === 'confirmation pending' && line.event_id === event.event_id);
      assert.equal(outages, RETRY_SECONDS.length + 2);
      assert.equal(takeCount, 1);
    } else await first.until(line => line.did === 'failed' && line.event_id === event.event_id);
    assert.equal(finishCount, offline ? 1 : 0);
    assert.equal(requests.find(item => item.path === '/mcp/api/handoffs/take')?.input.only_mine, true);
    assert.equal(requests.find(item => item.path === '/mcp/api/agents/publish')?.input.source_id, 'codex:proof-chat');
    first.child.kill();
    await new Promise(resolve => first.child.once('exit', resolve));
    // A different event exhausted its local budget before the server saw a receipt.
    const receipts = readdirSync(home, { recursive: true }).filter(path => path.endsWith('/' + event.event_id + '.json'));
    assert.equal(receipts.length, 1);
    const inbox = receiverInbox(dirname(join(home, receipts[0])), { retrySeconds: [] });
    const exhausted = { ...event, event_id: 'ev_exhausted' };
    inbox.accept(exhausted.event_id, exhausted);
    inbox.begin(exhausted.event_id);
    const before = inbox.failed(exhausted.event_id, 'offline');
    if (offline) { confirmed = true; generation = 4; }
    second = start(offline ? 'exit 77' : 'echo done');
    if (offline) {
      await second.until(line => line.did === 'confirmation pending' && line.event_id === event.event_id);
      assert.equal(inbox.read(event.event_id).state, 'pending');
      if (unsent) {
        assert.equal(inbox.read(event.event_id).confirmation.pending.result, 'done');
        readBinding = '1f:' + 'a'.repeat(64);
        generation = 3;
        const reads = requests.length;
        await second.until(line => line.did === 'confirmation pending' && requests.length > reads);
        assert.equal(finishCount, 1);
        readBinding = binding;
      }
      generation = 3;
    } else await second.until(line => line.did === 'finished' && line.handoff_id === 'h_recovery');
    assert.equal(finishCount, 1);
    await second.until(line => line.did === 'handled' && line.event_id === event.event_id);
    const saved = inbox.read(event.event_id);
    assert.equal(saved.confirmation?.pending, undefined);
    if (unsent) {
      assert.equal(committed, true);
      const sent = requests.filter(item => item.path.endsWith('/finish'));
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[0].input, sent[1].input);
    }
    assert.equal(requests.find(item => item.path === '/mcp/api/handoffs/finish').input.generation, 3);
    assert.equal(takeCount, offline ? 1 : 2);
    assert.equal(saved.event.subject_id, 'h_recovery');
    assert.equal(saved.state, 'done');
    const resend = async payload => {
      const [receipt] = await deliverDue({ store: {
        dueDeliveries: () => [{ event_id: payload.event_id, agent_id: payload.to_agent, event: payload, attempts: RETRY_SECONDS.length }],
        card: () => ({ delivery: { url: `http://127.0.0.1:${receiverPort}` } }), deliverySecret: () => secret,
        putDelivery() {}, putCard() {},
      }, send: (url, body, headers) => fetch(url, { method: 'POST', headers, body }) });
      return [receipt.state, receipt.last_error];
    };
    assert.deepEqual(await resend(Object.fromEntries(Object.entries(event).reverse())), ['delivered', null]);
    assert.deepEqual(await resend({ ...event, refs: { handoff_id: 'changed' } }), ['dead', 'The address answered 409.']);
    assert.deepEqual(await resend(exhausted), ['dead', 'The address answered 503.']);
    assert.deepEqual(inbox.read(exhausted.event_id), before);
    assert.deepEqual(inbox.read(event.event_id), saved);
    assert.equal(finishCount, unsent ? 2 : 1);
  } finally {
    first?.child.kill();
    second?.child.kill();
    await close(api);
    rmSync(home, { recursive: true, force: true });
  }
});

for (const type of ['handoff.finished', 'proof.result']) {
  test(`a failed ${type} recipient remains pending across restart and a successful delivery is not repeated`, async () => {
    const home = installSite(tempFolder(join(tmpdir(), 'result-receiver-')));
    const api = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const input = JSON.parse(raw || '{}');
      const result = request.url === '/mcp/api/agents/publish' ? { agent: { delivery: input.delivery }, delivery_secret: secret }
        : request.url === '/mcp/api/handoffs/read' ? { handoff: { handoff_id: 'h_result', state: 'finished', summary: 'The requested work is complete.' } }
          : {};
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    });
    const apiPort = await listen(api);
    const reserve = createServer();
    const receiverPort = await listen(reserve);
    await close(reserve);
    const event = { event_id: 'ev_result', type, subject_id: 'h_result', to_agent: 'proof-result-receiver', refs: { handoff_id: 'h_result' } };
    // Reuse the real delivery producer's signed wire contract instead of repeating its header names here.
    const send = async () => {
      let response;
      await deliverDue({ store: {
        dueDeliveries: () => [{ event_id: event.event_id, agent_id: event.to_agent, event, attempts: 0 }],
        card: () => ({ delivery: { url: `http://127.0.0.1:${receiverPort}` } }), deliverySecret: () => secret,
        putDelivery: () => {}, putCard: () => {},
      }, send: async (url, body, headers) => (response = await fetch(url, { method: 'POST', headers, body })) });
      return response;
    };
    // Discover the receiver's actual kept receipt inside its disposable home; the test does not own the app's path.
    const inboxPath = () => {
      const files = readdirSync(home, { recursive: true }).filter(path => path.endsWith('/agent-receiver/proof-result-receiver/ev_result.json'));
      assert.equal(files.length, 1);
      return join(home, files[0]);
    };
    const start = command => {
      const route = type === 'handoff.finished' ? ['--on-finished', command] : ['--on', `${type}=${command}`];
      const child = spawn(process.execPath, ['harness/agent-receiver.mjs', '--agent-id', 'proof-result-receiver', '--name', 'Proof result receiver', '--description', 'Accepts a result', '--port', String(receiverPort), '--public-url', 'https://example.invalid/receiver', '--origin', `http://127.0.0.1:${apiPort}`, '--presence-minutes', '0.001', ...route], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.end('test-key\n');
      const lines = [], waiting = [];
      createInterface({ input: child.stdout }).on('line', raw => {
        try {
          const line = JSON.parse(raw);
          lines.push(line);
          for (const wait of [...waiting]) if (wait.match(line)) {
            waiting.splice(waiting.indexOf(wait), 1);
            clearTimeout(wait.timer);
            wait.resolve(line);
          }
        } catch {}
      });
      const until = match => {
        const found = lines.find(match);
        if (found) return Promise.resolve(found);
        return new Promise((resolve, reject) => {
          const wait = { match, resolve };
          wait.timer = setTimeout(() => reject(new Error(`receiver did not report expected event: ${JSON.stringify(lines.filter(line => line.did !== 'present').slice(-20))}`)), 10000);
          wait.timer.unref();
          waiting.push(wait);
        });
      };
      return { child, until, lines };
    };
    let first, second;
    try {
      first = start('exit 7');
      await first.until(line => line.did === 'listening');
      assert.equal((await send()).status, 202);
      await first.until(line => line.did === 'failed' && line.event_id === event.event_id);
      assert.equal(JSON.parse(readFileSync(inboxPath(), 'utf8')).state, 'pending');
      assert.equal(first.lines.some(line => line.did === 'handled'), false);
      first.child.kill();
      await new Promise(resolve => first.child.once('exit', resolve));
      second = start('true');
      await second.until(line => line.did === 'listening');
      await second.until(line => line.did === 'handled' && line.event_id === event.event_id);
      assert.equal(JSON.parse(readFileSync(inboxPath(), 'utf8')).state, 'done');
      const before = second.lines.filter(line => ['ran', 'woke on result'].includes(line.did)).length;
      assert.equal(before, 1);
      assert.equal((await send()).status, 202);
      await second.until(line => line.did === 'already handled' && line.event_id === event.event_id);
      assert.equal(second.lines.filter(line => ['ran', 'woke on result'].includes(line.did)).length, before);
    } finally {
      first?.child.kill();
      second?.child.kill();
      await close(api);
      rmSync(home, { recursive: true, force: true });
    }
  });
}
