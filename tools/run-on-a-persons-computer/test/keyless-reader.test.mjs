// A reader started with an empty key (the Mac app's native child beside its engine, read-this-computer.mjs invariant 9)
// reaches no account: it never takes the reading lock, reads and sends nothing, says so once, and still hosts the camera
// relay. A reader with a key takes the reading as before.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startReading } from '../read-this-computer.mjs';

// As the program's main starts it with an empty key line: reachesAccount is Boolean(key).
const quiet = { places: [], timers: false, gate: () => false, origin: 'http://127.0.0.1:9', adoptFrom: null, reachesAccount: false };

test('with no key the reader holds no lock, reads nothing and says why once', async () => {
  const shared = mkdtempSync(join(tmpdir(), 'keyless-reader-'));
  try {
    const said = [];
    const reader = startReading({ ...quiet, key: '', shared, stateFolder: shared, log: line => said.push(line) });
    assert.equal(await reader.once(), null, 'no look runs');
    await reader.tick();
    assert.equal(existsSync(join(shared, 'reading.lock')), false, 'the reading lock is never taken');
    assert.equal(reader.status().reading_here, false);
    assert.equal(said.filter(line => /holds no account key/.test(line)).length, 1, 'said once, not on every tick');
    reader.stop();
  } finally { rmSync(shared, { recursive: true, force: true }); }
});

test('a reader with no key started by the app still hosts the camera relay', () => {
  const shared = mkdtempSync(join(tmpdir(), 'keyless-reader-'));
  try {
    const hosted = [];
    const reader = startReading({ ...quiet, timers: true, key: '', shared, stateFolder: shared, log: () => {},
      cameraRelay: args => { hosted.push(args.program); return { path: join(shared, 'camera-relay.sock'), asked: { at: null }, close() {} }; },
      keepers: { look: () => [] }, listener: { look: () => false }, offer: () => [] });
    assert.equal(hosted.length, 1);
    assert.equal(reader.status().camera_relay.path, join(shared, 'camera-relay.sock'));
    reader.stop();
  } finally { rmSync(shared, { recursive: true, force: true }); }
});
