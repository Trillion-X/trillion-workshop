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
const onLinux = process.platform === 'linux';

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

test('a computer with no label is named by its id; a request naming no computer is refused, not answered with a made-up host', { skip: !onMac && !onLinux && 'macOS or Linux only' }, () => {
  const unlabelled = sample({ computer: { id: 'f0f0f0f0f0f0f0f0', label: null } }, { contained: false });
  assert.equal(unlabelled.status, 0, unlabelled.stderr);
  assert.equal(JSON.parse(unlabelled.stdout).host, 'f0f0f0f0f0f0f0f0');
  for (const request of [{}, { computer: {} }, { computer: 'a Mac' }]) {
    const refused = sample(request, { contained: false });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stdout + refused.stderr, /names no computer/);
  }
});

test('Linux answers an actual sample without loading a Darwin library and keeps Linux memory distinct from pressure', { skip: !onLinux && 'Linux only' }, () => {
  const ran = sample({ computer: { id: 'linux-test', label: 'A Linux computer' } }, { contained: false });
  assert.equal(ran.status, 0, ran.stderr);
  const lines = ran.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const answer = JSON.parse(lines[0]);
  assert.equal(answer.host, 'A Linux computer');
  assert.equal(answer.memory_pressure_free_pct, null);
  assert.ok(Number.isInteger(answer.cores) && answer.cores > 0);
  assert.ok(answer.load_1m >= 0);
  assert.ok(Array.isArray(answer.top_cpu_names) && answer.top_cpu_names.length <= 5);
  assert.ok(answer.top_cpu_names.every(name => typeof name === 'string' && name.length > 0 && !name.includes('/')));
  assert.ok(!Number.isNaN(Date.parse(answer.read_at)));
  for (const key of ['memory_total_bytes', 'memory_available_bytes']) {
    assert.ok(answer[key] === null || Number.isInteger(answer[key]) && answer[key] >= 0);
  }
  assert.ok(answer.memory_total_bytes === null || answer.memory_available_bytes === null || answer.memory_available_bytes <= answer.memory_total_bytes);
  assert.ok(answer.cpu_busy_pct === null || answer.cpu_busy_pct >= 0 && answer.cpu_busy_pct <= 100);
});

test('Linux process sampling handles process names, exits, reused ids and missing measurements without leaking handles', () => {
  const checked = spawnSync('python3', ['-I', '-c', `
import importlib.util, os, pathlib, sys, tempfile
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('load_sampler', sys.argv[1])
sampler = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sampler)
with tempfile.TemporaryDirectory() as temporary:
    root = pathlib.Path(temporary)
    pid = os.getpid() + 10000
    folder = root / str(pid)
    folder.mkdir()
    fields = ['S'] + ['0'] * 19
    fields[11], fields[12], fields[19] = '14', '6', '100'
    (folder / 'stat').write_text(str(pid) + ' (worker ) with spaces) ' + ' '.join(fields))
    (root / str(pid + 1)).mkdir()  # Exited before its stat was read.
    (root / str(pid + 2)).mkdir()
    (root / str(pid + 2) / 'stat').write_text('incomplete')
    with patch('builtins.open', side_effect=PermissionError(13, 'Permission denied')):
        try:
            sampler.linux_cpu_times(temporary)
        except PermissionError:
            pass
        else:
            raise AssertionError('Unreadable process files must not appear as an empty measurement')
    before = sampler.linux_cpu_times(temporary)
    assert before == {pid: ('worker ) with spaces', 20, 100)}, before
    assert sampler.ranked_cpu_names(before, {pid: ('another', 1000, 101)}) == []
    assert sampler.ranked_cpu_names(before, {pid: ('decreased', 19, 100)}) == []
    assert sampler.ranked_cpu_names(before, {pid: ('worker ) with spaces', 24, 100)}) == ['worker ) with spaces']
    assert sampler.ranked_cpu_names(before, {}) == []
    assert sampler.linux_memory(temporary) == {'memory_total_bytes': None, 'memory_available_bytes': None}
    (root / 'meminfo').write_text('MemTotal: 8000 kB\\nMemFree: 3000 kB\\n')
    assert sampler.linux_memory(temporary) == {'memory_total_bytes': 8192000, 'memory_available_bytes': None}
    (root / 'meminfo').write_text('MemTotal: 8000 kB\\nMemAvailable: 5000 kB\\n')
    assert sampler.linux_memory(temporary) == {'memory_total_bytes': 8192000, 'memory_available_bytes': 5120000}
    (root / 'stat').write_text('cpu 10 20 30 40 50 60 70 80 90 100\\n')
    assert sampler.linux_cpu_total(temporary) == (360, 90)  # Guest fields are not counted twice.
    assert sampler.cpu_busy_pct((360, 90), (460, 115)) == 75.0
    assert sampler.cpu_busy_pct(None, (460, 115)) is None
    assert sampler.cpu_busy_pct((360, 90), (360, 90)) is None
    assert sampler.cpu_busy_pct((360, 90), (460, 89)) is None
    assert sampler.cpu_busy_pct((360, 90), (460, 191)) is None
    (root / 'stat').write_text('incomplete')
    assert sampler.linux_cpu_total(temporary) is None
    if os.path.isdir('/proc/self/fd'):
        count = len(os.listdir('/proc/self/fd'))
        for unused in range(100):
            sampler.linux_cpu_times(temporary)
            sampler.linux_memory(temporary)
        assert len(os.listdir('/proc/self/fd')) == count
    try:
        sampler.linux_cpu_times(str(root / 'absent'))
    except OSError:
        pass
    else:
        raise AssertionError('An unreadable process table must not report an empty successful sample')
`, program], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});


test('denied Linux process accounting stays explicitly unavailable while aggregate measurements still answer', { skip: !onLinux && 'Linux only' }, () => {
  const checked = spawnSync('python3', ['-I', '-c', `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('load_sampler', sys.argv[1])
sampler = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sampler)
def denied():
    raise PermissionError(13, 'Permission denied')
sampler.linux_cpu_times = denied
sampler.SAMPLE_SECONDS = 0.02
answer = sampler.sample_cpu()
assert answer['top_cpu_names'] is None
assert 'Permission denied' in answer['top_cpu_names_unavailable']
assert 'cpu_busy_pct' in answer
assert answer['cpu_busy_pct'] is None or 0 <= answer['cpu_busy_pct'] <= 100
`, program], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});
