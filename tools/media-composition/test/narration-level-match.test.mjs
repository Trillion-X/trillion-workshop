// Every spoken stretch is brought to one loudness before the mix, so the master's loudnorm only trims: two spans measured
// in the Austin long-form cut (-17.7 LUFS and -31 LUFS, a 13 LU spread) come out within 1 LU of the target, the master is at
// the target with its true peak under the limit, and a span the allowed gain cannot bring there is refused by name.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { floorOfLevels, measureFloor, measureLoudness } from '../do-work/measure-loudness.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const made = tempFolder(join(tmpdir(), 'narration-level-'));
const ENCODE = { width: 64, height: 36, fps: '24/1', crf: 4, preset: 'ultrafast' };
const TARGET = -16;

// Speech-like: 0.6 s of a 220 Hz tone with a 3rd and 5th harmonic, 0.2 s of room between, with a room noise `snr` dB under the
// tone's own level. Made at its own level, then brought to exactly `lufs` by gain (which carries its noise with it).
function speech(name, lufs, snr) {
  const noise = 0.212 * 10 ** (-snr / 20) * Math.sqrt(12);
  const tone = '0.3*(sin(2*PI*220*t)+0.4*sin(2*PI*660*t)+0.2*sin(2*PI*1100*t))/1.6*lt(mod(t\\,0.8)\\,0.6)';
  const raw = join(made, `${name}-raw.wav`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc=${tone}+${noise}*(random(0)-0.5):s=48000:d=6`, '-ac', '1', raw]);
  const out = join(made, `${name}.wav`);
  const delta = lufs - measureLoudness(raw, { channels: 2 }).integrated_lufs;
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-af', `volume=${delta}dB`, '-c:a', 'pcm_f32le', out]);
  return out;
}

function render(name, narration, extra = {}) {
  const out = join(made, `${name}.mp4`);
  const edl = {
    encode: ENCODE, spine: { segments: [{ id: 'b', kind: 'clip', source: black, frames: 24 * 13, muted: true }] },
    audio_graph: { narration }, master_loudnorm: TARGET, master_true_peak_dbfs: -2, master_loudnorm_linear: true, ...extra,
  };
  const edlFile = join(made, `${name}.edl.json`);
  writeFileSync(edlFile, JSON.stringify(edl));
  const run = spawnSync(process.execPath, [join(root, 'do-work/video-compose.mjs'), '--edl', edlFile, '--out', out, '--workdir', tempFolder(join(made, `${name}-work-`))], { encoding: 'utf8', timeout: 240000 });
  return { out, run };
}

const black = join(made, 'black.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:size=64x36:rate=24:duration=13', '-pix_fmt', 'yuv420p', black]);
// what the cutter hands the renderer for every span (cut-rules.json audio)
const rules = JSON.parse(readFileSync(join(root, '../assemble-a-plan-into-a-cut/read-data/cut-rules.json'), 'utf8')).audio;
const level = (over = {}) => ({ lufs: TARGET, gain_db: rules.piece_gain_db, tolerance_lu: rules.tolerance_lu, ...over });
const limiter = `alimiter=limit=0.79`;

describe('every spoken stretch is brought to the piece level before the mix', { concurrency: true }, () => {
  test('the noise floor of a run of levels is its quietest tenth, and digital silence is not a floor', () => {
    assert.equal(floorOfLevels([-20, -21, -60, -22, -23, -24, -25, -26, -27, -28]), -60);
    assert.equal(floorOfLevels([-Infinity, -Infinity]), null);
    assert.equal(floorOfLevels([-Infinity, -40, -30, -30, -30, -30, -30, -30, -30, -30, -30]), -40);
  });

  test('a span at -17.7 and a span at -31 are both within 1 LU of the target, and the master is at the target under its true peak', { timeout: 400000 }, () => {
    const loud = speech('loud', -17.7, 45);
    const quiet = speech('quiet', -31, 45);
    assert.ok(Math.abs(measureLoudness(loud, { channels: 2 }).integrated_lufs - -17.7) < 0.1);
    assert.ok(Math.abs(measureLoudness(quiet, { channels: 2 }).integrated_lufs - -31) < 0.1);
    // the cutter's own gain bound is 14 dB, so -31 stops at -17 (1.0 from the target); this room holds one more dB so the fixture is not
    // judged on a thousandth
    const bounds = [rules.piece_gain_db[0], rules.piece_gain_db[1] + 1];
    const { out, run } = render('two-spans', [
      { artifact: loud, start: 0.5, name: 'C8564', level: level({ gain_db: bounds, floor_db: -50 }), audio_filters: limiter },
      { artifact: quiet, start: 6.8, name: 'C6824', level: level({ gain_db: bounds, floor_db: -50 }), audio_filters: limiter },
    ]);
    assert.equal(run.status, 0, run.stderr.slice(-800));
    const first = measureLoudness(out, { from: 0.5, seconds: 6, channels: 2 }).integrated_lufs;
    const second = measureLoudness(out, { from: 6.8, seconds: 6, channels: 2 }).integrated_lufs;
    assert.ok(Math.abs(first - TARGET) <= 1, `the span recorded at -17.7 is at ${first}`);
    assert.ok(Math.abs(second - TARGET) <= 1, `the span recorded at -31 is at ${second}`);
    const master = measureLoudness(out);
    assert.ok(Math.abs(master.integrated_lufs - TARGET) <= 1, `the master is at ${master.integrated_lufs}`);
    assert.ok(master.true_peak_dbfs <= -2, `its true peak is ${master.true_peak_dbfs}`);
    const said = JSON.parse(readFileSync(`${out}.result.json`, 'utf8')).master_true_peak;
    assert.ok(Math.abs(said.integrated_lufs - TARGET) <= 1, `and the render read the same (${JSON.stringify(said)})`);
  });

  test('a span the allowed gain cannot bring to the target is refused by name, and nothing is rendered', { timeout: 400000 }, () => {
    const faint = speech('faint', -45, 45);
    const { out, run } = render('too-faint', [{ artifact: faint, start: 0.5, name: 'C6824-faint', level: level(), audio_filters: limiter }]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /narration entry 0 \(C6824-faint\) is -45 LUFS and needs 29 dB to reach -16 LUFS/);
    assert.match(run.stderr, /its gain is held to -12..14 dB/);
    assert.match(run.stderr, /regrade or leave out this span/);
    assert.throws(() => readFileSync(out));
  });

  test('a gain that would lift the noise between the words over the floor is held, and the span refused by name when that leaves it short', { timeout: 400000 }, () => {
    const noisy = speech('noisy', -31, 20);
    const floor = measureFloor(noisy, { channels: 2 });
    assert.ok(floor > -60 && floor < -45, `the fixture's room is ${floor} dBFS`);
    const { run } = render('noisy', [{ artifact: noisy, start: 0.5, name: 'C6824-noisy', level: level({ floor_db: -50 }), audio_filters: limiter }]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /\(C6824-noisy\)/);
    assert.match(run.stderr, /its quiet between the words is -?[0-9.]+ dBFS and more than \+[0-9.]+ dB would raise it over the floor -50 dBFS/);
    // the same span with no floor is brought up (its noise comes with it)
    const free = render('noisy-free', [{ artifact: noisy, start: 0.5, name: 'C6824-noisy', level: level({ gain_db: [-12, 15] }), audio_filters: limiter }]);
    assert.equal(free.run.status, 0, free.run.stderr.slice(-800));
  });

  test('without a tolerance the gain is only held to its bounds, as before', { timeout: 400000 }, () => {
    const faint = speech('faint-old', -45, 45);
    const { out, run } = render('old', [{ artifact: faint, start: 0.5, level: { lufs: TARGET, gain_db: [-12, 14] } }], { master_loudnorm: false });
    assert.equal(run.status, 0, run.stderr.slice(-800));
    const heard = measureLoudness(out, { from: 0.5, seconds: 6, channels: 2 }).integrated_lufs;
    assert.ok(Math.abs(heard - -31) <= 1, `held at its highest gain (${heard})`);
  });
});
