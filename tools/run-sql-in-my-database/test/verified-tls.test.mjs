// Real PostgreSQL and TLS, using only freshly generated fixture certificates and logins.
// The stored connection deliberately disables TLS; the request may strengthen it without changing that value.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { openClient, runSql, sayWithout } from '../do-work/run-sql.mjs';
import { answerCall, cancelling, connectionPools } from '../do-work/serve-sql-calls.mjs';

const folder = tempFolder(join(tmpdir(), 'sql-verified-tls-'));
const ca = join(folder, 'ca.pem');
const key = join(folder, 'server.key');
const cert = join(folder, 'server.pem');
const password = 'made-up-fixture-password-that-is-never-a-held-credential';
const originalProxy = process.env.HTTPS_PROXY;
let server, port, connection;
const stateSql = 'SELECT pg_backend_pid() AS pid, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()';
const input = tls => ({ credential_name: 'fixture-connection', sql: stateSql, ...(tls ? { tls } : {}), statement_timeout_ms: 5000 });

const freePort = async () => {
  const probe = net.createServer();
  await new Promise(done => probe.listen(0, '127.0.0.1', done));
  const picked = probe.address().port;
  await new Promise(done => probe.close(done));
  return picked;
};
const openssl = args => execFileSync('openssl', args, { stdio: 'ignore' });

// Run the unchanged MCP entry point with the same FD3 mount shape used by the engine and wf.
const sessionWithHeldConnection = held => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../do-work/serve-sql-calls.mjs', import.meta.url))],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const ended = new Promise(done => child.on('exit', done));
  child.stdio[3].end(held);
  const waiting = new Map();
  let next = 0, errors = '';
  child.stderr.on('data', bytes => { errors += bytes.toString(); });
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  return {
    ask: (method, params) => new Promise(done => {
      const id = next++;
      waiting.set(id, done);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    }),
    stop: async () => { child.stdin.end(); assert.equal(await ended, 0, errors); },
  };
};

// A transparent loopback bridge records only the first eight protocol bytes of each connection, never credentials.
// It forwards the original bytes to the real TLS PostgreSQL fixture; no driver or connection decision is replaced.
const watchFixtureConnections = async () => {
  const protocols = [], sockets = new Set();
  const listener = net.createServer(client => {
    const index = protocols.push(null) - 1;
    let prefix = Buffer.alloc(0);
    const upstream = net.connect(port, '127.0.0.1');
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => { client.destroy(); upstream.destroy(); });
      socket.on('close', () => sockets.delete(socket));
    }
    client.on('data', bytes => {
      if (prefix.length >= 8) return;
      prefix = Buffer.concat([prefix, bytes.subarray(0, 8 - prefix.length)]);
      if (prefix.length === 8) protocols[index] = prefix.readInt32BE(4);
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise(done => listener.listen(0, '127.0.0.1', done));
  const url = new URL(connection);
  url.port = String(listener.address().port);
  return {
    url, protocols,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(done => listener.close(done));
    },
  };
};

before(async () => {
  // This file owns only its synthetic loopback fixture. Other test files run in their own processes.
  delete process.env.HTTPS_PROXY;
  // RSA with an explicit digest avoids provider defaults for EC parameter encoding; these tests exercise TLS policy, not curves.
  openssl(['req', '-x509', '-sha256', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(folder, 'ca.key'), '-out', ca,
    '-subj', '/CN=SQL TLS fixture CA', '-days', '1', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  openssl(['req', '-new', '-sha256', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', join(folder, 'server.csr'), '-subj', '/CN=localhost']);
  writeFileSync(join(folder, 'server.ext'), 'subjectAltName=DNS:localhost,DNS:database.example.test\nextendedKeyUsage=serverAuth\n');
  openssl(['x509', '-req', '-sha256', '-in', join(folder, 'server.csr'), '-CA', ca, '-CAkey', join(folder, 'ca.key'), '-CAcreateserial', '-out', cert,
    '-days', '1', '-extfile', join(folder, 'server.ext')]);
  chmodSync(key, 0o600);
  port = await freePort();
  const serverLog = [];
  server = new EmbeddedPostgres({ databaseDir: join(folder, 'database'), user: 'postgres', password, port, persistent: false,
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories=', '-c', 'ssl=on', '-c', `ssl_cert_file=${cert}`, '-c', `ssl_key_file=${key}`], onLog: words => serverLog.push(words), onError: words => serverLog.push(words) });
  try { await server.initialise(); await server.start(); }
  catch (cause) { throw new Error(`The fixture PostgreSQL did not start: ${serverLog.join('').slice(-3000)}`, { cause }); }
  const url = new URL(`postgres://postgres:${password}@localhost:${port}/postgres`);
  url.searchParams.set('sslmode', 'disable');
  url.searchParams.set('sslrootcert', ca);
  connection = url.href;
});

after(async () => {
  await server?.stop();
  if (originalProxy === undefined) delete process.env.HTTPS_PROXY;
  else process.env.HTTPS_PROXY = originalProxy;
});

test('the descriptor exposes only an explicit verify-full mode, not arbitrary TLS or destination settings', () => {
  const row = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records[0].payload;
  assert.deepEqual(row.input_schema.properties.tls.enum, ['verify-full']);
  assert.equal(row.input_schema.properties.tls.type, 'string');
  assert.equal(row.input_schema.additionalProperties, false);
});

test('unsafe TLS modes are refused before any connection is opened', async () => {
  let opened = 0;
  const connect = async () => { opened += 1; throw new Error('opened unexpectedly'); };
  for (const tls of ['disable', 'require', 'verify-ca', 'no-verify', false, true, {}, { rejectUnauthorized: false }]) {
    await assert.rejects(runSql({ connection, input: { ...input(), tls }, connect }), /tls must be verify-full/);
  }
  assert.equal(opened, 0);
});

test('verified TLS refuses a missing, inferred or Unix-socket destination without printing its held input', async () => {
  for (const held of ['relative-database', 'postgres:///postgres', 'postgres:///postgres?host=%2Ftmp', '/tmp postgres', 'https://localhost/postgres']) {
    await assert.rejects(openClient(held, undefined, 'verify-full'), error => {
      assert.match(error.message, /name its network host; no destination is inferred/);
      assert.ok(!error.message.includes(held));
      return true;
    });
  }
});

test('one-run SQL requires verified TLS while preserving the original held connection and login', async () => {
  const original = connection;
  const legacy = await runSql({ connection, input: input(), usedMs: 0 });
  assert.equal(legacy.rows[0].ssl, false, 'the absent option preserves the held connection behavior');
  const strict = await runSql({ connection, input: input('verify-full'), usedMs: 0 });
  assert.equal(strict.rows[0].ssl, true);
  assert.equal(connection, original, 'the held value was not replaced');
  const client = await openClient(connection, undefined, 'verify-full');
  try {
    assert.equal(client.connection.stream.authorized, true, 'Node verified the fixture CA and the held hostname');
    assert.equal(client.connectionParameters.user, 'postgres');
    assert.equal(client.connectionParameters.database, 'postgres');
  } finally { await client.end(); }
});

test('verified TLS refuses an untrusted issuer before sending a database query', async () => {
  const url = new URL(connection);
  url.searchParams.delete('sslrootcert');
  await assert.rejects(openClient(url.href, undefined, 'verify-full'), /certificate|self.signed|issuer/i);
});

test('verified TLS rejects a wrong hostname even when the held mode had disabled identity checks', async () => {
  const url = new URL(connection);
  url.hostname = '127.0.0.1';
  url.searchParams.set('sslmode', 'no-verify');
  await assert.rejects(openClient(url.href, undefined, 'verify-full'), /IP.*not in.*cert|altname|certificate.*name/i);
});

test('verified TLS never falls back to plaintext when the server refuses SSL', async () => {
  let startup = 0;
  const plain = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', bytes => {
      startup += 1;
      assert.equal(bytes.readInt32BE(4), 80877103, 'the only first message is PostgreSQL SSLRequest');
      socket.end('N');
    });
  });
  await new Promise(done => plain.listen(0, '127.0.0.1', done));
  try {
    await assert.rejects(openClient(`postgres://fixture:made-up@127.0.0.1:${plain.address().port}/fixture`, undefined, 'verify-full'), /does not support SSL/);
    assert.equal(startup, 1, 'no plaintext retry opened');
  } finally { await new Promise(done => plain.close(done)); }
});

test('a warm unencrypted pool cannot satisfy a verified TLS request and both modes reuse only their own connections', async () => {
  const pools = connectionPools();
  const meta = { held: { 3: connection } };
  try {
    const legacy = (await answerCall(pools, input(), meta)).rows[0];
    const strict = (await answerCall(pools, input('verify-full'), meta)).rows[0];
    assert.equal(legacy.ssl, false);
    assert.equal(strict.ssl, true);
    assert.notEqual(strict.pid, legacy.pid);
    assert.deepEqual((await answerCall(pools, input(), meta)).rows[0], legacy);
    assert.deepEqual((await answerCall(pools, input('verify-full'), meta)).rows[0], strict);
    assert.equal(pools.size(), 2);
    assert.ok(pools.keys().every(value => /^[a-f0-9]{64}$/.test(value)), 'pool keys expose no held value');
  } finally { await pools.closeAll(); }
});

test('the actual MCP session honors the TLS option on its handed connection', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../do-work/serve-sql-calls.mjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = new Promise(done => child.on('exit', done));
  const waiting = new Map();
  let next = 0, errors = '';
  child.stderr.on('data', bytes => { errors += bytes.toString(); });
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  const ask = (method, params) => new Promise(done => {
    const id = next++;
    waiting.set(id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tls-fixture', version: '1' } });
    const answer = await ask('tools/call', { name: 'run-sql', arguments: input('verify-full'), _meta: { held: { 3: connection } } });
    assert.equal(answer.result.isError, false, answer.result.content?.[0]?.text);
    assert.equal(answer.result.structuredContent.rows[0].ssl, true);
  } finally { child.stdin.end(); assert.equal(await ended, 0, errors); }
});

test('an FD3 session opens nothing before its first policy and reuses strict and default connections separately', async () => {
  const wire = await watchFixtureConnections();
  const session = sessionWithHeldConnection(wire.url.href);
  const run = tls => session.ask('tools/call', { name: 'run-sql', arguments: input(tls) });
  try {
    await session.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fd3-tls-fixture', version: '1' } });
    await session.ask('tools/list');
    const invalid = await run('disable');
    assert.equal(invalid.result.isError, true);
    assert.match(invalid.result.content[0].text, /tls must be verify-full/);
    assert.deepEqual(wire.protocols, [], 'initialization, discovery and a refused policy opened no connection');
    const strictReply = await run('verify-full');
    assert.equal(strictReply.result.isError, false, strictReply.result.content?.[0]?.text);
    const strict = strictReply.result.structuredContent.rows[0];
    assert.equal(strict.ssl, true);
    assert.deepEqual(wire.protocols, [80877103], 'the first and only opening was an SSLRequest, never a plaintext startup');
    const legacyReply = await run();
    assert.equal(legacyReply.result.isError, false, legacyReply.result.content?.[0]?.text);
    const legacy = legacyReply.result.structuredContent.rows[0];
    assert.equal(legacy.ssl, false, 'an explicit later default-mode call retains the held transport behavior');
    assert.notEqual(strict.pid, legacy.pid);
    assert.deepEqual((await run('verify-full')).result.structuredContent.rows[0], strict);
    assert.deepEqual((await run()).result.structuredContent.rows[0], legacy);
    assert.deepEqual(wire.protocols, [80877103, 196608], 'only the requested strict and default pools opened');
  } finally { await session.stop(); await wire.close(); }
});

test('an FD3 no-verify connection cannot authenticate before its first strict request rejects the hostname', async () => {
  const wire = await watchFixtureConnections();
  wire.url.hostname = '127.0.0.1';
  wire.url.searchParams.set('sslmode', 'no-verify');
  const session = sessionWithHeldConnection(wire.url.href);
  try {
    await session.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fd3-tls-fixture', version: '1' } });
    assert.deepEqual(wire.protocols, [], 'the held weaker mode was not opened at startup');
    const reply = await session.ask('tools/call', { name: 'run-sql', arguments: input('verify-full') });
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /IP.*not in.*cert|altname|certificate.*name/i);
    assert.ok(!reply.result.content[0].text.includes(password));
    assert.deepEqual(wire.protocols, [80877103], 'only the identity-checked handshake was attempted');
  } finally { await session.stop(); await wire.close(); }
});

test('cancellation uses the same verified TLS policy as the running statement', async () => {
  let cancelWasTls = false;
  const calls = cancelling(async (...args) => {
    const client = await openClient(...args);
    cancelWasTls = (await client.query(stateSql)).rows[0].ssl;
    assert.equal(client.connection.stream.authorized, true);
    return client;
  });
  const watched = calls.watch('fixture-long-query', connection, 'verify-full');
  const client = await openClient(connection, undefined, 'verify-full');
  try {
    watched.lentTo(client);
    const query = client.query('SELECT pg_sleep(10)');
    const refused = assert.rejects(query, error => error.code === '57014');
    await new Promise(done => setTimeout(done, 30));
    assert.equal(await calls.cancel('fixture-long-query'), true);
    await refused;
    assert.equal(cancelWasTls, true);
  } finally { watched.done(); await client.end(); }
});

test('the existing proxy carries verified TLS and keeps the held hostname as the certificate identity', async () => {
  const targets = [];
  const sockets = new Set();
  const proxy = net.createServer(client => {
    sockets.add(client);
    client.on('error', () => {});
    client.on('close', () => sockets.delete(client));
    client.once('data', bytes => {
      targets.push(bytes.toString('latin1').split(' ')[1]);
      const upstream = net.connect(port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      sockets.add(upstream);
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => sockets.delete(upstream));
      client.on('close', () => upstream.destroy());
    });
  });
  await new Promise(done => proxy.listen(0, '127.0.0.1', done));
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  try {
    const url = new URL(connection);
    url.hostname = 'database.example.test';
    const client = await openClient(url.href, undefined, 'verify-full');
    try {
      assert.equal(client.connection.stream.authorized, true);
      assert.equal((await client.query(stateSql)).rows[0].ssl, true);
      assert.deepEqual(targets, [`database.example.test:${port}`]);
    } finally { await client.end(); }
  } finally {
    delete process.env.HTTPS_PROXY;
    for (const socket of sockets) socket.destroy();
    await new Promise(done => proxy.close(done));
  }
});

test('TLS failures retain the existing credential redaction boundary', async () => {
  const url = new URL(connection);
  url.hostname = '127.0.0.1';
  let failure;
  try { const client = await openClient(url.href, undefined, 'verify-full'); await client.end(); }
  catch (error) { failure = error; }
  assert.ok(failure, 'the mismatched certificate was refused');
  const words = sayWithout(failure, url.href);
  assert.ok(!words.includes(password));
  assert.ok(!words.includes(url.href));
});
