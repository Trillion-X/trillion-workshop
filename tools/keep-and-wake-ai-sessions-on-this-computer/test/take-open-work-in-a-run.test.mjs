// test/take-open-work-in-a-run.test.mjs
// The taker as a run the engine keeps (harness/take-open-work-in-a-run.mjs, tool:take-given-tasks-on-this-computer): the
// settings it is given are written where the taker reads them, with only its three holes filled, and the row that starts
// it names what the wake needs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { FIRST_LOGIN_FD, keepRunSettings, keepSettingsOnly, missingLogins, mountedLogins, runSettings, runValues } from '../harness/take-open-work-in-a-run.mjs';
// Headroom always met.
const OPEN = { most_load_per_core: Infinity, least_free_memory_bytes: 0 };

const VALUES = { granted_program: '/Programs/the-ai', granted_work: '/Work', kept_home: '/Kept' };

test('only {granted_program}, {granted_work} and {kept_home} are filled, at any depth; every other hole is left for the taker', () => {
  const settings = {
    computer_name: 'A computer',
    working_folder: '{granted_work}',
    ais: [{ id: 'claude', command: ['{granted_program}', '-p', '{prompt}'] }],
    state: { note: '{kept_home}/notes and {program} stay {program}' },
    work_mcp: null,
    headroom: OPEN,
  };
  assert.deepEqual(runSettings(settings, VALUES), {
    computer_name: 'A computer',
    working_folder: '/Work',
    ais: [{ id: 'claude', command: ['/Programs/the-ai', '-p', '{prompt}'] }],
    state: { note: '/Kept/notes and {program} stay {program}' },
    work_mcp: null,
    headroom: OPEN,
  });
});

test('the three values come from the run\'s own flags, and a missing one is named', () => {
  assert.deepEqual(runValues(['--home', '/Kept', '--program', '/Programs/the-ai', '--work', '/Work']), VALUES);
  assert.throws(() => runValues(['--home', '/Kept', '--program', '/Programs/the-ai']), /--work/);
  assert.throws(() => runValues(['--home', '', '--program', 'x', '--work', 'y']), /--home/);
});

test('the retired direct settings exports refuse without creating the old folder', () => {
  const home = tempFolder(join(tmpdir(), 'retired-taker-writer-'));
  const folder = join(home, '.trillion', 'take-open-work');
  assert.throws(() => keepRunSettings({computer_name:'fixture'},home), {code:'retired_task_taker'});
  assert.throws(() => keepSettingsOnly({settings:{computer_name:'fixture'},expected_sha256:'0'.repeat(64)},home), {code:'retired_task_taker'});
  assert.equal(existsSync(folder), false);
});

test('dedicated task taker and its wake are no longer offered; other harness tools remain', () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const ids = rows.records.map(r => r.payload.id);
  assert.ok(!ids.includes('tool:take-given-tasks-on-this-computer'));
  for (const id of ['tool:manage-harness','tool:find-stopped-ai-chats-on-this-computer','tool:connect-an-ai-app-on-this-computer-to-my-account']) assert.ok(ids.includes(id));
  const helper = JSON.parse(readFileSync(new URL('../harness/wake-sessions.json', import.meta.url), 'utf8'));
  assert.ok(!helper.handlers.includes('./wake-handlers/take-open-work.mjs'));
  assert.ok(helper.handlers.includes('./wake-handlers/keep-every-message.mjs'));
});

test('each login the run was handed is read once from its own descriptor, and a pooled login it was not handed is named', () => {
  const read = [];
  const descriptors = { [FIRST_LOGIN_FD]: 'value-a\n', [FIRST_LOGIN_FD + 1]: 'value-b' };
  const logins = mountedLogins([{ name: 'login-a' }, { name: 'login-b' }], fd => { read.push(fd); return descriptors[fd]; });
  assert.deepEqual(logins, { 'login-a': 'value-a', 'login-b': 'value-b' });
  assert.deepEqual(read, [5, 6]);
  assert.deepEqual(mountedLogins(undefined), {});
  assert.throws(() => mountedLogins([{ name: 'login-a' }, { name: 'login-c' }], descriptor => (descriptor === FIRST_LOGIN_FD ? 'value-a' : '')), /login-c on descriptor 6/);
  assert.throws(() => mountedLogins([{}], () => 'x'), /names no vault value/);
  const settings = { ai_auth: { claude: { claude_token_names: ['login-a', 'login-z'] }, codex: { codex_login: 'login-b' } } };
  assert.deepEqual(missingLogins(settings, ['login-a', 'login-b']), ['login-z']);
  assert.deepEqual(missingLogins({}, []), []);
});


// The legacy pass imports remain only to reject stale callers, including direct imports.
import takeOpenWork, { recoverOwnedRuns, runPass, takeOpenWorkPass } from '../harness/take-open-work.mjs';
import { runTriage } from '../harness/triage-open-work.mjs';
for (const [name, route] of Object.entries({ takeOpenWork, recoverOwnedRuns, runPass, takeOpenWorkPass, runTriage })) {
  test(`retired ${name} refuses before reading caller data or changing anything`, async () => {
    let reads = 0;
    const input = new Proxy({}, { get() { reads++; throw new Error('unexpected read'); } });
    await assert.rejects(route(input), /Dedicated task taker retired/);
    assert.equal(reads, 0);
  });
}
