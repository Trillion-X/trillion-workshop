// Every spoken stretch is brought to one loudness before the mix, so the master's loudnorm only trims: two spans measured
// in the Austin long-form cut (-17.7 LUFS and -31 LUFS, a 13 LU spread) come out within 1 LU of the target, the master is at
// the target with its true peak under the limit, and a span the allowed gain cannot bring there is refused by name.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
function speech(name, lufs, snr, period = 0.8) {
  const noise = 0.212 * 10 ** (-snr / 20) * Math.sqrt(12);
  const tone = `0.3*(sin(2*PI*220*t)+0.4*sin(2*PI*660*t)+0.2*sin(2*PI*1100*t))/1.6*lt(mod(t\\,${period})\\,0.6)`;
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
  const work = tempFolder(join(made, `${name}-work-`));
  const run = spawnSync(process.execPath, [join(root, 'do-work/video-compose.mjs'), '--edl', edlFile, '--out', out, '--workdir', work], { encoding: 'utf8', timeout: 240000 });
  return { out, run, work };
}

const black = join(made, 'black.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:size=64x36:rate=24:duration=13', '-pix_fmt', 'yuv420p', black]);
// what the cutter hands the renderer for every span (cut-rules.json audio)
const rules = JSON.parse(readFileSync(join(root, '../assemble-a-plan-into-a-cut/read-data/cut-rules.json'), 'utf8')).audio;
const level = (over = {}) => ({ lufs: TARGET, gain_db: rules.piece_gain_db, tolerance_lu: rules.tolerance_lu, ...over });
const limiter = `alimiter=limit=0.79`;

describe('every spoken stretch is brought to the piece level before the mix', { concurrency: true }, () => {
  test('the noise floor of a run of levels is its quietest tenth; digital silence between words is a floor of nothing', () => {
    assert.equal(floorOfLevels([-20, -21, -60, -22, -23, -24, -25, -26, -27, -28]), -60);
    assert.equal(floorOfLevels([-Infinity, -Infinity]), null);
    assert.equal(floorOfLevels([-Infinity, -Infinity, -30, -30, -30, -30, -30, -30, -30, -30, -30]), -Infinity);
    assert.equal(floorOfLevels([-40, -30, -30, -30, -30, -30, -30, -30, -30, -30]), -40);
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
    const { out, run, work } = render('too-faint', [{ artifact: faint, start: 0.5, name: 'C6824-faint', level: level(), audio_filters: limiter }]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /narration entry 0 \(C6824-faint\) is -45 LUFS and needs 29 dB to reach -16 LUFS/);
    assert.match(run.stderr, /its gain is held to -12..14 dB/);
    assert.match(run.stderr, /regrade or leave out this span/);
    assert.throws(() => readFileSync(out));
    // the sound is judged before any picture is rendered: the refusal comes with no spine in the work folder
    assert.ok(!existsSync(join(work, 'spine.mp4')), 'no picture was rendered before the refusal');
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
  test('a made voice that is silent between its words is given the recorded span\'s own room, so the floor on both sides of the join is within 3 dB', { timeout: 400000 }, () => {
    const recorded = speech('recorded', -20, 40, 1.0);
    // a made voice: the same kind of tone, digital silence between the words
    const clone = join(made, 'clone.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.3*(sin(2*PI*220*t)+0.4*sin(2*PI*660*t))/1.4*lt(mod(t\\,0.8)\\,0.6):s=48000:d=6', '-ac', '1', '-c:a', 'pcm_f32le', clone]);
    const span = { artifact: recorded, start: 0.5, in: 0, out: 6, name: 'recorded span', level: level({ floor_db: -50 }), audio_filters: limiter };
    const line = { artifact: clone, start: 6.8, name: 'voiced line', level: level({ floor_db: -50 }), audio_filters: limiter };
    const bed = { artifact: recorded, start: 6.8, in: 0.65, out: 0.95, name: 'room under the voiced line',
      level: level({ floor_db: -50, like: { in: 0, out: 6 } }), audio_filters: `aloop=loop=-1:size=${Math.round(0.3 * 48000)},atrim=0:6,asetpts=PTS-STARTPTS,afade=t=in:d=0.04,afade=t=out:st=5.94:d=0.06` };
    const floors = out => [measureFloor(out, { from: 0.5, seconds: 6, channels: 2 }), measureFloor(out, { from: 6.8, seconds: 6, channels: 2 })];
    const without = render('no-bed', [span, line], { master_loudnorm: false });
    assert.equal(without.run.status, 0, without.run.stderr.slice(-800));
    const [recordedWithout, cloneWithout] = floors(without.out);
    assert.ok(cloneWithout === null || recordedWithout - cloneWithout > 10, `without a bed the clone line's room is gone (${recordedWithout} against ${cloneWithout})`);
    const withBed = render('bed', [span, line, bed], { master_loudnorm: false });
    assert.equal(withBed.run.status, 0, withBed.run.stderr.slice(-800));
    const [recordedWith, cloneWith] = floors(withBed.out);
    assert.ok(Math.abs(recordedWith - cloneWith) <= 3, `the room is ${recordedWith} dBFS on the recorded side and ${cloneWith} dBFS on the made side`);
    // the room is added under the line, not to its level: the words are as loud as they were
    const [before, after] = [without.out, withBed.out].map(out => measureLoudness(out, { from: 6.8, seconds: 6, channels: 2 }).integrated_lufs);
    assert.ok(Math.abs(after - before) <= 0.5, `the line is at ${after} LUFS with the room under it and ${before} without`);
  });
  test('transients that the encode lifts are brought under the true-peak limit in one gain and one limiter, with the loudness on target and the sound judged before the picture', { timeout: 400000 }, () => {
    // speech-like tone with a sharp broadband hit every 2.5 s (a racket hit), each span limited at 0.63 as the cutter's rules do
    const hits = join(made, 'hits.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.25*(sin(2*PI*220*t)+0.4*sin(2*PI*660*t))/1.4*lt(mod(t\\,0.8)\\,0.6)+0.95*(random(0)-0.5)*2*lt(mod(t\\,2.5)\\,0.004)+0.003*(random(1)-0.5):s=48000:d=8', '-ac', '1', '-c:a', 'pcm_f32le', hits]);
    const spans = [0.5, 9.5, 18.5].map((start, k) => ({ artifact: hits, start, name: `hit span ${k}`, level: level(), audio_filters: 'alimiter=limit=0.63' }));
    const { out, run, work } = render('hits', spans, { encode: { ...ENCODE, audio_bitrate: '64k' } });
    assert.equal(run.status, 0, run.stderr.slice(-1200));
    const said = JSON.parse(readFileSync(`${out}.result.json`, 'utf8')).master_true_peak;
    const heard = measureLoudness(out);
    assert.ok(heard.true_peak_dbfs <= -2, `true peak ${heard.true_peak_dbfs}`);
    assert.ok(Math.abs(heard.integrated_lufs - TARGET) <= 0.5, `loudness ${heard.integrated_lufs}`);
    assert.ok(said.corrections.length <= 3, `converged in ${said.corrections.length + 1} passes: ${JSON.stringify(said.corrections)}`);
    assert.ok(said.preflight && Math.abs(said.preflight.integrated_lufs - TARGET) <= 0.5, `the sound was judged before the picture: ${JSON.stringify(said.preflight)}`);
    // the final master started from the preflight's gain and ceiling, so the picture's render did not search again
    assert.ok(said.corrections.length === 0 || Math.abs(said.corrections.at(-1).integrated_lufs - TARGET) <= 0.5);
    // no pass undershoots the ceiling by more than 1 dB at the end: the delivered peak is within 1 dB of the limit
    assert.ok(heard.true_peak_dbfs >= -3, `not over-corrected (${heard.true_peak_dbfs})`);
    assert.ok(existsSync(join(work, 'spine.mp4')));
  });
  test('alimiter lifts a span back by 1/limit unless its auto-level is off, so the cutter turns it off', { timeout: 400000 }, () => {
    const span = speech('limited', -20, 45);
    const peakOf = filter => measureLoudness(render(`limiter-${filter.length}`, [{ artifact: span, start: 0.5, audio_filters: filter }], { master_loudnorm: false, master_loudnorm_linear: false }).out, { from: 0.5, seconds: 6 });
    const lifted = peakOf('alimiter=limit=0.63');
    const held = peakOf('alimiter=limit=0.63:level=false');
    // 0.63 is -4.0 dBFS: held under it, and 4 dB higher (back near full scale) with the default auto-level
    assert.ok(held.true_peak_dbfs <= -3.5, `with level=false the peak stays under its limit (${held.true_peak_dbfs})`);
    assert.ok(lifted.true_peak_dbfs - held.true_peak_dbfs >= 3, `the default auto-level lifts it ${lifted.true_peak_dbfs - held.true_peak_dbfs} dB`);
    assert.ok(lifted.integrated_lufs - held.integrated_lufs >= 3, `and its loudness ${lifted.integrated_lufs - held.integrated_lufs} dB`);
    assert.equal(JSON.parse(readFileSync(join(root, '../assemble-a-plan-into-a-cut/read-data/cut-rules.json'), 'utf8')).audio.limiter_level, false);
  });
  test('a span with no words is never refused for gain: its room is brought to the piece\'s room, a racket hit keeps its transient under the limiter, silence stays silence', { timeout: 400000 }, () => {
    const room = join(made, 'room.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.0036*(random(0)-0.5):s=48000:d=3', '-ac', '1', '-c:a', 'pcm_f32le', room]);
    const swing = join(made, 'swing.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.0036*(random(0)-0.5)+0.9*sin(2*PI*1500*t)*exp(-(t-1.5)*400)*gte(t\\,1.5):s=48000:d=3', '-ac', '1', '-c:a', 'pcm_f32le', swing]);
    const quiet = join(made, 'silence.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '3', quiet]);
    const wordless = { lufs: TARGET, gain_db: rules.piece_gain_db, tolerance_lu: rules.tolerance_lu, wordless: true, room_floor_db: -55 };
    const own = measureFloor(room, { channels: 2 });
    assert.ok(measureLoudness(room, { channels: 2 }).integrated_lufs < -40, 'the room is far below the speech target');
    // as words they are refused; as wordless they are not
    const refused = render('room-as-speech', [{ artifact: room, start: 0.5, name: 'room as speech', level: level(), audio_filters: limiter }]);
    assert.notEqual(refused.run.status, 0);
    const entries = [room, swing, quiet].map((f, k) => ({ artifact: f, start: 0.5 + k * 3.2, name: `wordless ${k}`, level: wordless, audio_filters: 'alimiter=limit=0.63:level=false' }));
    const { out, run } = render('wordless', entries, { master_loudnorm: false });
    assert.equal(run.status, 0, run.stderr.slice(-800));
    const floor = at => measureFloor(out, { from: at, seconds: 3, channels: 2 });
    assert.ok(Math.abs(floor(0.5) - -55) <= 3, `the room is at ${floor(0.5)} dBFS (was ${own}), the piece's room is -55`);
    assert.ok(Math.abs(floor(3.7) - -55) <= 3, `a swing's room is at ${floor(3.7)} dBFS`);
    const hit = measureLoudness(out, { from: 3.7, seconds: 3 });
    assert.ok(hit.true_peak_dbfs > -12 && hit.true_peak_dbfs <= -3, `its racket hit is kept and held by the limiter (${hit.true_peak_dbfs} dBTP)`);
    const silent = measureLoudness(out, { from: 6.9, seconds: 3 }).integrated_lufs;
    assert.ok(silent === null || silent <= -69, `silence stays silence (${silent})`);
  });
});
