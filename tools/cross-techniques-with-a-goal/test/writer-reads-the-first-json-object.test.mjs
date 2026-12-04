// tools/cross-techniques-with-a-goal/test/writer-reads-the-first-json-object.test.mjs
//
// The writer (meaning.mjs) reads the first complete JSON object of a model's answer, whatever comes after it (a note with braces,
// a second object), and an answer that holds none is kept whole in the run's folder (WF_RUN) or, with no run, in the error.
// Why (Dec 4 2026, run 1796402366 cross-for-idea): claude-sonnet-5-5's pick_mechanisms answer began with a good {"picks":[...]}
// and was refused as "not JSON" because the old reader parsed from the first '{' to the LAST '}'; the error kept 300 characters,
// so its reason could not be read.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { firstJsonObject, writer } from '../do-work/meaning.mjs';

const serve = content => new Promise(resolve => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }));
});
const call = { system: 's', user: 'u', schema: { type: 'object' }, name: 'pick_mechanisms' };
const picks = { picks: [{ want: 0, mechanisms: ['information gap', 'provocative question'] }, { want: 1, mechanisms: ['named pain'] }] };

test('trailing text with braces after the object does not make a good answer "not JSON"', async () => {
  const door = await serve(`${JSON.stringify(picks)}\n\nNote: I left want {2} out because no mechanism fits it.}`);
  assert.deepEqual(await writer({ url: door.url, model: 'm' })(call), picks);
  door.close();
});

test('of two objects, the first is the answer', async () => {
  const door = await serve(`${JSON.stringify(picks)}\n${JSON.stringify({ picks: [] })}`);
  assert.deepEqual(await writer({ url: door.url, model: 'm' })(call), picks);
  door.close();
});

test('a fence before the object, and braces and quotes inside its strings, are read right', () => {
  const answer = { says: 'a } and a { and a \\" inside', n: { deep: [1, { two: 2 }] } };
  assert.deepEqual(firstJsonObject('```json\n' + JSON.stringify(answer) + '\n```'), answer);
  assert.deepEqual(firstJsonObject('<think>{"not":"this"</think>{"ok":true}'), { ok: true });
  assert.deepEqual(firstJsonObject('{not json} then {"ok":true}'), { ok: true });
});

test('an answer cut before its object closes holds no JSON object', () => {
  assert.equal(firstJsonObject('{"picks":[{"want":0,"mechanisms":["promise by'), undefined);
  assert.equal(firstJsonObject('no json at all'), undefined);
});

test('an answer with no JSON object is kept whole in the run folder, and the error says where', async () => {
  const run = mkdtempSync(join(tmpdir(), 'wf-run-'));
  const cut = `{"picks":[{"want":0,"mechanisms":["promise by${'x'.repeat(600)}`;
  const door = await serve(cut);
  const before = process.env.WF_RUN;
  process.env.WF_RUN = run;
  try {
    await assert.rejects(writer({ url: door.url, model: 'm' })(call), error => {
      assert.match(error.message, /not JSON \(\d+ characters, kept whole at /);
      const files = readdirSync(join(run, 'model-answers'));
      assert.equal(files.length, 1);
      assert.equal(readFileSync(join(run, 'model-answers', files[0]), 'utf8'), cut);
      return true;
    });
  } finally {
    if (before === undefined) delete process.env.WF_RUN; else process.env.WF_RUN = before;
    door.close();
  }
});

test('with no run folder the whole answer is in the error', async () => {
  const before = process.env.WF_RUN;
  delete process.env.WF_RUN;
  const cut = `{"picks":[${'"y",'.repeat(200)}`;
  const door = await serve(cut);
  try {
    await assert.rejects(writer({ url: door.url, model: 'm' })(call), error => error.message.endsWith(cut) && /whole below/.test(error.message));
  } finally {
    if (before !== undefined) process.env.WF_RUN = before;
    door.close();
  }
});
