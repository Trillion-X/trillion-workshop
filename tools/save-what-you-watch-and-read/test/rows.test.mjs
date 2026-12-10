// tools/save-what-you-watch-and-read: the three rows are the shape the engine runs, and each command, run the way the
// engine runs it (the granted folder in its run, the input on standard input, the answer on the last line, /opt/<folder>
// laid on the tool folders), answers over made-up files in a made-up folder. Needs python3 (standard library only).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const folder = resolve(import.meta.dirname, '..');
const tools = resolve(folder, '..');
const rows = JSON.parse(readFileSync(resolve(folder, 'what-this-tool-does-and-how-to-run-it.json'), 'utf8')).records.map(record => record.payload);
const row = id => rows.find(item => item.id === id);
const skip = spawnSync('python3', ['--version']).status === 0 ? false : 'needs python3';

// The command a row runs: its run with /opt/<folder> laid on that tool folder and the folder grant filled.
function run(item, granted, input) {
  const argv = item.invoke.run.map(part => (typeof part === 'string'
    ? part.replace(/^\/opt\/([a-z-]+)/, (_, name) => join(tools, name))
    : granted));
  const ran = spawnSync(argv[0], ['-B', ...argv.slice(1)], { input: input === undefined ? '' : JSON.stringify(input), encoding: 'utf8' });
  return { status: ran.status, answer: JSON.parse(ran.stdout.trim().split('\n').at(-1)) };
}

function madeUpFolder(t) {
  const root = tempFolder(join(tmpdir(), 'save-what-you-read-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'saved'), { recursive: true });
  writeFileSync(join(root, 'saved', 'bookmarks.json'), JSON.stringify({
    user_id: '1',
    bookmarks: [
      { id: '9001', text: 'Fresh rye is up', created_at: '2026-01-02T08:00:00Z', author_id: 'baker_rosa' },
      { id: '9002', text: 'Two loaves please', created_at: '2026-01-02T09:00:00Z', author_id: 'ben_orders' },
    ],
  }));
  for (const [name, seconds] of [['one.txt', 1_700_000_100], ['two.txt', 1_700_000_200]]) {
    writeFileSync(join(root, 'saved', name), name);
    utimesSync(join(root, 'saved', name), seconds, seconds);
  }
  return root;
}

test('the two folder rows run on the person\'s computer over a granted folder, reach no internet, and pack their folders', () => {
  for (const id of ['tool:read-my-saved-bookmarks-and-pins', 'tool:find-new-or-changed-files']) {
    const item = row(id);
    assert.equal(item.invoke.kind, 'computer', id);
    assert.deepEqual(item.invoke.capabilities, ['read-a-folder'], id);
    assert.equal(item.invoke.may_reach, undefined, id);
    assert.deepEqual(item.placements, ['placement:your-computer'], id);
    assert.equal(item.result_selector, '$.result', id);
    assert.ok(item.invoke.run.some(part => part.fill?.field === 'grants.read-a-folder.folder'), id);
    assert.deepEqual(item.invoke.files.package_files.map(spec => spec.package), ['conversations', 'save-what-you-watch-and-read', 'keep-and-wake-ai-sessions-on-this-computer', 'records-door', 'content-identity', 'take-pictures-out-of-a-zip-archive', 'decide-with-a-method', 'browse-and-upload-my-files', 'set-up-my-account'], id);
  }
});

test('the files row accepts an explicit folder request without replacing the engine grant or requiring it for kept grants', () => {
  const item = row('tool:find-new-or-changed-files');
  const input = item.input_schema;
  assert.equal(input.additionalProperties, false);
  assert.deepEqual(input.required, ['source_ref']);
  const computer = input.properties.computer;
  assert.equal(computer.additionalProperties, false);
  assert.deepEqual(computer.required, ['read-a-folder']);
  assert.deepEqual(Object.keys(computer.properties), ['read-a-folder']);
  const grant = computer.properties['read-a-folder'];
  assert.equal(grant.additionalProperties, false);
  assert.deepEqual(grant.required, ['folder']);
  assert.deepEqual(Object.keys(grant.properties), ['folder']);
  assert.equal(grant.properties.folder.type, 'string');
  assert.equal(grant.properties.folder.minLength, 1);
  assert.deepEqual(item.invoke.capabilities, ['read-a-folder']);
  assert.ok(item.invoke.run.some(part => part.fill?.from === 'task' && part.fill.field === 'grants.read-a-folder.folder'));
});

test('the files command uses only the folder supplied by the engine, not a folder in the request', { skip }, t => {
  const item = row('tool:find-new-or-changed-files');
  const granted = madeUpFolder(t);
  const other = tempFolder(join(tmpdir(), 'save-what-you-read-outside-'));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  writeFileSync(join(other, 'outside.txt'), 'outside');
  const { status, answer } = run(item, granted, {
    source_ref: 'source:saved', computer: { 'read-a-folder': { folder: other } }, glob: '**/*.txt'
  });
  assert.equal(status, 0);
  assert.deepEqual(answer.result.observations.map(o => o.native_ref).sort(), ['saved/one.txt', 'saved/two.txt']);
});

test('the observation row runs in a container with no folder and its sample run is the line the engine checks', { skip }, () => {
  const item = row('tool:observe-something-i-watched-or-read');
  assert.equal(item.invoke.kind, 'container');
  assert.equal(item.invoke.may_reach, undefined);
  const [check] = item.verify;
  const { status, answer } = run(item, null, check.input);
  assert.equal(status, 0);
  assert.ok(answer.result.said.includes(check.contains));
  assert.equal(answer.result.observation.payload.host, 'example.org');
  assert.match(answer.result.observation.id, /^1f:[0-9a-f]{64}$/);
});

test('the bookmarks row\'s command reads an export as one thread and one atom for each saved item', { skip }, t => {
  const { status, answer } = run(row('tool:read-my-saved-bookmarks-and-pins'), madeUpFolder(t), { file: 'saved/bookmarks.json' });
  assert.equal(status, 0);
  assert.equal(answer.result.source, 'x-bookmarks');
  assert.equal(answer.result.threads.length, 2);
  assert.equal(answer.result.atoms.length, 2);
  assert.deepEqual(answer.result.atoms.map(atom => atom.content.text), ['Fresh rye is up', 'Two loaves please']);
  assert.deepEqual(answer.result.rejections, []);
});

test('the files row\'s command finds files, finds nothing on a re-run with next_since, and refuses a path outside the folder', { skip }, t => {
  const item = row('tool:find-new-or-changed-files');
  const granted = madeUpFolder(t);
  const first = run(item, granted, { source_ref: 'source:saved', glob: 'saved/*.txt' });
  assert.equal(first.status, 0);
  assert.deepEqual(first.answer.result.observations.map(o => o.native_ref), ['saved/two.txt', 'saved/one.txt']);
  const again = run(item, granted, { source_ref: 'source:saved', glob: 'saved/*.txt', since: first.answer.result.next_since });
  assert.deepEqual(again.answer.result.observations, []);
  const outside = run(item, granted, { source_ref: 'source:saved', under: '..' });
  assert.equal(outside.status, 2);
  assert.match(outside.answer.error, /outside the folder you granted/);
});

test('every row has the words an AI finds it by and a schema for what it takes and gives', () => {
  for (const item of rows) {
    assert.ok(item.job.length > 40 && item.label && item.description, item.id);
    assert.equal(item.input_schema.type, 'object', item.id);
    assert.equal(item.output_schema.type, 'object', item.id);
    assert.equal(item.maker, 'maker:save-what-you-watch-and-read');
  }
});
