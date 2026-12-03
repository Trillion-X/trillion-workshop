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
 * version `measureVersion`) is: L*a*b* mean and spread, the median L*, the share of clipped pixels (any channel at or above
 * `clippedCode`), and the colour cast (the mean a* and b* of the near-neutral pixels, so a green court is not read as a green
 * cast).
 *
 * THEN GRADE TOWARD A TARGET. The target is `rules.target` (the format's colour target, read from its row by the caller:
 * {median_L, std_L?, cast: [a, b], white_L?}, with `rules.tolerance` {median_L, std_L, cast} and `rules.clipped_share_max`);
 * without one it is the group's pooled measure. A clip inside the tolerance is not moved (`moveOf`): a clip already at the
 * look (a source graded before, Dec 2 2026) gets no LUT at all, and one named `shot_match.graded: true` is measured but never
 * moved. A measure outside its tolerance is moved all the way to the target. Exposure carries the median L* to the target on a curve that keeps black at 0 and white at 100
 * (a straight shift greyed the whites and turned the black bars red when tried on the v18 spans), the spread scaled toward
 * std_L (at most 0.8x..1.2x); a clip whose clipped share is over the limit also has its highlights rolled off under white_L;
 * the cast moves a* and b* by the neutral pixels' distance from the target cast, fading to none at black and white, so
 * scene colours keep their own hue and bars stay black. Every clip's measure, move and why
 * come back in `moves`.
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
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRenderDimensions } from './resolve-render-dimensions.mjs';
import { pathToFileURL } from 'node:url';

const M = [[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]];
const WHITE = M.map(row => row[0] + row[1] + row[2]);
const INV = invert3(M);

/** the version of pictureStats: stats kept under an older version (measured with the bars) are measured again */
export const measureVersion = 2;
/** an 8-bit code at or above which a channel is clipped */
export const clippedCode = 250;
/** the brightest an edge row or column of a frame may be, and how far its pixels may differ, and still be a bar */
const barCode = 64;
const barSpread = 12;
/** a near-neutral pixel: chroma under this, L* between these; the cast is the mean a*, b* of these pixels */
const neutral = { chroma: 12, L: [15, 95], least_share: 0.01 };
const defaults = { tolerance: { median_L: 4, std_L: 3, cast: 2 }, clipped_share_max: 0.02, white_L: 94 };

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
 * median_L, clipped_share, cast: [a, b] | null, neutral_share, pixels}.
 */
export function pictureStats(frames) {
  const sum = [0, 0, 0], sq = [0, 0, 0], hist = new Uint32Array(201), castSum = [0, 0];
  let n = 0, clipped = 0, neutrals = 0;
  for (const { bytes, width, height, mask = [] } of frames) {
    const masks = mask.map(([x0, y0, x1, y1]) => [x0 * width, y0 * height, x1 * width, y1 * height]);
    const area = activeArea(bytes, width, height, masks);
    for (let y = area.top; y < area.bottom; y += 1) {
      for (let x = area.left; x < area.right; x += 1) {
        if (masks.some(([x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1)) continue;
        const p = (y * width + x) * 3;
        const v = lab([bytes[p] / 255, bytes[p + 1] / 255, bytes[p + 2] / 255]);
        for (let c = 0; c < 3; c += 1) { sum[c] += v[c]; sq[c] += v[c] * v[c]; }
        hist[Math.max(0, Math.min(200, Math.round(v[0] * 2)))] += 1;
        if (Math.max(bytes[p], bytes[p + 1], bytes[p + 2]) >= clippedCode) clipped += 1;
        if (Math.hypot(v[1], v[2]) < neutral.chroma && v[0] > neutral.L[0] && v[0] < neutral.L[1]) {
          castSum[0] += v[1]; castSum[1] += v[2]; neutrals += 1;
        }
        n += 1;
      }
    }
  }
  if (!n) throw new Error('A picture measure found no picture: every pixel was a bar or under a mask.');
  const mean = sum.map(s => s / n);
  let seen = 0, median = 0;
  for (let k = 0; k < hist.length; k += 1) { seen += hist[k]; if (seen * 2 >= n) { median = k / 2; break; } }
  const castKnown = neutrals / n >= neutral.least_share;
  return {
    v: measureVersion,
    mean,
    std: sq.map((s, c) => Math.sqrt(Math.max(0, s / n - mean[c] * mean[c]))),
    median_L: median,
    clipped_share: clipped / n,
    cast: castKnown ? [castSum[0] / neutrals, castSum[1] / neutrals] : null,
    neutral_share: neutrals / n,
    pixels: n,
  };
}

/** x when it lies outside a tolerance either side of 0, else 0: a measure near its target is left alone, one off it is moved
 * all the way (moving only the part beyond it would leave a blown clip at the tolerance's edge) */
const beyond = (x, tolerance) => (Math.abs(x) > tolerance ? x : 0);

/**
 * How a clip with measure `stats` moves toward `target` {median_L, std_L?, cast?: [a, b], white_L?}: each measure outside
 * `tolerance` {median_L, std_L, cast} is moved to the target, each inside it is left alone. {shift_L, ratio_L, pivot_L, white_L (null: no roll-off), da, db, identity, why}.
 */
export function moveOf(stats, target, { tolerance = defaults.tolerance, clipped_share_max = defaults.clipped_share_max } = {}) {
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
  const identity = !shiftL && ratio === 1 && !blown && !cast[0] && !cast[1];
  return {
    shift_L: shiftL, ratio_L: ratio, pivot_L: stats.median_L, white_L: white, da: cast[0], db: cast[1], identity,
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
  if (move.white_L !== null && move.white_L !== undefined) {
    // a soft shoulder: from the knee up, what reached 100 is brought under white_L, the rest in proportion
    const top = target + (100 - target) * move.ratio_L;
    const knee = Math.min(move.white_L - 10, top - 1);
    if (top > move.white_L && L1 > knee) L1 = knee + ((L1 - knee) * (move.white_L - knee)) / (top - knee);
  }
  L1 = Math.min(100, Math.max(0, L1));
  const w = castWeight(L1);
  const out = [L1, a + move.da * w, b + move.db * w];
  return out.map((v, c) => [L, a, b][c] + strength * (v - [L, a, b][c]));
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

/**
 * The picture a clip is fitted to the edit's size by, as video-compose renders it: its crop_rect (a 0..1 part of the source) first,
 * then stretched to the size, or (a `reframe` whose fill_mode is a colour) fitted inside it with bars of that colour, or (a reframe
 * with no fill_mode, or 'crop') the cover window of the reframe's aspect, at the middle of its track's centres when it follows a
 * track (a window that slides keeps the same look). A blurred fill is refused: its frame mixes two pictures this measure does not draw.
 */
function fitted(segment, size) {
  const parts = [];
  const r = segment.crop_rect;
  if (r && typeof r === 'object' && r.w > 0 && r.h > 0) {
    const n = (v) => Math.round(Math.min(1, Math.max(0, Number(v) || 0)) * 1000) / 1000;
    parts.push(`crop=w=iw*${n(r.w)}:h=ih*${n(r.h)}:x=iw*${n(r.x)}:y=ih*${n(r.y)}`);
  }
  const fill = typeof segment.reframe?.fill_mode === 'string' ? segment.reframe.fill_mode.trim() : '';
  if (!segment.reframe) return [...parts, `scale=${size.width}:${size.height}`];
  if (fill && fill !== 'crop' && fill !== 'blur')
    return [...parts, `scale=${size.width}:${size.height}:force_original_aspect_ratio=decrease`, `pad=${size.width}:${size.height}:(ow-iw)/2:(oh-ih)/2:color=${fill}`];
  if (fill === 'blur') throw new Error(`Clip ${segment.id} is reframed with a blur fill; a shot match measures clips that are cropped, stretched or fitted with bars.`);
  const aw = Number.isFinite(segment.reframe.aspect_w) ? segment.reframe.aspect_w : 9;
  const ah = Number.isFinite(segment.reframe.aspect_h) ? segment.reframe.aspect_h : 16;
  const track = Array.isArray(segment.reframe.track) ? segment.reframe.track : [];
  const mid = (key) => {
    const v = track.map((k) => k[key]).filter(Number.isFinite);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0.5;
  };
  parts.push(`crop=w=min(iw\\,ih*${aw}/${ah}):h=min(ih\\,iw*${ah}/${aw}):x=clip(${mid('cx').toFixed(4)}*iw-ow/2\\,0\\,iw-ow):y=clip(${mid('cy').toFixed(4)}*ih-oh/2\\,0\\,ih-oh)`);
  return [...parts, `scale=${size.width}:${size.height}`];
}

/** the frame at `t` of a source through a filter chain, 320 px wide, as {bytes, width, height} (rgb24) */
function frameAt(source, t, chain) {
  const vf = [...chain, 'scale=320:-2', 'format=rgb24'].join(',');
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-nostdin', '-v', 'error', '-ss', t.toFixed(3), '-i', source, '-frames:v', '1', '-vf', vf, '-f', 'rawvideo', '-'],
      { maxBuffer: 1 << 28, encoding: 'buffer' }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`A picture could not be measured at ${t.toFixed(3)} s of ${source}: ${String(stderr || error.message).slice(-300)}`));
        resolve({ bytes: stdout, width: 320, height: stdout.length / (320 * 3) });
      });
  });
}

/** the pixels of the frame at `t` of a clip's source, fitted and graded as it is rendered */
function measuredFrame(segment, t, size) {
  return frameAt(segment.source, t, [...fitted(segment, size), 'setsar=1', 'format=yuv420p', ...(segment.grade ? [segment.grade] : [])]);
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

const summary = s => ({ median_L: round(s.median_L, 2), std_L: round(s.std[0], 2), clipped_share: round(s.clipped_share, 4), cast: s.cast ? s.cast.map(v => round(v, 2)) : null });

/** the edit with each clip that is outside the target look graded toward it by `lut3d` of its LUT (written into folder). Its
 * sample frames are read `at_once` at a time (default 8): each read over a stream mostly waits for its first byte. */
export async function matchShots(edl, folder, rules = {}) {
  const r = { samples: 5, edge_s: 0.25, min_span_s: 0.5, strength: 1, at_once: 8, ...rules };
  const size = resolveRenderDimensions(edl.encode ?? {});
  const segments = edl.spine?.segments ?? [];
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
  const frames = await inTurns(jobs, r.at_once);
  const measuredStats = {};
  for (const s of measuring) {
    const key = s.shot_match.key;
    const stats = isKnown(s) ? known[key] : pictureStats(frames.filter(([m]) => m === s).map(([, frame]) => frame));
    if (key) measuredStats[key] = stats;
    if (!groups.has(s.shot_match.group)) groups.set(s.shot_match.group, new Map());
    groups.get(s.shot_match.group).set(s.id, { stats, graded: s.shot_match.graded === true });
  }
  mkdirSync(folder, { recursive: true });
  const luts = new Map(), moves = {};
  for (const [group, measured] of groups) {
    const target = r.target ?? pooled([...measured.values()].map(m => m.stats));
    for (const [id, { stats, graded }] of measured) {
      const move = graded
        ? { identity: true, why: ['graded at its source (shot_match.graded): measured, not moved'] }
        : moveOf(stats, target, { tolerance: r.tolerance, clipped_share_max: r.clipped_share_max });
      moves[id] = { group, target_from: r.target ? 'target' : 'pooled', measured: summary(stats), move: Object.fromEntries(Object.entries(move).map(([k, v]) => [k, typeof v === 'number' ? round(v) : v])) };
      if (move.identity) continue;
      const file = join(folder, `${id}.cube`);
      writeFileSync(file, cubeText(move, r.strength, `shot match ${group} ${id}`));
      luts.set(id, file);
    }
  }
  const withLut = (s, file) => (file ? { ...s, grade: [s.grade, `lut3d=file=${quoted(file)}`].filter(Boolean).join(',') } : s);
  return {
    ...edl,
    measured_stats: measuredStats,
    moves,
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

/** the measure of frames of one source (see Usage --stats): each frame's own and all of them together */
export async function measurePictures({ source, grade, frames, at_once = 8 }) {
  if (!source || !Array.isArray(frames) || !frames.length) throw new Error('--stats needs {source, frames: [{at, mask?}]}');
  const read = await inTurns(frames.map(f => () => frameAt(source, f.at, ['format=yuv420p', ...(grade ? [grade] : [])]).then(x => ({ ...x, mask: f.mask ?? [] }))), at_once);
  return { stats: pictureStats(read), frames: read.map((x, k) => ({ at: frames[k].at, stats: pictureStats([x]) })) };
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
      if (args.get('target')) rules.target = JSON.parse(args.get('target'));
      if (args.get('tolerance')) rules.tolerance = JSON.parse(args.get('tolerance'));
      for (const [flag, key] of [['samples', 'samples'], ['edge-s', 'edge_s'], ['min-span-s', 'min_span_s'], ['strength', 'strength'], ['at-once', 'at_once'], ['clipped-share-max', 'clipped_share_max']]) if (args.has(flag)) rules[key] = Number(args.get(flag));
      process.stdout.write(`${JSON.stringify(await matchShots(JSON.parse(args.get('edl')), args.get('folder'), rules))}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
