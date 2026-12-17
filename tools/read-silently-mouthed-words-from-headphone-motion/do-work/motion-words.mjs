// tools/read-silently-mouthed-words-from-headphone-motion/do-work/motion-words.mjs
//
// Purpose: tell which of a person's own trained words or sentences a take of headphone head motion is, from the motion
// alone, and measure how well that works on their takes. A take is the motion samples of one silently mouthed word
// or sentence: { t (seconds), rr (rotation rate, rad/s, [x, y, z]), ua (user acceleration, g, [x, y, z]) }.
//
// Adapted from silent-speech (https://github.com/Spiro-12/silent-speech, commit 5c0c849555, web/src/ml/preprocess.ts,
// dtw.ts, knn.ts and eval.ts), Copyright (c) 2026 Spiro El Khoury, MIT License; the full notice is in
// do-work/third-party-licences.txt. The label-permutation test follows subvox (https://github.com/joeblau/subvox,
// commit 591d028385), Copyright (c) 2026 Joe Blau, MIT License. Every number is read from read-data/settings.json.
//
// How a take is read:
//   1. Preprocess (per channel): a right bud take is mirrored into the left bud frame; samples are put on a 50 Hz grid
//      by linear interpolation; a zero-phase 2nd order Butterworth high pass removes slow head sway; the take is
//      resampled to L points; each channel is z-scored on its own (norm 'clip') or by the training stats ('global').
//   2. Dependent multivariate DTW (one warp path for all channels, Sakoe-Chiba band) against every kept take.
//   3. Distance-weighted vote of the k nearest kept takes gives the words.
//   4. Confidence = vote share x separation: a softmax over every label's nearest distance plus two virtual takes,
//      "unknown" at unknown_at x dRef and "stillness" at stillness_at x the take's own energy. dRef is the median
//      distance from each kept take to the nearest other take of its label. A take far from everything, or with no
//      movement, scores low, so it is not read as words.
//   5. accepted = the words are not the nothing label and confidence >= threshold.
import { readFileSync } from 'node:fs';

export const SETTINGS = JSON.parse(readFileSync(new URL('../read-data/settings.json', import.meta.url), 'utf8'));
const S = SETTINGS;
export const NOTHING = S.nothing_label;

/** The options with every default filled in; a wrong option is refused with what to give instead. */
export function resolveOptions(options = {}) {
  const known = Object.keys(S.defaults);
  for (const key of Object.keys(options)) {
    if (!known.includes(key)) throw new Error(`options.${key} is not an option; the options are ${known.join(', ')}.`);
  }
  const o = { ...S.defaults, ...options, channels: [...(options.channels ?? S.defaults.channels)] };
  if (o.channels.length === 0) throw new Error('options.channels is empty; give one or more of ' + Object.keys(S.channels).join(', ') + '.');
  for (const c of o.channels) if (!(c in S.channels)) throw new Error(`options.channels has ${c}; give only ${Object.keys(S.channels).join(', ')}.`);
  if (!Number.isInteger(o.L) || o.L < 2) throw new Error(`options.L must be a whole number of 2 or more (got ${o.L}).`);
  if (!Number.isInteger(o.k) || o.k < 1) throw new Error(`options.k must be a whole number of 1 or more (got ${o.k}).`);
  if (!(o.band >= 0)) throw new Error(`options.band must be 0 or more (got ${o.band}).`);
  if (!(o.hpHz < S.grid_hz / 2)) throw new Error(`options.hpHz must be below ${S.grid_hz / 2} (got ${o.hpHz}).`);
  if (o.norm !== 'clip' && o.norm !== 'global') throw new Error(`options.norm must be clip or global (got ${o.norm}).`);
  if (!Number.isFinite(o.threshold)) throw new Error('options.threshold must be a number between 0 and 1.');
  if (o.budNorm !== 'mirror' && o.budNorm !== 'none') throw new Error(`options.budNorm must be mirror or none (got ${o.budNorm}).`);
  return o;
}

// ---------- Step 1: bud frame and a uniform grid ----------

/** [channel][n] on the grid t0 + k / grid_hz; a right bud take is mirrored when `mirror`. */
export function toGrid(samples, channels, mirror = false) {
  if (!Array.isArray(samples) || samples.length === 0) throw new Error('a take has no samples; record the take again.');
  const order = samples.map((_, i) => i).sort((i, j) => samples[i].t - samples[j].t || i - j);
  const keep = [order[0]];
  for (let q = 1; q < order.length; q++) if (samples[order[q]].t > samples[keep[keep.length - 1]].t) keep.push(order[q]);
  const m = keep.length;
  const t = Float64Array.from(keep, (i) => samples[i].t);
  if (!Number.isFinite(t[0]) || !Number.isFinite(t[m - 1])) throw new Error('a take has a sample with no time t (seconds).');
  const span = t[m - 1] - t[0];
  if (span > S.max_clip_seconds) throw new Error(`a take spans ${span.toFixed(1)} s; a take is at most ${S.max_clip_seconds} s.`);
  const n = Math.floor(span * S.grid_hz + S.grid_eps) + 1;
  return channels.map((name) => {
    const { field, index, mirrors } = S.channels[name];
    const sign = mirror && mirrors ? -1 : 1;
    const v = Float64Array.from(keep, (i) => {
      const value = samples[i][field]?.[index];
      if (!Number.isFinite(value)) throw new Error(`a take's sample has no ${field}[${index}]; every sample needs rr and ua as [x, y, z].`);
      return sign * value;
    });
    const g = new Float64Array(n);
    let p = 0;
    for (let k = 0; k < n; k++) {
      const x = t[0] + k / S.grid_hz;
      while (p < m - 2 && t[p + 1] <= x) p++;
      if (m === 1 || x >= t[m - 1]) g[k] = v[m - 1];
      else if (x <= t[0]) g[k] = v[0];
      else g[k] = v[p] + ((v[p + 1] - v[p]) / (t[p + 1] - t[p])) * (x - t[p]);
    }
    return g;
  });
}

// ---------- Step 2: zero phase Butterworth high pass (scipy's butter + filtfilt, padtype odd) ----------

export function butterHighpass2(fc, fs = S.grid_hz) {
  const K = Math.tan((Math.PI * fc) / fs);
  const K2 = K * K;
  const norm = 1 / (1 + Math.SQRT2 * K + K2);
  return { b: [norm, -2 * norm, norm], a: [1, 2 * (K2 - 1) * norm, (1 - Math.SQRT2 * K + K2) * norm] };
}

/** scipy.signal.lfilter_zi for a 2nd order filter (a[0] = 1): (I - companion(a).T) zi = b[1:] - a[1:] * b[0]. */
function lfilterZi(b, a) {
  const m00 = 1 + a[1], m01 = -1, m10 = a[2], m11 = 1;
  const r0 = b[1] - a[1] * b[0], r1 = b[2] - a[2] * b[0];
  const det = m00 * m11 - m01 * m10;
  return [(r0 * m11 - m01 * r1) / det, (m00 * r1 - m10 * r0) / det];
}

function lfilter(b, a, x, z0, z1) {
  const y = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const yi = b[0] * xi + z0;
    z0 = b[1] * xi + z1 - a[1] * yi;
    z1 = b[2] * xi - a[2] * yi;
    y[i] = yi;
  }
  return y;
}

export function filtfilt(b, a, x, padlen) {
  const n = x.length;
  if (n === 0) return new Float64Array(0);
  const e = padlen;
  const ext = new Float64Array(n + 2 * e);
  for (let i = 0; i < e; i++) ext[i] = 2 * x[0] - x[e - i];
  ext.set(x, e);
  for (let i = 0; i < e; i++) ext[e + n + i] = 2 * x[n - 1] - x[n - 2 - i];
  const zi = lfilterZi(b, a);
  const forward = lfilter(b, a, ext, zi[0] * ext[0], zi[1] * ext[0]).reverse();
  const backward = lfilter(b, a, forward, zi[0] * forward[0], zi[1] * forward[0]).reverse();
  return backward.slice(e, e + n);
}

export function highpass(x, hpHz) {
  if (!(hpHz > 0)) return x.slice();
  const { b, a } = butterHighpass2(hpHz);
  return filtfilt(b, a, x, Math.min(9, x.length - 1));
}

// ---------- Step 3: resample to L ----------

export function resampleLinear(x, L) {
  const n = x.length;
  const out = new Float64Array(L);
  for (let j = 0; j < L; j++) {
    const pos = (j * (n - 1)) / (L - 1);
    const i = Math.floor(pos);
    out[j] = i >= n - 1 ? x[n - 1] : x[i] + (pos - i) * (x[i + 1] - x[i]);
  }
  return out;
}

/** Steps 1 to 3: [channel][L] in float64, before normalization. */
export function preprocessRaw(samples, o, loc) {
  const mirror = o.budNorm === 'mirror' && loc === 'right';
  return toGrid(samples, o.channels, mirror).map((g) => resampleLinear(highpass(g, o.hpHz), o.L));
}

// ---------- Step 4: normalization ----------

function meanStd(x) {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i];
  const mean = s / x.length;
  let v = 0;
  for (let i = 0; i < x.length; i++) v += (x[i] - mean) ** 2;
  return [mean, Math.sqrt(v / x.length)];
}

const median = (values) => {
  const s = [...values].sort((p, q) => p - q);
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};

/** 'clip': a per channel std floor of 0.5 x the median take std; 'global': mean and std over every value. */
export function computeNorm(raws, mode, channelCount) {
  if (mode === 'clip') {
    const std = raws.length === 0 ? new Array(channelCount).fill(S.std_floor)
      : Array.from({ length: channelCount }, (_, c) => Math.max(0.5 * median(raws.map((r) => meanStd(r[c])[1])), S.std_floor));
    return { mean: new Array(channelCount).fill(0), std };
  }
  const mean = new Array(channelCount).fill(0);
  const std = new Array(channelCount).fill(1);
  for (let c = 0; c < channelCount && raws.length; c++) {
    let s = 0, n = 0;
    for (const r of raws) for (const v of r[c]) { s += v; n++; }
    const m = s / n;
    let v2 = 0;
    for (const r of raws) for (const v of r[c]) v2 += (v - m) ** 2;
    mean[c] = m;
    std[c] = Math.max(Math.sqrt(v2 / n), S.std_floor);
  }
  return { mean, std };
}

/** Step 4 straight into interleaved [L][channel] float32 (what DTW reads). */
export function normalize(raw, mode, norm) {
  if (norm.std.length !== raw.length) throw new Error(`the model has ${norm.std.length} channels and the take has ${raw.length}.`);
  const C = raw.length, n = raw[0].length;
  const out = new Float32Array(n * C);
  for (let c = 0; c < C; c++) {
    const [m, s] = meanStd(raw[c]);
    const mean = mode === 'global' ? norm.mean[c] : m;
    const sd = mode === 'global' ? Math.max(norm.std[c], S.std_floor) : Math.max(s, norm.std[c], S.std_floor);
    for (let i = 0; i < n; i++) out[i * C + c] = (raw[c][i] - mean) / sd;
  }
  return out;
}

// ---------- DTW ----------

export const bandRadius = (band, L) => Math.max(1, Math.floor(band * L + 0.5));

let rowA = new Float64Array(0);
let rowB = new Float64Array(0);

/** Dependent DTW on interleaved a (n x C) and b (m x C), band radius r; Infinity once every cell of a row passes cutoff. */
export function dtw(a, n, b, m, C, r, cutoff = Infinity) {
  if (n === 0 || m === 0) return n === m ? 0 : Infinity;
  const R = Math.max(Math.floor(r), Math.abs(n - m), 0);
  if (rowA.length < m + 1) { rowA = new Float64Array(m + 1); rowB = new Float64Array(m + 1); }
  let prev = rowA, cur = rowB;
  prev.fill(Infinity, 0, m + 1);
  prev[0] = 0;
  for (let i = 0; i < n; i++) {
    const jlo = i - R > 0 ? i - R : 0;
    const jhi = i + R < m - 1 ? i + R : m - 1;
    cur[jlo] = Infinity;
    const ai = i * C;
    let rowMin = Infinity;
    let diag = prev[jlo];
    let left = Infinity;
    for (let j = jlo; j <= jhi; j++) {
      const bj = j * C;
      let cost = 0;
      for (let c = 0; c < C; c++) { const d = a[ai + c] - b[bj + c]; cost += d * d; }
      const up = prev[j + 1];
      let best = diag < up ? diag : up;
      if (left < best) best = left;
      const v = cost + best;
      cur[j + 1] = v;
      if (v < rowMin) rowMin = v;
      diag = up;
      left = v;
    }
    if (jhi + 2 <= m) cur[jhi + 2] = Infinity;
    if (rowMin > cutoff) return Infinity;
    const swap = prev; prev = cur; cur = swap;
  }
  return prev[m];
}

const finiteMedian = (values) => {
  const s = Float64Array.from(values).filter(Number.isFinite).sort();
  const h = s.length >> 1;
  return s.length === 0 ? null : s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};

/** Shortest decimal that rounds back to the same float32, so a kept model is about half the size and lossless. */
function f32(x) {
  for (let p = 6; p < 9; p++) { const y = Number(x.toPrecision(p)); if (Math.fround(y) === x) return y; }
  return Number(x.toPrecision(9));
}

// ---------- The model: the person's kept takes ----------

export class Model {
  /** templates: [{ label, x: Float32Array interleaved [L][channel] }], already normalized. words: { label: the words it stands for }. */
  constructor(o, norm, templates, words = {}) {
    this.o = o;
    this.norm = norm;
    this.C = o.channels.length;
    this.radius = bandRadius(o.band, o.L);
    this.templates = templates;
    this.words = words;
    this.labels = [...new Set(templates.map((t) => t.label))].sort();
    this.labelIndex = new Map(this.labels.map((l, i) => [l, i]));
    this.dRef = this.referenceDistance();
  }

  /** The median, over kept takes, of the distance to the nearest other take of the same label (null with none). */
  referenceDistance() {
    const nearest = new Float64Array(this.templates.length).fill(Infinity);
    const { C, radius: r } = this;
    const L = this.o.L;
    for (let a = 0; a < this.templates.length; a++) {
      for (let b = a + 1; b < this.templates.length; b++) {
        if (this.templates[a].label !== this.templates[b].label) continue;
        const cutoff = Math.max(nearest[a], nearest[b]);
        const d = dtw(this.templates[a].x, L, this.templates[b].x, L, C, r, cutoff);
        if (d < nearest[a]) nearest[a] = d;
        if (d < nearest[b]) nearest[b] = d;
      }
    }
    return finiteMedian(nearest);
  }

  prepare(samples, loc) {
    return normalize(preprocessRaw(samples, this.o, loc), this.o.norm, this.norm);
  }

  /** Reads one take: { label, words, confidence, accepted, top }. */
  read(samples, loc) {
    return this.classify(this.prepare(samples, loc));
  }

  classify(q) {
    const N = this.templates.length;
    const nL = this.labels.length;
    if (N === 0) return { label: NOTHING, words: '', confidence: 0, accepted: false, top: [] };
    const { C, radius: r } = this;
    const L = this.o.L;
    const k = Math.min(this.o.k, N);
    for (let i = 0; i < q.length; i++) if (!Number.isFinite(q[i])) throw new Error('a take has values that are not numbers.');
    const nearest = new Float64Array(nL).fill(Infinity);
    const kd = new Float64Array(k).fill(Infinity);
    const kl = new Int32Array(k).fill(-1);
    for (const tp of this.templates) {
      const li = this.labelIndex.get(tp.label);
      const cutoff = nearest[li] > kd[k - 1] ? nearest[li] : kd[k - 1];
      const d = dtw(q, L, tp.x, L, C, r, cutoff);
      if (d < nearest[li]) nearest[li] = d;
      if (d < kd[k - 1]) {
        let s = k - 1;
        while (s > 0 && kd[s - 1] > d) { kd[s] = kd[s - 1]; kl[s] = kl[s - 1]; s--; }
        kd[s] = d; kl[s] = li;
      }
    }
    const w = new Float64Array(nL);
    let wSum = 0;
    for (let s = 0; s < k; s++) { if (kl[s] < 0) continue; const v = 1 / (kd[s] + S.vote_eps); w[kl[s]] += v; wSum += v; }
    const voted = [...Array(nL).keys()].filter((i) => w[i] > 0).sort((x, y) => w[y] - w[x] || nearest[x] - nearest[y] || x - y);
    const best = voted[0];
    const dBest = Math.min(...nearest);
    const ref = this.dRef;
    const safe = nL >= 2 && ref !== null && ref > 0 && Number.isFinite(ref);
    const T = safe ? S.separation_tau * ref : S.separation_tau * dBest + 1e-12;
    const dUnknown = safe ? S.unknown_at * ref : Infinity;
    let energy = 0;
    for (let i = 0; i < q.length; i++) energy += q[i] * q[i];
    const dStill = safe ? S.stillness_at * energy : Infinity;
    const top = -Math.min(dBest, dUnknown, dStill) / T;
    const share = (d) => Math.exp(-d / T - top);
    let z = share(dUnknown) + share(dStill);
    for (let i = 0; i < nL; i++) z += share(nearest[i]);
    const sepOf = (i) => share(nearest[i]) / z;
    const label = this.labels[best];
    let confidence = (w[best] / wSum) * (sepOf(best) + (label === NOTHING ? share(dStill) / z : 0));
    if (!safe) confidence = Math.min(confidence, Math.max(0, this.o.threshold / 2));
    const rest = [...Array(nL).keys()].filter((i) => i !== best).sort((x, y) => nearest[x] - nearest[y] || x - y).slice(0, 2);
    return {
      label,
      words: label === NOTHING ? '' : (this.words[label] ?? label),
      confidence,
      accepted: label !== NOTHING && confidence >= this.o.threshold,
      top: [{ label, score: confidence }, ...rest.map((i) => ({ label: this.labels[i], score: Math.min(sepOf(i), confidence) }))],
    };
  }

  /** The model as JSON: the same shape silent-speech exports (kind dtw-knn, v 1), plus the words each label stands for. */
  toJSON() {
    const { C } = this;
    const L = this.o.L;
    return {
      kind: 'dtw-knn',
      v: 1,
      opts: { ...this.o, channels: [...this.o.channels] },
      norm: { mean: [...this.norm.mean], std: [...this.norm.std] },
      labels: [...this.labels],
      words: { ...this.words },
      templates: this.templates.map((t) => ({ label: t.label, x: Array.from({ length: C }, (_, c) => Array.from({ length: L }, (_, i) => f32(t.x[i * C + c]))) })),
    };
  }
}

function fromRaw(labels, raws, o, words) {
  const norm = computeNorm(raws, o.norm, o.channels.length);
  return new Model(o, norm, raws.map((raw, i) => ({ label: labels[i], x: normalize(raw, o.norm, norm) })), words);
}

/** Keeps every take as a template, normalized by stats fit on these takes. */
export function train(takes, options = {}, words = {}) {
  const o = resolveOptions(options);
  const raws = takes.map((take) => preprocessRaw(take.samples, o, take.loc));
  return fromRaw(takes.map((take) => take.label), raws, o, words);
}

/** A kept model (this tool's or silent-speech's exported dtw-knn v1). */
export function loadModel(json) {
  if (!json || json.kind !== 'dtw-knn' || json.v !== 1) throw new Error('model is not a dtw-knn v1 model; give the model a train run answered.');
  const o = resolveOptions(json.opts);
  const C = o.channels.length;
  const templates = json.templates.map((t) => {
    if (!Array.isArray(t.x) || t.x.length !== C || t.x.some((row) => row.length !== o.L)) throw new Error(`model template ${t.label} has the wrong shape; train the model again.`);
    const x = new Float32Array(o.L * C);
    for (let c = 0; c < C; c++) for (let i = 0; i < o.L; i++) x[i * C + c] = t.x[c][i];
    return { label: t.label, x };
  });
  return new Model(o, json.norm, templates, json.words ?? {});
}

// ---------- Measuring it on the person's takes ----------

/**
 * Every held out reading. 'session': leave one session out (train on the others; closest to real use).
 * 'take': leave one take out. labels can replace the takes' labels (the permutation test shuffles them).
 */
export function crossValidate(takes, options, protocol, labels = takes.map((take) => take.label), raws = null) {
  const o = resolveOptions(options);
  if (takes.length < 2) throw new Error('measuring needs at least 2 takes.');
  const groups = takes.map((take, i) => (protocol === 'take' ? String(i) : String(take.session ?? '')));
  const folds = [...new Set(groups)];
  if (protocol === 'session' && folds.length < 2) throw new Error('leave one session out needs takes from at least 2 sessions; give each take a session or use protocol take.');
  const prepared = raws ?? takes.map((take) => preprocessRaw(take.samples, o, take.loc));
  const out = new Array(takes.length);
  for (const fold of folds) {
    const kept = [], held = [];
    groups.forEach((g, i) => (g === fold ? held : kept).push(i));
    const model = fromRaw(kept.map((i) => labels[i]), kept.map((i) => prepared[i]), o, {});
    for (const i of held) {
      const p = model.classify(normalize(prepared[i], o.norm, model.norm));
      out[i] = { label: labels[i], predicted: p.label, confidence: p.confidence, accepted: p.accepted, group: groups[i] };
    }
  }
  return out;
}

/** Accuracy, per session, confusion, how often 'nothing' takes fired, and how many takes fire at each bar. */
export function summarize(results, protocol) {
  const labels = [...new Set(results.flatMap((r) => [r.label, r.predicted]))].sort();
  const ix = new Map(labels.map((l, i) => [l, i]));
  const confusion = labels.map(() => new Array(labels.length).fill(0));
  let right = 0;
  const perGroup = {};
  for (const r of results) {
    confusion[ix.get(r.label)][ix.get(r.predicted)]++;
    if (r.label === r.predicted) right++;
    if (protocol === 'session') {
      perGroup[r.group] ??= { takes: 0, right: 0 };
      perGroup[r.group].takes++;
      if (r.label === r.predicted) perGroup[r.group].right++;
    }
  }
  const words = results.filter((r) => r.label !== NOTHING);
  const nothing = results.filter((r) => r.label === NOTHING);
  const coverage = S.coverage_bars.map((bar) => {
    const fired = words.filter((r) => r.predicted !== NOTHING && r.confidence >= bar);
    return { bar, fired: fired.length, wrong: fired.filter((r) => r.predicted !== r.label).length, of: words.length, nothing_fired: nothing.filter((r) => r.predicted !== NOTHING && r.confidence >= bar).length };
  });
  const classes = new Set(results.map((r) => r.label)).size;
  const answer = {
    protocol,
    takes: results.length,
    right,
    accuracy: results.length ? right / results.length : 0,
    chance: classes ? 1 / classes : 0,
    labels,
    confusion,
    coverage,
  };
  if (protocol === 'session') answer.per_session = Object.fromEntries(Object.entries(perGroup).map(([g, v]) => [g, { ...v, accuracy: v.right / v.takes }]));
  return answer;
}

/** A small seeded generator (mulberry32), so a permutation test answers the same every time. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Is the signal real? The same cross validation with the labels shuffled `count` times. p = (1 + shuffles that scored at
 * least the real accuracy) / (count + 1). A small p says the motion tells these words apart better than chance.
 */
export function permutationTest(takes, options, protocol, accuracy, count, seed = S.permutations.seed) {
  const o = resolveOptions(options);
  const raws = takes.map((take) => preprocessRaw(take.samples, o, take.loc));
  const random = seeded(seed);
  let atLeast = 0;
  const scores = [];
  for (let n = 0; n < count; n++) {
    const labels = takes.map((take) => take.label);
    for (let i = labels.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [labels[i], labels[j]] = [labels[j], labels[i]]; }
    const res = crossValidate(takes, o, protocol, labels, raws);
    const acc = res.filter((r) => r.label === r.predicted).length / res.length;
    scores.push(acc);
    if (acc >= accuracy) atLeast++;
  }
  const sorted = [...scores].sort((p, q) => p - q);
  return {
    shuffles: count,
    p_value: (1 + atLeast) / (count + 1),
    shuffled_accuracy_median: sorted.length ? sorted[sorted.length >> 1] : 0,
    shuffled_accuracy_max: sorted.length ? sorted[sorted.length - 1] : 0,
  };
}
