// test/native-screen-reader.test.mjs
// The native reader (native/screen-reader.swift): one long-lived program answers reads in the driver script's shape,
// finds one control by role and name, and pushes a change the moment an app announces it, with nobody asking. The
// change is made in a stand-in app (test/stand-in-window.swift: no Dock icon, its window off every display), so no app
// the person uses changes. Runs on a Mac that can build Swift; drive-the-screen.mjs reads through it once it is built.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { nativeReader } from '../read-data/native-reader.mjs';
import { driverProgram, screenSettings } from '../read-data/drive-the-screen.mjs';

const NATIVE = fileURLToPath(new URL('../native/', import.meta.url));
const SETTINGS = fileURLToPath(new URL('../read-data/drive-the-screen.json', import.meta.url));
const canBuild = process.platform === 'darwin' && existsSync('/usr/bin/swiftc') && spawnSync('/usr/bin/swiftc', ['--version']).status === 0;
const onMac = { skip: !canBuild && 'needs a Mac with swiftc' };

const build = () => execFileSync(`${NATIVE}build-the-screen-reader.sh`, { encoding: 'utf8' }).trim();
const standIn = () => {
  const program = `${NATIVE}built/stand-in-window`;
  execFileSync('/usr/bin/swiftc', ['-O', '-o', program, fileURLToPath(new URL('./stand-in-window.swift', import.meta.url))]);
  return program;
};

test('the settings name the native reader and the Electron switch as rows', () => {
  const settings = screenSettings();
  assert.equal(settings.native_reader.program, '../native/built/screen-reader');
  const electron = settings.app_accessibility.rows.find(row => row.id === 'electron');
  assert.deepEqual(electron.set, { AXManualAccessibility: true });
  assert.match(readFileSync(`${NATIVE}screen-reader.swift`, 'utf8'), /AXObserverCreate/);
});

test('a Mac without the built reader reads through the driver script', () => {
  const program = driverProgram({ ...screenSettings(), native_reader: { program: '../native/built/not-built-here' } });
  assert.equal(typeof program, 'function');
  assert.equal(nativeReader('/nowhere/screen-reader', SETTINGS), null);
});

test('the native reader answers a read in the driver script shape and refuses an unknown command in words', onMac, async () => {
  const reader = nativeReader(build(), SETTINGS);
  try {
    const read = await reader.ask({ command: 'read', max_nodes: 3 });
    assert.deepEqual(Object.keys(read).filter(key => key !== 'ms').sort(), ['app', 'displays', 'elements', 'frontmost', 'readiness', 'secure_input', 'truncated']);
    assert.ok(read.elements.length <= 3);
    const missing = await reader.ask({ command: 'read', app: 'no app is called this' });
    assert.deepEqual(missing.app, {});
    await assert.rejects(reader.ask({ command: 'fly' }), /Unknown command fly/);
  } finally { reader.stop(); }
});

test('one control is found by role and name, again from memory, and a change is pushed with nobody asking', onMac, async () => {
  const window = spawn(standIn(), ['20'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = Number(await new Promise(resolve => window.stdout.once('data', chunk => resolve(String(chunk).trim()))));
  const reader = nativeReader(build(), SETTINGS);
  try {
    const target = { pid, role: 'AXTextField', name: 'stand-in field' };
    const first = await reader.ask({ command: 'find', ...target });
    assert.equal(first.from, 'search');
    assert.equal(first.found.role, 'AXTextField');
    const again = await reader.ask({ command: 'find', ...target });
    assert.equal(again.from, 'remembered');
    assert.ok(again.ms < 20, `a remembered control is read in under 20 ms (${again.ms})`);

    const watching = await reader.ask({ command: 'watch', pid, notifications: ['AXValueChanged'] });
    assert.deepEqual(watching.watching, ['AXValueChanged']);
    const heard = new Promise(resolve => { const stop = reader.onPush(push => { stop(); resolve({ ...push, arrived_at_ms: Date.now() }); }); });
    const done = await reader.ask({ command: 'set', ...target, value: 'changed' });
    const push = await heard;
    assert.equal(push.notification, 'AXValueChanged');
    assert.equal(push.value, 'changed');
    assert.ok(push.arrived_at_ms - done.done_at_ms < 50, `pushed within 50 ms (${push.arrived_at_ms - done.done_at_ms})`);
    await assert.rejects(reader.ask({ command: 'find', pid, name: 'no control is called this' }), /No control called/);
  } finally { reader.stop(); window.kill(); }
});
