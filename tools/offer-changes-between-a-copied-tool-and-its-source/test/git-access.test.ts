import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createProxy } from 'node:http';
import { createServer } from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import ssh2 from 'ssh2';
import { gitEnv, withGitAccess } from '../../add-a-tool-to-a-project/read-data/git-access.ts';
import { scratch } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { makeUpstream, toolFiles } from './fixtures.ts';

test('the shipped sync row permits GitHub reads when no credential is supplied', () => {
  const row = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records
    .map((record: any) => record.payload).find((tool: any) => tool.id === 'tool:offer-changes-between-a-copied-tool-and-its-source');
  assert.equal(row.needs.network_egress, true);
  assert.deepEqual(row.invoke.may_reach, ['github.com']);
  assert.notEqual(row.invoke.public_read, true);
  assert.equal(row.invoke.key[0].only_when.input, 'git_credential_name');
});

test('Git reads through the SSH proxy with the exact vault key and verifies its host', async () => {
  const folder = scratch('git-ssh');
  const host = join(folder, 'host');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', host]);
  const hostKey = readFileSync(host + '.pub', 'utf8').split(' ').slice(0, 2).join(' ');
  const fixture = makeUpstream(toolFiles('test-tool'));
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' });
  const key = ssh2.utils.parseKey(pem);
  assert.ok(!(key instanceof Error) && !Array.isArray(key));
  let authenticated = 0;
  const server = new ssh2.Server({ hostKeys: [readFileSync(host)] }, connection => {
    connection.on('error', () => {});
    connection.on('authentication', attempt => {
      if (attempt.method !== 'publickey' || !key.getPublicSSH().equals(attempt.key.data) ||
          (attempt.signature && key.verify(attempt.blob, attempt.signature, attempt.hashAlgo) !== true)) {
        attempt.reject();
        return;
      }
      if (attempt.signature) authenticated++;
      attempt.accept();
    });
    connection.on('session', accept => {
      accept().on('exec', (accepted, reject, { command }) => {
        if (command !== "git-upload-pack '/owner/project.git'") { reject(); return; }
        const stream = accepted();
        const git = spawn('git', ['upload-pack', fixture.bare]);
        stream.pipe(git.stdin);
        git.stdout.pipe(stream, { end: false });
        git.once('close', code => { stream.exit(code ?? 1); stream.end(); });
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const serverAddress = server.address();
  assert.ok(serverAddress && typeof serverAddress !== 'string');
  const attempts: string[] = [];
  const proxy = createProxy();
  proxy.on('connect', (request, client, head) => {
    attempts.push(request.url ?? '');
    const socket = connect(serverAddress.port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.write(head);
      client.pipe(socket).pipe(client);
    });
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const proxyAddress = proxy.address();
    assert.ok(proxyAddress && typeof proxyAddress !== 'string');
    const repo = 'https://example.test/owner/project.git';
    const module = new URL('../../add-a-tool-to-a-project/read-data/git-access.ts', import.meta.url).href;
    const program = `import {readFileSync} from 'node:fs'; import {gitEnv,runGit,withGitAccess} from ${JSON.stringify(module)}; const result = withGitAccess(readFileSync(0,'utf8'), () => runGit(['ls-remote',process.argv[1]],{env:gitEnv(),encoding:'utf8'})); process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode = result.status ?? 1;`;
    const inspect = (remote: string, pin: string) => new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, ['--input-type=module', '-e', program, remote], {
        env: { ...process.env, HTTPS_PROXY: `http://127.0.0.1:${proxyAddress.port}` },
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin!.end(JSON.stringify([{ repo, ssh: {
        endpoint: 'ssh://git@example.test:2222/owner/project.git', private_key: pem, host_key: pin,
      } }]));
    });
    assert.match(await inspect(repo, hostKey), /refs\/heads\/main/);
    await assert.rejects(inspect(`${repo}/other.git`, hostKey), /No Git SSH key is configured/u);
    const wrong = 'ssh-ed25519 ' + Buffer.alloc(51, 1).toString('base64');
    await assert.rejects(inspect(repo, wrong), /verification failed/i);
    assert.deepEqual(attempts, ['example.test:2222', 'example.test:2222']);
    assert.equal(authenticated, 1);
  } finally {
    proxy.close();
    server.close();
  }
});

test('Git can read a private HTTPS ref and never sends the credential to a sibling or redirect', async () => {
  const folder = scratch('git-tls');
  const cert = join(folder, 'certificate.pem');
  const key = join(folder, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const expected = 'Basic ' + Buffer.from('example:fixture').toString('base64');
  const commit = 'f'.repeat(40);
  const seen: Array<{ path: string; sent: boolean }> = [];
  const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (request, response) => {
    const path = request.url!.split('?')[0];
    seen.push({ path, sent: request.headers.authorization === expected });
    if (request.headers.authorization !== expected) {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' }).end();
    } else if (path.startsWith('/team/redirect.git/')) {
      response.writeHead(302, { Location: '/team/outside.git/info/refs' }).end();
    } else {
      response.writeHead(200, { 'Content-Type': 'text/plain' }).end(`${commit}\trefs/heads/main\n`);
    }
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const root = `https://localhost:${address.port}/team`;
    const login = (repo: string) => ({ repo, username: 'example', password: 'fixture' });
    const lsRemote = (repo: string) => promisify(execFile)('git', ['ls-remote', repo], {
      env: gitEnv({ GIT_SSL_CAINFO: cert, GIT_TRACE_CURL: '1', GIT_TRACE_REDACT: '0' }),
    });
    await withGitAccess(JSON.stringify([login(`${root}/inside.git`), login(`${root}/redirect.git`)]), async () => {
      const { stdout, stderr } = await lsRemote(`${root}/inside.git`);
      assert.match(stdout, /refs\/heads\/main/);
      assert.equal(stderr.includes(expected), false);
      await assert.rejects(lsRemote(`${root}/inside.git/another.git`));
      await assert.rejects(lsRemote(`${root}/redirect.git`));
    });
    assert.ok(seen.some(item => item.path === '/team/inside.git/info/refs' && item.sent));
    assert.ok(seen.some(item => item.path === '/team/redirect.git/info/refs' && item.sent));
    assert.ok(seen.some(item => item.path === '/team/inside.git/another.git/info/refs' && !item.sent));
    assert.deepEqual(seen.filter(item => item.sent &&
      !['/team/inside.git/info/refs', '/team/inside.git/HEAD', '/team/redirect.git/info/refs'].includes(item.path)), []);
    assert.equal(seen.some(item => item.path === '/team/outside.git/info/refs'), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
