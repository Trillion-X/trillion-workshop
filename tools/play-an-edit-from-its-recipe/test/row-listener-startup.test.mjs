import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const python = process.env.PLAY_AN_EDIT_PYTHON || 'python3';
const actual = fileURLToPath(new URL('../do-work/listen-for-row-changes.py', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/listener-owned-connector.py', import.meta.url));
const moduleUrl = new URL('../do-work/row-listener.mjs', import.meta.url).href;
const secret = 'must-not-be-reported';
const records = path => { try { return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };

test('the actual Python listener uses the held connector, commits LISTEN, emits notifications and closes without printing connection details', () => {
  const folder = mkdtempSync(join(tmpdir(), 'listener-python-'));
  try {
    const record = join(folder, 'calls.jsonl');
    const child = spawnSync(python, ['-I', fixture, actual, 'notify-then-disconnect', record], { input: '', encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 1);
    assert.deepEqual(child.stdout.trim().split('\n').map(JSON.parse), [{ listening: true }, { channel: 'row_changes', payload: '4112' }]);
    assert.match(child.stderr, /connection was lost: DriverError/);
    assert.equal((child.stdout + child.stderr).includes(secret), false);
    const rows = records(record);
    assert.equal(rows[0].connect_name, 'fixture_client-connection');
    assert.deepEqual(rows.filter(row => row.sql).map(row => row.sql), ['SET idle_session_timeout = 0', 'LISTEN row_changes']);
    assert.ok(rows.filter(row => 'wait_seconds' in row).every(row => row.wait_seconds === 30), 'each wait wakes to look for its parent');
    assert.equal(rows.find(row => row.committed)?.committed, true);
    assert.equal(rows.find(row => row.closed)?.closed, true);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('a listener whose parent is gone ends cleanly and closes its session, so a session without an idle limit is never orphaned', () => {
  const folder = mkdtempSync(join(tmpdir(), 'listener-parent-'));
  try {
    const record = join(folder, 'calls.jsonl');
    const child = spawnSync(python, ['-I', fixture, actual, 'parent-gone', record], { input: '', encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(child.stdout.trim().split('\n').map(JSON.parse), [{ listening: true }]);
    const rows = records(record);
    assert.equal(rows.find(row => row.closed)?.closed, true);
    assert.equal(rows.find(row => 'exit_code' in row)?.exit_code, 0);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('unavailable credentials, refused LISTEN and invalid names never announce a live listener or disclose driver text', () => {
  const folder = mkdtempSync(join(tmpdir(), 'listener-refusal-'));
  try {
    for (const [scenario, status, reason] of [['not-held', 3, /not held:/], ['read-failed', 2, /could not ask the vault:/],
      ['listen-refused', 1, /DriverError/], ['commit-refused', 1, /DriverError/], ['bad-database', 2, /both plain names/], ['bad-channel', 2, /both plain names/]]) {
      const record = join(folder, `${scenario}.jsonl`);
      const child = spawnSync(python, ['-I', fixture, actual, scenario, record], { input: '', encoding: 'utf8', timeout: 5000 });
      assert.equal(child.status, status, scenario);
      assert.equal(child.stdout, '', scenario);
      assert.match(child.stderr, reason, scenario);
      assert.equal((child.stdout + child.stderr).includes(secret), false, scenario);
      if (scenario.startsWith('bad-')) assert.equal(records(record).some(row => row.connect_name), false);
      if (scenario.endsWith('-refused')) assert.equal(records(record).find(row => row.closed)?.closed, true);
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('the listener loads the real packaged SQL connector under isolated Python without consulting a pg_service file', () => {
  const script = `
import json, runpy, sys, types
driver = types.ModuleType('psycopg2')
driver.Error = RuntimeError
sys.modules['psycopg2'] = driver
listener = runpy.run_path(sys.argv[1], run_name='listener_import_check')
assert listener['connect'].__module__ == 'sql_here'
code = listener['main']([sys.argv[1], 'invalid database'])
assert code == 2
print(json.dumps({'sql_connector_imported': True, 'invalid_name_refused': True}))
`;
  const child = spawnSync(python, ['-I', '-c', script, actual], { input: '', encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { sql_connector_imported: true, invalid_name_refused: true });
});

test('the actual JS starter launches the Python listener without a second credential pipe, reconnects, and stop prevents another launch', () => {
  const folder = mkdtempSync(join(tmpdir(), 'listener-launch-'));
  try {
    const record = join(folder, 'calls.jsonl');
    const launcher = join(folder, 'python-for-listener');
    const pythonPath = execFileSync(python, ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
    const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(launcher, `#!/bin/sh\nexec ${quote(pythonPath)} -I ${quote(fixture)} ${quote(actual)} reconnect ${quote(record)} "$@"\n`, { mode: 0o755 });
    const script = `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      const { listenForRows } = await import(${JSON.stringify(moduleUrl)});
      const events = []; let opens = 0; let listener;
      const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { listener?.stop(); reject(new Error('listener did not reconnect')); }, 5000);
        listener = listenForRows({ database: 'fixture_client', onOpen() {
          events.push('open'); opens += 1;
          if (opens === 2) { listener.stop(); clearTimeout(timer); setTimeout(resolve, 1200); }
        }, onNotify(position) { events.push(position); }, onTrouble(error) { events.push(error.message); } });
      });
      await done;
      const rows = readFileSync(${JSON.stringify(record)}, 'utf8').trim().split('\\n').map(JSON.parse);
      const children = rows.filter(row => row.started);
      assert.equal(children.length, 2);
      assert.equal(events.filter(item => item === 'open').length, 2);
      assert.ok(events.includes(4112));
      assert.ok(events.some(item => typeof item === 'string' && item.includes('connection was lost: DriverError')));
      assert.equal(events.some(item => String(item).includes(${JSON.stringify(secret)})), false);
      for (const child of children) {
        assert.deepEqual(child.argv, ['-I', ${JSON.stringify(actual)}, 'fixture_client', 'row_changes']);
        assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
      }
      process.stdout.write(JSON.stringify({ opens, notifications: events.filter(Number.isInteger), children: children.length, stopped: true }));
    `;
    const env = { ...process.env, PLAY_AN_EDIT_PYTHON: launcher, READ_A_HELD_VALUE: '/this-forbidden-old-reader-must-not-run' };
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 8000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { opens: 2, notifications: [4112], children: 2, stopped: true });
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('a missing Python launcher is a recoverable listener failure and stop cancels its retry', () => {
  const script = `
    import assert from 'node:assert/strict';
    const { listenForRows } = await import(${JSON.stringify(moduleUrl)});
    let failures = 0; let listener;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { listener?.stop(); reject(new Error('missing launcher was not reported')); }, 3000);
      listener = listenForRows({ database: 'fixture_client', onOpen() { reject(new Error('missing launcher opened')); }, onNotify() {}, onTrouble(error) {
        failures += 1; assert.match(error.message, /ENOENT/); listener.stop(); clearTimeout(timer); setTimeout(resolve, 1200);
      } });
    });
    assert.equal(failures, 1);
    process.stdout.write(JSON.stringify({ failures, stopped: true }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, PLAY_AN_EDIT_PYTHON: '/this-python-does-not-exist' }, encoding: 'utf8', timeout: 6000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { failures: 1, stopped: true });
});
