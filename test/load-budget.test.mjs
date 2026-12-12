// How many parts of the Workshop suite run at once follows the load (test-helpers/load-budget.json), and one suite runs at a time.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { partsAllowed, readBudget, takeTheTurn } from '../test-helpers/load-budget.mjs';

const budget = readBudget();
const helper = fileURLToPath(new URL('../test-helpers/load-budget.mjs', import.meta.url));

test('at 18 cores a load in the danger band gives one part, a low load the whole budget', () => {
  assert.equal(partsAllowed(106, 18, budget), 1);
  assert.equal(partsAllowed(121, 18, budget), 1);
  assert.equal(partsAllowed(90, 18, budget), 1);
  assert.equal(partsAllowed(5, 18, budget), 6);
  assert.equal(partsAllowed(45, 18, budget), 6);
});

test('between the target and the danger band the number falls and never rises with the load', () => {
  let before = Infinity;
  for (let load = 0; load <= 140; load += 1) {
    const now = partsAllowed(load, 18, budget);
    assert.ok(now >= 1 && now <= before, `load ${load} gave ${now} after ${before}`);
    before = now;
  }
  assert.ok(partsAllowed(70, 18, budget) > 1 && partsAllowed(70, 18, budget) < 6);
});

test('the same row holds on another number of cores', () => {
  assert.equal(partsAllowed(0.5, 4, budget), 1);
  assert.equal(partsAllowed(30, 4, budget), 1);
  assert.equal(partsAllowed(10, 64, budget), 22);
});

test('two suites never overlap: a second waits for the first, and a holder that died is replaced', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'turn-'));
  const events = join(folder, 'events.log');
  const child = join(folder, 'child.mjs');
  const fast = { ...budget, look_again_every_ms: 20 };
  writeFileSync(child, `import { appendFileSync } from 'node:fs';
import { takeTheTurn } from ${JSON.stringify(helper)};
const turn = await takeTheTurn(${JSON.stringify(fast)}, { folder: ${JSON.stringify(folder)} });
appendFileSync(${JSON.stringify(events)}, 'in ' + process.pid + '\\n');
await new Promise(resolve => setTimeout(resolve, 250));
appendFileSync(${JSON.stringify(events)}, 'out ' + process.pid + '\\n');
turn.release();
`);
  const ended = Array.from({ length: 3 }, () => new Promise(resolve => spawn(process.execPath, [child], { stdio: 'ignore' }).on('close', resolve)));
  assert.deepEqual(await Promise.all(ended), [0, 0, 0]);
  const lines = readFileSync(events, 'utf8').trim().split('\n');
  assert.equal(lines.length, 6);
  for (let index = 0; index < lines.length; index += 2) {
    const [inWord, inPid] = lines[index].split(' ');
    assert.deepEqual([inWord, ...lines[index + 1].split(' ')], ['in', 'out', inPid]);
  }
  // A lock whose holder's process is gone does not hold a later run.
  writeFileSync(join(folder, fast.one_run_at_a_time.file), JSON.stringify({ pid: 2 ** 22 - 1, since: 'long ago' }));
  const turn = await takeTheTurn(fast, { folder });
  turn.release();
});
