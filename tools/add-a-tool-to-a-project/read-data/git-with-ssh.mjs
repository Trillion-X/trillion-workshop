import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Git inherits a private, bidirectional descriptor for SSH transport authentication.
// Keep keys in this process and reply only for the exact endpoint the transport asks for.
const { ssh, input } = JSON.parse(readFileSync(0, 'utf8'));
const logins = new Map(ssh.map(login => [login.endpoint, login]));
const git = spawn('git', process.argv.slice(2), { stdio: ['pipe', 'inherit', 'inherit', 'pipe'] });
const auth = git.stdio[3];
const requests = createInterface({ input: auth });
requests.on('line', endpoint => auth.write(JSON.stringify(logins.get(endpoint) ?? null) + '\n'));
auth.on('error', () => {});
git.stdin.on('error', () => {});
git.stdin.end(Buffer.from(input, 'base64'));
git.once('error', error => {
  process.stderr.write(`Could not start Git: ${error.code ?? 'unknown error'}.\n`);
});
git.once('close', (code) => {
  requests.close();
  auth.destroy();
  process.exitCode = code ?? 1;
});
