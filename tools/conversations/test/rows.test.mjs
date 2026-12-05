// tools/conversations: the two rows are the shape the engine runs, and each command, run the way the engine runs it
// (the granted folder in argv, the input on standard input, the answer on the last line, /opt/conversations laid on
// this folder), answers over a made-up export in a made-up folder. Needs python3 (standard library only).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const folder = resolve(import.meta.dirname, '..');
const rows = JSON.parse(readFileSync(resolve(folder, 'what-this-tool-does-and-how-to-run-it.json'), 'utf8')).records.map(record => record.payload);
const row = id => rows.find(item => item.id === id);
const skip = spawnSync('python3', ['--version']).status === 0 ? false : 'needs python3';
const ajv = new Ajv({ strict: false, allowUnionTypes: true });

// The command a row runs: its argv with /opt/conversations laid on this folder and the folder grant filled.
function run(item, granted, input) {
  if (granted && input) input = { ...input, computer: { 'read-a-folder': { folder: granted } } };
  if (input) {
    const accepts = ajv.compile(item.input_schema);
    assert.equal(accepts(input), true, `${item.id}: ${JSON.stringify(accepts.errors)}`);
  }
  const argv = item.invoke.run.map(part => (typeof part === 'string' ? part.replace('/opt/conversations', folder) : granted));
  const ran = spawnSync(argv[0], ['-B', ...argv.slice(1)], { input: input === undefined ? '' : JSON.stringify(input), encoding: 'utf8' });
  return { status: ran.status, answer: JSON.parse(ran.stdout.trim().split('\n').at(-1)) };
}

function exportFolder(t) {
  const root = tempFolder(join(tmpdir(), 'conversations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'saved'), { recursive: true });
  writeFileSync(join(root, 'saved', 'orders.json'), JSON.stringify({
    self_id: 'U1',
    channels: [{ id: 'C1', name: 'bakery-orders', messages: [
      { ts: '1700000000.000100', user: 'U1', text: 'Fresh rye is up' },
      { ts: '1700000060.000200', user: 'U2', user_profile: { real_name: 'Rosa' }, text: 'Two loaves please' },
    ] }],
  }));
  return root;
}

test('the read row runs on the person\'s computer over a granted folder, reaches no internet, and packs read-data with what its programs import', () => {
  const item = row('tool:read-an-export-of-my-conversations');
  assert.equal(item.invoke.kind, 'computer');
  assert.deepEqual(item.invoke.capabilities, ['read-a-folder']);
  assert.equal(item.invoke.may_reach, undefined);
  assert.deepEqual(item.placements, ['placement:your-computer']);
  assert.equal(item.result_selector, '$.result');
  assert.deepEqual(item.invoke.run.at(-1), { fill: { from: 'task', field: 'grants.read-a-folder.folder' } });
  // read-data is packed whole, so chat-import.mjs travels with the reader; its relative imports (checked by
  // test/every-tool-row-imports.test.mjs) are packed beside it, from the packages that own them.
  const [own, ...imported] = item.invoke.files.package_files;
  assert.deepEqual(own, { package: 'conversations', paths: ['read-data'], at: '/opt/conversations' });
  assert.deepEqual(imported.map(entry => entry.package), ['keep-and-wake-ai-sessions-on-this-computer',
    'content-identity', 'take-pictures-out-of-a-zip-archive', 'decide-with-a-method', 'browse-and-upload-my-files', 'set-up-my-account']);
  assert.deepEqual(item.input_schema.required, ['file', 'computer']);
});

test('every folder reader admits its declared target through its input schema and refuses missing or wider targets', () => {
  const readers = rows.filter(item => item.invoke?.capabilities?.includes('read-a-folder'));
  assert.equal(readers.length, 4);
  for (const item of readers) {
    const accepts = ajv.compile(item.input_schema);
    const sample = structuredClone(item.verify.find(check => check.kind === 'sample-run').input);
    sample.computer = { 'read-a-folder': { folder: '/chosen/export-folder' } };
    assert.equal(accepts(sample), true, `${item.id}: ${JSON.stringify(accepts.errors)}`);
    const { computer, ...missing } = sample;
    assert.equal(accepts(missing), false, `${item.id} must name the folder it asks to read`);
    for (const target of [
      {}, { 'read-a-folder': {} }, { 'read-a-folder': { folder: '' } },
      { 'read-a-folder': { folder: 'relative/folder' } },
      { 'read-a-folder': { folder: '/chosen/export-folder', writable: true } },
      { 'read-a-folder': { folder: '/chosen/export-folder' }, 'write-a-folder': { folder: '/elsewhere' } },
      { 'read-a-folder': [{ folder: '/chosen/export-folder' }, { folder: '/elsewhere' }] },
    ]) {
      assert.equal(accepts({ ...sample, computer: target }), false, `${item.id} accepted ${JSON.stringify(target)}`);
    }
  }
});

test('the read row\'s command answers an export as threads, atoms and conversations for the owner that keeps messages', { skip }, t => {
  const { status, answer } = run(row('tool:read-an-export-of-my-conversations'), exportFolder(t), { file: 'saved/orders.json' });
  assert.equal(status, 0);
  assert.equal(answer.result.source, 'slack-messages');
  assert.equal(answer.result.threads.length, 1);
  assert.deepEqual(answer.result.conversations[0].messages.map(message => [message.speaker, message.text]),
    [['person', 'Fresh rye is up'], ['Rosa', 'Two loaves please']]);
  assert.equal(answer.result.conversations[0].app, 'Slack');
  assert.deepEqual(answer.result.rejections, []);
});

test('the read row\'s command refuses a file outside the folder and says what to do', { skip }, t => {
  const { status, answer } = run(row('tool:read-an-export-of-my-conversations'), exportFolder(t), { file: '../elsewhere.json', source: 'slack-messages' });
  assert.equal(status, 2);
  assert.match(answer.error, /outside the folder you granted; name a file inside it/);
});

test('the list row runs in a container with no folder and its sample run is the line the engine checks', { skip }, () => {
  const item = row('tool:list-the-kinds-of-conversation-export-i-can-read');
  assert.equal(item.invoke.kind, 'container');
  assert.equal(item.invoke.may_reach, undefined);
  const { status, answer } = run(item, null, undefined);
  assert.equal(status, 0);
  const [check] = item.verify;
  assert.equal(check.output_selector, '$.said');
  assert.ok(answer.result.said.includes(check.contains));
  const ids = answer.result.sources.map(source => source.id);
  assert.ok(ids.includes('slack-messages') && ids.includes('imessage-database') && ids.includes('gmail-page'));
  assert.deepEqual(answer.result.sources.find(source => source.id === 'gmail-page').needs, ['mailbox_address']);
  assert.deepEqual(answer.result.sources.find(source => source.id === 'web-conversation-capture').needs, ['expected_provider']);
});

test('every row has the words an AI finds it by and a schema for what it takes and gives', () => {
  for (const item of rows) {
    assert.ok(item.job.length > 40 && item.label && item.description, item.id);
    assert.equal(item.input_schema.type, 'object', item.id);
    assert.equal(item.output_schema.type, 'object', item.id);
    assert.equal(item.maker, 'maker:conversations');
  }
});
