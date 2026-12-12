// Keep a committed check's exact output without changing its command, environment or result.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

const [manifestName, stepId, out] = process.argv.slice(2);
assert.ok(isAbsolute(out), 'The native checker supplies an absolute evidence directory.');
const root = realpathSync(process.cwd()), manifest = realpathSync(manifestName);
assert.ok(!relative(root, manifest).startsWith('..') && !isAbsolute(relative(root, manifest)), 'The existing check manifest must be inside this checkout.');
const step = JSON.parse(readFileSync(manifest, 'utf8')).steps.find(item => item.id === stepId);
assert.ok(step && Array.isArray(step.run) && step.run.every(word => typeof word === 'string'), 'Name an existing committed check step.');
assert.ok(!step.env || Object.keys(step.env).length === 0, 'This capture is only for the existing checks with no step environment overrides.');
mkdirSync(out, { recursive: true });
const tailLimit = 128 * 1024, started = new Date().toISOString();
const streams = Object.fromEntries(['stdout', 'stderr'].map(name => [name, {
  path: join(out, `${name}.log`), tail_path: join(out, `${name}.tail`),
  fd: openSync(join(out, `${name}.log`), 'wx'), bytes: 0,
  hash: createHash('sha256'), tail: Buffer.alloc(0),
}]));
let interrupted = null, ended = false, spawnError = null;
const snapshot = (state, extra = {}) => {
  const observed = {};
  for (const [name, stream] of Object.entries(streams)) {
    writeFileSync(`${stream.tail_path}.part`, stream.tail);
    renameSync(`${stream.tail_path}.part`, stream.tail_path);
    observed[name] = { path: stream.path, bytes: stream.bytes, sha256: stream.hash.copy().digest('hex'),
      tail_path: stream.tail_path, tail_offset: stream.bytes - stream.tail.length, tail_bytes: stream.tail.length };
  }
  const receipt = { protocol: 'existing-check-output/1', manifest: relative(root, manifest), step: stepId,
    command: step.run, started, observed_at: new Date().toISOString(), state,
    interrupted, ...extra, streams: observed };
  const path = join(out, 'result.json');
  writeFileSync(`${path}.part`, JSON.stringify(receipt, null, 2) + '\n');
  renameSync(`${path}.part`, path);
};
snapshot('starting');
const child = spawn(step.run[0], step.run.slice(1), { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => {
  const stream = streams[name];
  for (let offset = 0; offset < chunk.length;) offset += writeSync(stream.fd, chunk, offset, chunk.length - offset);
  stream.bytes += chunk.length; stream.hash.update(chunk);
  stream.tail = Buffer.concat([stream.tail, chunk]).subarray(-tailLimit);
  process[name].write(chunk);
});
const checkpoint = setInterval(() => snapshot(interrupted ? 'interrupted' : 'running'), 1000);
checkpoint.unref();
const interrupt = signal => {
  if (!interrupted) { interrupted = signal; snapshot('interrupted'); }
  child.kill(signal);
};
const handlers = Object.fromEntries(['SIGTERM', 'SIGINT', 'SIGHUP'].map(signal => [signal, () => interrupt(signal)]));
for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
child.on('error', error => { spawnError = { name: error.name, code: error.code ?? null, message: error.message }; });
child.on('close', (code, signal) => {
  if (ended) return; ended = true; clearInterval(checkpoint);
  snapshot(interrupted ? 'interrupted' : 'finished', { exit: code, signal, error: spawnError,
    passed: !interrupted && !spawnError && code === 0 });
  for (const stream of Object.values(streams)) closeSync(stream.fd);
  for (const [name, handler] of Object.entries(handlers)) process.off(name, handler);
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1;
});
