import test from 'node:test';
import assert from 'node:assert/strict';
import { keptReader } from '../do-work/sql-reader.mjs';

// A real line reader with the same EOF contract as sql_here.py --lines. It
// answers while alive, and deliberately needs EOF before its final shutdown.
const fixture = `
  const readline = require('node:readline');
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', line => {
    const input = JSON.parse(line);
    process.stdout.write(JSON.stringify({ result: { rows: [{ pid: process.pid, n: input.n }], row_count: 1 } }) + '\\n');
  });
  lines.on('close', () => setTimeout(() => process.exit(Number(process.argv[1])), 30));
`;
const reader = (code = 0) => keptReader([process.execPath, '-e', fixture, String(code)]);
const gone = pid => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

test('close gives a real idle reader EOF and waits until its process is gone', async () => {
  const ask = reader();
  const answer = await ask({ n: 1 });
  const pid = answer.result.rows[0].pid;
  process.kill(pid, 0);
  await ask.close();
  gone(pid);
});

test('close drains every queued response in order on the same real reader', async () => {
  const ask = reader();
  const pending = Array.from({ length: 24 }, (_, n) => ask({ n }));
  const closing = ask.close();
  const answers = await Promise.all(pending);
  await closing;
  assert.deepEqual(answers.map(answer => answer.result.rows[0].n), Array.from({ length: 24 }, (_, n) => n));
  const pids = [...new Set(answers.map(answer => answer.result.rows[0].pid))];
  assert.equal(pids.length, 1);
  gone(pids[0]);
});

test('close is idempotent and refuses new requests without reopening a child', async () => {
  const ask = reader();
  const answer = await ask({ n: 1 });
  const first = ask.close();
  assert.equal(ask.close(), first);
  await assert.rejects(ask({ n: 2 }), /reader is closed/);
  await first;
  assert.equal(ask.close(), first);
  gone(answer.result.rows[0].pid);
});

test('closing an unused reader starts no program', async () => {
  const ask = keptReader(['/a-program-that-does-not-exist']);
  await ask.close();
  await assert.rejects(ask({ n: 1 }), /reader is closed/);
});

test('a nonzero exit after a response is refused and its process is still reaped', async () => {
  const ask = reader(12);
  const answer = await ask({ n: 1 });
  const closing = ask.close();
  await assert.rejects(closing, /exit 12/);
  assert.equal(ask.close(), closing);
  gone(answer.result.rows[0].pid);
});
