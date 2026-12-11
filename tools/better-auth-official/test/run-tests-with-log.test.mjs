import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const runner = fileURLToPath(new URL('../checks/run-tests-with-log.mjs', import.meta.url));
function run(source, deadline = 10000) {
  const dir = mkdtempSync(join(tmpdir(), 'auth-test-log-'));
  try {
    const file = join(dir, 'fixture.test.mjs');
    const logFile = join(dir, 'results', 'test.log');
    writeFileSync(file, source);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The fixture starts an independent test runner, outside this test runner's child protocol.
    const answer = spawnSync(process.execPath, [runner, logFile, String(deadline), '30000', file], { env, encoding: 'utf8', timeout: deadline + 5000, killSignal: 'SIGKILL' });
    const summary = JSON.parse(answer.stdout.trim().split('\n').at(-1));
    return { answer, summary, log: readFileSync(logFile, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the kept test log includes stdout and stderr before the returned tail', () => {
  const { answer, summary, log } = run('import test from "node:test"; console.log("kept-first-line"); console.error("kept-error-line"); console.log("x".repeat(70000)); test("passes", () => {});');
  assert.equal(answer.status, 0);
  assert.equal(summary.test_exit, 0);
  assert.equal(summary.log_bytes, Buffer.byteLength(log));
  assert.ok(log.includes('kept-first-line') && log.includes('kept-error-line'));
  assert.ok(!answer.stdout.includes('kept-first-line'), 'the full log survives even though the returned tail is bounded');
  assert.match(log, /# pass 1/);
});

test('a failed assertion keeps its full report and remains a failed check', () => {
  const { answer, summary, log } = run('import test from "node:test"; import assert from "node:assert/strict"; test("fails on purpose", () => assert.equal("actual", "expected"));');
  assert.equal(answer.status, 1);
  assert.equal(summary.test_exit, 1);
  assert.match(log, /actual/);
  assert.match(log, /expected/);
  assert.match(log, /# fail 1/);
});

test('an unresponsive test process has a finite hard deadline and a kept log', () => {
  // Node's test runner starts a child for the file. Let that synthetic child stop when its killed parent's output pipe closes;
  // the final timer bounds its own lifetime even if the runtime does not report EPIPE. The runner must still stop at our earlier deadline.
  // The deadline leaves room for the runner and its child to start and print on a loaded machine (at a load of 40 on 18 cores a
  // 1 s deadline killed the child before its first line two runs in three); the child's own timer stays well past it.
  const { answer, summary, log } = run('console.log("before-wait"); process.stdout.on("error", error => { if (error.code === "EPIPE") process.exit(0); throw error; }); setTimeout(() => process.exit(0), 30000); await new Promise(() => setInterval(() => console.log("waiting"), 25));', 5000);
  assert.equal(answer.status, 124);
  assert.equal(summary.signal, 'SIGKILL');
  assert.equal(summary.error_code, 'ETIMEDOUT');
  assert.match(log, /before-wait/);
});
