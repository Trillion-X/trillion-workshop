// Frames from device rows: each device is a row { id, kind, sense, ...facts } and how its kind gives a sense is a row of
// read-data/device-senses.json. A streaming kind and a still kind are read at once, every frame comes back after the one
// resident masker painted its secret lines, and a row the senses cannot serve is refused before anything starts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const doWork = fileURLToPath(new URL('../do-work/', import.meta.url));
const module = join(doWork, 'frames_from_devices.py');
const python = process.env.PYTHON ?? 'python3';
const has = spawnSync(python, ['-c', 'import cv2, numpy'], { encoding: 'utf8' }).status === 0;
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const senses = JSON.parse(readFileSync(new URL('../read-data/device-senses.json', import.meta.url), 'utf8')).senses;

test('every camera row on this Mac opens through the app\'s camera relay, and every stream row writes MJPEG on stdout', () => {
  for (const row of senses.filter(one => one.sense === 'camera' && ['mac', 'iphone'].includes(one.kind))) {
    assert.match(row.args[0], /^\{tools\}\/run-on-a-persons-computer\/camera-through-the-app\.mjs$/, row.kind);
    assert.equal(row.stream.args[0], row.args[0], row.kind);
  }
  for (const row of senses.filter(one => one.stream && one.sense !== 'sound')) assert.ok(row.stream.args.some(arg => arg.includes('{fps}')) && (row.stream.args.at(-1) === '-' || row.stream.program === 'node'), row.kind);
});

test('a recording row streams and a still row is read per frame; each frame handed on is masked, the secret line painted', { skip: process.platform !== 'darwin' || !has || !ffmpeg }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'frames-from-devices-'));
  try {
    // A picture holding one line the one secret list matches (a "password:" line), and a 3 s recording of it.
    const picture = join(folder, 'secret.jpg');
    const draw = `import cv2, numpy as np
p = np.full((360, 1280, 3), 255, np.uint8)
cv2.putText(p, 'password: correcthorsebattery', (20, 200), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (0, 0, 0), 3)
cv2.imwrite(${JSON.stringify(picture)}, p)`;
    assert.equal(spawnSync(python, ['-c', draw]).status, 0);
    const recording = join(folder, 'secret.mp4');
    assert.equal(spawnSync('ffmpeg', ['-loglevel', 'error', '-loop', '1', '-i', picture, '-t', '3', '-pix_fmt', 'yuv420p', '-y', recording]).status, 0);
    const still = { kind: 'stand-in', sense: 'screen', program: 'cp', args: ['{source}', '{file}'], needs: ['source'], wait_ms: 5000, cannot: 'no copy' };
    const script = `import json, shutil, sys
sys.path.insert(0, ${JSON.stringify(doWork)})
from frames_from_devices import Devices, SENSES
rows = [{"id": "recorded", "kind": "recording", "sense": "camera", "address": ${JSON.stringify(recording)}, "at_seconds": 0},
        {"id": "still", "kind": "stand-in", "sense": "screen", "source": ${JSON.stringify(picture)}}]
with Devices(rows, fps=5, decode=False, senses=SENSES + [${JSON.stringify(still)}]) as devices:
    devices.wait_for_first()
    frames = devices.take()
    for f in frames:
        shutil.copyfile(f["picture"], ${JSON.stringify(folder)} + "/kept-" + f["device"] + ".jpg")
    print(json.dumps([{k: v for k, v in f.items() if k != "frame"} for f in frames]))`;
    const run = spawnSync(python, ['-I', '-c', script], { encoding: 'utf8', timeout: 60000 });
    assert.equal(run.status, 0, run.stderr);
    const frames = JSON.parse(run.stdout.trim().split('\n').pop());
    assert.deepEqual(frames.map(f => f.device).sort(), ['recorded', 'still']);
    for (const f of frames) {
      assert.ok(f.boxes >= 1, `${f.device}: the secret line was painted`);
      assert.notDeepEqual(readFileSync(join(folder, `kept-${f.device}.jpg`)), readFileSync(picture), `${f.device}: the frame handed on is the masked one`);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a row with no id, a repeated id, a kind no senses row serves, or a fact that starts with "-" is refused before any device starts', { skip: !has }, () => {
  for (const rows of [[{ kind: 'mac', sense: 'screen' }], [{ id: 'a', kind: 'mac', sense: 'screen' }, { id: 'a', kind: 'mac', sense: 'screen' }],
    [{ id: 'a', kind: 'toaster', sense: 'camera' }], [{ id: 'a', kind: 'mac', sense: 'camera', camera_name: '-f' }]]) {
    const run = spawnSync(python, ['-I', module, JSON.stringify(rows)], { encoding: 'utf8', timeout: 30000 });
    assert.notEqual(run.status, 0, JSON.stringify(rows));
    assert.match(run.stderr, /ValueError/);
  }
});
