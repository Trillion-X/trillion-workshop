import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { INIT_ROWS, installInit, installUnit, planUnit, removeInit, removeUnit, renderInit, selectInit } from '../do-work/install-init.mjs';

const values = { label: 'example-carrier', command: ['/opt/example/bin/program', '--config', '/opt/ex ample/a&b.toml'], home: '/home/example', uid: 501, user: 'example', state: '/var/example', log_file: '/var/example/example.log', description: 'Carries an example', image: 'registry.example.test/example:1' };

test('every shipped init row renders a file and steps for its kind of computer', () => {
  const by = Object.fromEntries(INIT_ROWS.map(row => [row.id, renderInit(row, values)]));
  assert.equal(by['launchd-user-agent'].path, '/home/example/Library/LaunchAgents/example-carrier.plist');
  assert.match(by['launchd-user-agent'].text, /<string>\/opt\/ex ample\/a&amp;b\.toml<\/string>/);
  assert.deepEqual(by['launchd-user-agent'].load, [['/bin/launchctl', 'bootstrap', 'gui/501', '/home/example/Library/LaunchAgents/example-carrier.plist']]);
  assert.equal(by['launchd-system-daemon'].path, '/Library/LaunchDaemons/example-carrier.plist');
  assert.match(by['systemd-user-unit'].text, /ExecStart="\/opt\/example\/bin\/program" "--config" "\/opt\/ex ample\/a&b\.toml"/);
  assert.match(by['systemd-user-unit'].text, /WantedBy=default\.target/);
  assert.match(by['systemd-system-unit'].text, /User=example/);
  assert.equal(by['systemd-system-unit'].path, '/etc/systemd/system/example-carrier.service');
  assert.match(by['quadlet-container'].text, /Image=registry\.example\.test\/example:1/);
  assert.match(by['startup-task'].text, /<Command>\/opt\/example\/bin\/program<\/Command><Arguments>"--config" "\/opt\/ex ample\/a&amp;b\.toml"<\/Arguments>/);
  assert.deepEqual(by['startup-task'].load.at(-1), ['schtasks', '/Run', '/TN', 'example-carrier']);
});

test('a row is chosen by what the computer is and the scope asked for', () => {
  assert.equal(selectInit(INIT_ROWS, { platform: 'darwin', arch: 'arm64' }, 'user').id, 'launchd-user-agent');
  assert.equal(selectInit(INIT_ROWS, { platform: 'darwin', arch: 'arm64' }, 'system').id, 'launchd-system-daemon');
  assert.equal(selectInit(INIT_ROWS, { platform: 'linux', arch: 'x64' }, 'user').id, 'systemd-user-unit');
  assert.equal(selectInit(INIT_ROWS, { platform: 'linux', arch: 'x64' }, 'container').id, 'quadlet-container');
  assert.equal(selectInit(INIT_ROWS, { platform: 'win32', arch: 'x64' }, 'system').id, 'startup-task');
  assert.throws(() => selectInit(INIT_ROWS, { platform: 'plan9' }, 'user'), /no init row/);
});

test('a row that needs a value the request lacks, or a command that is not an argv, is refused', () => {
  const quadlet = INIT_ROWS.find(row => row.id === 'quadlet-container');
  const { image, ...without } = values;
  assert.throws(() => renderInit(quadlet, without), /needs image/);
  assert.throws(() => renderInit(INIT_ROWS[0], { ...values, command: 'a string' }), /needs command/);
  assert.throws(() => renderInit({ ...INIT_ROWS[0], text: 'x {unknown_field}' }, values), /needs unknown_field/);
});

test('a synthetic init row works with no code change: file written, old unloaded, waited on, new loaded', t => {
  const dir = tempFolder(join(tmpdir(), 'init-row-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = { id: 'synthetic-init', scope: 'user', match: { platform: 'made-up' }, text: 'run={command} as {label}\n', file: `${dir}/{label}.conf`, mode: '0600', unload: [['stop-it', '{label}']], absent: 'nothing runs', gone: ['is-it-there', '{label}'], gone_within_ms: 1000, load: [['start-it', '{file}']] };
  const calls = []; let there = 2;
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'is-it-there' && --there < 0) throw new Error('gone');
  };
  const done = installInit(row, { label: 'synthetic', command: ['/bin/x', 'a b'] }, { run, pause: () => {} });
  assert.equal(readFileSync(`${dir}/synthetic.conf`, 'utf8'), 'run=/bin/x a b as synthetic\n');
  assert.deepEqual(calls, [['stop-it', 'synthetic'], ['is-it-there', 'synthetic'], ['is-it-there', 'synthetic'], ['is-it-there', 'synthetic'], ['start-it', `${dir}/synthetic.conf`]]);
  assert.equal(done.replaced, true);
  // nothing running: the refusal the row names is not an error, and nothing is waited on
  const first = [];
  const refused = installInit(row, { label: 'synthetic', command: ['/bin/x'] }, { run: (command, args) => { first.push(command); if (command === 'stop-it') throw Object.assign(new Error('failed'), { stderr: 'nothing runs here' }); }, pause: () => {} });
  assert.deepEqual(first, ['stop-it', 'start-it']); assert.equal(refused.replaced, false);
  // any other refusal is an error
  assert.throws(() => installInit(row, { label: 'synthetic', command: ['/bin/x'] }, { run: command => { if (command === 'stop-it') throw Object.assign(new Error('boom'), { stderr: 'permission denied' }); }, pause: () => {} }), /boom/);
  removeInit(row, { label: 'synthetic', command: ['/bin/x'] }, { run: command => { if (command === 'is-it-there') throw new Error('gone'); }, pause: () => {} });
  assert.equal(existsSync(`${dir}/synthetic.conf`), false);
});

test('a unit a computer row names is planned with nothing written, then installed with its files and removed with them', t => {
  const dir = tempFolder(join(tmpdir(), 'init-unit-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const unit = { label: 'example.unit', scope: 'user', command: ['/usr/bin/env', `HOME=${dir}`, '/bin/program', '--a'], values: { home: dir, uid: 501, log_file: `${dir}/unit.log` }, files: [{ path: `${dir}/state/settings.json`, text: '{"a":1}\n' }] };
  const have = { platform: 'darwin', arch: 'arm64' };
  const plan = planUnit(unit, { have });
  assert.equal(plan.init, 'launchd-user-agent');
  assert.equal(plan.definition, `${dir}/Library/LaunchAgents/example.unit.plist`);
  assert.match(plan.text, /<string>\/usr\/bin\/env<\/string><string>HOME=/);
  assert.deepEqual(plan.load, [['/bin/launchctl', 'bootstrap', 'gui/501', plan.definition]]);
  assert.deepEqual(plan.files, [{ path: `${dir}/state/settings.json`, mode: '0600', text: '{"a":1}\n' }]);
  assert.equal(existsSync(plan.definition), false);
  assert.equal(existsSync(`${dir}/state/settings.json`), false);
  const calls = [];
  const run = (command, args) => { calls.push([command, ...args]); if (args[0] === 'bootout') throw Object.assign(new Error('x'), { stderr: 'Could not find service' }); };
  installUnit(unit, { have, run, pause: () => {} });
  assert.equal(readFileSync(`${dir}/state/settings.json`, 'utf8'), '{"a":1}\n');
  assert.equal(readFileSync(plan.definition, 'utf8'), plan.text);
  assert.deepEqual(calls.at(-1), plan.load[0]);
  removeUnit(unit, { have, run, pause: () => {} });
  assert.equal(existsSync(plan.definition), false);
  assert.equal(existsSync(`${dir}/state/settings.json`), false);
  assert.throws(() => planUnit({ ...unit, label: 'Bad Label' }, { have }), /lowercase/);
  assert.throws(() => planUnit({ ...unit, files: [{ path: 'x' }] }, { have }), /each file/);
});

test('the command line plans a unit given on standard input', () => {
  const unit = { label: 'example.unit', scope: 'user', command: ['/bin/program'], values: { home: '/home/example', uid: 501, log_file: '/tmp/x.log' } };
  const planned = JSON.parse(execFileSync(process.execPath, [new URL('../do-work/install-init.mjs', import.meta.url).pathname, 'plan'], { input: JSON.stringify(unit), encoding: 'utf8' }));
  assert.equal(planned.init, selectInit(INIT_ROWS, { platform: process.platform, arch: process.arch }, 'user').id);
  assert.match(planned.definition, /example\.unit/);
  assert.ok(planned.load.length > 0);
});

test('a unit that names no command only keeps its files: no init row, nothing loaded, removed with them', t => {
  const dir = tempFolder(join(tmpdir(), 'init-files-only-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const unit = { label: 'keep-spotlight-out.of-work', scope: 'user', files: [{ path: `${dir}/work/.metadata_never_index`, text: '', mode: '0644' }] };
  const calls = [];
  assert.deepEqual(planUnit(unit, { have: { platform: 'made-up' } }), { init: null, files: [{ path: `${dir}/work/.metadata_never_index`, mode: '0644', text: '' }] });
  assert.equal(existsSync(`${dir}/work/.metadata_never_index`), false);
  const done = installUnit(unit, { have: { platform: 'made-up' }, run: (...call) => calls.push(call) });
  assert.deepEqual(done, { init: null, files: [`${dir}/work/.metadata_never_index`] });
  assert.equal(readFileSync(`${dir}/work/.metadata_never_index`, 'utf8'), '');
  assert.deepEqual(calls, []);
  removeUnit(unit, { have: { platform: 'made-up' }, run: (...call) => calls.push(call) });
  assert.equal(existsSync(`${dir}/work/.metadata_never_index`), false);
  assert.throws(() => installUnit({ label: 'Bad', scope: 'user', files: [] }), /label/);
});
