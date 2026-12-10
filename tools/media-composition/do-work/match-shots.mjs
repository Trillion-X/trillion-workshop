/**
 * file: tools/media-composition/do-work/match-shots.mjs
 *
 * PURPOSE: Grade every shot of an edit toward one target look. A producer like color-match.mjs: it measures, writes the
 * result as DATA (a 3D LUT per shot that needs one), and returns the same edit with each moved clip's `grade` extended by
 * `lut3d` of its LUT, so the render is the ordinary grade seam of video-compose.mjs with no new render code.
 *
 * MEASURE FIRST. Each clip that names a `shot_match.group` is measured on `samples` frames of its own in..out window
 * (edge_s in from each end; one middle frame when the window is shorter than min_span_s), THROUGH its grade at the edit's
 * picture size, so what is measured is what is rendered. The bars around the picture (a clip fitted with black bars, or a
 * source with bars of its own) are not the picture and are left out (`activeArea`). Each window's measure (`pictureStats`,
 * version `measureVersion`) is: L*a*b* mean and spread, the median L*, the black and white points, the mean chroma, the share of
 * clipped pixels (any channel at or above `clippedCode`), and the colour cast (the mean a* and b* of the white pixels: bright
 * and nearly colourless, like court lines and shoes; a mid-tone "neutral" read a pale green court as a green cast and its
 * correction greyed the court, Dec 2 2026).
 *
 * A CLIP WITH A LOOK OF ITS OWN (a log recording's conversion LUT) is corrected BEFORE its look (`beforeLook`): offsets in the
 * source's code values (exposure, then white balance), found by measuring through the look, so the look builds contrast and
 * colour from a right exposure. Pulling a converted picture down after its look left it flat and grey (Dec 2 2026: median
 * L* 61 but chroma 7.5; before the look: 58, spread 20.7, black point 12, chroma 13.7). What is left is moved after the look.
 *
 * A LOG RECORDING under a look made for display footage is DECODED first (`decoded`: S-Log3 to scene light, S-Gamut3.Cine
 * to Rec.709, exposure as a gain in stops, a soft shoulder, display code), with the white balance as gains in its light. A
 * recording is log by its `transfer` fact ('s-log3' or 'display') or else by its own code values (`logSignature`); decoding is
 * kept only when its tone is nearer the format's look than the look alone, so a look that already decodes is never doubled.
 * Dec 3 2026: a 10-bit S-Log3 recording under an eq punch-up measured chroma 6, white L* 64.5; decoded, 15.6 and 86. The
 * correction is fitted ONCE per recording and look over all its spans, then each span is measured through it on its own.
 * A conversion carried by the look declares `grade_encoding: {input: {transfer, gamut?}, output: {transfer: 'display',
 * gamut: 'bt709'}}`. The matcher checks the input against known recording facts and does not try a second conversion.
 *
 * THEN GRADE TOWARD A TARGET. The target is `rules.target` (the format's colour target, read from its row by the caller:
 * {median_L, std_L?, cast: [a, b], white_L?, chroma?}, with `rules.tolerance` {median_L, std_L, cast, chroma} and
 * `rules.clipped_share_max`; `rules.before_look: false` turns the before-look correction off);
 * without one it is the group's pooled measure. A clip inside the tolerance is not moved (`moveOf`): a clip already at the
 * look (a source graded before, Dec 2 2026) gets no LUT at all, and one named `shot_match.graded: true` is measured but never
 * moved. A measure outside its tolerance is moved all the way to the target. Exposure carries the median L* to the target on a curve that keeps black at 0 and white at 100
 * (a straight shift greyed the whites and turned the black bars red when tried on the v18 spans), the spread scaled toward
 * std_L (at most 0.8x..1.2x); a clip whose clipped share is over the limit also has its highlights rolled off under white_L;
 * the cast moves a* and b* by the neutral pixels' distance from the target cast, fading to none at black and white, so
 * scene colours keep their own hue and bars stay black. Every clip's measure, move and why
 * come back in `moves`, with the clip measured again after its move (`after`: on the frames already read, or predicted from a
 * kept measure); a moved clip still outside the target's tolerance after its move is refused by name.
 *
 * Why (Dec 2 2026, a short-form cut, v18): the old match moved every clip to the pooled MEAN of all clips, measured with
 * their bars. A 16:9 recording fitted into a 9:16 frame is two thirds black bars, so its clips read dark: the bright, blown
 * recording was pushed brighter still, and the already-graded 9:16 comparison (no bars) was pulled toward that "dark" mean
 * and toward the recording's green, and came out dark and green.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. A clip with no `shot_match` is returned unchanged; the edit's other fields are never touched.
 * 2. The LUT files are written to the folder the caller names; the edit names them by path.
 * 3. A clip that takes the match of a segment that was not measured is refused by name.
 * 4. A clip whose shot_match names a `key` (the caller's stable name for what is measured: the recording's identity, its
 *    window, its grade, the picture size and these sample rules) is not measured again when rules.known holds that key at
 *    this measureVersion; every keyed clip's stats come back in `measured_stats` so the caller can keep them.
 * 5. A clip whose move is within tolerance gets no LUT (its grade is returned as it came).
 *
 * Usage: node match-shots.mjs --edl JSON --folder DIR [--samples 5 --edge-s 0.25 --min-span-s 0.5 --strength 1 --known FILE
 *          --target JSON --tolerance JSON --clipped-share-max N]
 *        node match-shots.mjs --stats JSON     measures pictures only: {source, width?, height?, grade?, frames: [{at,
 *          mask?: [[x0, y0, x1, y1], ...] as fractions of the frame]}} -> {stats, frames: [{at, stats}]}
 * Output (stdout, JSON, last line): the edit with each moved clip's grade extended, measured_stats and moves.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRenderDimensions } from './resolve-render-dimensions.mjs';
import { encodedAs, withMatrices } from './recording-colour.mjs';
import { pathToFileURL } from 'node:url';
import { selectedFrames } from './selected-frames.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

const M = [[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]];
const WHITE = M.map(row => row[0] + row[1] + row[2]);
const INV = invert3(M);

/** the version of pictureStats: stats kept under an older version (measured with the bars) are measured again */
export const measureVersion = 3;
/** the picture format a graded clip is carried in through its LUTs (see withLut) */
export const precise = 'format=gbrp16le';
/** an 8-bit code at or above which a channel is clipped */
export const clippedCode = 250;
/** the brightest an edge row or column of a frame may be, and how far its pixels may differ, and still be a bar */
const barCode = 64;
const barSpread = 12;
/** how many pixels a mask grows by at the measure's size */
const maskEdge = 2;
/** a near-neutral pixel: chroma under this, L* between these; the cast is the mean a*, b* of these pixels */
const neutral = { chroma: 8, L: [75, 99], least_share: 0.002 };
const defaults = { tolerance: { median_L: 4, std_L: 3, cast: 2, chroma: 5 }, clipped_share_max: 0.02, white_L: 94 };

function invert3(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]];
}

const toLin = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = c => { const v = Math.min(1, Math.max(0, c)); return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055; };
const F_EDGE = (6 / 29) ** 3;
const round = (v, places = 3) => (v === null || v === undefined ? v : Math.round(v * 10 ** places) / 10 ** places);

/** CIE L*a*b* of an sRGB colour in 0..1 */
export function lab([r, g, b]) {
  const lin = [toLin(r), toLin(g), toLin(b)];
  const f = M.map((row, k) => {
    const v = (row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]) / WHITE[k];
    return v > F_EDGE ? Math.cbrt(v) : v / (3 * (6 / 29) ** 2) + 4 / 29;
  });
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
}

/** sRGB in 0..1 of a CIE L*a*b* colour */
export function rgbOf([L, a, b]) {
  const fy = (L + 16) / 116;
  const f = [fy + a / 500, fy, fy - b / 200];
  const xyz = f.map((v, k) => (v > 6 / 29 ? v ** 3 : 3 * (6 / 29) ** 2 * (v - 4 / 29)) * WHITE[k]);
  return INV.map(row => toSrgb(row[0] * xyz[0] + row[1] * xyz[1] + row[2] * xyz[2]));
}

/** the picture of an rgb24 frame inside its bars {left, top, right, bottom} (right and bottom exclusive): edge rows and
 * columns that are dark (brightest channel under barCode) and even (their pixels within barSpread of each other) are bars,
 * leaving out pixels under `masks` ([[x0, y0, x1, y1]] in pixels: graphics laid over a bar). A bar is read by being even,
 * not only black: a look graded after the fit lifts black bars (v18's bars were about 26, 18, 16). A frame that is bars
 * throughout is all picture. */
export function activeArea(bytes, width, height, masks = []) {
  const masked = (x, y) => masks.some(([x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1);
  const isBar = cells => {
    let lo = 255, hi = 0;
    for (const [x, y] of cells) {
      if (masked(x, y)) continue;
      const p = (y * width + x) * 3;
      const m = Math.max(bytes[p], bytes[p + 1], bytes[p + 2]);
      if (m < lo) lo = m;
      if (m > hi) hi = m;
    }
    return hi < barCode && hi - lo <= barSpread;
  };
  const row = y => Array.from({ length: width }, (_, x) => [x, y]);
  const col = x => Array.from({ length: height }, (_, y) => [x, y]);
  let top = 0, bottom = height, left = 0, right = width;
  while (top < height && isBar(row(top))) top += 1;
  while (bottom > top && isBar(row(bottom - 1))) bottom -= 1;
  while (left < width && isBar(col(left))) left += 1;
  while (right > left && isBar(col(right - 1))) right -= 1;
  if (bottom <= top || right <= left) return { left: 0, top: 0, right: width, bottom: height };
  return { left, top, right, bottom };
}

/**
 * The measure of one or more rgb24 frames [{bytes, width, height, mask?}] (mask: [[x0, y0, x1, y1]] as fractions of the
 * frame, left out, e.g. graphics laid over the picture): over the picture inside each frame's bars, {v, mean, std (L*a*b*),
 * median_L, black_L and white_L (the 2nd and 98th percentile L*: black point and white point), chroma (mean C*ab),
 * clipped_share, cast: [a, b] | null, neutral_share, pixels}.
 */
export function pictureStats(frames) {
  const sum = [0, 0, 0], sq = [0, 0, 0], hist = new Uint32Array(201), castSum = [0, 0];
  let n = 0, clipped = 0, neutrals = 0, chroma = 0;
  const regions = { foliage: newRegion() };
  for (const { bytes, width, height, mask = [] } of frames) {
    // each mask grows by maskEdge pixels: a graphic's edge is blurred by scaling into the pixels beside it
    const masks = mask.map(([x0, y0, x1, y1]) => [x0 * width - maskEdge, y0 * height - maskEdge, x1 * width + maskEdge, y1 * height + maskEdge]);
    const area = activeArea(bytes, width, height, masks);
    for (let y = area.top; y < area.bottom; y += 1) {
      for (let x = area.left; x < area.right; x += 1) {
        if (masks.some(([x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1)) continue;
        const p = (y * width + x) * 3;
        const v = lab([bytes[p] / 255, bytes[p + 1] / 255, bytes[p + 2] / 255]);
        for (let c = 0; c < 3; c += 1) { sum[c] += v[c]; sq[c] += v[c] * v[c]; }
        hist[Math.max(0, Math.min(200, Math.round(v[0] * 2)))] += 1;
        chroma += Math.hypot(v[1], v[2]);
        if (Math.max(bytes[p], bytes[p + 1], bytes[p + 2]) >= clippedCode) clipped += 1;
        const hue = (Math.atan2(v[2], v[1]) * 180) / Math.PI;
        const c = Math.hypot(v[1], v[2]);
        if (v[0] > foliageGate.L[0] && v[0] < foliageGate.L[1] && c > foliageGate.chroma && hue > foliageGate.hue[0] && hue < foliageGate.hue[1]) addTo(regions.foliage, v, hue, c);
        if (Math.hypot(v[1], v[2]) < neutral.chroma && v[0] > neutral.L[0] && v[0] < neutral.L[1]) {
          castSum[0] += v[1]; castSum[1] += v[2]; neutrals += 1;
        }
        n += 1;
      }
    }
  }
  if (!n) throw new Error('A picture measure found no picture: every pixel was a bar or under a mask.');
  const mean = sum.map(s => s / n);
  const percentile = q => { let seen = 0; for (let k = 0; k < hist.length; k += 1) { seen += hist[k]; if (seen >= q * n) return k / 2; } return 100; };
  const median = percentile(0.5);
  const castKnown = neutrals / n >= neutral.least_share;
  return {
    v: measureVersion,
    mean,
    std: sq.map((s, c) => Math.sqrt(Math.max(0, s / n - mean[c] * mean[c]))),
    median_L: median,
    black_L: percentile(0.02),
    white_L: percentile(0.98),
    chroma: chroma / n,
    clipped_share: clipped / n,
    cast: castKnown ? [castSum[0] / neutrals, castSum[1] / neutrals] : null,
    neutral_share: neutrals / n,
    foliage: regionOf(regions.foliage, n),
    pixels: n,
  };
}

/** skin: the pixels inside a person's head box (the people reader's) that can be skin: not hair or shadow, not the green behind */
// hue 20..80: a gate that let in hue 100 read the hair and the green behind a head turned away as skin (hue 89.6) and the
// white balance chased it, Dec 3 2026; skin is read only when it is at least skinShareMin of the head boxes' pixels
const skinGate = { L: [20, 92], chroma: [6, 60], hue: [20, 80] };
const skinShareMin = 0.15;
/** foliage and grass: yellow-green to green pixels with colour anywhere in the picture */
const foliageGate = { L: [12, 90], chroma: 8, hue: [95, 170] };
const newRegion = () => ({ n: 0, L: 0, chroma: 0, x: 0, y: 0, hist: new Array(12).fill(0) });
function addTo(r, v, hue, c) {
  r.n += 1; r.L += v[0]; r.chroma += c; r.x += v[1]; r.y += v[2];
  r.hist[Math.floor((((hue % 360) + 360) % 360) / 30)] += 1;
}
/** a region's measure: its share of the picture, mean L*, mean chroma, mean hue (degrees, of its mean a*, b*) and 12-bin hue
 * histogram (30 degrees a bin, shares); null when under 0.2% of the picture */
function regionOf(r, n) {
  if (r.n < Math.max(20, n * 0.002)) return null;
  return { share: r.n / n, L: r.L / r.n, chroma: r.chroma / r.n, hue: (Math.atan2(r.y / r.n, r.x / r.n) * 180) / Math.PI, hist: r.hist.map(k => k / r.n) };
}

/** the shortest way round between two hues, in degrees */
export const hueGap = (a, b) => ((((a - b) % 360) + 540) % 360) - 180;

/** x when it lies outside a tolerance either side of 0, else 0: a measure near its target is left alone, one off it is moved
 * all the way (moving only the part beyond it would leave a blown clip at the tolerance's edge) */
const beyond = (x, tolerance) => (Math.abs(x) > tolerance ? x : 0);

// each floor of a format's limits and the measure it reads
const FLOORS = { chroma_min: st => st.chroma, white_L_min: st => st.white_L, std_L_min: st => (Array.isArray(st.std) ? st.std[0] : st.std_L) };

/** the floors of a format's limits a measure is under: chroma_min, white_L_min, std_L_min */
export function floorsMissed(st, limits = {}) {
  return Object.keys(FLOORS).filter(k => Number.isFinite(limits[k]) && Number.isFinite(FLOORS[k](st)) && FLOORS[k](st) < limits[k]);
}

/** a move solved again toward the floors of the format's limits from what it gave (`measure`: a move to its measured stats):
 * saturation for chroma_min, spread for white_L_min, each step at most 2x (saturation) or 1.5x (spread), at most 4 steps, a
 * step kept only when it clips no more than clipped_share_max (or no more than before) and lifts no blacks past black_L_max */
export function towardFloors(move, after, measure, r) {
  const lim = r.limits ?? {};
  const clipMost = lim.clipped_share_max ?? r.clipped_share_max;
  for (let k = 0; k < 4; k += 1) {
    const missed = floorsMissed(after, lim);
    if (!missed.length) break;
    const tried = { ...move, identity: false };
    if (missed.includes('chroma_min')) tried.saturation = (move.saturation ?? 1) * Math.min(2, (lim.chroma_min * 1.03) / Math.max(after.chroma, 1e-6));
    // the spread answers both the white point and a flat picture: the larger of the two it needs
    // dull whites are lifted by a spread above the pivot only (the blacks stay where they are: a spread around the pivot took one
    // recording's black point from L* 15.5 to 2, Dec 4 2026); a flat picture by the whole spread
    if (missed.includes('white_L_min')) {
      const pivot = move.pivot_L + move.shift_L;
      tried.ratio_hi_L = (move.ratio_hi_L ?? 1) * Math.min(1.5, Math.max(1.02, (lim.white_L_min + 1 - pivot) / Math.max(after.white_L - pivot, 1)));
    }
    if (missed.includes('std_L_min')) tried.ratio_L = move.ratio_L * Math.min(1.5, Math.max(1.02, (lim.std_L_min * 1.03) / Math.max(FLOORS.std_L_min(after), 1e-6)));
    const got = measure(tried);
    const clips = Number.isFinite(clipMost) && got.clipped_share > clipMost && got.clipped_share > after.clipped_share;
    const lifts = Number.isFinite(lim.black_L_max) && got.black_L > lim.black_L_max && got.black_L > after.black_L;
    if (clips || lifts) {
      move = { ...move, why: [...move.why, `under the format's ${missed.join(' and ')}: more would ${clips ? `clip ${round(got.clipped_share * 100, 1)}% (limit ${round(clipMost * 100, 1)}%)` : `lift the blacks to L* ${got.black_L}`}`] };
      break;
    }
    const said = [];
    if (tried.saturation !== move.saturation) said.push(`chroma ${round(after.chroma, 1)} under the format's ${lim.chroma_min}: a* and b* scaled ${round(tried.saturation, 3)}`);
    if (tried.ratio_hi_L !== move.ratio_hi_L) said.push(`white point L* ${round(after.white_L, 1)} under the format's ${lim.white_L_min}: spread above L* ${round(move.pivot_L + move.shift_L, 1)} scaled ${round(tried.ratio_hi_L, 3)}`);
    if (tried.ratio_L !== move.ratio_L) said.push(`L* spread ${round(FLOORS.std_L_min(after), 1)} under the format's ${lim.std_L_min}: spread scaled ${round(tried.ratio_L, 3)}`);
    move = { ...tried, why: [...move.why.filter(w => !said.some(x => w.split(' ')[0] === x.split(' ')[0])), ...said] };
    after = got;
  }
  return { move, after };
}

/**
 * How a clip with measure `stats` moves toward `target` {median_L, std_L?, cast?: [a, b], white_L?}: each measure outside
 * `tolerance` {median_L, std_L, cast} is moved to the target, each inside it is left alone. {shift_L, ratio_L, pivot_L, white_L (null: no roll-off), da, db, identity, why}.
 */
export function moveOf(stats, target, { tolerance = defaults.tolerance, clipped_share_max = defaults.clipped_share_max, chroma_min } = {}) {
  const tol = { ...defaults.tolerance, ...tolerance };
  const why = [];
  const shiftL = beyond(target.median_L - stats.median_L, tol.median_L);
  if (shiftL) why.push(`median L* ${round(stats.median_L, 1)} is ${round(Math.abs(target.median_L - stats.median_L), 1)} ${shiftL < 0 ? 'above' : 'below'} the target ${target.median_L} (tolerance ${tol.median_L})`);
  let ratio = 1;
  if (Number.isFinite(target.std_L) && beyond(target.std_L - stats.std[0], tol.std_L)) {
    ratio = Math.min(1.2, Math.max(0.8, target.std_L / Math.max(stats.std[0], 1e-6)));
    why.push(`L* spread ${round(stats.std[0], 1)} against ${target.std_L}: scaled ${round(ratio, 3)}`);
  }
  const blown = stats.clipped_share > clipped_share_max;
  const white = blown ? (target.white_L ?? defaults.white_L) : null;
  if (blown) why.push(`${round(stats.clipped_share * 100, 1)}% of the picture is clipped (limit ${round(clipped_share_max * 100, 1)}%): highlights rolled off under L* ${white}`);
  const cast = stats.cast && Array.isArray(target.cast) ? [0, 1].map(c => beyond(target.cast[c] - stats.cast[c], tol.cast)) : [0, 0];
  if (cast[0] || cast[1]) why.push(`neutral cast a* ${round(stats.cast[0], 1)} b* ${round(stats.cast[1], 1)} against ${target.cast.join(', ')} (tolerance ${tol.cast})`);
  let saturation = 1;
  if (Number.isFinite(target.chroma) && Number.isFinite(stats.chroma) && beyond(target.chroma - stats.chroma, tol.chroma)) {
    // at most 1.6x, or what reaching the format's chroma_min needs (the move phase measures the result and checks its clipping)
    const most = Math.max(1.6, Number.isFinite(chroma_min) ? chroma_min / Math.max(stats.chroma, 1e-6) : 0);
    saturation = Math.min(most, Math.max(0.7, target.chroma / Math.max(stats.chroma, 1e-6)));
    why.push(`chroma ${round(stats.chroma, 1)} against ${target.chroma} (tolerance ${tol.chroma}): a* and b* scaled ${round(saturation, 3)}`);
  }
  const identity = !shiftL && ratio === 1 && !blown && !cast[0] && !cast[1] && saturation === 1;
  return {
    shift_L: shiftL, ratio_L: ratio, pivot_L: stats.median_L, white_L: white, da: cast[0], db: cast[1], saturation, identity,
    why: identity ? ['within the target look: not moved'] : why,
  };
}

/** L* through a monotone curve that keeps black at 0 and white at 100 and carries `from` to `to` (Fritsch-Carlson cubic over
 * (0, 0), (from, to), (100, 100)): exposure moved in the middle without greying the whites or lifting the blacks */
export function midtoneCurve(L, from, to) {
  if (from <= 0 || from >= 100 || from === to) return L;
  const d0 = to / from, d1 = (100 - to) / (100 - from);
  const mid = (2 * d0 * d1) / (d0 + d1);
  const hermite = (x0, x1, y0, y1, m0, m1, x) => {
    const h = x1 - x0, t = (x - x0) / h;
    return (2 * t ** 3 - 3 * t ** 2 + 1) * y0 + (t ** 3 - 2 * t ** 2 + t) * h * m0 + (-2 * t ** 3 + 3 * t ** 2) * y1 + (t ** 3 - t ** 2) * h * m1;
  };
  return L <= from ? hermite(0, from, 0, to, d0, mid, L) : hermite(from, 100, to, 100, mid, d1, L);
}

/** how much of a cast move a colour of lightness L takes: none at black and white (bars stay black, white stays white), all of
 * it from L* 25 to 90 */
const castWeight = L => Math.max(0, Math.min(1, L / 25, (100 - L) / 10));

/** a L*a*b* colour moved by `move` (moveOf), blended with the input by strength */
export function moved([L, a, b], move, strength = 1) {
  const target = move.pivot_L + move.shift_L;
  let L1 = midtoneCurve(L, move.pivot_L, target);
  L1 = target + (L1 - target) * move.ratio_L;
  // `ratio_hi_L`: a spread above the pivot only, which lifts dull whites without pressing the blacks down (towardFloors)
  const hi = Number.isFinite(move.ratio_hi_L) ? move.ratio_hi_L : 1;
  if (hi !== 1 && L1 > target) L1 = target + (L1 - target) * hi;
  if (move.white_L !== null && move.white_L !== undefined) {
    // a soft shoulder: from the knee up, what reached 100 is brought under white_L, the rest in proportion
    const top = target + (100 - target) * move.ratio_L * hi;
    const knee = Math.min(move.white_L - 10, top - 1);
    if (top > move.white_L && L1 > knee) L1 = knee + ((L1 - knee) * (move.white_L - knee)) / (top - knee);
  }
  L1 = Math.min(100, Math.max(0, L1));
  const w = castWeight(L1), k = 1 + ((move.saturation ?? 1) - 1) * w;
  const out = [L1, (a + move.da * w) * k, (b + move.db * w) * k];
  return out.map((v, c) => [L, a, b][c] + strength * (v - [L, a, b][c]));
}

/** an rgb24 frame {bytes, width, height, mask?} as it is after a move (moveOf): each colour moved once and remembered */
export function gradedFrame(frame, move, strength = 1) {
  const seen = new Map(), out = Buffer.alloc(frame.bytes.length);
  for (let p = 0; p < frame.bytes.length; p += 3) {
    const key = (frame.bytes[p] << 16) | (frame.bytes[p + 1] << 8) | frame.bytes[p + 2];
    let rgb = seen.get(key);
    if (!rgb) {
      rgb = rgbOf(moved(lab([frame.bytes[p] / 255, frame.bytes[p + 1] / 255, frame.bytes[p + 2] / 255]), move, strength)).map(v => Math.round(v * 255));
      seen.set(key, rgb);
    }
    out[p] = rgb[0]; out[p + 1] = rgb[1]; out[p + 2] = rgb[2];
  }
  return { ...frame, bytes: out };
}

/** the measure a move leads to, from the measure alone (a window kept from an earlier build has no frames here): its median
 * through the move, its cast moved by the share a colour of the target lightness takes */
function predicted(stats, move, strength = 1) {
  const L = moved([stats.median_L, 0, 0], move, strength)[0];
  const w = Math.max(0, Math.min(1, L / 25, (100 - L) / 10)) * strength;
  return { ...stats, median_L: L, cast: stats.cast ? [stats.cast[0] + move.da * w, stats.cast[1] + move.db * w] : null };
}

/** a moved clip whose measure after the move is still outside the target's tolerance is refused by name: a grade that does
 * not reach the look never goes into a cut */
export function refuseOffTarget(id, after, target, tolerance, limits = null) {
  const tol = { ...defaults.tolerance, ...tolerance };
  // with the format's limits (the same ones the piece measure holds each span of the cut to), they decide; else the tolerance
  if (limits) {
    const out = outsideLimits(after, limits);
    if (out.length) throw new Error(`Clip ${id} is outside the format's colour limits after its grade: ${out.join('; ')}.`);
    return;
  }
  const off = [];
  if (Math.abs(after.median_L - target.median_L) > tol.median_L) off.push(`median L* ${round(after.median_L, 1)} against ${target.median_L} +-${tol.median_L}`);
  for (const m of colourMisses(after, target, tol)) if (m.units > 1) off.push(`${m.what} ${round(m.value, 1)} is ${round(m.units, 2)} tolerances off the target`);
  if (Number.isFinite(target.white_point_min) && Number.isFinite(after.white_L) && after.white_L < target.white_point_min) off.push(`white point L* ${after.white_L} under ${target.white_point_min}`);
  if (off.length) throw new Error(`Clip ${id} is still off the target look after its grade: ${off.join('; ')}.`);
}

/**
 * What of a measure lies outside the format's colour limits (the row's limits; each is optional): median_L [low, high],
 * clipped_share_max, cast_max (the whites' a* and b*), black_L_max (lifted blacks), std_L_min (flat), chroma_min (washed out),
 * white_L_min (dull or greyed highlights), skin_hue [low, high] and foliage_hue [low, high] (degrees; a part the picture lacks
 * is not judged). One list of words per measure, the same for the grade step and the piece measure.
 */
export function outsideLimits(st, lim) {
  const out = [];
  const r2 = v => Math.round(v * 100) / 100;
  if (lim.median_L && !(st.median_L >= lim.median_L[0] && st.median_L <= lim.median_L[1])) out.push(`median L* ${st.median_L} outside [${lim.median_L.join(', ')}]`);
  if (Number.isFinite(lim.clipped_share_max) && st.clipped_share > lim.clipped_share_max) out.push(`${r2(st.clipped_share * 100)}% clipped, over ${r2(lim.clipped_share_max * 100)}%`);
  if (Number.isFinite(lim.cast_max) && st.cast && Math.max(...st.cast.map(Math.abs)) > lim.cast_max) out.push(`white cast a* ${r2(st.cast[0])} b* ${r2(st.cast[1])}, over ${lim.cast_max}`);
  if (Number.isFinite(lim.black_L_max) && st.black_L > lim.black_L_max) out.push(`black point L* ${st.black_L} over ${lim.black_L_max} (lifted blacks)`);
  if (Number.isFinite(lim.std_L_min) && st.std[0] < lim.std_L_min) out.push(`L* spread ${r2(st.std[0])} under ${lim.std_L_min} (flat)`);
  if (Number.isFinite(lim.chroma_min) && st.chroma < lim.chroma_min) out.push(`chroma ${r2(st.chroma)} under ${lim.chroma_min} (washed out)`);
  if (Number.isFinite(lim.white_L_min) && st.white_L < lim.white_L_min) out.push(`white point L* ${st.white_L} under ${lim.white_L_min}`);
  if (lim.skin_hue && st.skin && Math.abs(hueGap(st.skin.hue, (lim.skin_hue[0] + lim.skin_hue[1]) / 2)) > (lim.skin_hue[1] - lim.skin_hue[0]) / 2) out.push(`skin hue ${r2(st.skin.hue)} outside [${lim.skin_hue.join(', ')}]`);
  if (lim.foliage_hue && st.foliage && Math.abs(hueGap(st.foliage.hue, (lim.foliage_hue[0] + lim.foliage_hue[1]) / 2)) > (lim.foliage_hue[1] - lim.foliage_hue[0]) / 2) out.push(`foliage hue ${r2(st.foliage.hue)} outside [${lim.foliage_hue.join(', ')}]`);
  return out;
}

/** the .cube text of offsets [r, g, b] added to each channel (0..1) and clipped: an exposure and white balance in the
 * source's own code values, applied before a clip's look. With `decode` ({transfer: 's-log3', stops}) the recording is
 * first decoded (`decoded`) and the offsets are white-balance gains in its scene light instead. */
export function offsetCube(offsets, title, n = 17, decode = null) {
  const lines = [`TITLE "${title}"`, `LUT_3D_SIZE ${n}`];
  for (let bi = 0; bi < n; bi += 1) for (let gi = 0; gi < n; gi += 1) for (let ri = 0; ri < n; ri += 1) {
    const code = [ri / (n - 1), gi / (n - 1), bi / (n - 1)];
    const out = decode ? decoded(code, decode.stops ?? 0, offsets, decode) : code.map((v, c) => Math.min(1, Math.max(0, v + offsets[c])));
    lines.push(out.map(v => v.toFixed(6)).join(' '));
  }
  return `${lines.join('\n')}\n`;
}

/** S-Log3 code value (0..1 of the full 10-bit range, 0 to 1023) to scene light (0.18 is mid grey), Sony's published curve */
export function slog3ToLinear(v) {
  const code = v * 1023;
  return code >= 171.2102946929 ? 10 ** ((code - 420) / 261.5) * 0.19 - 0.01 : ((code - 95) * 0.01125) / (171.2102946929 - 95);
}
// each log gamut's primaries to CIE XYZ (D65), as its maker publishes them; a recording's `gamut` fact names one
export const LOG_GAMUTS = {
  's-gamut3.cine': [[0.5990839208, 0.2489255161, 0.1024464902], [0.2150758201, 0.8850685017, -0.1001443219], [-0.0320658495, -0.0276583907, 1.148781991]],
  's-gamut3': [[0.7064827132, 0.1288010498, 0.1151721641], [0.2709796708, 0.7866064112, -0.057586082], [-0.0096778454, 0.0046000375, 1.0941355587]],
};
// a log gamut to Rec.709 primaries: its matrix to XYZ, then XYZ to Rec.709 (INV)
export const toRec709 = gamut => [0, 1, 2].map(i => [0, 1, 2].map(j => [0, 1, 2].reduce((t, k) => t + INV[i][k] * LOG_GAMUTS[gamut][k][j], 0)));
const TO_709 = Object.fromEntries(Object.keys(LOG_GAMUTS).map(g => [g, toRec709(g)]));
// scene light above the knee rolls off smoothly toward white instead of clipping (slope 1 at the knee)
const knee = 0.6;
const shoulder = x => (x <= knee ? x : knee + (1 - knee) * (1 - Math.exp(-(x - knee) / (1 - knee))));
// ffmpeg hands a limited-range recording ('tv', the default) over as RGB 0..1 for its codes 64..940 of 1023
const VIDEO_RANGE = { tv: [64, 940], pc: [0, 1023] };

/** a log recording's RGB [r, g, b] (0..1, as ffmpeg gives it) to display code values: back to the recording's own 10-bit codes
 * by its range (`tv` unless it says `pc`), decoded to scene light, moved from its gamut (`s-gamut3.cine` unless it says another)
 * into Rec.709 primaries, white-balanced by gains 2^(4*offset) per channel, exposed by 2^stops, rolled off at the top and encoded
 * for display. Dec 3 2026: read as if 0..1 were codes 0..1023, a limited-range recording's highlights came out too bright for
 * its mid-tones and its colours bent with them. */
export function decoded(rgb, stops = 0, offsets = [0, 0, 0], { gamut = 's-gamut3.cine', range = 'tv' } = {}) {
  const [lo, hi] = VIDEO_RANGE[range] ?? VIDEO_RANGE.tv;
  const matrix = TO_709[gamut] ?? TO_709['s-gamut3.cine'];
  const lin = rgb.map(v => slog3ToLinear((lo + v * (hi - lo)) / 1023));
  const out = matrix.map(row => row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]);
  return out.map((v, c) => toSrgb(shoulder(Math.max(0, v * 2 ** stops * 2 ** (4 * offsets[c])))));
}

/** whether a recording's own code values read as a log recording: nothing near black (the 2nd percentile of luma over 0.08,
 * where S-Log3 puts black at 0.093), nothing near full white (98th under 0.85) and almost no colour (the mean spread of a
 * pixel's channels under 0.06; a display picture of a tennis court measures over 0.1). Frames are 16-bit RGB (rawFrameAt).
 * {log, black, white, spread} */
export function logSignature(raws) {
  const hist = new Array(256).fill(0);
  let n = 0, spread = 0;
  for (const { bytes } of raws) {
    for (let p = 0; p + 5 < bytes.length; p += 6) {
      const r = bytes.readUInt16LE(p) / 65535, g = bytes.readUInt16LE(p + 2) / 65535, b = bytes.readUInt16LE(p + 4) / 65535;
      hist[Math.min(255, Math.floor((0.2126 * r + 0.7152 * g + 0.0722 * b) * 256))] += 1;
      spread += Math.max(r, g, b) - Math.min(r, g, b);
      n += 1;
    }
  }
  const at = q => { let seen = 0; for (let k = 0; k < 256; k += 1) { seen += hist[k]; if (seen >= q * n) return (k + 0.5) / 256; } return 1; };
  const black = at(0.02), white = at(0.98), mean = n ? spread / n : 0;
  return { log: n > 0 && black > 0.08 && white < 0.85 && mean < 0.06, black: round(black), white: round(white), spread: round(mean) };
}

/** the frame at `t` of a clip's source, fitted (crop or bars) as it is rendered and before its grade, 320 px wide, in 16-bit
 * RGB: read once, then put through any chain on this computer */
function rawFrameAt(segment, t, size) {
  const source = segment.source;
  const vf = rawFrameFilters(segment, size).join(',');
  return new Promise((resolve, reject) => {
    execFile(FFMPEG, ['-nostdin', '-v', 'error', '-ss', t.toFixed(3), '-i', source, '-frames:v', '1', '-vf', vf, '-f', 'rawvideo', '-'],
      { maxBuffer: 1 << 28, encoding: 'buffer' }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`A picture could not be read at ${t.toFixed(3)} s of ${source}: ${String(stderr || error.message).slice(-300)}`));
        try { resolve(rawPicture(stdout)); } catch (reason) { reject(reason); }
      });
  });
}

function rawFrameFilters(segment, size) {
  const { region, measured } = fitted(segment, size);
  return [...region, measured, 'setsar=1', 'format=rgb48le'];
}

function rawPicture(bytes) {
  const width = 320, height = bytes.length / (width * 6);
  if (!Number.isInteger(height) || height < 1) throw new Error('The selected picture does not have 16-bit RGB rows.');
  return { bytes, width, height };
}

/** Read the exact sample pictures the current fit needs from the original recording. A same-chain sample already read for the
 * fit can also measure the individual span through its fit. Different crops, matrix, or picture dimensions keep separate keys. */
async function rawPictures(segment, times, size, atOnce, kept = null, heads = null) {
  const filters = rawFrameFilters(segment, size);
  const key = t => JSON.stringify([segment.source, filters, t.toFixed(3)]);
  const missing = [...new Map(times.map(t => [key(t), t]))].filter(([k]) => !kept?.has(k));
  const read = new Map(kept);
  // heads ({shown, raw}: the person reader's picture chain and the 16-bit one before the look): each time's two full-size
  // pictures come from gathered reads, one read for each chain, run beside the fit frames' own. Each chain keeps its own read:
  // a gathered read that splits one decode into branches of different chains changes how the decoder's pictures are converted
  // (on b1's 10-bit 4:2:2 recording it moved the fit's own frames, and a shown picture by 41 dB on a test clip), so only
  // pictures of one chain share a read. They were grabs of their own, each a 4K picture written as a PNG: on b1 and one more
  // span of 4K log recordings, 30 such grabs took 610 of the fits' 775 ffmpeg seconds, 20-40 s each, and a 16-bit 4K PNG 21-24 s
  // to write (Dec 3 2026). The 16-bit picture now stays in memory.
  const big = heads ? bigSize(await sourceSize(segment.source)) : null;
  const rawAsks = heads ? times.map(at => ({ at, filters: [...heads.raw, bigScale], pixelFormat: 'rgb48le' })) : [];
  const shownAsks = heads ? times.map(at => ({ at, filters: [...heads.shown, bigScale, 'format=rgb24'], pixelFormat: 'rgb24' })) : [];
  let headPictures = null;
  const gathered = (asks, fallback) => (asks.length ? selectedFrames(segment.source, asks, { maxWindowsAtOnce: atOnce }).catch(() => fallback()) : []);
  // A source the gathered reader cannot seek still takes the established individual-frame path (heads grab their own).
  const [pictures, headRaw, shown] = await Promise.all([
    gathered(missing.map(([, at]) => ({ at, filters, pixelFormat: 'rgb48le' })),
      () => inTurns(missing.map(([, at]) => () => rawFrameAt(segment, at, size)), atOnce)),
    gathered(rawAsks, () => null), gathered(shownAsks, () => null)]);
  missing.forEach(([k], i) => read.set(k, pictures[i].width ? pictures[i] : rawPicture(pictures[i])));
  if (big && headRaw?.length && shown?.length) {
    const [w, h] = big;
    headPictures = times.map((_, k) => ({ raw: { bytes: headRaw[k], width: w, height: h }, shown: { bytes: shown[k], width: w, height: h } }));
    // a size that is not the one the scale makes (a source with non-square pixels) leaves each head to its own grabs
    if (headPictures.some(x => x.raw.bytes.length !== w * h * 6 || x.shown.bytes.length !== w * h * 3)) headPictures = null;
  }
  return { pictures: times.map(t => read.get(key(t))), read, heads: headPictures };
}

// a picture under 1920 px wide is read at twice its size for the person reader (headsAt); the same rule as a size here
const bigScale = "scale='if(lt(iw,1920),iw*2,iw)':-2";
function bigSize([w, h]) {
  const W = w < 1920 ? w * 2 : w;
  const H = 2 * Math.round((h * W) / w / 2);
  return [W, H];
}

/** a source's displayed width and height (its first picture stream, rotation aside), read once a source */
const sizes = new Map();
function sourceSize(source) {
  if (!sizes.has(source)) {
    sizes.set(source, new Promise((resolve, reject) => execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=width,height,sample_aspect_ratio', '-of', 'json', source], { maxBuffer: 1 << 20 }, (error, stdout) => {
      if (error) return reject(new Error(`The size of ${source} could not be read: ${error.message.slice(-300)}`));
      const st = JSON.parse(stdout).streams?.[0] ?? {};
      resolve([st.width, st.height]);
    })));
  }
  return sizes.get(source);
}

/**
 * 16-bit frames through one filter chain in ONE ffmpeg run, as rgb24 frames in their order. The frames go in as one raw stream:
 * a frame smaller than the largest is padded on its right and bottom and cut back after, so the chain must be per pixel (a grade:
 * eq, curves, lut3d), as every caller's is. One run a try, not one a frame and one a head: a fit before a look tried about 40
 * times over 8 frames and 5 to 15 heads, about 600 ffmpeg starts, 3 minutes a recording on a busy computer (Dec 3 2026).
 */
function throughChainAll(raws, chain) {
  if (!raws.length) return Promise.resolve([]);
  const W = Math.max(...raws.map(r => r.width)), H = Math.max(...raws.map(r => r.height));
  const one = W * H * 6;
  const input = Buffer.alloc(one * raws.length);
  raws.forEach((raw, k) => {
    if (raw.width === W && raw.height === H) { raw.bytes.copy(input, k * one); return; }
    for (let y = 0; y < raw.height; y += 1) raw.bytes.copy(input, k * one + y * W * 6, y * raw.width * 6, (y + 1) * raw.width * 6);
  });
  return new Promise((resolve, reject) => {
    const child = execFile(FFMPEG, ['-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-s', `${W}x${H}`, '-i', '-',
      '-vf', [...chain, 'format=rgb24'].join(','), '-f', 'rawvideo', '-'], { maxBuffer: Math.max(1 << 28, W * H * 3 * raws.length * 2), encoding: 'buffer' }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`Pictures could not be graded through ${chain.join(',')}: ${String(stderr || error.message).slice(-300)}`));
      const out = W * H * 3;
      if (stdout.length !== out * raws.length) return reject(new Error(`Grading ${raws.length} pictures through ${chain.join(',')} gave ${stdout.length / out} back`));
      resolve(raws.map((raw, k) => {
        if (raw.width === W && raw.height === H) return { bytes: stdout.subarray(k * out, (k + 1) * out), width: W, height: H };
        const bytes = Buffer.alloc(raw.width * raw.height * 3);
        for (let y = 0; y < raw.height; y += 1) stdout.copy(bytes, y * raw.width * 3, k * out + y * W * 3, k * out + y * W * 3 + raw.width * 3);
        return { bytes, width: raw.width, height: raw.height };
      }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// A conversion already carried by the look wins over the fallback that tries a separate camera decode.
function declaredLookConversion(segment) {
  const conversion = segment.grade_encoding;
  if (conversion === undefined) return null;
  const { input, output } = conversion ?? {};
  if (typeof segment.grade !== 'string' || !segment.grade.trim() ||
      typeof input?.transfer !== 'string' || !input.transfer.trim() ||
      output?.transfer !== 'display' || output?.gamut !== 'bt709') {
    throw new Error(`Clip ${segment.id}: grade_encoding requires a grade, its input transfer, and Rec.709 display output.`);
  }
  for (const key of ['transfer', 'gamut']) {
    if (input[key] && segment[key] && input[key] !== segment[key]) {
      throw new Error(`Clip ${segment.id}: its look requires input ${key} ${input[key]}, but the recording is ${segment[key]}.`);
    }
  }
  return conversion;
}

const staticNumberSetting = /^[a-z_]+=[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
function batchableLook(look) {
  return look.split(',').every(filter => {
    if (filter.startsWith('eq=')) return filter.slice(3).split(':').every(option => staticNumberSetting.test(option));
    return /^(?:curves=preset=[a-z_]+|format=(?:gbrp16le|rgb48le)|lut3d=file=.+)$/.test(filter);
  });
}

function gradeFrames(raws, chain, atOnce, batch) {
  return batch ? throughChainAll(raws, chain) : inTurns(raws.map(raw => () => throughChainAll([raw], chain).then(([frame]) => frame)), atOnce);
}

/**
 * The offsets [r, g, b] before a clip's own look that bring its picture, measured THROUGH the look, to the target's median L*
 * and cast. Each is found on its own by secant steps (at most 0.08 a step), in rounds: a common offset for the median (the
 * exposure), then green against red and blue for a*, then blue for b* (the white balance), until all are inside half their
 * tolerance or 4 rounds pass. The sample frames are read once. {offsets, stats, frames (rgb24 after offsets and look), tries,
 * file (the offset .cube)}.
 */
/** a clip's own look (its grade chain), or null */
const lookOf = segment => (typeof segment.grade === 'string' && segment.grade.trim() ? segment.grade : null);
/** the transfers this program decodes to scene light (`decoded`): a recording whose transfer FACT is one of them is decoded by its
 * own curve and gamut whether or not it has a look, because how a picture was encoded is physics and a look is taste (Dec 4 2026:
 * about 440 S-Log3 recordings had no look a rule gave them, and so went undecoded, flat and grey) */
export const DECODED_TRANSFERS = new Set(['s-log3']);
const logByFact = segment => DECODED_TRANSFERS.has(segment.transfer);
/** a clip takes the correction before its look (and the decode) when it has a look, or its recording is log by its fact */
export const fitsBeforeLook = segment => Boolean(lookOf(segment)) || logByFact(segment);

async function beforeLook(segment, times, size, target, tolerance, folder, id, atOnce = 8, reader = null, limits = null) {
  const tol = { ...defaults.tolerance, ...tolerance };
  const look = lookOf(segment);
  const headChain = [...encodedAs(segment), 'format=yuv420p', look].filter(Boolean);
  const wantHeads = reader && Number.isFinite(target.skin_hue);
  const { pictures: raws, read: fittedSamples, heads: headPictures } = await rawPictures(segment, times, size, atOnce, null,
    wantHeads ? { shown: headChain, raw: ['format=rgb48le'] } : null);
  // a log recording is decoded before its look when its look does not decode it (Dec 3 2026: a 10-bit S-Log3 recording under
  // an eq punch-up made for display footage measured chroma 6, white L* 64.5 and yellow foliage, and offsets only lifted its
  // blacks). The segment's `transfer` ('s-log3' or 'display', a fact of its recording) decides; else its own code values do.
  const signature = logSignature(raws);
  const transfer = segment.transfer ?? (signature.log ? 's-log3' : 'display');
  let decode = null;
  // the heads, found once on the recording's own full-size picture through its look (fitted into a tall frame a person in a wide
  // recording is too small for the reader); their skin is read from the picture before the look, through each try
  const heads = wantHeads
    ? (await inTurns(times.map((t, k) => () => headsAt(segment.source, t, headChain, reader, folder, `${id}-head-${k}`,
      ['format=rgb48le'], headPictures?.[k])), atOnce)).flat() : [];
  const batch = !look || batchableLook(look);
  // With pointwise filters, the head's crop can be read once and reused in each try.
  const headRaws = batch ? await inTurns(heads.map(head => () => headPixels(head, [], 'rgb48le')), atOnce) : [];
  const file = join(folder, `${id}.before-look.cube`);
  let tries = 0;
  // a state's offsets are [r, g, b, stops]: stops is the decode's exposure (0 when nothing is decoded)
  const cube = o => offsetCube(o.slice(0, 3), `before look ${id}`, decode ? 33 : 17, decode ? { ...decode, stops: o[3] } : null);
  const through = async offsets => {
    tries += 1;
    writeFileSync(file, cube(offsets));
    const chain = [`lut3d=file=${quoted(file)}`, look].filter(Boolean);
    const [frames, crops] = await Promise.all([
      gradeFrames(raws, chain, atOnce, batch),
      batch ? throughChainAll(headRaws, chain) : inTurns(heads.map(head => () => headPixels(head, chain)), atOnce),
    ]);
    const skin = heads.length ? skinOf(crops) : null;
    return { offsets, frames, stats: { ...pictureStats(frames), skin } };
  };
  const clampAll = o => o.map((v, c) => (c === 3 ? Math.max(-4, Math.min(4, v)) : Math.max(-0.35, Math.min(0.35, v))));
  const gap = (st, read, want) => { const y = read(st); return y === null ? Infinity : Math.abs(y - want); };
  // the fit never takes colour away: a state whose chroma is under the chroma the picture had through its look (decoded or not)
  // before any offset is not taken (Dec 4 2026: a fit's exposure and white balance took a span from chroma 7.1 to 5.0, and the move
  // after could not bring it back to the format's 10). Exposure the fit gives up is moved after the look instead.
  let chromaFloor = -Infinity;
  const keepsChroma = st => !(Number.isFinite(st.chroma) && st.chroma < chromaFloor - 0.05);
  const closer = (a, b, read, want) => keepsChroma(a.stats) && gap(a.stats, read, want) < gap(b.stats, read, want);
  // one measure toward its target by moving the offsets along `dir` from the state `now`, secant steps; the closest state wins
  const along = async (now, dir, read, want, within) => {
    let y0 = read(now.stats);
    if (y0 === null || Math.abs(y0 - want) <= within) return now;
    let best = now, x0 = 0, x1 = 0.02;
    let at = await through(clampAll(now.offsets.map((v, c) => v + dir[c] * x1)));
    let y1 = read(at.stats);
    if (y1 !== null && Math.abs(y1 - want) > Math.abs(y0 - want) && Math.sign(y1 - y0) === Math.sign(y0 - want)) {
      x1 = -0.02;
      at = await through(clampAll(now.offsets.map((v, c) => v + dir[c] * x1)));
      y1 = read(at.stats);
    }
    for (let k = 0; k < 5; k += 1) {
      if (closer(at, best, read, want)) best = at;
      if (y1 === null || Math.abs(y1 - want) <= within || y1 === y0) break;
      const x2 = x1 + Math.max(-0.08, Math.min(0.08, ((want - y1) * (x1 - x0)) / (y1 - y0)));
      [x0, y0, x1] = [x1, y1, x2];
      at = await through(clampAll(now.offsets.map((v, c) => v + dir[c] * x1)));
      y1 = read(at.stats);
    }
    return closer(at, best, read, want) ? at : best;
  };
  const castOf = c => st => (st.cast ? st.cast[c] : null);
  const hasCast = Array.isArray(target.cast);
  // exposure: a common offset in the recording's code values, or (decoded) a gain in stops of its scene light
  const exposure = () => (decode ? [0, 0, 0, 10] : [1, 1, 1, 0]);
  const toMedian = st => st.median_L;
  let start = await through([0, 0, 0, 0]);
  let now = await along(start, exposure(), toMedian, target.median_L, tol.median_L / 2);
  if (transfer === 's-log3' && !segment.grade_encoding) {
    // An undeclared look is tried decoded and not, each exposed to the target; the one whose TONE is nearer the format's look is kept (a look that already
    // decodes the recording, a conversion LUT, would be decoded twice: measured, that loses and the recording goes as it came).
    // Only tone decides (black and white points, spread, chroma, clipping): hue is the white balance's job after, and judging by
    // it split two spans of one recording 1 s apart, one decoded and one left hazy (Dec 3 2026)
    const tone = limits ? { black_L_max: limits.black_L_max, std_L_min: limits.std_L_min, chroma_min: limits.chroma_min, white_L_min: limits.white_L_min, clipped_share_max: limits.clipped_share_max } : null;
    const gapOf = (v, want, t) => (Number.isFinite(v) && Number.isFinite(want) ? ((v - want) / t) ** 2 : 0);
    const score = st => (tone ? 100 * outsideLimits(st, tone).length : 0) + gapOf(st.chroma, target.chroma, tol.chroma ?? 6) + gapOf(st.std[0], target.std_L, tol.std_L ?? 4);
    const plain = now, plainStart = start;
    decode = { transfer, gamut: segment.gamut ?? 's-gamut3.cine', range: segment.range === 'pc' ? 'pc' : 'tv' };
    const logStart = await through([0, 0, 0, 0]);
    const log = await along(logStart, exposure(), toMedian, target.median_L, tol.median_L / 2);
    // a recording log by its transfer FACT is always decoded; one read as log from its code values only when that is nearer
    if (logByFact(segment) || score(log.stats) < score(plain.stats)) [now, start] = [log, logStart];
    else [decode, start] = [null, plainStart];
    if (decode) await through(now.offsets);   // the cube file holds the state kept
  }
  chromaFloor = start.stats.chroma;
  if (!keepsChroma(now.stats)) now = await along(start, exposure(), toMedian, target.median_L, tol.median_L / 2);
  // the white balance answers to everything the target names at once, each in units of its own tolerance: the whites' cast,
  // the skin's hue and the foliage's hue (a whites-only balance left the foliage yellow-green, Dec 2 2026)
  // a part the picture held at the start and loses under a try (its whites, skin or foliage no longer read as such) counts as
  // far off: a search that may drop a term escapes by tinting the picture until nothing is measured
  let present = null, inside = null;
  // a part that was inside its tolerance at the start may not be pushed out of it to bring another in (Dec 3 2026: a step that
  // chased a misread skin took a span's foliage from hue 127, inside, to 113)
  const keepsInside = st => {
    const now = Object.fromEntries(colourMisses(st, target, tol).map(m => [m.what, m.units]));
    return [...inside].every(what => what in now && now[what] <= 1);
  };
  const miss = st => {
    const found = Object.fromEntries(colourMisses(st, target, tol).map(m => [m.what, m.units]));
    return [...present].reduce((a, what) => a + (what in found ? found[what] ** 2 : 25), 0);
  };
  // damped Gauss-Newton on the two white-balance axes: each measure's miss in tolerance units, its slope read by one small step
  // along each axis, the least-squares step (at most 0.04) kept only when it lowers the total miss; at most 5 steps
  const balance = async start => {
    present ??= new Set(colourMisses(start.stats, target, tol).map(m => m.what));
    inside ??= new Set(colourMisses(start.stats, target, tol).filter(m => m.units <= 1).map(m => m.what));
    const order = [...present];
    const residual = st => {
      const found = Object.fromEntries(colourMisses(st, target, tol).map(m => [m.what, m.signed]));
      return order.map(what => found[what] ?? null);
    };
    const axes = [[0.5, -1, 0.5, 0], [0, 0, -1, 0]], h = 0.01;
    let best = start;
    for (let k = 0; k < 5 && order.length && miss(best.stats) > 0.25; k += 1) {
      const r0 = residual(best.stats);
      const cols = [];
      for (const dir of axes) {
        const at = await through(clampAll(best.offsets.map((v, c) => v + dir[c] * h)));
        const r1 = residual(at.stats);
        cols.push(r0.map((v, i) => (v === null || r1[i] === null ? 0 : (r1[i] - v) / h)));
      }
      const rows = r0.map((v, i) => [cols[0][i], cols[1][i], v ?? 0]);
      const a11 = rows.reduce((t, [x]) => t + x * x, 1e-3), a22 = rows.reduce((t, [, y]) => t + y * y, 1e-3), a12 = rows.reduce((t, [x, y]) => t + x * y, 0);
      const b1 = -rows.reduce((t, [x, , r]) => t + x * r, 0), b2 = -rows.reduce((t, [, y, r]) => t + y * r, 0);
      const det = a11 * a22 - a12 * a12;
      let step = [(b1 * a22 - b2 * a12) / det, (a11 * b2 - a12 * b1) / det].map(v => Math.max(-0.04, Math.min(0.04, v)));
      let improved = false;
      for (let half = 0; half < 2 && !improved; half += 1, step = step.map(v => v / 2)) {
        const at = await through(clampAll(best.offsets.map((v, c) => v + axes[0][c] * step[0] + axes[1][c] * step[1])));
        if (miss(at.stats) < miss(best.stats) && keepsInside(at.stats) && keepsChroma(at.stats)) { best = at; improved = true; }
      }
      if (!improved) break;
    }
    return best;
  };
  for (let round = 0; round < 3; round += 1) {
    now = await along(now, exposure(), toMedian, target.median_L, tol.median_L / 2);
    // the whites first (cheap secant steps), then the balance of whites, skin and foliage searched from there
    if (hasCast && round === 0) {
      now = await along(now, [0.5, -1, 0.5, 0], castOf(0), target.cast[0], tol.cast / 2);
      now = await along(now, [0, 0, -1, 0], castOf(1), target.cast[1], tol.cast / 2);
    }
    if (hasCast || Number.isFinite(target.skin_hue) || Number.isFinite(target.foliage_hue)) now = await balance(now);
    if (Math.abs(now.stats.median_L - target.median_L) <= tol.median_L / 2 && colourMisses(now.stats, target, tol).every(m => m.units <= 1)) break;
  }
  writeFileSync(file, cube(now.offsets));
  return { offsets: now.offsets.slice(0, 3), stats: now.stats, frames: now.frames, tries, file, fittedSamples, decode: decode ? { ...decode, stops: now.offsets[3] } : null,
    decoded: decode ? { transfer: decode.transfer, gamut: decode.gamut, gamut_from: segment.gamut ? 'the recording\'s gamut fact' : 'the default (S-Gamut3.Cine)', range: decode.range, stops: round(now.offsets[3], 2), from: segment.transfer ? 'the recording\'s transfer fact' : 'its code values', signature } : null,
    signature };
}

/** a span's own sample frames through a before-look cube and its look: {stats, frames} (rgb24) */
async function throughFile(segment, times, size, file, atOnce = 8, fittedSamples = null) {
  const { pictures: raws } = await rawPictures(segment, times, size, atOnce, fittedSamples);
  const look = lookOf(segment);
  const frames = await gradeFrames(raws, [`lut3d=file=${quoted(file)}`, look].filter(Boolean), atOnce, !look || batchableLook(look));
  return { stats: pictureStats(frames), frames };
}

/** how far a measure's colour lies from the target, each in units of its tolerance: the whites' cast (a*, b*), the skin's hue
 * (skin_hue, tolerance skin_hue), the foliage's hue (foliage_hue, tolerance foliage_hue); a part the picture lacks is left out */
export function colourMisses(st, target, tol) {
  const out = [];
  const push = (what, value, signed) => out.push({ what, value, signed, units: Math.abs(signed) });
  if (st.cast && Array.isArray(target.cast)) [0, 1].forEach(c => push(c ? 'b* cast' : 'a* cast', st.cast[c], (st.cast[c] - target.cast[c]) / tol.cast));
  if (st.skin && Number.isFinite(target.skin_hue)) push('skin hue', st.skin.hue, hueGap(st.skin.hue, target.skin_hue) / (tol.skin_hue ?? 8));
  if (st.foliage && Number.isFinite(target.foliage_hue)) push('foliage hue', st.foliage.hue, hueGap(st.foliage.hue, target.foliage_hue) / (tol.foliage_hue ?? 6));
  return out;
}

/** the .cube text of a move (moveOf), blended by strength */
export function cubeText(move, strength, title, n = 33) {
  const lines = [`TITLE "${title}"`, `LUT_3D_SIZE ${n}`];
  for (let bi = 0; bi < n; bi += 1) for (let gi = 0; gi < n; gi += 1) for (let ri = 0; ri < n; ri += 1) {
    lines.push(rgbOf(moved(lab([ri / (n - 1), gi / (n - 1), bi / (n - 1)]), move, strength)).map(v => v.toFixed(6)).join(' '));
  }
  return `${lines.join('\n')}\n`;
}

function quoted(path) {
  if (path.includes("'")) throw new Error(`The LUT folder ${path} holds a quote; name a folder without one.`);
  return /[:,;[\]=\\ ]/.test(path) ? `'${path}'` : path;
}

// how wide every measured picture is
const MEASURED_WIDTH = 320;

/** the height of a picture of `size` brought to MEASURED_WIDTH wide, as ffmpeg's scale=320:-2 makes it (to the nearest even line) */
export function measuredHeight(size) {
  return 2 * Math.round((MEASURED_WIDTH * size.height) / (2 * size.width));
}

/**
 * The picture a clip is fitted to the edit's size by, as video-compose renders it: its crop_rect (a 0..1 part of the source) first,
 * then stretched to the size, or (a `reframe` whose fill_mode is a colour) fitted inside it with bars of that colour, or (a reframe
 * with no fill_mode, or 'crop') the cover window of the reframe's aspect, at the middle of its track's centres when it follows a
 * track (a window that slides keeps the same look). A blurred fill is refused: its frame mixes two pictures this measure does not draw.
 * {region, measured}: `region` cuts the shown part out of the recording at the recording's own pixels (crops are fractions of it);
 * `measured` scales that part straight to the size it is measured at, MEASURED_WIDTH wide with the shape it has in the edit. The
 * picture is never scaled up to the edit's size first: that only made pixels the measure then averaged away. Why (Dec 4 2026): a
 * clip cropped or reframed for a 4K or tall frame was scaled up to the frame (a 9:16 window of a 16:9 recording to 2160 x 3840)
 * and its look applied to every one of those pixels, before all of it came down to 320 px wide.
 */
function fitted(segment, size) {
  // How the recording was encoded comes first, as it does in the render.
  const parts = [...encodedAs(segment)];
  const r = segment.crop_rect;
  if (r && typeof r === 'object' && r.w > 0 && r.h > 0) {
    const n = (v) => Math.round(Math.min(1, Math.max(0, Number(v) || 0)) * 1000) / 1000;
    parts.push(`crop=w=iw*${n(r.w)}:h=ih*${n(r.h)}:x=iw*${n(r.x)}:y=ih*${n(r.y)}`);
  }
  const fill = typeof segment.reframe?.fill_mode === 'string' ? segment.reframe.fill_mode.trim() : '';
  const stretched = `scale=${MEASURED_WIDTH}:${measuredHeight(size)}`;
  if (!segment.reframe) return { region: parts, measured: stretched };
  // a picture fitted inside the frame (bars of a colour, or a blurred copy of itself behind it): only the picture is measured,
  // at the size it is shown, so the bars' fill never moves the look (a blur fill was refused here, which pushed the cutter to
  // black bars that the grade then turned brown, Dec 2 2026)
  if (fill && fill !== 'crop') return { region: parts, measured: `scale=${MEASURED_WIDTH}:-2` };
  const aw = Number.isFinite(segment.reframe.aspect_w) ? segment.reframe.aspect_w : 9;
  const ah = Number.isFinite(segment.reframe.aspect_h) ? segment.reframe.aspect_h : 16;
  const track = Array.isArray(segment.reframe.track) ? segment.reframe.track : [];
  const mid = (key) => {
    const v = track.map((k) => k[key]).filter(Number.isFinite);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0.5;
  };
  parts.push(`crop=w=min(iw\\,ih*${aw}/${ah}):h=min(ih\\,iw*${ah}/${aw}):x=clip(${mid('cx').toFixed(4)}*iw-ow/2\\,0\\,iw-ow):y=clip(${mid('cy').toFixed(4)}*ih-oh/2\\,0\\,ih-oh)`);
  return { region: parts, measured: stretched };
}

/** the frame at `t` of a source through a filter chain, 320 px wide, as {bytes, width, height} (rgb24) */
function frameAt(source, t, chain) {
  const vf = [...chain, 'scale=320:-2', 'format=rgb24'].join(',');
  return new Promise((resolve, reject) => {
    execFile(FFMPEG, ['-nostdin', '-v', 'error', '-ss', t.toFixed(3), '-i', source, '-frames:v', '1', '-vf', vf, '-f', 'rawvideo', '-'],
      { maxBuffer: 1 << 28, encoding: 'buffer' }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`A picture could not be measured at ${t.toFixed(3)} s of ${source}: ${String(stderr || error.message).slice(-300)}`));
        resolve({ bytes: stdout, width: 320, height: stdout.length / (320 * 3) });
      });
  });
}

/** the pixels of the frame at `t` of a clip's source, fitted and graded as it is rendered: its look is applied to the shown part at
 * the recording's own pixels (the render applies it at the frame's size, an enlargement of those same pixels), then the picture is
 * brought to its measured size */
function measuredFrame(segment, t, size) {
  const { region, measured } = fitted(segment, size);
  return frameAt(segment.source, t, [...region, 'setsar=1', 'format=yuv420p', ...(segment.grade ? [segment.grade] : []), measured]);
}

/** the head boxes [[x0, y0, x1, y1]] (fractions of the picture, grown by a fifth each way) the person reader (DATA {argv}: a
 * command given picture files that prints " head x y w h" in pixels, origin top-left, per person) finds on the full-size frame
 * at t of a source through a chain; the picture is written into folder as <name>.png */
export async function headsAt(source, t, chain, reader, folder, name, rawChain = null, given = null) {
  mkdirSync(folder, { recursive: true });
  const png = join(folder, `${name}.png`), band = join(folder, `${name}.band.png`);
  // a second picture before the look (16-bit) when the skin is read through tries of a correction before it
  const raw = rawChain ? join(folder, `${name}.raw.png`) : null;
  // a picture under 1920 px wide is read at twice its size: in a wide recording fitted into a tall cut a head is about 15 px
  // wide, too small for the reader, which finds it at 26 px in the recording itself (Dec 2 2026)
  const big = "scale='if(lt(iw,1920),iw*2,iw)':-2";
  const ff = (args, what, input = null) => new Promise((resolve, reject) => {
    const child = execFile(FFMPEG, ['-nostdin', '-v', 'error', '-y', ...args], { maxBuffer: 1 << 26, encoding: 'buffer' },
      (error, stdout) => (error ? reject(new Error(`${what}: ${error.message.slice(-300)}`)) : resolve(stdout)));
    if (input) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
  // given: the two pictures already read in gathered reads ({raw, shown}: {bytes, width, height}, rgb48le and rgb24). The
  // 16-bit one stays in memory (a 4K 16-bit PNG took 21-24 s to write on a busy computer, Dec 3 2026); the shown one, which the
  // person reader needs as a file, is written at the fastest PNG compression: the same pixels a grab of its own makes
  const written = (picture, format, file) => ff(['-f', 'rawvideo', '-pix_fmt', format, '-s', `${picture.width}x${picture.height}`, '-i', '-', '-frames:v', '1',
    '-compression_level', '1', file], `The picture at ${t.toFixed(3)} s of ${source} could not be written`, picture.bytes);
  const inMemory = given?.raw ?? null;
  if (raw && !inMemory) {
    await ff(['-ss', t.toFixed(3), '-i', source, '-frames:v', '1', '-vf', [...rawChain, big].join(','), raw], `A picture before the look could not be made at ${t.toFixed(3)} s of ${source}`);
  }
  if (given?.shown) await written(given.shown, 'rgb24', png);
  else await ff(['-ss', t.toFixed(3), '-i', source, '-frames:v', '1', '-vf', [...chain, big, 'format=rgb24'].join(','), png], `A picture for the person reader could not be made at ${t.toFixed(3)} s of ${source}`);
  const head = readFileSync(png).subarray(16, 24);
  const width = head.readUInt32BE(0), height = head.readUInt32BE(4);
  // the reader is given the picture inside its bars: on a tall frame that is mostly black bars it finds no one (Dec 2 2026)
  const small = await ff(['-i', png, '-vf', 'scale=320:-2,format=rgb24', '-f', 'rawvideo', '-'], `The picture ${png} could not be read back`);
  const sh = small.length / (320 * 3), area = activeArea(small, 320, sh);
  const cut = { x: Math.floor((area.left / 320) * width), y: Math.floor((area.top / sh) * height) };
  cut.w = Math.ceil((area.right / 320) * width) - cut.x;
  cut.h = Math.ceil((area.bottom / sh) * height) - cut.y;
  await ff(['-i', png, '-vf', `crop=${cut.w}:${cut.h}:${cut.x}:${cut.y}`, band], `The picture ${png} could not be cut to its bars`);
  const stdout = await new Promise((resolve, reject) => execFile(reader.argv[0], [...reader.argv.slice(1), band], { maxBuffer: 1 << 22 },
    (err, out) => (err ? reject(new Error(`The person reader failed on ${band}: ${err.message.slice(-300)}`)) : resolve(String(out)))));
  const boxes = [...stdout.matchAll(/head (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)/g)].map(m => m.slice(1).map(Number)).map(([x, y, w, h]) => [x + cut.x, y + cut.y, w, h]);
  return boxes.map(([x, y, w, h]) => [(x - w / 5) / width, (y - h / 5) / height, (x + w * 1.2) / width, (y + h * 1.2) / height])
    .map(([x0, y0, x1, y1]) => [Math.max(0, x0), Math.max(0, y0), Math.min(1, x1), Math.min(1, y1)]).map(box => ({ box, png: inMemory ? null : raw ?? png, raw: inMemory, width, height }));
}

/** the pixels of a head box of a full-size picture (headsAt), through a chain on this computer, as an rgb24 frame */
function headPixels({ box: [x0, y0, x1, y1], png, raw = null, width, height }, chain = [], pixels = 'rgb24') {
  const w = Math.max(2, Math.round((x1 - x0) * width)), h = Math.max(2, Math.round((y1 - y0) * height));
  const crop = `crop=${w}:${h}:${Math.round(x0 * width)}:${Math.round(y0 * height)}`;
  // raw: the picture's 16-bit pixels held in memory (a gathered read), else its PNG file
  const input = raw ? ['-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-s', `${raw.width}x${raw.height}`, '-i', '-'] : ['-i', png];
  return new Promise((resolve, reject) => {
    const child = execFile(FFMPEG, ['-nostdin', '-v', 'error', ...input, '-vf', [crop, ...chain, `format=${pixels}`].join(','), '-f', 'rawvideo', '-'],
      { maxBuffer: 1 << 26, encoding: 'buffer' }, (error, stdout, stderr) => (error
        ? reject(new Error(`A head could not be read from ${png ?? 'a held picture'}: ${String(stderr || error.message).slice(-300)}`))
        : resolve({ bytes: stdout, width: w, height: h })));
    if (raw) { child.stdin.on('error', () => {}); child.stdin.end(raw.bytes); }
  });
}

/** skin of head crops: the pixels that can be skin (skinGate), {pixels, L, chroma, hue, hist} or null when under 20 pixels */
export function skinOf(crops) {
  const r = newRegion();
  let all = 0;
  for (const { bytes } of crops) {
    all += bytes.length / 3;
    for (let p = 0; p < bytes.length; p += 3) {
      const v = lab([bytes[p] / 255, bytes[p + 1] / 255, bytes[p + 2] / 255]);
      const hue = (Math.atan2(v[2], v[1]) * 180) / Math.PI, c = Math.hypot(v[1], v[2]);
      if (v[0] > skinGate.L[0] && v[0] < skinGate.L[1] && c > skinGate.chroma[0] && c < skinGate.chroma[1] && hue > skinGate.hue[0] && hue < skinGate.hue[1]) addTo(r, v, hue, c);
    }
  }
  if (r.n < 20 || r.n < all * skinShareMin) return null;
  return { pixels: r.n, L: r.L / r.n, chroma: r.chroma / r.n, hue: (Math.atan2(r.y / r.n, r.x / r.n) * 180) / Math.PI, hist: r.hist.map(k => k / r.n) };
}

/** every job run, `atOnce` at a time; the answers in the jobs' order */
async function inTurns(jobs, atOnce) {
  const out = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(atOnce, jobs.length)) }, async () => {
    while (next < jobs.length) {
      const k = next++;
      out[k] = await jobs[k]();
    }
  }));
  return out;
}

const sampleTimes = (a, b, rules) => (b - a > rules.min_span_s
  ? Array.from({ length: rules.samples }, (_, k) => a + rules.edge_s + (rules.samples === 1 ? 0 : (k * (b - a - 2 * rules.edge_s)) / (rules.samples - 1)))
  : [(a + b) / 2]);

/** the pooled target of a group's measures: the mean median L*, L* spread and cast of its clips */
function pooled(all) {
  const casts = all.map(m => m.cast).filter(Boolean);
  const avg = xs => xs.reduce((x, y) => x + y, 0) / xs.length;
  return { median_L: avg(all.map(m => m.median_L)), std_L: avg(all.map(m => m.std[0])), cast: casts.length ? [0, 1].map(c => avg(casts.map(x => x[c]))) : undefined };
}

const summary = s => ({ median_L: round(s.median_L, 2), std_L: round(s.std[0], 2), black_L: s.black_L ?? null, white_L: s.white_L ?? null, chroma: s.chroma === undefined ? null : round(s.chroma, 2), clipped_share: round(s.clipped_share, 4), cast: s.cast ? s.cast.map(v => round(v, 2)) : null,
  skin_hue: s.skin ? round(s.skin.hue, 1) : null, foliage_hue: s.foliage ? round(s.foliage.hue, 1) : null, foliage_chroma: s.foliage ? round(s.foliage.chroma, 1) : null });

/** the edit with each clip that is outside the target look graded toward it by `lut3d` of its LUT (written into folder). Its
 * sample frames are read `at_once` at a time (default 8): each read over a stream mostly waits for its first byte. */
export async function matchShots(edl, folder, rules = {}) {
  const r = { samples: 5, edge_s: 0.25, min_span_s: 0.5, strength: 1, at_once: 8, ...rules };
  // each step's seconds, one JSON line {stage, start (epoch seconds), seconds} in the folder's stages.jsonl, so a caller can say
  // where the match's time went (the cutter puts them under its match_shots stage in took.json)
  const stepTook = (stage, startedMs) => {
    try {
      mkdirSync(folder, { recursive: true });
      appendFileSync(join(folder, 'stages.jsonl'), JSON.stringify({ stage, start: startedMs / 1000, seconds: Math.round(Date.now() - startedMs) / 1000 }) + '\n');
    } catch { /* a step log that cannot be written never stops the match */ }
  };
  const size = resolveRenderDimensions(edl.encode ?? {});
  // each measured clip is read with its matrix, as video-compose renders it (recording-colour.mjs withMatrices)
  const given = edl.spine?.segments ?? [];
  for (const segment of given) {
    if (segment?.shot_match) declaredLookConversion(segment);
  }
  const read = await withMatrices(given.map(s => (s?.shot_match ? s : null)));
  const segments = given.map((s, k) => read[k] ?? s);
  edl = { ...edl, spine: { ...edl.spine, segments } };
  const groups = new Map();
  const measuring = segments.filter(s => s.shot_match?.group);
  for (const s of measuring) {
    if (!Number.isFinite(s.in) || !Number.isFinite(s.out)) throw new Error(`Clip ${s.id} names shot_match.group but has no in and out to measure.`);
  }
  for (const s of segments) {
    const id = s.shot_match?.like;
    if (id && !measuring.some(m => m.id === id)) throw new Error(`Clip ${s.id} takes the shot match of ${id}, which has no measured shot.`);
  }
  const known = r.known ?? {};
  const isKnown = s => s.shot_match.key && known[s.shot_match.key]?.v === measureVersion;
  const fresh = measuring.filter(s => !isKnown(s));
  const jobs = fresh.flatMap(s => sampleTimes(s.in, s.out, r).map(t => () => measuredFrame(s, t, size).then(frame => [s, frame])));
  const readFrom = Date.now();
  const frames = await inTurns(jobs, r.at_once);
  stepTook(`measure ${fresh.length} of ${measuring.length} windows (${jobs.length} frames; the rest kept)`, readFrom);
  const measuredStats = {};
  for (const s of measuring) {
    const key = s.shot_match.key;
    const stats = isKnown(s) ? known[key] : pictureStats(frames.filter(([m]) => m === s).map(([, frame]) => frame));
    if (key) measuredStats[key] = stats;
    if (!groups.has(s.shot_match.group)) groups.set(s.shot_match.group, new Map());
    groups.get(s.shot_match.group).set(s.id, { stats, graded: s.shot_match.graded === true, frames: isKnown(s) ? null : frames.filter(([m]) => m === s).map(([, frame]) => frame) });
  }
  mkdirSync(folder, { recursive: true });
  // A log recording's correction before its look is fitted ONCE per recording and look (below, in the moves). Those fits are
  // independent, so they are found for all recordings at once, `before_look_at_once` (default 4) at a time, before the moves,
  // and so is each span's own measure through its recording's fit: one after another they were most of a 549 s match on a
  // short of log recordings (Dec 3 2026). A fit is kept by its caller under r.known_before[key]: key is the fitting span's
  // shot_match.before_key (the caller puts everything the fit depends on in it, and in the fact's settings), '@' and the times
  // it was fitted on. A kept fit is not searched again: its offsets are written as its LUT. It also keeps each span's measure
  // through it and after its move (spans[span's before_key]), so a kept span reads no frame. Fresh ones come back in measured_before.
  const knownBefore = r.known_before ?? {};
  const measuredBefore = {};
  const fits = new Map(), through = new Map();
  const recordingOf = x => JSON.stringify([x.source, x.grade, x.transfer, x.gamut, x.range, x.matrix, x.bits, x.grade_encoding]);
  if (r.target && r.before_look !== false) {
    const plans = new Map(), spansOf = new Map();
    const lookConversionKey = ({ grade_encoding: c }) => c
      ? JSON.stringify([c.input.transfer, c.input.gamut, c.output.transfer, c.output.gamut])
      : null;
    for (const [, measured] of groups) {
      for (const [id, { stats, graded }] of measured) {
        const segment = segments.find(x => x.id === id);
        if (graded || !fitsBeforeLook(segment) || moveOf(stats, r.target, { tolerance: r.tolerance, clipped_share_max: r.clipped_share_max }).identity) continue;
        const recording = recordingOf(segment);
        if (!plans.has(recording)) {
          const spans = [...measured.keys()].map(k => segments.find(x => x.id === k)).filter(x => recordingOf(x) === recording);
          const all = spans.flatMap(x => sampleTimes(x.in, x.out, r));
          const times = all.length > 8 ? Array.from({ length: 8 }, (_, k) => all[Math.round((k * (all.length - 1)) / 7)]) : all;
          const bk = segment.shot_match?.before_key;
          plans.set(recording, { id, segment, times, key: bk ? `${bk}@${times.map(t => t.toFixed(3)).join(',')}` : null });
        }
        if (!spansOf.has(recording)) spansOf.set(recording, []);
        spansOf.get(recording).push(id);
      }
    }
    // Preserve the caller's frame-read budget while several recordings fit at once.
    const fitAtOnce = Math.min(plans.size || 1, r.before_look_at_once ?? 4, r.at_once);
    const readAtOnce = Math.max(1, Math.floor(r.at_once / fitAtOnce));
    const fitFrom = Date.now();
    let keptFits = 0;
    await inTurns([...plans].map(([recording, plan]) => async () => {
      const k = plan.key && knownBefore[plan.key];
      const conversionKey = lookConversionKey(plan.segment);
      if (k && k.v === measureVersion && Array.isArray(k.offsets) && (k.conversion_key ?? null) === conversionKey) {
        const file = join(folder, `${plan.id}.before-look.cube`);
        writeFileSync(file, offsetCube(k.offsets, `before look ${plan.id}`, k.decode ? 33 : 17, k.decode ?? null));
        fits.set(recording, { by: plan.id, key: plan.key, fit: { offsets: k.offsets, tries: k.tries, decoded: k.decoded, signature: k.signature, file, kept: k } });
        keptFits += 1;
        return;
      }
      const from = Date.now();
      const fit = await beforeLook(plan.segment, plan.times, size, r.target, r.tolerance, folder, plan.id, readAtOnce, r.person_reader, r.limits);
      stepTook(`before_look ${plan.id}`, from);
      fits.set(recording, { by: plan.id, key: plan.key, fit });
      if (plan.key) measuredBefore[plan.key] = { v: measureVersion, ...(conversionKey ? { conversion_key: conversionKey } : {}), offsets: fit.offsets, decode: fit.decode, tries: fit.tries, decoded: fit.decoded, signature: fit.signature, spans: {} };
    }), fitAtOnce);
    if (plans.size) stepTook(`before_look ${plans.size} recordings at once (${keptFits} kept)`, fitFrom);
    const spanFrom = Date.now();
    const jobs = [];
    for (const [recording, ids] of spansOf) {
      const { fit, key } = fits.get(recording);
      for (const id of ids) {
        const segment = segments.find(x => x.id === id);
        const own = fit.kept?.spans?.[segment.shot_match?.before_key];
        if (own?.stats) { through.set(id, { stats: own.stats, frames: null, after: own.after ?? null }); continue; }
        jobs.push(async () => {
          through.set(id, await throughFile(segment, sampleTimes(segment.in, segment.out, r), size, fit.file, readAtOnce, fit.fittedSamples));
          const bk = segment.shot_match?.before_key;
          // kept with a fit found in this run (a kept fit's row is never rewritten: a span new to it is measured each time)
          if (bk && measuredBefore[key]) measuredBefore[key].spans[bk] = { stats: through.get(id).stats };
        });
      }
    }
    await inTurns(jobs, fitAtOnce);
    if (jobs.length) stepTook(`through_fit ${jobs.length} spans at once (${through.size - jobs.length} kept)`, spanFrom);
  }
  const luts = new Map(), moves = {};
  for (const [group, measured] of groups) {
    const target = r.target ?? pooled([...measured.values()].map(m => m.stats));
    for (const [id, { stats, graded, frames: read }] of measured) {
      const segment = segments.find(x => x.id === id);
      let move = graded
        ? { identity: true, why: ['graded at its source (shot_match.graded): measured, not moved'] }
        : moveOf(stats, target, { tolerance: r.tolerance, clipped_share_max: r.clipped_share_max, chroma_min: r.limits?.chroma_min });
      moves[id] = { group, target_from: r.target ? 'target' : 'pooled', measured: summary(stats),
        ...(segment.grade_encoding ? { look_conversion: segment.grade_encoding } : {}) };
      // left alone is still measured: a recording graded before it came that is off the format's look is a finding against its
      // maker (the cut's piece measure then refuses its span), never passed in silence
      if (graded && r.limits) {
        const off = outsideLimits(stats, r.limits);
        if (off.length) moves[id].finding = { against: 'the recording\'s maker (graded before the cut)', outside: off };
      }
      let after = stats, frames = read, by = 'measured', pre = null, keptAfter = null, spanKey = null;
      if (!move.identity && r.target && fitsBeforeLook(segment) && r.before_look !== false) {
        // a clip with a look of its own (a log recording's conversion) is corrected BEFORE its look: offsets in the source's
        // code values, found by measuring through the look, so the look shapes contrast and colour from a right exposure
        const { by: fittedBy, fit, key: fitKey } = fits.get(recordingOf(segment));
        pre = fit.file;
        const own = through.get(id);
        if (!own) throw new Error(`Clip ${id}: its measure through its correction before its look was not found (match-shots)`);
        moves[id].before_look = { offsets: fit.offsets.map(v => round(v, 4)), tries: fittedBy === id && !fit.kept ? fit.tries : 0, fitted_with: fittedBy, decoded: fit.decoded, signature: fit.signature, measured: summary(own.stats), ...(fit.kept ? { kept: true } : {}) };
        after = own.stats;
        frames = own.frames;
        keptAfter = own.after ?? null;
        spanKey = fitKey && segment.shot_match?.before_key ? [fitKey, segment.shot_match.before_key] : null;
        // the white balance was settled before the look against whites, skin and foliage together: not moved again here
        move = moveOf(after, { ...target, cast: undefined }, { tolerance: r.tolerance, clipped_share_max: r.clipped_share_max, chroma_min: r.limits?.chroma_min });
      }
      moves[id].move = Object.fromEntries(Object.entries(move).map(([k, v]) => [k, typeof v === 'number' ? round(v) : v]));
      if (move.identity && !graded && r.limits && floorsMissed(after, r.limits).length) {
        move = { shift_L: 0, ratio_L: 1, pivot_L: after.median_L, white_L: null, da: 0, db: 0, saturation: 1, identity: false,
          why: [`within the target's tolerance but under the format's ${floorsMissed(after, r.limits).join(' and ')}`] };
        keptAfter = null;
      }
      if (!move.identity && keptAfter) {
        // the measure after this move, kept with the fit it was measured on (the move follows from the fit and the target alone)
        after = keptAfter;
        by = 'measured (kept)';
      } else if (!move.identity) {
        // measured again after the move: on the frames already read, else predicted from the kept measure
        const before = after;
        const measure = m => (frames ? pictureStats(frames.map(f => gradedFrame(f, m, r.strength))) : predicted(before, m, r.strength));
        after = measure(move);
        by = frames ? 'measured' : 'predicted from the kept measure';
        // still under a floor of the format's limits: the move is solved again from what it gave, chroma_min by its saturation
        // (the move fades saturation toward black and white, so 1.6x on paper gave far less) and white_L_min by its spread (whites
        // left dull, Dec 4 2026: three recordings at L* 77.5 to 80.5 against 83.5), while the picture clips no more than the format
        // allows and its blacks are not lifted past black_L_max
        ({ move, after } = towardFloors(move, after, measure, r));
        moves[id].move = Object.fromEntries(Object.entries(move).map(([k, v]) => [k, typeof v === 'number' ? round(v) : v]));
      }
      if (spanKey && measuredBefore[spanKey[0]]?.spans?.[spanKey[1]] && !move.identity) measuredBefore[spanKey[0]].spans[spanKey[1]].after = after;
      if (pre || !move.identity) {
        moves[id].after = { ...summary(after), by };
        // a grade that cannot reach the look is a finding on its span (for the edit's fix loop: regrade, or another span of the
        // same moment), never the end of the whole build; rules.refuse: true makes it stop the edit instead (Dec 3 2026)
        if (r.target && r.strength >= 1) {
          try {
            refuseOffTarget(id, after, target, r.tolerance, r.limits);
          } catch (error) {
            if (r.refuse === true) throw error;
            moves[id].finding = { against: 'this grade', span: { in: segment.in, out: segment.out }, outside: error.message };
          }
        }
      }
      let file = null;
      if (!move.identity) {
        file = join(folder, `${id}.cube`);
        writeFileSync(file, cubeText(move, r.strength, `shot match ${group} ${id}`));
      }
      if (pre || file) luts.set(id, { pre, file });
    }
  }
  // a graded clip is carried in 16-bit planar RGB through its LUTs: at 8 bits the yuv-rgb-yuv round trip around a LUT moved a
  // colour chart's deep blue by dE 2.1; in 16 bits the whole cut chain keeps every patch within dE 1.6 (Dec 2 2026)
  const withLut = (s, lut) => (lut ? { ...s, grade: [precise, lut.pre && `lut3d=file=${quoted(lut.pre)}`, s.grade, lut.file && `lut3d=file=${quoted(lut.file)}`].filter(Boolean).join(',') } : s);
  return {
    ...edl,
    measured_stats: measuredStats,
    measured_before: measuredBefore,
    moves,
    findings: Object.entries(moves).filter(([, m]) => m.finding).map(([id, m]) => ({ id, ...m.finding })),
    spine: {
      ...edl.spine,
      segments: segments.map(s => {
        if (!s.shot_match) return s;
        const id = s.shot_match.like ?? s.id;
        if (!moves[id]) throw new Error(`Clip ${s.id} takes the shot match of ${id}, which has no measured shot.`);
        const { shot_match: _done, ...rest } = s;
        return withLut(rest, luts.get(id));
      }),
    },
  };
}

/** the measure of frames of one source (see Usage --stats): each frame's own and all of them together. With person_reader
 * {argv} and a work folder, each frame's skin is read inside the head boxes the reader finds on it (a full-size picture). */
export async function measurePictures({ source, grade, frames, at_once = 8, person_reader, work, limits }) {
  if (!source || !Array.isArray(frames) || !frames.length) throw new Error('--stats needs {source, frames: [{at, mask?}]}');
  const chain = ['format=yuv420p', ...(grade ? [grade] : [])];
  const faces = person_reader && work
    ? await inTurns(frames.map((f, k) => () => headsAt(source, f.at, chain, person_reader, work, `stats-${k}`)), at_once) : frames.map(() => []);
  const read = await inTurns(frames.map(f => () => frameAt(source, f.at, chain).then(x => ({ ...x, mask: f.mask ?? [] }))), at_once);
  const heads = faces.flat();
  const skin = heads.length ? skinOf(await inTurns(heads.map(h => () => headPixels(h)), at_once)) : null;
  const stats = { ...pictureStats(read), skin };
  return { stats, heads: heads.length, ...(limits ? { outside: outsideLimits(stats, limits) } : {}), frames: read.map((x, k) => ({ at: frames[k].at, stats: pictureStats([x]) })) };
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  const args = new Map();
  for (let at = 2; at < process.argv.length; at += 2) args.set(process.argv[at].replace(/^--/, ''), process.argv[at + 1]);
  try {
    if (args.get('stats')) {
      process.stdout.write(`${JSON.stringify(await measurePictures(JSON.parse(args.get('stats'))))}\n`);
    } else {
      if (!args.get('edl') || !args.get('folder')) throw new Error('usage: match-shots.mjs --edl JSON --folder DIR [--samples N --edge-s S --min-span-s S --strength X --at-once N --known FILE --target JSON --tolerance JSON --clipped-share-max N] | --stats JSON');
      const rules = {};
      if (args.get('known')) rules.known = JSON.parse(readFileSync(args.get('known'), 'utf8'));
      if (args.get('known-before')) rules.known_before = JSON.parse(readFileSync(args.get('known-before'), 'utf8'));
      if (args.get('target')) rules.target = JSON.parse(args.get('target'));
      if (args.get('tolerance')) rules.tolerance = JSON.parse(args.get('tolerance'));
      if (args.get('person-reader')) rules.person_reader = JSON.parse(args.get('person-reader'));
      if (args.get('limits')) rules.limits = JSON.parse(args.get('limits'));
      for (const [flag, key] of [['samples', 'samples'], ['edge-s', 'edge_s'], ['min-span-s', 'min_span_s'], ['strength', 'strength'], ['at-once', 'at_once'], ['clipped-share-max', 'clipped_share_max']]) if (args.has(flag)) rules[key] = Number(args.get(flag));
      process.stdout.write(`${JSON.stringify(await matchShots(JSON.parse(args.get('edl')), args.get('folder'), rules))}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
