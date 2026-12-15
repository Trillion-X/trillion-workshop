// The retired worker's adapter has no settings reader. Preserve the original
// declaration check for the remaining shared helper reads; the old positive
// automatic task-taking contract is available in Git history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { taskCaller, takerCard } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

test('remaining shared helper task-setting reads use declared names', () => {
  const source = readFileSync(new URL('../harness/take-open-work.mjs', import.meta.url), 'utf8');
  const read = new Set([...source.matchAll(/settings\.tasks\??\.(\w+)/g)].map(found => found[1]));
  const declared = new Set(Object.keys(settingsFile.tasks).filter(name => name !== 'what_this_is'));
  assert.ok(read.size > 0, 'shared helper reads still exist');
  assert.deepEqual([...read].filter(name => !declared.has(name)).sort(), [], 'read by a shared helper but not declared');
});

test('retired adapter and identity cannot consume historical task settings', () => {
  let touched = false;
  const forbidden = new Proxy({}, { get() { touched = true; throw new Error('historical settings accessed'); } });
  for (const entry of [taskCaller, takerCard]) {
    assert.throws(() => entry(forbidden, forbidden), /Dedicated task taker retired/);
  }
  assert.equal(touched, false);
});
