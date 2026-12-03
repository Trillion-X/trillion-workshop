// tools/use-your-tools-from-a-shell/test/command-starts-once.test.mjs
//
// A command starts as few programs as it can, because each start costs whole seconds on a loaded Mac (Dec 2 2026, load 52):
// - it runs under the node it was started with, never again under the app's node; the one request the engine admits only from
//   the app's signed node (POST /persons/add on its socket) is made by that node, with the pass on its standard input;
// - what it reads of this computer (the computer's name, the Keychain item) is asked once, ahead and together (`readAhead`), and
//   the read that needs it takes that answer; a later read asks again;
// - a change of its kept state is made in this process (`sqliteHere`), with no helper node.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import settings from '../do-work/command.json' with { type: 'json' };
import { addPersonHere, computerNameOf, readAhead, stateOf, speakFor } from '../do-work/command.mjs';
import { sqliteHere } from '../do-work/local-state-transaction.mjs';

speakFor({ cli: 'example', site_name: 'Example' });

const KEY = `nm_${'cd'.repeat(32)}`;
const startsIn = folder => (existsSync(join(folder, 'starts')) ? readFileSync(join(folder, 'starts'), 'utf8').split('\n').filter(Boolean).length : 0);

test('a read asked ahead is answered from that one start, and a later read asks again', async () => {
  const folder = tempFolder(join(tmpdir(), 'example-ahead-'));
  const program = ['/bin/sh', '-c', `echo start >> '${join(folder, 'starts')}'; echo 'Work Mac (2)'`];
  const rules = { ...settings, computer_name: { ...settings.computer_name, programs: { darwin: program } } };
  await readAhead([[program[0], program.slice(1)]]);
  assert.equal(startsIn(folder), 1, 'asked once, ahead');
  assert.equal(computerNameOf({ platform: 'darwin', rules }), 'Work Mac', 'the read takes the answer asked ahead');
  assert.equal(startsIn(folder), 1, 'and starts nothing of its own');
  assert.equal(computerNameOf({ platform: 'darwin', rules }), 'Work Mac');
  assert.equal(startsIn(folder), 2, 'a later read asks again');
});

test('a read asked ahead names the read after it only when it found nothing (the key, when no sign-in was kept)', async () => {
  const folder = tempFolder(join(tmpdir(), 'example-ahead-'));
  const note = word => ['/bin/sh', ['-c', `echo ${word} >> '${join(folder, 'starts')}'`]];
  const missing = ['/bin/sh', ['-c', `echo grant >> '${join(folder, 'starts')}'; exit 44`]];
  await readAhead([[...missing, found => (found.status === 0 ? null : note('key'))]]);
  assert.deepEqual(readFileSync(join(folder, 'starts'), 'utf8').split('\n').filter(Boolean), ['grant', 'key']);
  const kept = ['/bin/sh', ['-c', `echo grant2 >> '${join(folder, 'starts')}'`]];
  await readAhead([[...kept, found => (found.status === 0 ? null : note('key2'))]]);
  assert.deepEqual(readFileSync(join(folder, 'starts'), 'utf8').split('\n').filter(Boolean), ['grant', 'key', 'grant2'], 'a sign-in found asks no key');
});

test('the engine socket request is made by the app node given, with the pass on its standard input', async () => {
  const added = [];
  const server = createServer((request, response) => { added.push(request.headers.authorization); response.writeHead(200, { 'content-type': 'application/json' }).end('{"person":"person-1","added":true}'); });
  const socket = join(tempFolder(join(tmpdir(), 'td-')), 's');
  await new Promise(resolve => server.listen(socket, resolve));
  try {
    // process.execPath stands in for the app's node: another node process makes the request.
    assert.deepEqual(await addPersonHere({ socket, bearer: KEY, runtime: process.execPath }), { person: 'person-1', added: true });
    assert.deepEqual(added, [`Bearer ${KEY}`]);
    assert.deepEqual(await addPersonHere({ socket, bearer: KEY, runtime: null }), { person: 'person-1', added: true }, 'under the app node itself it asks directly');
  } finally { server.close(); }
  await assert.rejects(addPersonHere({ socket: join(tmpdir(), 'no-such-socket-here'), bearer: KEY, runtime: process.execPath }),
    error => error.message === settings.words.not_running, 'an engine that does not answer is said as before');
});

test('a change of kept state is made in this process when its node has SQLite without a flag', () => {
  if (!sqliteHere()) return;
  const state = stateOf({ home: tempFolder(join(tmpdir(), 'example-state-')) });
  // No node may be started for it: the helper path is the only one that starts one.
  const before = process.execPath;
  Object.defineProperty(process, 'execPath', { value: '/nonexistent/node', configurable: true });
  try {
    assert.equal(state.untilOf('k1', () => 1234), 1234);
    assert.equal(state.untilOf('k1', () => 9999), 1234, 'kept, and read back');
  } finally { Object.defineProperty(process, 'execPath', { value: before, configurable: true }); }
});
