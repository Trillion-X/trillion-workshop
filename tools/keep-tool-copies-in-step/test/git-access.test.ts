import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gitEnv, withGitAccess } from '../../add-a-tool-to-a-project/read-data/git-access.ts';
import { scratch } from '../../add-a-tool-to-a-project/test/fixtures.ts';

test('SSH access uses a separate agent for each exact repository and cleans both up', async () => {
  const folder = scratch('git-ssh');
  const socketLog = join(folder, 'agent-sockets');
  writeFileSync(join(folder, 'ssh'), [
    '#!/bin/sh',
    'for arg do case "$arg" in IdentityAgent=*) socket=${arg#IdentityAgent=};; esac; done',
    'printf "%s\\n" "$socket" >> "$SOCKET_LOG"',
    'SSH_AUTH_SOCK="$socket" ssh-add -l >&2',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o700 });
  const root = 'https://example.test/owner';
  const login = (name: string) => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return {
      repo: `${root}/${name}.git`,
      ssh: {
        endpoint: `ssh://git@example.test:2222/owner/${name}.git`,
        private_key: privateKey.export({ format: 'pem', type: 'pkcs1' }),
        host_key: 'ssh-ed25519 ' + publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      },
    };
  };
  const repos = [login('project'), login('registry')];
  await withGitAccess(JSON.stringify(repos), async () => {
    const env = gitEnv({ PATH: `${folder}:${process.env.PATH}`, SOCKET_LOG: socketLog });
    assert.ok(Object.values(env).every(value => !value?.includes(String(repos[0].ssh.private_key))));
    const inspect = (repo: string) => promisify(execFile)('git', ['ls-remote', repo], { env });
    for (const { repo } of repos) {
      await assert.rejects(inspect(repo), (error: Error & { stderr?: string }) => /2048 SHA256:.* \(RSA\)/u.test(error.stderr ?? ''));
    }
    await assert.rejects(inspect(`${repos[0].repo}/other.git`), /No Git SSH key is configured/u);
  });
  const sockets = readFileSync(socketLog, 'utf8').trim().split('\n');
  assert.equal(sockets.length, 2);
  assert.notEqual(sockets[0], sockets[1]);
  assert.ok(sockets.every(socket => !existsSync(socket)));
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
