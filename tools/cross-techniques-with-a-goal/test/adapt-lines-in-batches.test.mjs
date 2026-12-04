// tools/cross-techniques-with-a-goal: adapt_lines is asked conventions.cross.adapt_batch lines at a time, so one answer is never longer than the
// writer can give; a batch the writer could not answer is told with the writer's own words and the others' lines are kept; an answer cut by
// length reads as exactly that. The writer here answers adapt_lines from what it was asked and every other call from the recorded cassette.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { crossTechniquesWithAGoal } from '../do-work/cross.mjs';
import { writer } from '../do-work/meaning.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const conventions = read('../do-work/technique-conventions.json');
const fixture = read('./fixtures/cross-medium.json');
const cassette = read('./fixtures/cross-medium-cassette.json');
const keysOf = user => [...user.techniques, ...user.pairs].map(item => item.key);
const batched = size => ({ ...conventions, cross: { ...conventions.cross, adapt_batch: size } });
const cross = (write, size) => crossTechniquesWithAGoal({ ...fixture.request, rows: fixture.rows, vocabulary: fixture.vocabulary, models: { write } }, batched(size));
const writing = (asked, fails = () => false) => async ({ name, user }) => {
  if (!name.startsWith('adapt_lines')) return cassette.written[name];
  asked.push(keysOf(user));
  if (fails(user)) throw new Error('the model gave no JSON (cut at 2002 characters)');
  return { lines: keysOf(user).map(key => ({ key, line: `adapted ${key}`, ruled_out_by: '' })) };
};

test('the lines are asked adapt_batch at a time, every key once, and every line comes back', async () => {
  const asked = [];
  const answer = await cross(writing(asked), 3);
  assert.ok(asked.length > 1 && asked.every(keys => keys.length <= 3));
  assert.deepEqual(asked.flat().sort(), [...new Set(asked.flat())].sort());
  assert.equal(answer.unadapted.length, 0);
  assert.equal(answer.batch_errors, undefined);
  assert.equal(answer.lines.length, answer.techniques.length + answer.pairs.length);
});

test('a batch the writer cannot answer is told with its own words, and the other batches keep their lines', async () => {
  const asked = [];
  const stuck = new Set();
  const answer = await cross(writing(asked, user => { const bad = keysOf(user).includes(keysOf({ techniques: [], pairs: [] }).concat(asked[0]?.[0] ?? [])[0]); if (bad) keysOf(user).forEach(key => stuck.add(key)); return bad; }), 3);
  assert.ok(answer.batch_errors.length >= 1);
  assert.match(answer.batch_errors[0].error, /cut at 2002 characters/);
  assert.ok(answer.unadapted.length >= 1 && answer.unadapted.length <= 3 + 3);
  assert.ok(answer.techniques.some(technique => technique.adaptation.startsWith('adapted ')));
});

test('when no batch of any attempt is answered the run fails with the writer\'s words, not "no JSON"', async () => {
  await assert.rejects(cross(writing([], () => true), 3), /the writer answered no adapt_lines batch: the model gave no JSON \(cut at 2002 characters\)/);
});

test('an answer cut by length reads as exactly that', async () => {
  const door = await new Promise(resolve => {
    const server = http.createServer((request, response) => { request.resume(); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"lines":[{"key":"a","line":"abc' } }], usage: { completion_tokens: 4000 } })); });
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }));
  });
  await assert.rejects(writer({ url: door.url, model: 'm' })({ system: 's', user: 'u', schema: { type: 'object' }, name: 'x' }), /cut at 4000 tokens by the job's length limit \(finish_reason length\)/);
  door.close();
});
