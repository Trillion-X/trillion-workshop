import test from 'node:test';
import assert from 'node:assert/strict';
import { limiter } from '../do-work/run-with-a-limit.mjs';

const later = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms));

test('never more than the limit in flight, and every ask is answered', async () => {
  const run = limiter(3);
  let flying = 0;
  let most = 0;
  const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => run(async () => {
    flying += 1;
    most = Math.max(most, flying);
    await later(10);
    flying -= 1;
    return i;
  }, 1000)));
  assert.equal(most, 3);
  assert.deepEqual(answers, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('a slow ask is cut at its own box and the others still finish', async () => {
  const run = limiter(2);
  const [slow, fast, third] = await Promise.all([run(() => later(500, 'late'), 30, 'source slow'), run(() => later(5, 'a'), 1000), run(() => later(5, 'b'), 1000)]);
  assert.deepEqual(slow, { error: 'source slow took longer than 0 s' });
  assert.equal(fast, 'a');
  assert.equal(third, 'b');
});

test('a throwing ask answers its error and frees its place', async () => {
  const run = limiter(1);
  const [bad, good] = await Promise.all([run(() => { throw new Error('refused'); }, 1000), run(() => later(1, 'ok'), 1000)]);
  assert.deepEqual(bad, { error: 'refused' });
  assert.equal(good, 'ok');
});
