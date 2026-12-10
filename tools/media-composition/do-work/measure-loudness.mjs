/**
 * #223 Loudness QC PRODUCER (publish-readiness gate). The autonomous pipeline posts reels to IG / YouTube, which
 * expect a target integrated loudness (~-14 LUFS) and no true-peak clipping; a reel that is too loud gets turned
 * down by the platform (and sounds worse) and one that clips distorts. This MEASURES a finished file's real
 * integrated loudness (LUFS), loudness range (LRA), and true peak (dBFS) with ffmpeg `ebur128`, and a pure gate
 * decides whether it is publish-ready. It is a PRODUCER: it only MEASURES; the FIX is the existing master
 * loudnorm (#93 `master_loudnorm`), so there is ZERO new render code (L069). Measure (impure ffmpeg) is split
 * from the gate (pure, unit-tested), so the same gate serves the producer and the UI.
 */
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

/**
 * The ffmpeg arguments that measure one file's loudness (ebur128 with true peak, no output file). `from` and `seconds`
 * measure one stretch of it; `channels` measures it as heard at that channel count (a mono voice heard in stereo is
 * 3 LU louder than its one channel).
 */
export const loudnessArgs = (file, { from, seconds, channels } = {}) => [
  '-hide_banner', '-nostats',
  ...(Number.isFinite(from) && from > 0 ? ['-ss', String(from)] : []),
  ...(Number.isFinite(seconds) && seconds > 0 ? ['-t', String(seconds)] : []),
  '-i', file, '-vn', ...(Number.isInteger(channels) && channels > 0 ? ['-ac', String(channels)] : []),
  '-af', 'ebur128=peak=true', '-f', 'null', '-',
];

/**
 * PURE: read ffmpeg's final ebur128 Summary into `{ integrated_lufs, lra_lu, true_peak_dbfs }`.
 * Missing or invalid metrics throw. An explicitly reported -inf LUFS or peak is null, since JSON cannot carry
 * negative infinity; a missing metric is never a measured zero or evidence of silence.
 */
export function readLoudnessSummary(text) {
  const markers = [...text.matchAll(/^[ \t]*(?:\[[^\r\n]+\][ \t]*)?Summary:[ \t]*\r?$/gm)];
  const last = markers.at(-1);
  if (!last) throw new Error('ffmpeg returned no final ebur128 Summary; loudness was not measured');
  const summary = text.slice(last.index + last[0].length);
  const metric = (label, unit, allowNegativeInfinity = false) => {
    const match = summary.match(new RegExp(`^[ \\t]*${label}:[ \\t]*(\\S+)[ \\t]+${unit}[ \\t]*\\r?$`, 'm'));
    if (!match) throw new Error(`ffmpeg final ebur128 Summary is missing ${label} (${unit}); loudness was not measured`);
    if (allowNegativeInfinity && match[1] === '-inf') return null;
    const value = Number(match[1]);
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(match[1]) || !Number.isFinite(value))
      throw new Error(`ffmpeg final ebur128 Summary has invalid ${label} (${unit}); loudness was not measured`);
    return value;
  };
  return {
    integrated_lufs: metric('I', 'LUFS', true),
    lra_lu: metric('LRA', 'LU'),
    true_peak_dbfs: metric('Peak', 'dBFS', true),
  };
}

// The ffmpeg runner exits 127 when ffmpeg itself could not be started, and says why (spawn ffmpeg ENOENT) on its last line.
const NOT_STARTED = 127;
const lastLine = text => String(text || '').trim().split('\n').pop();

/** Measure a file's loudness (or one stretch of it, see loudnessArgs), blocking. Returns the `readLoudnessSummary` shape. */
export function measureLoudness(file, stretch = {}) {
  const r = spawnSync(FFMPEG, loudnessArgs(file, stretch), { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.error) throw new Error(`ffmpeg could not measure loudness: ${r.error.message}`, { cause: r.error });
  if (r.status === NOT_STARTED) throw new Error(`ffmpeg could not measure loudness: ${lastLine(r.stderr)}`);
  if (r.status !== 0) throw new Error(`ffmpeg ${r.signal ? `was stopped by ${r.signal}` : `exited ${r.status}`} measuring loudness; check that the input has decodable audio`);
  return readLoudnessSummary(`${r.stdout || ''}${r.stderr || ''}`);
}

/**
 * PURE: the noise floor of a run of 50 ms RMS levels (dBFS, one per window): their 10th percentile. Speech fills most of its
 * windows, so the quietest tenth is the room between the words; a made voice with digital silence between its words has a floor
 * of -Infinity (no noise to raise). null when no window has any sound.
 */
export function floorOfLevels(levels) {
  if (!levels.some(Number.isFinite)) return null;
  const sorted = [...levels].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * 0.1)];
}

/** The ffmpeg arguments that print the RMS level (dBFS) of every 50 ms window of one stretch of a file, as heard at `channels`. */
export const floorArgs = (file, { from, seconds, channels } = {}) => [
  '-hide_banner', '-nostats',
  ...(Number.isFinite(from) && from > 0 ? ['-ss', String(from)] : []),
  ...(Number.isFinite(seconds) && seconds > 0 ? ['-t', String(seconds)] : []),
  '-i', file, '-vn', ...(Number.isInteger(channels) && channels > 0 ? ['-ac', String(channels)] : []),
  '-af', 'aresample=48000,asetnsamples=n=2400:p=0,astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-',
  '-f', 'null', '-',
];

/** Measure the noise floor (dBFS) of a file or one stretch of it (see floorOfLevels), blocking; null when it has no sound. */
export function measureFloor(file, stretch = {}) {
  const r = spawnSync(FFMPEG, floorArgs(file, stretch), { encoding: 'utf8', maxBuffer: 1 << 28 });
  const levels = [...`${r.stdout || ''}`.matchAll(/lavfi\.astats\.Overall\.RMS_level=(-?[0-9.]+|-inf)/g)].map(m => (m[1] === '-inf' ? -Infinity : Number(m[1])));
  return floorOfLevels(levels);
}

/**
 * Measure a file's loudness without blocking the caller's thread. `command` lets a host run ffmpeg under a
 * scheduler (e.g. `['taskpolicy', '-b']` for background I/O on macOS); `signal` stops the measurement.
 * Resolves the `readLoudnessSummary` shape; rejects when ffmpeg cannot start, exits non-zero or omits valid metrics.
 */
export function measureLoudnessAsync(file, { command = [], signal } = {}) {
  return new Promise((resolve, reject) => {
    const [program, ...prefix] = [...command, FFMPEG];
    const child = spawn(program, [...prefix, ...loudnessArgs(file)], { stdio: ['ignore', 'ignore', 'pipe'], signal });
    let tail = '';
    child.stderr.setEncoding('utf8');
    // The summary is at the very end; keep only the last 64 KB of progress output.
    child.stderr.on('data', (chunk) => { tail = (tail + chunk).slice(-65536); });
    child.once('error', reject);
    child.once('close', (code, stoppedBy) => {
      if (code === NOT_STARTED) return reject(new Error(`ffmpeg could not measure loudness: ${lastLine(tail)}`));
      if (code !== 0) return reject(new Error(`ffmpeg ${stoppedBy ? `was stopped by ${stoppedBy}` : `exited ${code}`} measuring loudness; check that the input has decodable audio`));
      try { resolve(readLoudnessSummary(tail)); } catch (error) { reject(error); }
    });
  });
}

/**
 * PURE publish-readiness gate. `ok` iff the integrated loudness is within `tolerance` LU of `targetLufs` AND the
 * true peak does not exceed `maxTruePeak` dBFS. Returns `{ ok, reasons:[...] }` naming every failure (too loud /
 * too quiet / clipping / unmeasured), so the caller can decide to re-normalize (bump master_loudnorm) or post.
 */
export function loudnessGate(m, { targetLufs = -14, tolerance = 1, maxTruePeak = -1 } = {}) {
  const reasons = [];
  if (m.integrated_lufs === null || m.integrated_lufs === undefined) reasons.push('loudness-unmeasured');
  else if (m.integrated_lufs > targetLufs + tolerance) reasons.push('too-loud');
  else if (m.integrated_lufs < targetLufs - tolerance) reasons.push('too-quiet');
  if (m.true_peak_dbfs !== null && m.true_peak_dbfs !== undefined && m.true_peak_dbfs > maxTruePeak) reasons.push('true-peak-clipping');
  return { ok: reasons.length === 0, reasons };
}

/** Convenience: measure a file and gate it in one call. */
export function checkPublishLoudness(file, opts = {}) {
  const m = measureLoudness(file);
  return { ...m, ...loudnessGate(m, opts) };
}

// CLI: node measure-loudness.mjs <file> [--target L] [--tolerance T] [--max-peak P]
if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  const [file, ...rest] = process.argv.slice(2);
  if (!file) { console.error('usage: measure-loudness.mjs <file> [--target L] [--tolerance T] [--max-peak P]'); process.exit(2); }
  const opt = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i], v = Number(rest[i + 1]);
    if (k === '--target') opt.targetLufs = v;
    else if (k === '--tolerance') opt.tolerance = v;
    else if (k === '--max-peak') opt.maxTruePeak = v;
  }
  try {
    process.stdout.write(JSON.stringify({ result: checkPublishLoudness(file, opt) }) + '\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
