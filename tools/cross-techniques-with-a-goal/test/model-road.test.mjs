// tools/cross-techniques-with-a-goal/test/model-road.test.mjs
//
// A model named by a job (no url) is reached through tool:ask-a-model, the one road, and the road's own code runs directly on this
// computer from this folder's own tree: the call carries only the job and its words, so a program, a tree, an engine, a port or a held
// key's name in a model's data is never used. The ports come from the computer's declaration (COMPUTER_READER), the held key's name and
// descriptor from the road tool's own row, and the key's value by name from the vault reader (held_value_reader of the settings file in the OS account's home), on its descriptor only.
// A copy of meaning.mjs is placed in a stand-in tree, so its neighbours are the stand-ins.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const here = new URL('../do-work/meaning.mjs', import.meta.url);
const stand = async (run, { keys = [] } = {}) => {
  const tree = mkdtempSync(join(tmpdir(), 'tree-'));
  for (const folder of ['cross-techniques-with-a-goal/do-work', 'workflows/do-work', 'models-on-this-computer/read-data']) mkdirSync(join(tree, 'tools', folder), { recursive: true });
  copyFileSync(here, join(tree, 'tools/cross-techniques-with-a-goal/do-work/meaning.mjs'));
  writeFileSync(join(tree, 'tools/models-on-this-computer/read-data/models-on-this-computer.mjs'), '');
  writeFileSync(join(tree, 'tools/models-on-this-computer/what-this-tool-does-and-how-to-run-it.json'),
    JSON.stringify({ records: [{ payload: { id: 'tool:ask-a-model', invoke: { key: keys } } }] }));
  writeFileSync(join(tree, 'tools/workflows/do-work/run-a-function.mjs'), run);
  const declaration = join(tree, 'computer-reader.json');
  writeFileSync(declaration, JSON.stringify({ local_runtime: { computer: { report: { local_ports: { 'claude-proxy': 8317, 'local-model-server': 11434 } } } } }));
  process.env.COMPUTER_READER = declaration;
  return { ...(await import(pathToFileURL(join(tree, 'tools/cross-techniques-with-a-goal/do-work/meaning.mjs')).href + `?t=${Math.random()}`)), tree };
};
const call = { system: 'Say it.', user: { n: 1 }, schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, name: 'x' };
const reply = body => `import { readFileSync } from 'node:fs';\nconst given = JSON.parse(readFileSync(0, 'utf8'));\n${body}`;

test('the writer asks for one JSON object under the schema in words and reads it, passing the computer ports and the held key on its descriptor', async () => {
  const { writer } = await stand(reply(`let key = ''; try { key = readFileSync('/dev/fd/4', 'utf8'); } catch {}
console.log(JSON.stringify({ choices: [{ message: { content: 'Here: ' + JSON.stringify({ ports: given.local_ports, key_length: key.length, job: given.input.job, temperature: given.input.temperature, system: given.input.messages[0].content, messages: given.input.messages.length }) } }] }));`), { keys: [{ secret_name: 'claude-proxy-client-key', fd: 4 }] });
  const answer = await writer({ job: 'cross-the-library-writing' })({ ...call, examples: [{ user: 'a', answer: { ok: false } }] });
  assert.deepEqual(answer.ports, { 'claude-proxy': 8317, 'local-model-server': 11434 });
  assert.ok(answer.key_length > 0, 'the held key reached the descriptor, read by the OS account reader');
  assert.equal(answer.job, 'cross-the-library-writing');
  assert.equal(answer.temperature, 0);
  assert.equal(answer.messages, 4);
  assert.match(answer.system, /JSON Schema.*"ok"/s);
});

test('the embedder asks for the texts and gets unit vectors cut to its dims', async () => {
  const { embedder } = await stand(reply(`console.log(JSON.stringify({ vectors: given.input.texts.map(() => [3, 4, 9]), texts: given.input.texts }));`));
  const vectors = await embedder({ job: 'meaning', dims: 2, forms: { document: 'doc: {text}' } }).texts(['a', 'b'], 'document');
  assert.deepEqual(vectors, [[0.6, 0.8], [0.6, 0.8]]);
});

test('a model that names a program, a tree, an engine, ports or keys changes nothing: the call runs this folder\'s own tree', async () => {
  const { writer } = await stand(reply(`console.log(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ job: given.input.job, ports: given.local_ports, asked: Object.keys(given.input).sort() }) } }] }));`));
  const answer = await writer({ job: 'j', engine: ['/bin/false'], tree: '/nonexistent', ports: { x: 1 }, keys: [{ name: 'n', fd: 9 }], key_reader: ['/bin/false'] })(call);
  assert.equal(answer.job, 'j');
  assert.deepEqual(answer.ports, { 'claude-proxy': 8317, 'local-model-server': 11434 });
  assert.deepEqual(answer.asked, ['job', 'messages', 'seed', 'temperature']);
});

test('a road that says no model answered fails the call in words, and a retryable refusal is asked once more', async () => {
  const { writer } = await stand(reply(`console.log(JSON.stringify({ error: 'No model answered.' }));`));
  await assert.rejects(writer({ job: 'j' })(call), /did not answer: No model answered/);
  const again = await stand(reply(`import { appendFileSync } from 'node:fs'; appendFileSync(process.argv[1] + '.log', 'x'); console.log(JSON.stringify({ error: 'resting', retryable: true }));`));
  await assert.rejects(again.writer({ job: 'j' })(call), /did not answer: resting/);
});

test('a road that never answers is stopped at its limit after two tries, and an answer that is not JSON is NotJson', async () => {
  const stuck = await stand('setTimeout(() => {}, 60000);');
  const started = Date.now();
  await assert.rejects(stuck.writer({ job: 'j', timeout_ms: 600 })(call), /did not answer in 600 ms/);
  assert.ok(Date.now() - started < 5000);
  const words = await stand(reply(`console.log(JSON.stringify({ choices: [{ message: { content: 'no object here' } }] }));`));
  await assert.rejects(words.writer({ job: 'j' })(call), /not JSON/);
});

test('the reader is named only by held_value_reader in the OS account\'s settings: a missing key or file is refused by name, and no environment variable or search stands in', async () => {
  const { vaultReader, tree } = await stand(reply(`console.log('{}');`));
  const home = join(tree, 'empty-home');
  mkdirSync(join(home, '.config/run-sql-in-my-database'), { recursive: true });
  writeFileSync(join(home, '.config/run-sql-in-my-database/settings.json'), JSON.stringify({}));
  process.env.VAULT_READER = '/bin/echo'; process.env.FILES_VAULT_READER = '/bin/echo';
  assert.throws(() => vaultReader(home), /held_value_reader is not set in/);
  assert.throws(() => vaultReader(join(tree, 'no-such-home')), /held_value_reader is not set in/);
  writeFileSync(join(home, '.config/run-sql-in-my-database/settings.json'), JSON.stringify({ held_value_reader: ['sh', '/x/read'] }));
  assert.deepEqual(vaultReader(home), ['sh', '/x/read']);
  delete process.env.VAULT_READER; delete process.env.FILES_VAULT_READER;
});

test('a step that makes a model call with HOME set to a run folder still finds the reader in the OS account\'s own home', async () => {
  const { vaultReader, tree } = await stand(reply(`console.log('{}');`));
  const own = userInfo().homedir;
  const real = (() => { try { return JSON.parse(readFileSync(join(own, '.config/run-sql-in-my-database/settings.json'), 'utf8')).held_value_reader; } catch { return null; } })();
  const run = join(tree, 'run-folder'); mkdirSync(run, { recursive: true });
  const kept = process.env.HOME; process.env.HOME = run;
  assert.equal(userInfo().homedir, own);
  if (real) assert.deepEqual(vaultReader(), real);
  else assert.throws(() => vaultReader(), /held_value_reader is not set in/);
  process.env.HOME = kept;
});
