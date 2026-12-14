// The repository's normal npm test gate, with its complete output retained outside the source checkout.
// This fixed runner accepts no caller-supplied command or arguments and never invokes a production apply manifest.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, output, ...extra] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(output ?? '') || extra.length) throw new Error('Exact source commit and absolute report output are required.');
assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), commit);
const log = join(dirname(output), 'reference-template-full-suite.log');
const fd = openSync(log, 'wx', 0o600);
let exit;
try {
  exit = await new Promise((resolve, reject) => {
    const child = spawn('npm', ['test'], { cwd: root, stdio: ['ignore', fd, fd] });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
} finally { closeSync(fd); }
const bytes = readFileSync(log);
const result = { protocol: 'reference-template-full-suite/1', source_commit: commit, command: ['npm', 'test'],
  passed: exit.code === 0 && exit.signal === null, exit, output: { path: log, bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') } };
writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
process.stdout.write(bytes.toString('utf8').split('\n').slice(-30).join('\n') + '\n');
process.stdout.write(JSON.stringify(result) + '\n');
if (!result.passed) process.exitCode = 1;
