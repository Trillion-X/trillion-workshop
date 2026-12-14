// tools/start-a-computer/test/probe-while-applying.test.mjs
//
// The apply's probe keeps every request with its target and time, and never counts its own lateness as the computer's: a
// request sent while the prober lagged is counted apart, and the percentiles are of the requests sent on time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTcpServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { askOnce, keptLog, parseArgs, startProbeWindow, summarize } from '../do-work/probe-while-applying.mjs';

const at = '2026-11-21T18:00:00.000Z';
const settings = { slow_ms: 1000, lag_ms: 250 };

test('the fixed program contract reads no URL, starts no timer and completes normally', () => {
  const output = execFileSync(process.execPath, [new URL('../do-work/probe-while-applying.mjs', import.meta.url).pathname, '--contract'],
    { encoding: 'utf8', timeout: 2000 });
  assert.deepEqual(JSON.parse(output), { bounded_probe_protocol: 1 });
});

test('a slow request sent on time is the served computer\'s, and names its target', () => {
  const requests = [
    ...Array.from({ length: 98 }, () => ({ at, url: 'https://a.example/', status: 200, ms: 20, lag_ms: 0 })),
    { at, url: 'https://b.example/', status: 200, ms: 1490, lag_ms: 3 },
    { at, url: 'https://a.example/', status: 200, ms: 30, lag_ms: 0 },
  ];
  const summary = summarize(requests, settings, at, at);
  assert.equal(summary.slow, 1);
  assert.equal(summary.slow_requests[0].url, 'https://b.example/');
  assert.equal(summary.slow_while_lagging, 0);
  assert.equal(summary.p50_ms, 20);
  assert.equal(summary.max_ms, 1490);
});

test('a slow request sent while the prober lagged is counted apart, not as the computer\'s', () => {
  const requests = [
    { at, url: 'https://a.example/', status: 200, ms: 3800, lag_ms: 900 },
    { at, url: 'https://a.example/', status: 200, ms: 25, lag_ms: 0 },
  ];
  const summary = summarize(requests, settings, at, at);
  assert.equal(summary.slow, 0);
  assert.equal(summary.slow_while_lagging, 1);
  assert.equal(summary.most_lag_ms, 900);
  assert.equal(summary.max_ms, 25);
});

test('a refused or unanswered request is a failure, kept with its target', () => {
  const summary = summarize([
    { at, url: 'https://a.example/', status: 502, ms: 10, lag_ms: 0 },
    { at, url: 'https://b.example/', error: 'TimeoutError', ms: 5000, lag_ms: 0 },
  ], settings, at, at);
  assert.equal(summary.failed, 2);
  assert.equal(summary.ok, 0);
  assert.deepEqual(summary.failures.map(f => f.url), ['https://a.example/', 'https://b.example/']);
});

test('the arguments are flags then URLs, and a URL is required', () => {
  assert.deepEqual(parseArgs(['--every-ms', '25', '--log', '/x', 'https://a.example/']),
    { every_ms: 25, max_in_flight: 3, slow_ms: 1000, lag_ms: 250, log: '/x', log_max_bytes: null, urls: ['https://a.example/'] });
  assert.throws(() => parseArgs([]), /at least one URL/);
  assert.throws(() => parseArgs(['--slow-ms', '0', 'https://a.example/']), /above 0/);
  assert.equal(parseArgs(['--log', '/x', '--log-max-bytes', '4096', 'https://a.example/']).log_max_bytes, 4096);
  assert.throws(() => parseArgs(['--log-max-bytes', '4096', 'https://a.example/']), /needs --log/);
  assert.throws(() => parseArgs(['--log', '/x', '--log-max-bytes', '1.5', 'https://a.example/']), /whole number of bytes/);
  assert.equal(parseArgs(['--max-in-flight', '2', 'https://a.example/']).max_in_flight, 2);
  for (const bad of ['0', '-1', '1.5', 'Infinity', '9007199254740992']) {
    assert.throws(() => parseArgs(['--max-in-flight', bad, 'https://a.example/']), /whole number of requests/);
  }
  assert.throws(() => parseArgs(['--every-ms', '2147483648', 'https://a.example/']), /fit a Node timer/);
});

// Drive the production dispatch callback with a deterministic clock; only its network answers are held by the test.
// No HTTP load, real timer sleep or second scheduling implementation is involved.
function heldWindow({ urls = ['https://a.example/', 'https://b.example/', 'https://c.example/'], max = 2, ask, keep } = {}) {
  let tick, now = 0, cleared = false, intervalMs;
  const calls = [], samples = [];
  const window = startProbeWindow(parseArgs(['--every-ms', '50', '--max-in-flight', String(max), ...urls]), keep ?? (sample => samples.push(sample)), {
    now: () => now,
    interval: (callback, milliseconds) => { tick = callback; intervalMs = milliseconds; return 'the-owned-timer'; },
    clear: timer => { assert.equal(timer, 'the-owned-timer'); cleared = true; },
    ask: ask ?? ((url, _fetch, resource) => new Promise(resolve => { calls.push({ url, resource, resolve }); })),
  });
  return { window, calls, samples, advance: (milliseconds = 50) => { now += milliseconds; tick(); },
    state: () => ({ cleared, intervalMs }) };
}
const complete = async (call, answer = { status: 200, ms: 10, answered_by: null }) => {
  call.resolve(answer);
  await Promise.resolve();
};

test('a pending response holds a global slot, skipped slots never queue, and stop drains only already dispatched requests', async () => {
  const h = heldWindow();
  assert.equal(h.state().intervalMs, 50);
  for (let i = 0; i < 6; i++) h.advance();
  assert.deepEqual(h.calls.map(call => call.url), ['https://a.example/', 'https://b.example/']);
  await complete(h.calls[0]);
  assert.equal(h.calls.length, 2, 'freeing capacity never launches a queued burst');
  h.advance();
  assert.equal(h.calls.length, 3, 'only the next scheduled slot may launch');
  let ended = false;
  h.window.done.then(() => { ended = true; });
  const stopping = h.window.stop();
  assert.equal(h.state().cleared, true);
  h.advance(); h.advance();
  assert.equal(h.calls.length, 3, 'stop admits no further requests');
  await complete(h.calls[1]);
  assert.equal(ended, false, 'the last response is still incomplete');
  await complete(h.calls[2], { error: 'TimeoutError', ms: 5000 });
  await stopping;
  assert.deepEqual(await h.window.done, { every_ms: 50, max_in_flight: 2, one_per_origin: true, slots: 7, skipped: 4, most_in_flight: 2 });
  assert.equal(h.samples.length, 3);
  assert.equal(summarize(h.samples, settings, at, at).failed, 1, 'a bounded timeout remains a real failed sample');
});

test('one origin cannot overlap itself through another path or default-port spelling, while another origin progresses', async () => {
  const h = heldWindow({ max: 3, urls: ['https://a.example/one', 'https://A.example:443/two', 'https://b.example/'] });
  for (let i = 0; i < 4; i++) h.advance();
  assert.deepEqual(h.calls.map(call => call.url), ['https://a.example/one', 'https://b.example/']);
  await complete(h.calls[0]); await complete(h.calls[1]);
  h.advance();
  assert.equal(h.calls[2].url, 'https://A.example:443/two');
  await complete(h.calls[2]);
  await h.window.stop();
  assert.deepEqual(await h.window.done, { every_ms: 50, max_in_flight: 3, one_per_origin: true, slots: 5, skipped: 2, most_in_flight: 2 });
});

test('a delayed clock makes one scheduled sample and reports its lag without catching up missed intervals', async () => {
  const h = heldWindow();
  h.advance();
  h.advance(5000);
  assert.equal(h.calls.length, 2, 'a late timer does not manufacture a hundred catch-up calls');
  await complete(h.calls[0]); await complete(h.calls[1]);
  await h.window.stop();
  assert.deepEqual(h.samples.map(sample => sample.lag_ms), [0, 4950]);
  assert.equal((await h.window.done).slots, 2);
});

test('a synchronous request refusal or failed sample log ends observation without a successful summary', async () => {
  for (const where of ['request', 'log']) {
    const error = new Error(`fixture ${where} failed`);
    const h = heldWindow(where === 'request' ? { ask: () => { throw error; } } : { keep: () => { throw error; } });
    const refused = assert.rejects(h.window.done, error);
    h.advance();
    if (where === 'log') await complete(h.calls[0]);
    await refused;
    assert.equal(h.state().cleared, true);
    h.advance();
    assert.equal(h.samples.length, 0);
  }
});

test('a bounded log moves itself to FILE.1 before a line would take it past its bound, and keeps one older file at most', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'kept-log-')), 'requests.jsonl');
  const line = n => `${JSON.stringify({ at, url: 'https://a.example/', status: 200, ms: n })}\n`;
  const size = Buffer.byteLength(line(10));
  const write = keptLog(file, size * 3);
  for (let n = 10; n < 17; n++) write(line(n));
  // 7 lines of equal size, 3 to a file: 10-12 and 13-15 filled in turn, then 16 started a new file; 10-12 were dropped.
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(text => JSON.parse(text).ms), [16]);
  assert.deepEqual(readFileSync(`${file}.1`, 'utf8').trim().split('\n').map(text => JSON.parse(text).ms), [13, 14, 15]);
  // A probe started again counts what its file already holds.
  const again = keptLog(file, size * 3);
  again(line(17)); again(line(18)); again(line(19));
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(text => JSON.parse(text).ms), [19]);
  assert.deepEqual(readFileSync(`${file}.1`, 'utf8').trim().split('\n').map(text => JSON.parse(text).ms), [16, 17, 18]);
  // A line longer than the bound is still kept, alone in its file.
  keptLog(file, 10)(line(20));
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(text => JSON.parse(text).ms), [20]);
  const unbounded = join(mkdtempSync(join(tmpdir(), 'kept-log-')), 'requests.jsonl');
  const all = keptLog(unbounded);
  for (let n = 0; n < 50; n++) all(line(n));
  assert.equal(readFileSync(unbounded, 'utf8').trim().split('\n').length, 50, 'with no bound, every line stays in the one file');
  assert.throws(() => readFileSync(`${unbounded}.1`), /ENOENT/);
});

test('a standing probe (--log-max-bytes) writes each request to its bounded log, and on SIGTERM ends with no summary', async () => {
  let asked = 0;
  const server = createServer((request, response) => { asked++; response.statusCode = request.url.includes('utm_content=check') ? 308 : 400; response.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const file = join(mkdtempSync(join(tmpdir(), 'standing-')), 'requests.jsonl');
  const url = `http://127.0.0.1:${server.address().port}/?utm_content=check`;
  const probe = spawn(process.execPath, [new URL('../do-work/probe-while-applying.mjs', import.meta.url).pathname, '--every-ms', '20', '--log', file, '--log-max-bytes', '600', url]);
  let said = '';
  probe.stdout.on('data', chunk => { said += chunk; });
  const ended = new Promise(resolve => probe.on('exit', resolve));
  for (let i = 0; i < 300 && asked < 20; i++) await new Promise(resolve => setTimeout(resolve, 100));
  probe.kill('SIGTERM');
  assert.equal(await ended, 0);
  server.close();
  assert.equal(said, '', 'a standing probe prints no summary');
  const lines = [file, `${file}.1`].flatMap(path => readFileSync(path, 'utf8').trim().split('\n')).map(text => JSON.parse(text));
  assert.ok(lines.length >= 4, `kept ${lines.length}`);
  for (const kept of lines) {
    assert.equal(kept.url, url);
    assert.equal(kept.status, 308, 'the redirect is the answer, not followed');
    assert.ok(typeof kept.ms === 'number' && typeof kept.lag_ms === 'number' && !Number.isNaN(Date.parse(kept.at)));
  }
  assert.ok(statSync(file).size <= 600 && statSync(`${file}.1`).size <= 600, 'each file stays within its bound');
});

test('run through a linked path, the probe asks until SIGTERM and prints its summary', async () => {
  let asked = 0;
  const server = createServer((request, response) => { asked++; response.end('ok'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const linked = join(mkdtempSync(join(tmpdir(), 'probe-')), 'probe.mjs');
  symlinkSync(new URL('../do-work/probe-while-applying.mjs', import.meta.url).pathname, linked);
  const probe = spawn(process.execPath, [linked, '--every-ms', '20', `http://127.0.0.1:${server.address().port}/`]);
  let said = '';
  probe.stdout.on('data', chunk => { said += chunk; });
  const ended = new Promise(resolve => probe.on('exit', resolve));
  for (let i = 0; i < 300 && asked < 5; i++) await new Promise(resolve => setTimeout(resolve, 100));
  probe.kill('SIGTERM');
  assert.equal(await ended, 0);
  server.close();
  const summary = JSON.parse(said);
  assert.ok(summary.sent > 0 && summary.ok === summary.sent, `asked ${summary.sent}, ok ${summary.ok}`);
  assert.equal(summary.from, hostname(), 'the summary says which computer asked');
  assert.match(summary.connections, /kept open/);
  assert.equal(summary.redirects, 'not followed');
  assert.equal(summary.authenticated, false, 'a public response never proves authenticated application access');
  assert.equal(summary.schedule.max_in_flight, 3);
  assert.equal(summary.schedule.one_per_origin, true);
  assert.ok(summary.schedule.most_in_flight <= 1, 'this fixture has one origin');
});

// A server that answers the first request on each connection and keeps it open; a request on a reused connection is a reload:
// that one is dropped unanswered and every kept connection is closed, as a front door's graceful reload closes its idle
// kept-alive connections the instant a request goes out on one.
const dropsReused = () => {
  const open = new Set();
  return createTcpServer(socket => {
    let asked = 0;
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('data', () => {
      if (++asked > 1) { for (const each of open) each.destroy(); return; }
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok');
    });
  });
};
const listening = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/`)));

test('a request whose kept-alive connection closes before any answer is asked again, as a browser does, and keeps that it was', async () => {
  const server = dropsReused(), url = await listening(server);
  // The client reuses a connection on its own schedule (Node's fetch: from the third request), so four are asked.
  const kept = [];
  for (let i = 0; i < 4; i++) kept.push(await askOnce(url));
  server.close();
  assert.deepEqual(kept.map(r => r.status), [200, 200, 200, 200], 'each one dropped is asked again on a new connection');
  assert.equal(kept[0].retried, undefined);
  assert.ok(kept.some(r => ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE'].includes(r.retried)), 'a reused connection was dropped and asked again');
  const summary = summarize(kept.map(r => ({ at, url, lag_ms: 0, ...r })), settings, at, at);
  assert.equal(summary.failed, 0);
  assert.equal(summary.retried, kept.filter(r => r.retried).length);
  assert.equal(summary.ok, kept.length - summary.retried, 'a request that needed a retry is never counted as ok');
  assert.equal(summary.retried_requests.length, summary.retried);
});

test('a server that drops every request still fails, after one more try', async () => {
  const server = createTcpServer(socket => socket.on('data', () => socket.destroy())), url = await listening(server);
  const kept = await askOnce(url);
  server.close();
  assert.ok(kept.error, 'a failure is never hidden by the retry');
  assert.equal(summarize([{ at, url, lag_ms: 0, ...kept }], settings, at, at).failed, 1);
});

// The front door's own reload, when this computer has Caddy: requests every 10 ms through five graceful reloads all answer.
const caddy = (() => { try { execFileSync('caddy', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
test('requests asked through a Caddy front door while it reloads five times all answer', { skip: !caddy && 'no caddy on this computer' }, async () => {
  const free = () => new Promise(resolve => { const s = createTcpServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  const [port, admin] = [await free(), await free()];
  const folder = mkdtempSync(join(tmpdir(), 'reload-')), file = join(folder, 'Caddyfile');
  const write = n => writeFileSync(file, `{\n\tadmin 127.0.0.1:${admin}\n\tgrace_period 10s\n\tstorage file_system ${folder}/data\n}\nhttp://127.0.0.1:${port} {\n\theader x-gen ${n}\n\trespond "ok"\n}\n`);
  const caddyArgs = verb => [verb, '--config', file, '--adapter', 'caddyfile', ...(verb === 'reload' ? ['--address', `127.0.0.1:${admin}`] : [])];
  write(0);
  const running = spawn('caddy', caddyArgs('run'), { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50 && !(await askOnce(`http://127.0.0.1:${port}/`)).status; i++) await new Promise(resolve => setTimeout(resolve, 100));
    const kept = [];
    let asking = true;
    const ask = (async () => { while (asking) { kept.push(await askOnce(`http://127.0.0.1:${port}/`)); await new Promise(resolve => setTimeout(resolve, 10)); } })();
    for (let n = 1; n <= 5; n++) {
      write(n);
      execFileSync('caddy', caddyArgs('reload'), { stdio: 'ignore' });
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    asking = false;
    await ask;
    assert.ok(kept.length > 20, `asked ${kept.length}`);
    assert.deepEqual(kept.filter(r => r.status !== 200), [], 'every request answered');
  } finally { running.kill('SIGTERM'); }
});


test('a semantic engine sample requires the exact completed resource document and never retains its body', async () => {
  const expected = 'https://engine.example.test/mcp', url = 'https://engine.example.test/.well-known/oauth-protected-resource';
  for (const [body, status, good] of [[JSON.stringify({ resource: expected }), 200, true], [JSON.stringify({ resource: 'https://other.example.test/mcp', secret: 'not-kept' }), 200, false], ['not json', 200, false], [JSON.stringify({ resource: expected }), 302, false], [JSON.stringify({ resource: expected }), 404, false], ['x'.repeat(65537), 200, false]]) {
    const answer = await askOnce(url, async (_url, options) => { assert.equal(options.redirect, 'manual'); return new Response(body, { status }); }, expected);
    assert.equal(answer.resource_ok, good);
    assert.equal(answer.error, good ? undefined : 'UNEXPECTED_RESOURCE_RESPONSE');
    assert.doesNotMatch(JSON.stringify(answer), /not-kept|other\.example/);
    const summary = summarize([{ ...answer, at, url, lag_ms: 0 }], settings, at, at);
    assert.equal(summary.failed, good ? 0 : 1);
    assert.equal(summary.resource_checked, good ? 1 : 0);
  }
});

test('semantic metadata does not count response headers before the body finishes', async () => {
  const resource = 'https://engine.example.test/mcp';
  let close, finished = false;
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"resource":"https://engine.example.test/mcp"')); close = () => { c.enqueue(new TextEncoder().encode('}')); c.close(); }; } });
  const pending = askOnce('https://engine.example.test/.well-known/oauth-protected-resource', async () => new Response(body), resource).then(answer => { finished = true; return answer; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(finished, false);
  close();
  assert.equal((await pending).resource_ok, true);
});

test('an expected resource is an explicit plain URI, not a credential or redirect request', () => {
  assert.equal(parseArgs(['--expected-resource', 'https://engine.example.test/mcp', 'https://engine.example.test/.well-known/oauth-protected-resource']).expected_resource, 'https://engine.example.test/mcp');
  for (const bad of ['https://user:password@example.test/mcp', 'https://engine.example.test/mcp?key=secret', 'file:///tmp/resource']) {
    assert.throws(() => parseArgs(['--expected-resource', bad, 'https://engine.example.test/']), /plain HTTP resource URI/);
  }
});
