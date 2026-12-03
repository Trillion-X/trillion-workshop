// The edit grammar a frame-exact cut needs, rendered through video-compose on made-up sources (ffmpeg lavfi):
// a held still frame, an exact frame count, a narration placement brought to a loudness, a two-pass linear master,
// and the shot match that writes one LUT per measured clip.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureLoudness } from '../do-work/measure-loudness.mjs';
import { activeArea, cubeText, lab, matchShots, midtoneCurve, moved, moveOf, pictureStats, rgbOf } from '../do-work/match-shots.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const made = tempFolder(join(tmpdir(), 'edit-grammar-'));
const ENCODE = { width: 64, height: 36, fps: '24/1', crf: 4, preset: 'ultrafast' };

function lavfi(name, graph, extra = []) {
  const out = join(made, name);
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...graph.flatMap(g => ['-f', 'lavfi', '-i', g]), ...extra, out]);
  return out;
}

const run = promisify(execFile);

async function render(name, edl) {
  const out = join(made, `${name}.mp4`);
  const work = tempFolder(join(made, `${name}-work-`));
  const edlFile = join(made, `${name}.edl.json`);
  writeFileSync(edlFile, JSON.stringify(edl));
  await run(process.execPath, [join(root, 'do-work/video-compose.mjs'), '--edl', edlFile, '--out', out, '--workdir', work], { encoding: 'utf8', timeout: 240000 });
  return out;
}

const frameCount = file => Number(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'json', file], { encoding: 'utf8' })).streams[0].nb_read_frames);
const frames = (file, w = 64, h = 36) => {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 });
  const size = w * h * 3;
  return Array.from({ length: raw.length / size }, (_, k) => raw.subarray(k * size, (k + 1) * size));
};
const meanOf = px => [0, 1, 2].map(c => { let s = 0; for (let p = c; p < px.length; p += 3) s += px[p]; return s / (px.length / 3); });

// A moving picture: every frame differs from the one before it.
const moving = lavfi('moving.mp4', ['testsrc2=size=64x36:rate=24:duration=3'], ['-pix_fmt', 'yuv420p']);

// Every render below is its own ffmpeg processes on its own files, so the tests run side by side.
describe('the edit grammar of a frame-exact cut', { concurrency: true }, () => {
  test('a still holds one source frame for exactly its frame count, and grades and moves like any clip', { timeout: 400000 }, async () => {
    const out = await render('still', { encode: ENCODE, spine: { segments: [{ id: 'held', kind: 'clip', source: moving, still: { at: 1.5 }, frames: 30 }] } });
    assert.equal(frameCount(out), 30);
    const all = frames(out);
    const most = f => f.reduce((m, v, k) => Math.max(m, Math.abs(v - all[0][k])), 0);
    assert.ok(all.every(f => most(f) <= 8), `every frame of a still is the same picture (largest step ${Math.max(...all.map(most))})`);
    const source = execFileSync('ffmpeg', ['-v', 'error', '-ss', '1.5', '-i', moving, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const [a, b] = [meanOf(all[0]), meanOf(source)];
    assert.ok(a.every((v, c) => Math.abs(v - b[c]) < 6), `the held picture is the source frame at 1.5 s (${a} vs ${b})`);

    const pushed = await render('still-pushed', { encode: ENCODE, spine: { segments: [{ id: 'held', kind: 'clip', source: moving, still: { at: 1.5, duration: 1 }, ken_burns: { zoom_from: 1, zoom_to: 1.5 } }] } });
    const moved = frames(pushed);
    assert.ok(Math.abs(moved.length - 24) <= 1, `a still of 1 s is 24 frames (${moved.length})`);
    assert.ok(moved.at(-1).reduce((m, v, k) => Math.max(m, Math.abs(v - moved[0][k])), 0) > 40, 'ken_burns moves over a held frame');
    assert.equal(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', pushed], { encoding: 'utf8' })).streams.length, 2, 'a still carries a silent sound track');
  });

  test('frames cuts a clip to an exact count and holds its last frame when the source runs short', { timeout: 400000 }, async () => {
    const cut = await render('frames-cut', { encode: ENCODE, spine: { segments: [{ id: 'a', kind: 'clip', source: moving, in: 0.5, out: 2.5, frames: 17 }] } });
    assert.equal(frameCount(cut), 17);
    const held = await render('frames-held', { encode: ENCODE, spine: { segments: [{ id: 'a', kind: 'clip', source: moving, in: 2.9, out: 3, frames: 12 }] } });
    assert.equal(frameCount(held), 12);
    const all = frames(held);
    assert.ok(all.at(-1).reduce((m, v, k) => Math.max(m, Math.abs(v - all.at(-4)[k])), 0) <= 8, 'the frames past the source are its last frame held');
    const refused = spawnSync(process.execPath, [join(root, 'do-work/video-compose.mjs'), '--edl', JSON.stringify({ encode: ENCODE, spine: { segments: [{ id: 'a', kind: 'clip', source: moving, frames: 2.5 }] } }), '--out', join(made, 'never.mp4')], { encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /frames must be a whole number/);
  });

  test('a narration placement is brought to its level within its gain bounds, then its own audio filters run', { timeout: 400000 }, async () => {
    const quiet = lavfi('quiet.wav', ['sine=frequency=440:sample_rate=48000:duration=4'], ['-af', 'volume=-30dB', '-ac', '1']);
    const black = lavfi('black.mp4', ['color=black:size=64x36:rate=24:duration=3'], ['-pix_fmt', 'yuv420p']);
    const before = measureLoudness(quiet, { from: 1, seconds: 2, channels: 2 }).integrated_lufs;
    const place = extra => ({ encode: ENCODE, spine: { segments: [{ id: 'b', kind: 'clip', source: black, frames: 72, muted: true }] }, audio_graph: { narration: [{ artifact: quiet, start: 0.5, in: 1, out: 3, ...extra }] } });
    const levelled = measureLoudness(await render('level', place({ level: { lufs: -16, gain_db: [-12, 45] } }))).integrated_lufs;
    assert.ok(Math.abs(levelled - -16) < 1.5, `the stretch is brought to -16 LUFS (${levelled}, from ${before})`);
    const bounded = measureLoudness(await render('level-bounded', place({ level: { lufs: -16, gain_db: [-12, 3] } }))).integrated_lufs;
    assert.ok(Math.abs(bounded - (before + 3)) < 1.5, `the gain stops at its highest bound (${bounded}, from ${before})`);
    const filtered = measureLoudness(await render('level-filtered', place({ level: { lufs: -16, gain_db: [-12, 45] }, audio_filters: 'volume=-10dB' }))).integrated_lufs;
    assert.ok(Math.abs(filtered - -26) < 1.5, `the placement's own filters run after its level (${filtered})`);
  });

  test('master_loudnorm_linear measures the program and applies one gain to it', { timeout: 400000 }, async () => {
    const tone = lavfi('tone.mp4', ['testsrc2=size=64x36:rate=24:duration=3', 'sine=frequency=330:sample_rate=48000:duration=3'], ['-af', 'volume=-24dB', '-pix_fmt', 'yuv420p', '-shortest']);
    const edl = { encode: ENCODE, spine: { segments: [{ id: 't', kind: 'clip', source: tone }] }, master_loudnorm: -16, master_true_peak_dbfs: -1.5, master_loudnorm_linear: true };
    const out = measureLoudness(await render('master-linear', edl));
    assert.ok(Math.abs(out.integrated_lufs - -16) < 1, `the program is at -16 LUFS (${out.integrated_lufs})`);
    assert.ok(out.true_peak_dbfs <= -1, `and under its true peak (${out.true_peak_dbfs})`);
  });

  test('the delivered sound ends with the picture, within one AAC frame', { timeout: 400000 }, async () => {
    const pic = lavfi('pic.mp4', ['testsrc2=size=64x36:rate=24:duration=2'], ['-pix_fmt', 'yuv420p']);
    const voice = lavfi('voice.wav', ['sine=frequency=300:sample_rate=48000:duration=2.4']);
    const edl = { encode: ENCODE, spine: { segments: [{ id: 'p', kind: 'clip', source: pic }] }, audio_graph: { narration: [{ artifact: voice, start: 0 }] },
      master_loudnorm: -16, master_true_peak_dbfs: -2, master_loudnorm_linear: true };
    const out = await render('sound-ends', edl);
    const seconds = kind => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', kind, '-show_entries', 'stream=duration', '-of', 'csv=p=0', out], { encoding: 'utf8' }).trim());
    assert.ok(Math.abs(seconds('a:0') - seconds('v:0')) <= 1024 / 48000 + 1e-6, `sound ${seconds('a:0')} s, picture ${seconds('v:0')} s`);
    assert.equal(frameCount(out), 48, 'and no picture frame is lost to the sound (the picture starts 0.02 s after the sound in the mix)');
  });

  test('the master\'s true peak is measured on the encoded file and brought under its limit with the loudness held', { timeout: 400000 }, async () => {
    // a quiet tone with short square bursts, encoded at a low AAC bitrate: the encode lifts the true peak over what loudnorm set
    // (-1.5 against -2) by its own error; the limiter tries, then the last try lowers the gain by what is left, and the file
    // passes only with its true peak under -2 and its loudness at -16, both measured on the encoded file
    const bursts = lavfi('bursts.mp4', ['testsrc2=size=64x36:rate=24:duration=3', 'aevalsrc=0.1*sin(2*PI*440*t)+0.4*sgn(sin(2*PI*2999*t))*lt(mod(t\\,0.25)\\,0.02):s=48000:d=3'], ['-pix_fmt', 'yuv420p', '-shortest']);
    const edl = { encode: { ...ENCODE, audio_bitrate: '20k' }, spine: { segments: [{ id: 'b', kind: 'clip', source: bursts }] }, master_loudnorm: -16, master_true_peak_dbfs: -2, master_loudnorm_linear: true };
    const out = await render('master-peak', edl);
    const said = JSON.parse(readFileSync(`${out}.result.json`, 'utf8')).master_true_peak;
    const heard = measureLoudness(out);
    assert.ok(said.corrections.length >= 1, `the first encode was over the limit (${JSON.stringify(said.corrections)})`);
    assert.ok(said.measured_db <= -2 && heard.true_peak_dbfs <= -2, `under its true peak (${said.measured_db}, ${heard.true_peak_dbfs})`);
    assert.ok(Math.abs(heard.integrated_lufs - -16) <= 0.5 && Math.abs(said.integrated_lufs - -16) <= 0.5, `at its loudness (${heard.integrated_lufs})`);
  });

  test('L*a*b* round-trips and an identity transfer writes an identity LUT', () => {
    for (const rgb of [[0, 0, 0], [1, 1, 1], [0.2, 0.5, 0.9], [0.8, 0.1, 0.3]]) {
      rgbOf(lab(rgb)).forEach((v, c) => assert.ok(Math.abs(v - rgb[c]) < 1e-4, `${rgb} round-trips`));
    }
    const stats = { median_L: 50, std: [20, 5, 5], clipped_share: 0, cast: [0, 0] };
    const still = moveOf(stats, { median_L: 50, std_L: 20, cast: [0, 0] });
    assert.equal(still.identity, true, 'a clip at the target is not moved');
    const rows = cubeText(still, 1, 'identity', 3).trim().split('\n').slice(2).map(line => line.split(' ').map(Number));
    assert.equal(rows.length, 27);
    assert.deepEqual(rows[1].map(v => Math.round(v * 1000) / 1000), [0.5, 0, 0], 'red changes fastest and is unmoved');
  });

  test('the shot match brings the clips of one group toward one look, and a held frame takes its shot\'s LUT', { timeout: 400000 }, async () => {
    const dark = lavfi('dark.mp4', ['color=0x203050:size=64x36:rate=24:duration=2'], ['-pix_fmt', 'yuv420p']);
    const bright = lavfi('bright.mp4', ['color=0xd0b080:size=64x36:rate=24:duration=2'], ['-pix_fmt', 'yuv420p']);
    const edl = { encode: ENCODE, spine: { segments: [
      { id: 'one', kind: 'clip', source: dark, in: 0, out: 2, grade: 'eq=saturation=1.1', shot_match: { group: 'cut' } },
      { id: 'two', kind: 'clip', source: bright, in: 0, out: 2, shot_match: { group: 'cut' } },
      { id: 'hold', kind: 'clip', source: bright, still: { at: 1 }, frames: 12, shot_match: { like: 'two' } },
      { id: 'plain', kind: 'clip', source: dark, in: 0, out: 1 },
    ] } };
    const folder = join(made, 'luts');
    const matched = await matchShots(edl, folder, { samples: 3 });
    const [one, two, hold, plain] = matched.spine.segments;
    assert.match(one.grade, /^eq=saturation=1\.1,lut3d=file=/, 'the LUT runs after the clip\'s own grade');
    assert.ok(existsSync(join(folder, 'one.cube')) && existsSync(join(folder, 'two.cube')));
    assert.equal(hold.grade, two.grade, 'a held frame takes the LUT of the shot it names');
    assert.deepEqual(plain, edl.spine.segments[3], 'a clip with no shot_match is untouched');
    assert.ok(!('shot_match' in one), 'the rendered edit carries no shot_match');
    assert.match(readFileSync(join(folder, 'one.cube'), 'utf8'), /^TITLE "shot match cut one"\nLUT_3D_SIZE 33\n/);

    // The pooled target carries both shots' lightness to one median; each keeps its own hue (a flat blue and a flat beige
    // have no neutral pixels, so no cast is read and none is moved).
    const lightness = px => lab(meanOf(px).map(v => v / 255))[0];
    const { shot_match: _a, ...first } = edl.spine.segments[0];
    const { shot_match: _b, ...second } = edl.spine.segments[1];
    const unmatched = frames(await render('unmatched', { encode: ENCODE, spine: { segments: [first, second] } }));
    const before = Math.abs(lightness(unmatched[0]) - lightness(unmatched[60]));
    const after = frames(await render('matched', matched));
    assert.ok(Math.abs(lightness(after[0]) - lightness(after[60])) < before / 4, `the two shots end near one lightness (${before} before)`);
    assert.equal(matched.moves.one.target_from, 'pooled');

    // A keyed window is measured once: its stats come back, and given back as known it is not read again (its source here
    // does not exist, so a read would fail).
    const keyed = { ...edl, spine: { segments: edl.spine.segments.map(seg => (seg.shot_match?.group ? { ...seg, shot_match: { ...seg.shot_match, key: `k-${seg.id}` } } : seg)) } };
    const measuredOnce = await matchShots(keyed, folder, { samples: 3 });
    assert.deepEqual(Object.keys(measuredOnce.measured_stats).sort(), ['k-one', 'k-two']);
    const gone = { ...keyed, spine: { segments: keyed.spine.segments.map(seg => (seg.shot_match?.key ? { ...seg, source: join(folder, 'not-there.mp4') } : seg)) } };
    const again = await matchShots(gone, folder, { samples: 3, known: measuredOnce.measured_stats });
    assert.equal(again.spine.segments[0].grade.split('lut3d')[0], measuredOnce.spine.segments[0].grade.split('lut3d')[0]);
    assert.deepEqual(again.measured_stats, measuredOnce.measured_stats, 'known windows are not measured again');

    await assert.rejects(() => matchShots({ ...edl, spine: { segments: [{ ...edl.spine.segments[2], shot_match: { like: 'nowhere' } }] } }, folder), /takes the shot match of nowhere/);
    await assert.rejects(() => matchShots({ ...edl, spine: { segments: [{ ...edl.spine.segments[0], reframe: { aspect_w: 9, aspect_h: 16, fill_mode: 'blur' } }] } }, folder), /blur fill/);
    // a clip cropped to fill (crop_rect and a cover reframe at the frame's shape, its window sliding) is measured on the picture it shows
    const cropped = await matchShots({ ...edl, spine: { segments: [0, 1].map((k) => ({ ...edl.spine.segments[k], crop_rect: { x: 0.25, y: 0, w: 0.5, h: 1 },
      reframe: { aspect_w: 9, aspect_h: 16, track: [{ t: 0, cx: 0.4 }, { t: 1, cx: 0.6 }] } })) } }, folder, { samples: 2 });
    assert.ok(cropped.spine.segments.every((seg) => /lut3d/.test(seg.grade || '')), 'every cropped clip is measured and graded');
  });

  test('the bars around a picture are not the picture: black, lifted by a look, or under a graphic', () => {
    const frame = (w, h, fill) => { const b = Buffer.alloc(w * h * 3); for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) b.set(fill(x, y), (y * w + x) * 3); return b; };
    const scene = (x, y) => [(x * 37 + y * 11) % 200 + 40, (x * 13) % 180 + 50, (y * 29) % 160 + 60];
    const black = frame(20, 40, (x, y) => (y < 12 || y >= 28 ? [0, 0, 0] : scene(x, y)));
    assert.deepEqual(activeArea(black, 20, 40), { left: 0, top: 12, right: 20, bottom: 28 });
    const lifted = frame(20, 40, (x, y) => (y < 12 || y >= 28 ? [26, 18, 16] : scene(x, y)));
    assert.deepEqual(activeArea(lifted, 20, 40), { left: 0, top: 12, right: 20, bottom: 28 }, 'a bar a look lifted off black is still a bar');
    const pill = frame(20, 40, (x, y) => (y >= 4 && y < 7 && x < 10 ? [255, 255, 255] : y < 12 || y >= 28 ? [0, 0, 0] : scene(x, y)));
    assert.equal(activeArea(pill, 20, 40).top, 4, 'a graphic on a bar stops the bar where it is not masked');
    assert.equal(activeArea(pill, 20, 40, [[0, 4, 10, 7]]).top, 12, 'and is a bar under its mask');
    const bare = pictureStats([{ bytes: frame(20, 16, scene), width: 20, height: 16 }]);
    const fitted = pictureStats([{ bytes: black, width: 20, height: 40 }]);
    assert.ok(Math.abs(bare.median_L - fitted.median_L) <= 1, `a picture fitted with bars measures as the picture alone (${bare.median_L} vs ${fitted.median_L})`);
  });

  test('a blown clip is pulled down to the target, a clip at the target is left alone, black and white stay put', () => {
    const target = { median_L: 60, std_L: 19, cast: [0, 0], white_L: 94 };
    const tolerance = { median_L: 6, std_L: 4, cast: 3 };
    // the v18 measures (Dec 2 2026): the recording after its look, and the comparison graded before it came
    const blown = { median_L: 79, std: [17.8, 5, 6], clipped_share: 0.0055, cast: [-7.47, -1.76] };
    const graded = { median_L: 61, std: [19.05, 14, 21], clipped_share: 0.0113, cast: [-1.32, 1.33] };
    assert.equal(moveOf(graded, target, { tolerance }).identity, true, 'an already-graded clip near the target is not moved');
    const down = moveOf(blown, target, { tolerance });
    assert.equal(down.identity, false);
    assert.equal(down.shift_L, -19);
    assert.ok(Math.abs(down.da - 7.47) < 1e-9 && down.db === 0, 'the green cast is moved, the b* inside tolerance is not');
    assert.ok(Math.abs(moved([79, 0, 0], down)[0] - 60) < 1e-9, 'the median lands on the target');
    assert.deepEqual(moved([0, 0, 0], down), [0, 0, 0], 'black stays black, with no cast added');
    assert.equal(moved([100, 0, 0], down)[0], 100, 'white stays white when nothing is clipped over the limit');
    const clipped = moveOf({ ...blown, clipped_share: 0.08 }, target, { tolerance });
    assert.ok(clipped.white_L === 94 && moved([100, 0, 0], clipped)[0] <= 94.0001, 'a clipped clip has its whites rolled off under white_L');
    for (let L = 0; L < 100; L += 1) assert.ok(midtoneCurve(L + 1, 79, 60) >= midtoneCurve(L, 79, 60), 'the curve never turns back');
    assert.equal(moveOf({ ...blown, cast: null }, target, { tolerance }).da, 0, 'no neutral pixels, no cast read, none moved');
  });

  test('with a target, a clip at the look gets no LUT, a bright one is graded down, and a graded source is never moved', { timeout: 400000 }, async () => {
    const grey = lavfi('grey.mp4', ['color=0x939393:size=64x36:rate=24:duration=2'], ['-pix_fmt', 'yuv420p']);
    const bright = lavfi('bright-grey.mp4', ['color=0xd8d8d8:size=64x36:rate=24:duration=2'], ['-pix_fmt', 'yuv420p']);
    const edl = { encode: { ...ENCODE, width: 36, height: 64 }, spine: { segments: [
      { id: 'at', kind: 'clip', source: grey, in: 0, out: 2, reframe: { fill_mode: 'black' }, shot_match: { group: 'cut' } },
      { id: 'hot', kind: 'clip', source: bright, in: 0, out: 2, reframe: { fill_mode: 'black' }, shot_match: { group: 'cut' } },
      { id: 'kept', kind: 'clip', source: bright, in: 0, out: 2, reframe: { fill_mode: 'black' }, shot_match: { group: 'cut', graded: true } },
    ] } };
    const folder = join(made, 'target-luts');
    const out = await matchShots(edl, folder, { samples: 2, target: { median_L: 61, cast: [0, 0] }, tolerance: { median_L: 6, cast: 3 } });
    const [at, hot, kept] = out.spine.segments;
    assert.ok(Math.abs(out.moves.at.measured.median_L - 61) <= 3, `the grey 16:9 clip in a 9:16 frame is measured without its bars (${out.moves.at.measured.median_L})`);
    assert.equal(at.grade, undefined, 'a clip at the target look gets no LUT');
    assert.match(hot.grade, /^lut3d=file=/, 'a bright clip is graded');
    assert.ok(out.moves.hot.move.shift_L < -20, `and pulled down (${out.moves.hot.move.shift_L})`);
    assert.equal(kept.grade, undefined, 'a clip graded at its source is never moved');
    assert.equal(out.moves.kept.target_from, 'target');
    assert.ok(!existsSync(join(folder, 'at.cube')) && !existsSync(join(folder, 'kept.cube')) && existsSync(join(folder, 'hot.cube')));
  });
});
