// tools/analyze-a-learners-swing/do-work/measure.mjs
//
// The measurement of one admitted swing against one admitted reference, on the computer the run is on, with the movement tools'
// own programs (tools/track-and-compare-movement), never a copy of their maths:
//   1. both recordings are served to ffmpeg from the person's Files as byte ranges (live-namespace files-stream.mjs
//      `streamServer`, fed by the run's own Files road), only those two identities, never kept on a disk here;
//   2. the poses of each are read by perception/pose_estimate_onnx.py, bounded by the school's stream limits;
//   3. the learner's strokes are found by find_strokes.py and the strongest one is the swing measured;
//   4. analyze_a_swing.py lines the swing up with the reference by landmarks, plans the side-by-side edit and measures the
//      differences channel by channel (swing_state.py).
// Each stage runs under stage-limits.py: a CPU-seconds ceiling the kernel enforces (RLIMIT_CPU), an address-space ceiling and a
// wall-clock ceiling; its CPU seconds and peak memory are measured and answered as the run's cost.
//
// What leaves: only derived facts (landmark seconds, speeds, crops, channel distances) and the cost. No path, no address, no
// identity of a source recording and no picture is in the answer; the side-by-side edit names its sources by role (target,
// reference). The learner's pose track is kept in Files (the learner's own derived data) and only its identity is answered, for
// the school's own rows.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { streamServer } from '../../live-namespace/do-work/files-stream.mjs';

/** A refusal the learner sees as it is: plain words, nothing secret. */
export class MeasureRefusal extends Error {}

const identityPattern = /^1f:[0-9a-f]{64}$/;
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
// The most bytes one span of the model asks: the Files tool's own span bound (its `bounds` call answers span_most 32 MiB).
const MODEL_SPAN_BYTES = 32 * 1024 * 1024;
// The most bytes one call can need from the Files stream, and so its allowance: every recording it reads is read through once
// (poses of the swing, poses of the reference; the upload probe reads the one upload), and the stream reads an open range
// at most twice while it is short (live-namespace files-stream.mjs), so one recording costs at most 2 x its length. The
// learner's upload is already at most most_input_bytes (swing.mjs), so a call's allowance is bound by that and the reference's
// length; the school's own read_bytes_most stays the ceiling. Each call runs on a folder of its own, so its release (the
// tool is the product's own lead, written when the call starts) and its allowance belong to that call alone.
const STREAM_PASSES_MOST = 2;
export const callReadBytes = (lengths, m) => Math.min(STREAM_PASSES_MOST * lengths.reduce((all, length) => all + length, 0), m.read_bytes_most);

/**
 * The school's measurement settings (settings.swing_analysis.measure), checked: the stream limits pose_estimate_onnx.py takes,
 * the per-stage ceilings, the pose model's kept identity and the stroke finder's thresholds. Anything missing is "not set up".
 */
export function measureSettingsOf(policy) {
  const m = policy?.measure;
  const limits = m?.stream_limits;
  const ok = Boolean(m && limits) && ['max_width', 'max_height', 'max_frames'].every(key => Number.isSafeInteger(limits[key]) && limits[key] > 0)
    && ['max_fps', 'max_seconds', 'probe_timeout_seconds'].every(key => positive(limits[key]))
    && positive(m.stage_cpu_seconds_most) && positive(m.stage_wall_seconds_most) && Number.isSafeInteger(m.stage_memory_bytes_most)
    && Number.isSafeInteger(m.read_bytes_most) && m.read_bytes_most > 0
    && identityPattern.test(m.pose_model?.identity ?? '') && /^[A-Za-z0-9._-]{1,80}$/.test(m.pose_model?.name ?? '')
    && positive(m.pose_conf) && positive(m.pose_iou) && positive(m.stroke_min_speed) && positive(m.stroke_min_arc);
  if (!ok) throw new MeasureRefusal('This school has not set up swing measurement yet.');
  return m;
}

/**
 * The pose model, read whole from Files through the run's road into the run's own folder and checked against its identity (a
 * model is a program's input, not a recording: small, and read once a run).
 */
async function placeModel(read, model, folder) {
  // The first span says the file's length; every later span asks no byte past its end (a span past the end is refused).
  const first = await read(model.identity, 0, 1);
  const parts = [first.bytes];
  for (let offset = first.bytes.length; offset < first.total;) {
    const span = await read(model.identity, offset, Math.min(MODEL_SPAN_BYTES, first.total - offset));
    parts.push(span.bytes);
    offset += span.bytes.length;
  }
  const bytes = Buffer.concat(parts);
  if (makeHashCodeHexFromBytes(bytes) !== model.identity) {
    throw new Error('the pose model read from Files is not the bytes its identity names');
  }
  const path = join(folder, model.name);
  writeFileSync(path, bytes, { mode: 0o400 });
  return path;
}

/**
 * One stage: `python3 stage-limits.py CEILINGS -- argv...`. Resolves with the stage's last JSON answer line (a script's
 * `{"result"}` or `{"error"}`), its exit and its measured cost; a stage stopped by a ceiling is refused in plain words.
 */
export function runStage(name, argv, m, { cwd, env, python = 'python3', limiter }) {
  const ceilings = JSON.stringify({ cpu_seconds: m.stage_cpu_seconds_most, wall_seconds: m.stage_wall_seconds_most,
    memory_bytes: m.stage_memory_bytes_most });
  return new Promise((resolve, reject) => {
    const child = spawn(python, [limiter, ceilings, '--', ...argv], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', part => { out += part; });
    child.stderr.on('data', part => { err = (err + part).slice(-4000); });
    child.on('error', reject);
    child.on('close', () => {
      const lines = out.trim().split('\n').filter(Boolean);
      let cost = null, answer = null;
      try { cost = JSON.parse(lines.pop()); } catch { cost = null; }
      for (const line of lines.reverse()) {
        try { answer = JSON.parse(line); break; } catch { /* a progress line, not an answer */ }
      }
      if (!cost || typeof cost !== 'object' || !('exit' in cost)) {
        reject(new Error(`the ${name} stage ended without its measured cost`));
        return;
      }
      const spent = { stage: name, cpu_seconds: cost.cpu_seconds, wall_seconds: cost.wall_seconds, peak_memory_bytes: cost.peak_memory_bytes };
      if (cost.stopped) {
        reject(Object.assign(new MeasureRefusal(`Your swing took more than this school's ${cost.stopped} limit to measure (${name}).`), { spent }));
        return;
      }
      if (cost.exit !== 0 && !answer?.error) {
        reject(Object.assign(new Error(`the ${name} stage failed (exit ${cost.exit}): ${err.split('\n').filter(Boolean).slice(-3).join(' | ')}`), { spent }));
        return;
      }
      resolve({ answer, exit: cost.exit, spent });
    });
  });
}

/** The strongest stroke of a learner's track: the one whose hitting wrist peaks fastest. */
export function strongestStroke(strokes) {
  const found = (strokes ?? []).filter(stroke => positive(stroke?.contact_s) && positive(stroke?.peak_speed));
  if (!found.length) throw new MeasureRefusal('No full swing was found in your video. Film one whole swing with the whole body in view.');
  return found.reduce((best, stroke) => (stroke.peak_speed > best.peak_speed ? stroke : best));
}

/** The run's cost: each stage's CPU seconds, wall seconds and peak memory, and their totals. No GPU is used (CPU onnxruntime). */
export function costOf(stages) {
  const sum = key => Math.round(stages.reduce((total, stage) => total + (stage[key] ?? 0), 0) * 1000) / 1000;
  return { stages, cpu_seconds: sum('cpu_seconds'), wall_seconds: sum('wall_seconds'),
    peak_memory_bytes: Math.max(0, ...stages.map(stage => stage.peak_memory_bytes ?? 0)), gpu_seconds: 0 };
}

/** A derived answer with every text that names the run's folder (a pose track's path) put as its role. */
export function withoutPaths(value, folder) {
  if (typeof value === 'string') return value.startsWith(folder) ? value.slice(folder.length + 1).replace(/\.kp\.json$/, '') : value;
  if (Array.isArray(value)) return value.map(item => withoutPaths(item, folder));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutPaths(item, folder)]));
  return value;
}

/**
 * An uploaded recording's facts, read as its analysis will read it: its length in bytes from Files, then its header through the
 * same local range server and the movement tool's own bounded probe (probe-a-stream.py: window_frames StreamLimits), under the
 * same stage ceilings. A recording the limits refuse is a MeasureRefusal in the learner's words.
 */
export async function probeAnUpload(identity, { read, settings, places, env = process.env, python = 'python3' }) {
  const m = measureSettingsOf(settings);
  if (!identityPattern.test(identity ?? '')) throw new Error('an upload is not named by its Files identity');
  const { total } = await read(identity, 0, 1);
  const folder = mkdtempSync(join(tmpdir(), 'upload-'));
  const { server, route, releaseAll } = streamServer({ identities: [identity], read, caller: 'swing-upload',
    release: { lane: 'swing-upload', lead: 'analyze-a-learners-swing', cap_bytes: callReadBytes([total], m) }, proxy_folder: folder, backfill: () => {} });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    const ran = await runStage('upload probe', [places.probe, '--media-url', `http://127.0.0.1:${server.address().port}${route}${identity}`,
      '--stream-limits', JSON.stringify(m.stream_limits)], m, { cwd: folder, env, python, limiter: places.limiter });
    if (ran.exit !== 0 || !ran.answer?.result) {
      throw Object.assign(new MeasureRefusal('Your video could not be read within this school\'s limits (its size, length or format).'), { cost: costOf([ran.spent]) });
    }
    return { byte_length: total, ...ran.answer.result, cost: costOf([ran.spent]) };
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await releaseAll();
  }
}

/**
 * Measure `swing` against `reference` ({identity, contact_s}). `read` is a Files range reader (files-stream.mjs: the run's
 * `capabilityReader`, or a test's own); `keep(name, bytes)` keeps the learner's pose track in Files and answers its identity;
 * `places` names the movement tool's programs as this run's folder holds them ({limiter, pose, strokes, analyze}).
 */
export async function measureASwing({ swing, reference }, { read, keep, settings, places, env = process.env, python = 'python3' }) {
  const m = measureSettingsOf(settings);
  for (const side of [swing, reference]) {
    if (!identityPattern.test(side?.identity ?? '')) throw new Error('a recording to measure is not named by its Files identity');
  }
  if (!positive(reference.contact_s)) throw new Error('the reference names no contact second');
  const folder = mkdtempSync(join(tmpdir(), 'swing-'));
  const costs = [];
  const stage = async (name, argv) => {
    try {
      const ran = await runStage(name, argv, m, { cwd: folder, env, python, limiter: places.limiter });
      costs.push(ran.spent);
      return ran;
    } catch (error) {
      if (error.spent) costs.push(error.spent);
      throw error;
    }
  };
  const lengths = await Promise.all([swing, reference].map(async side => (await read(side.identity, 0, 1)).total));
  const { server, route, releaseAll } = streamServer({
    identities: [swing.identity, reference.identity], read, caller: 'swing-analysis',
    release: { lane: 'swing-analysis', lead: 'analyze-a-learners-swing', cap_bytes: callReadBytes(lengths, m) },
    proxy_folder: folder, backfill: () => {},
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}${route}`;
  try {
    const model = await placeModel(read, m.pose_model, folder);
    const limits = JSON.stringify(m.stream_limits);
    const poses = {};
    for (const [role, side] of [['target', swing], ['reference', reference]]) {
      const out = join(folder, `${role}.kp.json`);
      const ran = await stage(`poses of the ${role}`, [places.pose, '--video', role, '--media-url', base + side.identity,
        '--source-identity', side.identity, '--stream-limits', limits, '--out', out, '--checkpoint', model,
        '--conf', String(m.pose_conf), '--iou', String(m.pose_iou), '--no-cache']);
      if (ran.exit !== 0) {
        throw new MeasureRefusal(role === 'target'
          ? 'Your video could not be read within this school\'s limits (its size, length or format).'
          : 'The reference could not be read; choose another reference.');
      }
      poses[role] = out;
    }
    const strokesOut = join(folder, 'target.strokes.json');
    const found = await stage('strokes', [places.strokes, '--track', poses.target, '--out', strokesOut,
      '--min-speed', String(m.stroke_min_speed), '--min-arc', String(m.stroke_min_arc),
      ...(m.stroke_salience ? ['--salience-config', JSON.stringify(m.stroke_salience)] : [])]);
    if (found.exit !== 0) throw new Error('the stroke finder could not read the learner\'s poses');
    const stroke = strongestStroke(JSON.parse(readFileSync(strokesOut, 'utf8')).strokes);
    const track = JSON.parse(readFileSync(poses.target, 'utf8'));
    const spec = join(folder, 'analysis.spec.json');
    writeFileSync(spec, JSON.stringify({
      target: { kp: poses.target, contact: stroke.contact_s },
      reference: { kp: poses.reference, contact: reference.contact_s },
      fps: track.video.fps,
      ...(m.channels ? { channels: m.channels } : {}),
    }));
    const analysed = await stage('line-up, side by side and differences', [places.analyze, '--spec', spec]);
    if (analysed.answer?.error) {
      throw new MeasureRefusal('Your swing could not be lined up with the reference: ' + analysed.answer.error);
    }
    const result = analysed.answer?.result;
    if (!result?.alignment || !result?.differences) throw new Error('the analysis answered no alignment or differences');
    const kept = await keep(`swing-poses-${swing.identity.slice(3, 19)}.json`, readFileSync(poses.target));
    return {
      poses: { track: kept, frames: track.video.frames, fps: track.video.fps, width: track.video.width, height: track.video.height,
        persons: track.persons.length, engine: track.engine?.name ?? null },
      stroke: { contact_s: stroke.contact_s, window_s: stroke.window_s, peak_speed: stroke.peak_speed, arc: stroke.arc },
      alignment: withoutPaths(result.alignment, folder),
      side_by_side: withoutPaths(result.side_by_side, folder),
      differences: result.differences,
      cost: costOf(costs),
    };
  } catch (error) {
    error.cost = costOf(costs);
    throw error;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await releaseAll();
  }
}
