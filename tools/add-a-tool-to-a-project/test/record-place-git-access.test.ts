// A sparse project's ignored paths can require a promised .gitignore blob while its copy record is located. That read
// must use the same scoped Git access as the sync that opened the project; no ambient login or broader access is needed.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { makeRepo, scratch } from './fixtures.ts';

test('finding a copy record can fetch a promised ignore file with the invocation-scoped Git login', async () => {
  const folder = scratch('record-place-private');
  const origin = makeRepo({ '.gitignore': 'ignored/\n', 'metadata/where-each-tool-comes-from.json': '{}\n' });
  const bare = join(folder, 'owner/project.git');
  mkdirSync(join(folder, 'owner'));
  execFileSync('git', ['clone', '-q', '--bare', origin.repo, bare]);
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const project = join(folder, 'project');
  execFileSync('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', pathToFileURL(bare).href, project]);
  git(project, 'read-tree', 'HEAD');
  git(project, 'config', 'core.sparseCheckout', 'true');
  git(project, 'update-index', '--skip-worktree', '.gitignore');
  mkdirSync(join(project, 'ignored'));
  writeFileSync(join(project, 'ignored/untracked.txt'), 'This stays ignored.\n');

  const cert = join(folder, 'certificate.pem');
  const key = join(folder, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const expected = 'Basic ' + Buffer.from('example:fixture').toString('base64');
  let authenticated = 0;
  const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (request, response) => {
    if (request.headers.authorization !== expected) {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' }).end();
      return;
    }
    authenticated++;
    const url = new URL(request.url!, 'https://localhost');
    const backend = spawn('git', ['http-backend'], { env: {
      ...process.env, GIT_PROJECT_ROOT: folder, GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'] ?? '', CONTENT_LENGTH: request.headers['content-length'] ?? '',
      REMOTE_USER: 'example',
    } });
    const output: Buffer[] = [];
    backend.stdout.on('data', chunk => output.push(chunk));
    backend.stderr.resume();
    request.pipe(backend.stdin);
    backend.once('close', code => {
      const bytes = Buffer.concat(output);
      const split = bytes.indexOf('\r\n\r\n');
      if (code !== 0 || split < 0) { response.writeHead(500).end(); return; }
      let status = 200;
      for (const line of bytes.subarray(0, split).toString('utf8').split('\r\n')) {
        const colon = line.indexOf(':');
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else response.setHeader(name, value);
      }
      response.writeHead(status).end(bytes.subarray(split + 4));
    });
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const repo = `https://localhost:${address.port}/owner/project.git`;
    git(project, 'remote', 'set-url', 'origin', repo);
    const access = new URL('../read-data/git-access.ts', import.meta.url).href;
    const record = new URL('../read-data/record.ts', import.meta.url).href;
    const program = `import {readFileSync} from 'node:fs'; import {withGitAccess} from ${JSON.stringify(access)}; import {recordPlace} from ${JSON.stringify(record)}; const input=JSON.parse(readFileSync(0,'utf8')); process.stdout.write(withGitAccess(JSON.stringify(input.login),()=>recordPlace(input.project)) ?? '');`;
    const answer = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, ['--input-type=module', '-e', program], {
        env: { ...process.env, GIT_SSL_CAINFO: cert },
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin!.end(JSON.stringify({ project, login: [{ repo, username: 'example', password: 'fixture' }] }));
    });
    assert.equal(answer, 'metadata');
    assert.ok(authenticated > 0, 'finding the record fetched the promised ignore file through the scoped login');
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
