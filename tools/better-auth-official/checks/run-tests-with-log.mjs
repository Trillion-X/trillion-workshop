// Keep the complete output of a declared Node test step. The native checker returns only a short tail; its read_back can read this file.
import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname } from 'node:path';

const [logFile, deadlineMs, testTimeoutMs, ...files] = process.argv.slice(2);
const positiveInteger = value => /^\d+$/.test(value ?? '') && Number.isSafeInteger(Number(value)) && Number(value) > 0;
if (!logFile || !positiveInteger(deadlineMs) || !positiveInteger(testTimeoutMs) || files.length === 0 || files.some(file => file.startsWith('-'))) {
  throw new Error('usage: run-tests-with-log.mjs LOG_FILE DEADLINE_MS TEST_TIMEOUT_MS TEST_FILE...');
}
mkdirSync(dirname(logFile), { recursive: true });
const fd = openSync(logFile, 'w+', 0o600);
let result;
let bytes;
const started = Date.now();
try {
  result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-timeout=${testTimeoutMs}`, ...files], {
    stdio: ['ignore', fd, fd], timeout: Number(deadlineMs), killSignal: 'SIGKILL',
  });
  bytes = fstatSync(fd).size;
  const tail = Buffer.alloc(Math.min(bytes, 32 * 1024));
  readSync(fd, tail, 0, tail.length, bytes - tail.length);
  process.stdout.write(tail);
} finally {
  closeSync(fd);
}
console.log(JSON.stringify({ log_file: logFile, log_bytes: bytes, test_exit: result.status, signal: result.signal, error_code: result.error?.code ?? null, elapsed_ms: Date.now() - started }));
process.exit(result.status ?? (result.error?.code === 'ETIMEDOUT' ? 124 : 1));
