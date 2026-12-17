// The camera relay the computer reader hosts: it builds only camera commands from its rows, has the app ask once when
// macOS was never asked, starts only in the app's reader, streams a camera's bytes to a caller and refuses without a grant.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { askAddressOf, cameraAllowed, cameraRelaySettings, commandFor, startCameraRelay } from '../camera-relay.mjs';

const settings = cameraRelaySettings();
const exists = () => true;
const rows = { readers_first: ['Stand-in App'], gates: { [settings.ask.gate]: { guide: 'standin://permission/full-disk-access' } } };

test('a request becomes the rows\' camera command, and anything the rows do not allow is refused', () => {
  const ok = commandFor({ device: 'MacBook Pro Camera', size: '640x480', fps: 5 }, settings, exists);
  assert.equal(ok.program, settings.programs[0]);
  assert.ok(ok.args.includes('MacBook Pro Camera:none') && ok.args.includes('640x480') && ok.args.includes('5'));
  assert.ok(commandFor({ device: "Someone's iPhone (2) Camera" }, settings, exists).args.includes("Someone's iPhone (2) Camera:none"));
  for (const bad of [{}, { device: 'cam; rm -rf ~' }, { device: 'cam', size: '99999x1' }, { device: 'cam', fps: 0 }, { device: 'cam', fps: 31 }, { device: 'cam', fps: 2.5 }, null]) {
    assert.equal(commandFor(bad, settings, exists).error, settings.words.bad_request, JSON.stringify(bad));
  }
  assert.equal(commandFor({ device: 'cam' }, settings, () => false).error, settings.words.no_program);
});

test('the app\'s ask address comes from its own gate row, so this tool names no app', () => {
  assert.equal(askAddressOf(rows, settings), `standin://permission/${settings.ask.path}`);
  assert.equal(askAddressOf({ gates: {} }, settings), null);
});

test('when macOS was never asked, the app is asked once and the answer is read back from macOS', async () => {
  const answers = ['not-asked', 'not-asked', 'granted'];
  const asks = [], asked = { at: null };
  const word = await cameraAllowed({ settings, address: 'standin://permission/ask/camera', status: async () => answers.shift(), ask: to => asks.push(to), asked, wait: async () => {} });
  assert.equal(word, 'granted');
  assert.deepEqual(asks, ['standin://permission/ask/camera']);
  assert.ok(asked.at);
  const again = await cameraAllowed({ settings, address: 'standin://permission/ask/camera', status: async () => 'denied', ask: to => asks.push(to), asked, wait: async () => {} });
  assert.equal(again, 'denied');
  assert.equal(asks.length, 1, 'a denied camera is never asked again');
});

const read = (path, request) => new Promise((resolve, reject) => {
  const connection = createConnection(path);
  const chunks = [];
  connection.on('connect', () => connection.write(`${JSON.stringify(request)}\n`));
  connection.on('data', chunk => chunks.push(chunk));
  connection.on('end', () => resolve(Buffer.concat(chunks)));
  connection.on('error', reject);
});

test('only the app\'s reader hosts the relay; it streams the camera\'s bytes to a caller and refuses without a grant', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'camera-relay-'));
  try {
    assert.equal(startCameraRelay({ settings, program: 'node', rows, tmp: folder }), null);
    // A stand-in camera: writes one JPEG's start and end markers and ends.
    const start = () => spawn(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0xff,0xd8,1,2,3,0xff,0xd9]))']);
    let grant = 'granted';
    const relay = startCameraRelay({ settings: { ...settings, programs: [process.execPath] }, program: 'Stand-in App', rows, tmp: folder, allowed: async () => grant, start });
    await new Promise(resolve => setTimeout(resolve, 50));
    const bytes = await read(relay.path, { device: 'MacBook Pro Camera' });
    assert.deepEqual([...bytes], [0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    grant = 'denied';
    const refused = JSON.parse((await read(relay.path, { device: 'MacBook Pro Camera' })).toString());
    assert.equal(refused.status, 'denied');
    const bad = JSON.parse((await read(relay.path, { device: '$(whoami)' })).toString());
    assert.equal(bad.error, settings.words.bad_request);
    relay.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
