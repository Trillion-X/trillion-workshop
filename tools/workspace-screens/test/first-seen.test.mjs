// The sidebar's first-seen record is written only for rows it does not hold (web/src/workspace/first-seen.mjs). Known
// bad (Dec 16 2026, 1:49 AM CST): the page wrote the whole record again on every sidebar decision, every row at 0.
import assert from 'node:assert/strict';
import test from 'node:test';
import { firstSeenKeeper } from '../web/src/workspace/first-seen.mjs';

function owner(initial) {
  let value = initial;
  const calls = { reads: 0, writes: [] };
  return {
    calls,
    readOwner: async () => { calls.reads += 1; return value === undefined ? { found: false } : { found: true, value }; },
    update: async transform => { value = transform(value); calls.writes.push(value); return value; },
    longKnown: 0,
  };
}

test('the first keep marks every row long known, and a decision with nothing new writes nothing', async () => {
  const store = owner(undefined);
  const keep = firstSeenKeeper(store);
  await keep(['files', 'media'], 1000);
  assert.deepEqual(store.calls.writes, [{ files: 0, media: 0 }]);
  for (let at = 0; at < 20; at += 1) await keep(['files', 'media'], 2000 + at);
  assert.equal(store.calls.writes.length, 1);
  assert.equal(store.calls.reads, 1);
});

test('a row already held from another device is never written again; a new row is seen from now', async () => {
  const store = owner({ files: 0, media: 5 });
  const keep = firstSeenKeeper(store);
  await keep(['files', 'media'], 9000);
  assert.equal(store.calls.writes.length, 0);
  await keep(['files', 'media', 'lists'], 9500);
  assert.deepEqual(store.calls.writes, [{ files: 0, media: 5, lists: 9500 }]);
});

test('decisions while a keep runs share it, and a failed keep is tried again by the next decision', async () => {
  const store = owner(undefined);
  let fail = true;
  const update = store.update;
  store.update = async transform => { if (fail) { fail = false; throw new Error('door busy'); } return update(transform); };
  const keep = firstSeenKeeper(store);
  await Promise.all([keep(['a'], 1), keep(['a'], 2), keep(['a'], 3)]);
  assert.equal(store.calls.writes.length, 0);
  await keep(['a'], 4);
  assert.deepEqual(store.calls.writes, [{ a: 0 }]);
});
