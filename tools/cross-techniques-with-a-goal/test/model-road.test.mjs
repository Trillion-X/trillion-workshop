// tools/cross-techniques-with-a-goal/test/model-road.test.mjs
//
// A model named by a job (no url) is reached through tool:ask-a-model, the one road, never by this folder fetching a door: the writer
// asks for one JSON object under the schema's words, the embedder asks for vectors and cuts them to its dims, a refusal that may be
// asked again is asked once more, and a road that never answers fails the call at its limit. A fake engine program stands in for it.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { embedder, writer } from '../do-work/meaning.mjs';

const fake = body => {
  const folder = mkdtempSync(join(tmpdir(), 'road-'));
  const file = join(folder, 'engine.mjs');
  writeFileSync(file, `import { appendFileSync, existsSync } from 'node:fs';\nconst asked = JSON.parse(process.argv[4]);\nconst log = ${JSON.stringify(join(folder, 'asked.log'))};\nappendFileSync(log, JSON.stringify(asked) + '\\n');\nconst times = existsSync(log) ? 0 : 0;\n${body}`);
  return { engine: [process.execPath, file], log: join(folder, 'asked.log') };
};
const seen = log => import('node:fs').then(fs => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)));
const call = { system: 'Say it.', user: { n: 1 }, schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, name: 'x' };

test('the writer asks the road with the job, the schema in words and the examples, and reads the JSON object', async () => {
  const { engine, log } = fake(`console.log('Answered on this computer.'); console.log(JSON.stringify({ exit_code: 0, result: { model: 'm', choices: [{ message: { content: 'Here: {"ok":true}' } }] } }));`);
  const answer = await writer({ job: 'cross-the-library', engine })({ ...call, examples: [{ user: 'a', answer: { ok: false } }] });
  assert.deepEqual(answer, { ok: true });
  const [asked] = await seen(log);
  assert.equal(asked.job, 'cross-the-library');
  assert.equal(asked.temperature, 0);
  assert.equal(asked.messages.length, 4);
  assert.match(asked.messages[0].content, /JSON Schema.*"ok"/s);
  assert.equal(asked.url, undefined);
});

test('the embedder asks the road for the texts and gets unit vectors cut to its dims', async () => {
  const { engine, log } = fake(`console.log(JSON.stringify({ exit_code: 0, result: { vectors: asked.texts.map(() => [3, 4, 9]), model: 'e' } }));`);
  const vectors = await embedder({ job: 'meaning', engine, dims: 2, forms: { document: 'doc: {text}' } }).texts(['a', 'b'], 'document');
  assert.deepEqual(vectors, [[0.6, 0.8], [0.6, 0.8]]);
  assert.deepEqual((await seen(log))[0].texts, ['doc: a', 'doc: b']);
});

test('a road that says no model answered fails the call in words, and a retryable refusal is asked once more', async () => {
  const none = fake(`console.log(JSON.stringify({ exit_code: 0, result: { error: 'No model answered.' } }));`);
  await assert.rejects(writer({ job: 'j', engine: none.engine })(call), /did not answer: No model answered/);
  const again = fake(`console.log(JSON.stringify({ exit_code: 0, result: { error: 'resting', retryable: true } }));`);
  await assert.rejects(writer({ job: 'j', engine: again.engine })(call), /did not answer: resting/);
  assert.equal((await seen(again.log)).length, 2);
  assert.equal((await seen(none.log)).length, 1);
});

test('a road that never answers fails the call at its limit after two tries, and an answer that is not JSON is NotJson', async () => {
  const stuck = fake(`setTimeout(() => {}, 60000);`);
  const started = Date.now();
  await assert.rejects(writer({ job: 'j', engine: stuck.engine, timeout_ms: 700 })(call), /did not answer in 700 ms/);
  assert.ok(Date.now() - started < 5000);
  const words = fake(`console.log(JSON.stringify({ exit_code: 0, result: { choices: [{ message: { content: 'no object here' } }] } }));`);
  await assert.rejects(writer({ job: 'j', engine: words.engine })(call), /not JSON/);
});

// The code is on this computer: with no `engine` the call runs the road tool's own code from the tree, directly, handing it the computer's
// ports on its input and a held key on its own descriptor only.
const fakeTree = () => {
  const tree = mkdtempSync(join(tmpdir(), 'tree-'));
  mkdirSync(join(tree, 'workflows/do-work'), { recursive: true });
  mkdirSync(join(tree, 'models-on-this-computer/read-data'), { recursive: true });
  writeFileSync(join(tree, 'models-on-this-computer/read-data/models-on-this-computer.mjs'), '');
  writeFileSync(join(tree, 'workflows/do-work/run-a-function.mjs'), `import { readFileSync } from 'node:fs';
const given = JSON.parse(readFileSync(0, 'utf8'));
let key = ''; if (given.local_ports['claude-proxy']) { try { key = readFileSync('/dev/fd/4', 'utf8'); } catch {} }
if (given.input.texts) console.log(JSON.stringify({ vectors: given.input.texts.map(() => [3, 4]), ports: given.local_ports, key_length: key.length }));
else console.log(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ports: given.local_ports, key_length: key.length, job: given.input.job }) } }] }));`);
  const reader = join(tree, 'reader.mjs');
  writeFileSync(reader, `console.log('secret-value');`);
  return { tree, reader };
};

test('with no engine the call runs the road tool from the tree, with the ports and the held key on its descriptor', async () => {
  const { tree, reader } = fakeTree();
  const model = { job: 'cross-the-library-writing', tree, ports: { 'claude-proxy': 8317 }, keys: [{ name: 'a-held-name', fd: 4 }], key_reader: [process.execPath, reader] };
  const answer = await writer(model)(call);
  assert.deepEqual(answer, { ports: { 'claude-proxy': 8317 }, key_length: 'secret-value'.length, job: 'cross-the-library-writing' });
  const vectors = await embedder({ job: 'meaning', tree, ports: { 'local-model-server': 11434 }, dims: 2, forms: { document: '{text}' } }).texts(['a'], 'document');
  assert.deepEqual(vectors, [[0.6, 0.8]]);
});

test('a direct run that never answers is stopped at its limit', async () => {
  const { tree } = fakeTree();
  writeFileSync(join(tree, 'workflows/do-work/run-a-function.mjs'), 'setTimeout(() => {}, 60000);');
  await assert.rejects(writer({ job: 'j', tree, timeout_ms: 600 })(call), /did not answer in 600 ms/);
});
