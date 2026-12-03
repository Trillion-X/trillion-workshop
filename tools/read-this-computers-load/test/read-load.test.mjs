// The load sampler answers the engine (Dec 3 2026): its row is a container row the engine runs, not a hand-back, and its
// program reads what a contained run on a Mac may read. Until then the row was `on-your-computer`, which the engine answers
// with how to run it and no result, so every workflow:sample-this-computers-load run failed with "gave no answer"; and the
// program started /bin/ps, which is set-user-id root and refused inside the run's sandbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';

const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const [row] = card.records.map(record => record.payload);
const program = fileURLToPath(new URL('../do-work/read-load.py', import.meta.url));
const onMac = process.platform === 'darwin';

test('the row is one the engine runs and answers, with the computer it runs on filled in, never a hand-back', () => {
  assert.equal(row.id, 'tool:read-this-computers-load');
  assert.equal(row.invoke.kind, 'container');
  assert.deepEqual(row.invoke.run, ['python3', '-I', '/opt/read-this-computers-load/do-work/read-load.py']);
  assert.deepEqual(row.invoke.stdin, { computer: { fill: { from: 'computer' } } });
  assert.deepEqual(row.invoke.files.package_files, [{ package: 'read-this-computers-load', paths: ['do-work'], at: '/opt/read-this-computers-load' }]);
  assert.equal(row.invoke.stdout, 'json');
  assert.equal(row.invoke.may_reach, undefined, 'it reaches nothing');
  assert.equal(row.result_selector, '$');
});

// What a container run on a Mac may do (trillion-rust crates/computer-sandbox-sbpl/computer-capabilities.json `reads`):
// everything but read, then read only the system folders, its own program and the files it was given.
function containedProfile(folders) {
  const quoted = folders.map(folder => `(subpath "${folder}")`).join(' ');
  return [
    '(version 1)', '(allow default)', '(deny network*)', '(deny file-read*)', '(allow file-read-metadata)',
    '(allow file-read* (literal "/") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/System") (subpath "/private/var/db/dyld") (subpath "/dev") (literal "/private/etc/localtime") (subpath "/private/var/db/timezone"))',
    '(allow file-read* (subpath "/bin") (subpath "/usr/bin"))',
    `(allow file-read* ${quoted})`,
  ].join('\n');
}

function python() {
  const found = spawnSync('python3', ['-I', '-c', 'import os, sys; print(os.path.realpath(sys.executable)); print(os.path.realpath(sys.base_prefix))'], { encoding: 'utf8' });
  assert.equal(found.status, 0, found.stderr);
  const [executable, prefix] = found.stdout.trim().split('\n');
  return { executable, prefix };
}

function sample(request, { contained }) {
  const { executable, prefix } = python();
  const args = ['-I', program];
  let command = executable;
  let argv = args;
  if (contained) {
    const folder = tempFolder(join(tmpdir(), 'read-load-'));
    const profile = join(folder, 'contained.sb');
    writeFileSync(profile, containedProfile([prefix, realpathSync(fileURLToPath(new URL('../do-work', import.meta.url)))]));
    command = '/usr/bin/sandbox-exec';
    argv = ['-f', profile, executable, ...args];
  }
  return spawnSync(command, argv, { input: JSON.stringify(request), encoding: 'utf8', timeout: 60_000 });
}

test('inside the boundary a Mac container run has, it answers one line of the row\'s output shape, naming the computer by its label', { skip: !onMac && 'macOS only' }, () => {
  const ran = sample({ computer: { id: 'f0f0f0f0f0f0f0f0', label: 'A Mac' } }, { contained: true });
  assert.equal(ran.status, 0, ran.stderr);
  const lines = ran.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const answer = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(answer).sort(), [...row.output_schema.required].sort());
  assert.equal(answer.host, 'A Mac');
  assert.ok(Number.isInteger(answer.cores) && answer.cores > 0);
  assert.ok(typeof answer.load_1m === 'number' && answer.load_1m >= 0);
  assert.ok(answer.memory_pressure_free_pct === null || (Number.isInteger(answer.memory_pressure_free_pct) && answer.memory_pressure_free_pct <= 100));
  assert.ok(Array.isArray(answer.top_cpu_names) && answer.top_cpu_names.length <= 5);
  assert.ok(answer.top_cpu_names.every(name => typeof name === 'string' && name.length > 0 && !name.includes('/')), 'names only, no paths');
  assert.ok(!Number.isNaN(Date.parse(answer.read_at)));
});

test('a computer with no label is named by its id; a request naming no computer is refused, not answered with a made-up host', { skip: !onMac && 'macOS only' }, () => {
  const unlabelled = sample({ computer: { id: 'f0f0f0f0f0f0f0f0', label: null } }, { contained: false });
  assert.equal(unlabelled.status, 0, unlabelled.stderr);
  assert.equal(JSON.parse(unlabelled.stdout).host, 'f0f0f0f0f0f0f0f0');
  for (const request of [{}, { computer: {} }, { computer: 'a Mac' }]) {
    const refused = sample(request, { contained: false });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stdout + refused.stderr, /names no computer/);
  }
});
