// tools/wait-a-moment/test/wait.test.mjs: tool:wait-a-moment waits what it is given and refuses every other input
// before it waits; the last test runs the program as its row runs it, on stdin.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MOST_MS, waitAMoment, waitOf } from '../do-work/wait.mjs';

const program = fileURLToPath(new URL('../do-work/wait.mjs', import.meta.url));
const run = text => spawnSync(process.execPath, [program], { input: text, encoding: 'utf8' });

test('a whole number of milliseconds from 0 to the most is taken as given', () => {
  assert.deepEqual(waitOf({ ms: 0 }), { ms: 0 });
  assert.deepEqual(waitOf({ ms: MOST_MS }), { ms: MOST_MS });
});

test('every other input is refused in words', () => {
  for (const input of [null, [], 5, {}, { ms: -1 }, { ms: MOST_MS + 1 }, { ms: 1.5 }, { ms: '1000' }, { ms: 1, also: 2 }]) {
    assert.ok(waitOf(input).error, JSON.stringify(input));
  }
});

test('a wait takes at least the time asked', async () => {
  const { waited_ms } = await waitAMoment(50);
  assert.ok(waited_ms >= 49, `waited ${waited_ms} ms`);
});

test('the program answers on stdout as its row runs it, and a refused input waits nothing and exits 1', () => {
  const answered = run('{"ms":20}');
  assert.equal(answered.status, 0);
  assert.ok(JSON.parse(answered.stdout).result.waited_ms >= 19);
  const refused = run('{"ms":-5}');
  assert.equal(refused.status, 1);
  assert.match(JSON.parse(refused.stdout).error, /from 0 to 60000/);
  assert.equal(run('not json').status, 1);
});
