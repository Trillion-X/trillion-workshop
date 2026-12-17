// tools/look-at-screen/test/look-at-a-device.test.mjs
//
// lookAtDevice against stand-ins (nothing here reads a real phone or camera): the row for the device's kind and sense picks
// the program and its arguments, filled from the device row's facts; the still is masked before it is made smaller; a
// device with no row, a missing or flag-like fact, a program that fails and a program that makes no file are each said in
// words with no picture; and the folder the still is made in is always removed.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceSenses, lookAtDevice } from '../do-work/look-at-screen.mjs';

const phone = { kind: 'iphone', camera_name: "My iPhone Camera", tunnel_address: 'fd00::1', rsd_port: '58783' };

function standIn({ makes = true, fails = false } = {}) {
  const calls = { stills: [], order: [] };
  return {
    calls,
    takeStill: (program, args, waitMs) => {
      calls.stills.push({ program, args, waitMs }); calls.order.push('still');
      if (fails) throw new Error('timed out');
      if (makes) writeFileSync(args.find(arg => arg.endsWith('.png')), 'still');
    },
    mask: files => { calls.order.push('mask'); return files.map(picture => ({ picture, boxes: [{ x: 0, y: 0, width: 1, height: 1 }], ms: 1 })); },
    shrink: (from, to) => { calls.order.push('shrink'); writeFileSync(to, 'small'); },
    size: () => ({ width: 1179, height: 2556 }),
  };
}

const scratch = () => tempFolder(join(tmpdir(), 'look-device-test-'));

test('every row names a kind, a sense, a program, its arguments with {file}, the facts it needs and its words', () => {
  for (const row of deviceSenses) {
    assert.ok(row.kind && row.sense && row.program && row.cannot, JSON.stringify(row));
    assert.ok(row.args.includes('{file}') || row.args.some(arg => arg.includes('{file}')));
    for (const need of row.needs) assert.ok(row.args.some(arg => arg.includes(`{${need}}`)), `${row.kind} ${row.sense} uses ${need}`);
  }
});

test('the phone camera row fills the camera name from the device row, and the still is masked before it is made smaller', async () => {
  const tmp = scratch(); const commands = standIn();
  const answer = await lookAtDevice({ device: phone, sense: 'camera' }, commands, { tmp });
  assert.equal(answer.device, 'iphone'); assert.equal(answer.sense, 'camera');
  assert.equal(answer.picture.masked, 1); assert.equal(answer.picture.width, 1179);
  // A camera on this Mac opens through the app's camera relay, under the app's one Camera answer.
  assert.equal(commands.calls.stills[0].program, 'node');
  assert.match(commands.calls.stills[0].args[0], /\/tools\/run-on-a-persons-computer\/camera-through-the-app\.mjs$/);
  assert.ok(commands.calls.stills[0].args.includes('My iPhone Camera'));
  assert.ok(!commands.calls.stills[0].args.some(arg => arg.includes('{')), 'every placeholder is filled');
  assert.deepEqual(commands.calls.order, ['still', 'mask', 'shrink']);
  assert.deepEqual(readdirSync(tmp), []);
});

test('the phone screen row passes the tunnel address and port from the device row', async () => {
  const commands = standIn();
  await lookAtDevice({ device: phone }, commands, { tmp: scratch() });
  assert.deepEqual(commands.calls.stills[0].args.slice(0, 6), ['developer', 'dvt', 'screenshot', '--rsd', 'fd00::1', '58783']);
});

test('a kind with no row is said in words and nothing runs', async () => {
  const commands = standIn();
  const answer = await lookAtDevice({ device: { kind: 'watch' }, sense: 'camera' }, commands, { tmp: scratch() });
  assert.match(answer.said, /No row/); assert.equal(commands.calls.stills.length, 0);
});

test('the glasses camera row reads the stream address the glasses give, and is masked like every other still', async () => {
  const commands = standIn();
  const answer = await lookAtDevice({ device: { kind: 'glasses', stream_address: 'rtsp://192.168.1.20:8554/cam' }, sense: 'camera' }, commands, { tmp: scratch() });
  assert.equal(answer.device, 'glasses'); assert.equal(answer.picture.masked, 1);
  assert.equal(commands.calls.stills[0].program, 'ffmpeg');
  assert.ok(commands.calls.stills[0].args.includes('rtsp://192.168.1.20:8554/cam'));
  assert.deepEqual(commands.calls.order, ['still', 'mask', 'shrink']);
  await assert.rejects(lookAtDevice({ device: { kind: 'glasses' }, sense: 'camera' }, standIn(), { tmp: scratch() }), /stream_address/);
});

test('a missing or flag-like fact is refused before anything runs', async () => {
  const commands = standIn();
  await assert.rejects(lookAtDevice({ device: { kind: 'iphone' }, sense: 'camera' }, commands, { tmp: scratch() }), /camera_name/);
  await assert.rejects(lookAtDevice({ device: { ...phone, camera_name: '-filter_complex' }, sense: 'camera' }, commands, { tmp: scratch() }), /camera_name/);
  assert.equal(commands.calls.stills.length, 0);
});

test('a program that fails or makes no file is said in the row\'s words, with no picture, and the folder is removed', async () => {
  for (const shape of [{ fails: true }, { makes: false }]) {
    const tmp = scratch(); const commands = standIn(shape);
    const answer = await lookAtDevice({ device: phone, sense: 'camera' }, commands, { tmp });
    assert.match(answer.cannot, /Continuity Camera/); assert.equal(answer.picture, undefined);
    assert.ok(!commands.calls.order.includes('mask'));
    assert.deepEqual(readdirSync(tmp), []);
  }
});
