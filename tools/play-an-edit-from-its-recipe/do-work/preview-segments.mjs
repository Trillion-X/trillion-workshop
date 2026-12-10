/**
 * file: tools/play-an-edit-from-its-recipe/do-work/preview-segments.mjs
 *
 * PURPOSE: The flat preview file of an edit, for the moments a file is needed (a phone, a message). Each spine segment
 * is rendered once at the preview size, kept in the cache under the BLAKE3 key of its own recipe, and reused by every
 * later version whose segment recipe is the same. The segments are joined with ffmpeg concat and stream copy (no picture
 * is encoded twice), then the edit's own sound (made by the final's renderer) is laid on with the picture stream copied. An edit that changed four segments
 * renders four segments.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. A segment is rendered by video-compose.mjs as its own process, the same renderer the final uses; this file adds no filter.
 * 2. A cached segment holds the picture only, so the join keeps every segment at exactly its frame count. The joined file is never encoded again: concat uses -c copy and the narration step uses -c:v copy.
 * 3. A preview over the preview rate (render-an-edit's PREVIEW_MAX_MBPS, the one owner of the preview budget) is refused, never handed on.
 * 4. The captions and labels (video_overlays, image_overlays) are not in this file; the player draws them. The result says so.
 *
 * Without --out the flat file is kept in the cache under the key of the joined recipe, so an edit whose joined recipe is unchanged writes nothing.
 *
 * With --dry-run true (and --parent, the head) nothing is rendered or written: the answer is what keeping this edit as the next
 * version would do (the operations, the time range of each, the fields that differ, and which segments would render again).
 *
 * Usage: node preview-segments.mjs --edit EDIT.json --cache DIR [--out FILE.mp4] [--root DIR] [--parent PARENT_EDIT.json] [--version-out FILE.json] [--dry-run true]
 * (--cache is optional with --dry-run: without it the head's segments are taken as already made)
 * Output (stdout, last line): {"result": {...}} or {"error": "what to change"}
 */
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes, makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { PREVIEW_MAX_MBPS, previewEncode } from '../../media-composition/do-work/render-an-edit.mjs';
import { framesPerSecond, secondsOf } from '../../media-composition/do-work/edit-cuts.mjs';
import { cacheFileOf, diffEdits, dryRunDiff, namedFileFingerprints, pathResolver, previewEdit, segmentKeys, withStreamAddresses } from './recipe.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

const COMPOSE = join(dirname(fileURLToPath(import.meta.url)), '../../media-composition/do-work/video-compose.mjs');
const SEGMENTS_AT_ONCE = 4;

const refuse = message => { throw new Error(message); };

// A file's length is asked of ffprobe once for its size and time: every head that plays a cached segment would otherwise spawn
// ffprobe again for it (3.8 to 5.8 s a head for ten segments, measured Dec 9 2026), and a file that changed is probed again.
const probed = new Map();
function probe(file) {
  const { size, mtimeMs } = statSync(file);
  const at = `${file}:${size}:${mtimeMs}`;
  if (!probed.has(at)) {
    const out = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file], { encoding: 'utf8' }));
    probed.set(at, Number(out.format?.duration));
  }
  return probed.get(at);
}
/** The same, for many files at once: ffprobe is spawned for every file not yet probed together, so ten cached segments cost the slowest one. */
async function probeAll(files) {
  return Promise.all(files.map(async file => {
    try {
      const { size, mtimeMs } = statSync(file);
      const at = `${file}:${size}:${mtimeMs}`;
      if (!probed.has(at)) {
        const out = await new Promise((done, fail) => execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file], { encoding: 'utf8' }, (error, text) => (error ? fail(error) : done(text))));
        probed.set(at, Number(JSON.parse(out).format?.duration));
      }
      return probed.get(at) > 0;
    } catch { return false; }
  }));
}

/**
 * Render the picture of `segments` (one segment, or the whole spine for a parity check) into `file`; the pieces video-compose
 * makes are in a folder removed after.
 */
export function renderSpine(edl, segments, file, root, resolveFile) {
  const work = `${file}.work`;
  mkdirSync(work, { recursive: true });
  const one = { encode: edl.encode, spine: { segments: segments.map(segment => withStreamAddresses(segment, resolveFile)) } };
  const label = segments.length === 1 ? `Segment ${segments[0].id}` : 'The whole spine';
  const started = Date.now();
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [COMPOSE, '--edl', JSON.stringify(one), '--out', `${file}.part.mp4`, '--workdir', work], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.on('data', chunk => { said = (said + chunk).slice(-1500); });
    child.on('close', code => {
      rmSync(work, { recursive: true, force: true });
      if (code !== 0) return fail(new Error(`${label} could not be rendered: ${said.trim().split('\n').slice(-2).join(' ')}`));
      // The picture alone: a segment's audio is a little longer than its frames (AAC padding), and the join would carry
      // that surplus into every later segment's time. The narration is laid on after the join.
      execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', `${file}.part.mp4`, '-map', '0:v', '-c:v', 'copy', '-an', file]);
      rmSync(`${file}.part.mp4`, { force: true });
      for (const sidecar of ['made-from.json', 'result.json']) rmSync(`${file}.part.mp4.${sidecar}`, { force: true });
      done((Date.now() - started) / 1000);
    });
  });
}

/** Run `jobs` (functions returning promises) `limit` at a time, keeping the results in order. */
async function inParallel(jobs, limit) {
  const results = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (next < jobs.length) {
      const at = next++;
      results[at] = await jobs[at]();
    }
  }));
  return results;
}

/**
 * The edit's own sound, made by the same renderer the final uses. The sound does not depend on the picture, so video-compose is
 * given the edit's audio graph and loudness settings over a tiny black picture of the cut's length, and only the sound is kept
 * (levels, room-tone bridges, fades and the mastered loudness are the final's own). Kept in the cache under the key of the audio
 * graph, its master settings, the cut's length and the size and time of the files it names.
 */
// The sound is made for the picture's length rounded up to the next step, and the join cuts it to the picture (`-t`). A change
// of a segment by a few frames then keeps the same sound, which is the slowest part of a head (measured Dec 9 2026: 41.9 of 49.8 s
// for a one-segment change); the narration is placed by its own start times, so trailing silence changes nothing before it.
export const SOUND_STEP_SECONDS = 5;
/** One run of video-compose over a tiny black picture of `seconds`: the sound it makes from `graph` and `master` is kept at `out`. */
async function composeSound({ edl, graph, master, seconds, resolveFile, root, cache, work, out, audioArguments }) {
  const fps = framesPerSecond(edl.encode);
  const tiny = join(cache, `black-${fps}-${seconds}.mp4`);
  if (!existsSync(tiny)) {
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=64x112:r=${fps}`, '-t', String(seconds), '-c:v', 'libx264', '-crf', '40', '-pix_fmt', 'yuv420p', `${tiny}.part.mp4`]);
    renameSync(`${tiny}.part.mp4`, tiny);
  }
  mkdirSync(join(work, 'pieces'), { recursive: true });
  const frames = Math.round(seconds * fps);
  const one = {
    ...master,
    encode: { width: 64, height: 112, fps: edl.encode.fps ?? fps, crf: 40, preset: 'ultrafast', audio_bitrate: '96k' },
    spine: { segments: [{ id: 'sound', kind: 'clip', source: tiny, in: 0, out: frames / fps, frames, muted: true }] },
    audio_graph: withStreamAddresses(graph, resolveFile),
  };
  await new Promise((done, fail) => {
    const child = spawn(process.execPath, [COMPOSE, '--edl', JSON.stringify(one), '--out', join(work, 'sound.mp4'), '--workdir', join(work, 'pieces')], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.on('data', chunk => { said = (said + chunk).slice(-1500); });
    child.on('close', code => (code === 0 ? done() : fail(new Error(`The sound could not be made: ${said.trim().split('\n').slice(-2).join(' ')}`))));
  });
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', join(work, 'sound.mp4'), '-vn', ...audioArguments, `${out}.part${extname(out)}`]);
  renameSync(`${out}.part${extname(out)}`, out);
}

/** One placement's unmastered sound, lossless, `seconds` long: video-compose's own narration chain with no picture (sound_only). */
async function composeStem({ edl, graph, seconds, resolveFile, root, work, out }) {
  mkdirSync(join(work, 'pieces'), { recursive: true });
  const one = { encode: { width: 64, height: 112, fps: edl.encode.fps ?? framesPerSecond(edl.encode) }, sound_only: true, sound_seconds: seconds, spine: { segments: [] }, audio_graph: withStreamAddresses(graph, resolveFile) };
  await new Promise((done, fail) => {
    const child = spawn(process.execPath, [COMPOSE, '--edl', JSON.stringify(one), '--out', `${out}.part.flac`, '--workdir', join(work, 'pieces')], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.on('data', chunk => { said = (said + chunk).slice(-1500); });
    child.on('close', code => (code === 0 ? done() : fail(new Error(`The sound could not be made: ${said.trim().split('\n').slice(-2).join(' ')}`))));
  });
  renameSync(`${out}.part.flac`, out);
}

/**
 * Narration placements that do not duck are independent: each is its own chain (trim, level, filters, fades, delay, volume) and the
 * mix is their plain sum (amix with normalize=0). So each placement is made once, unmastered, under the key of its own row and
 * the size and time of its file, the stems are summed, and the master (video-compose's own, through replace_audio) is applied to
 * the sum. A change of one placement makes one stem again, not the whole mix. A graph with ducking, a music bed or anything but
 * narration is one mix, because a ducked placement is keyed by the others.
 */
export const independentPlacements = graph => Object.keys(graph).every(name => name === 'narration') && graph.narration.length > 1 && graph.narration.every(row => !row.duck);

async function soundFromStems({ edl, graph, master, seconds, resolveFile, root, cache, work, out }) {
  const stems = graph.narration.map(row => {
    const key = makeHashCodeHexFromJson({ protocol: 'stem/1', row, seconds, files: namedFileFingerprints({ narration: [row] }, resolveFile) });
    return { row, key, file: join(cache, `stem-${key.replace(':', '-')}.flac`) };
  });
  let made = 0;
  const began = Date.now();
  // Which stems are already kept: probed together and remembered (42 one-by-one ffprobe calls were 24 s of a head).
  const present = stems.filter(stem => existsSync(stem.file));
  const checked = await probeAll(present.map(stem => stem.file));
  const valid = new Set(present.filter((stem, at) => checked[at]).map(stem => stem.file));
  await inParallel(stems.map((stem, at) => async () => {
    if (valid.has(stem.file)) return;
    const folder = join(work, `stem-${at}`);
    mkdirSync(folder, { recursive: true });
    await composeStem({ edl, graph: { narration: [stem.row] }, seconds, resolveFile, root, work: folder, out: stem.file });
    made += 1;
  }), SEGMENTS_AT_ONCE);
  const stemmed = Date.now();
  const summed = join(work, 'sum.flac');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...stems.flatMap(stem => ['-i', stem.file]), '-filter_complex', `amix=inputs=${stems.length}:duration=first:normalize=0`, '-c:a', 'flac', summed]);
  // The preview's master is one gain to the edit's loudness (measured once on the sum with ebur128) and a limiter at its true-peak
  // ceiling, then the one lossy encode. The final's own master (video-compose masterLinear: measure-and-correct passes, 19 s of
  // this head) stays the final's. Measured on the Ethos forehands piece the preview lands within a few tenths of a LU of the whole
  // mix, and costs about a second.
  const target = typeof master.master_loudnorm === 'number' ? master.master_loudnorm : null;
  const ceiling = typeof master.master_true_peak_dbfs === 'number' ? master.master_true_peak_dbfs : -1.5;
  let filter = 'anull';
  if (target !== null) {
    const heard = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', summed, '-af', 'ebur128', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const loudness = Number([...heard.matchAll(/^\s+I:\s+(-?[\d.]+) LUFS/gm)].at(-1)?.[1]);
    if (Number.isFinite(loudness)) filter = `volume=${(target - loudness).toFixed(2)}dB,alimiter=limit=${(10 ** (ceiling / 20)).toFixed(4)}:level=false`;
  }
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', summed, '-af', filter, '-ar', '48000', '-ac', '2', '-c:a', 'aac', '-b:a', '96k', `${out}.part.m4a`]);
  renameSync(`${out}.part.m4a`, out);
  process.stderr.write(`sound from stems: ${made} of ${stems.length} made in ${stemmed - began} ms, sum and master ${Date.now() - stemmed} ms\n`);
  return made;
}

async function soundOf(edit, edl, pictureSeconds, resolveFile, cache, root) {
  const graph = edit.audio_graph;
  if (!graph || !(graph.narration ?? []).length) return { file: null, key: null, made: false };
  const seconds = Math.ceil(pictureSeconds / SOUND_STEP_SECONDS) * SOUND_STEP_SECONDS;
  const master = Object.fromEntries(Object.entries(edit).filter(([name]) => name.startsWith('master_')));
  const key = makeHashCodeHexFromJson({ protocol: 'sound/2', audio_graph: graph, master, seconds, files: namedFileFingerprints(graph, resolveFile) });
  const file = join(cache, `sound-${key.replace(':', '-')}.m4a`);
  try { if (existsSync(file) && probe(file) > 0) return { file, key, made: false }; } catch { /* made again below */ }
  const work = `${file}.work`;
  mkdirSync(work, { recursive: true });
  const stemsMade = independentPlacements(graph)
    ? await soundFromStems({ edl, graph, master, seconds, resolveFile, root, cache, work, out: file })
    : (await composeSound({ edl, graph, master, seconds, resolveFile, root, cache, work, out: file, audioArguments: ['-c:a', 'aac', '-b:a', '96k'] }), null);
  rmSync(work, { recursive: true, force: true });
  return { file, key, made: true, stems_made: stemsMade };
}

/**
 * The dry-run diff of an edit against the head it continues, read from files. A segment is "rendered again" when its key has
 * no file in `cache` (the parent's segments count as made too); without a cache the parent's segments are taken as made.
 */
export function dryRunOfFiles({ editFile, parentFile, cache = null, root }) {
  const child = JSON.parse(readFileSync(editFile, 'utf8'));
  const parent = JSON.parse(readFileSync(parentFile, 'utf8'));
  let cached = null;
  if (cache) {
    cached = new Set();
    for (const [edit, file] of [[child, editFile], [parent, parentFile]]) {
      for (const item of segmentKeys(previewEdit(edit, previewEncode), pathResolver(file, root))) if (existsSync(join(cache, cacheFileOf(item.key)))) cached.add(item.key);
    }
  }
  return dryRunDiff(parent, child, pathResolver(editFile, root), previewEncode, cached);
}

export async function previewSegments({ editFile, cache, out, root, parentFile, versionOut, remote = null }) {
  const edit = JSON.parse(readFileSync(editFile, 'utf8'));
  const resolveFile = pathResolver(editFile, root, remote);
  const edl = previewEdit(edit, previewEncode);
  const segments = edl.spine?.segments ?? [];
  if (!segments.length) refuse('The edit has no spine segments to preview.');
  mkdirSync(cache, { recursive: true });
  const started = Date.now();
  const keyed = segmentKeys(edl, resolveFile);
  const keyedAt = Date.now();
  const files = keyed.map(item => join(cache, cacheFileOf(item.key)));
  const present = files.map(file => existsSync(file));
  const valid = await probeAll(files.filter((file, at) => present[at]));
  let next = 0;
  const state = keyed.map((item, at) => ({ ...item, file: files[at], reused: present[at] ? valid[next++] : false }));
  const probedAt = Date.now();
  const rendered = [];
  await inParallel(state.filter(item => !item.reused).map(item => async () => {
    const seconds = await renderSpine(edl, [segments[item.index]], item.file, root, resolveFile);
    rendered.push({ id: item.id, key: item.key, bytes: statSync(item.file).size, seconds });
  }), SEGMENTS_AT_ONCE);

  const fps = framesPerSecond(edl.encode);
  const seconds = Math.round(segments.reduce((sum, segment) => sum + secondsOf(segment, fps), 0) * 1000) / 1000;
  const segmentsDone = Date.now();
  const sound = await soundOf(edit, edl, seconds, resolveFile, cache, root);
  const soundDone = Date.now();
  const flat = makeHashCodeHexFromJson({ segments: state.map(item => item.key), sound: sound.key });
  const target = out ?? join(cache, `flat-${flat.replace(':', '-')}.mp4`);
  let flatReused = false;
  try { flatReused = !out && existsSync(target) && probe(target) > 0; } catch { flatReused = false; }
  if (!flatReused) {
    const list = join(cache, `join-${basename(target)}.txt`);
    writeFileSync(list, `${state.map(item => `file '${item.file}'`).join('\n')}\n`);
    const joined = `${target}.joined.mp4`;
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined]);
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', joined, ...(sound.file ? ['-i', sound.file, '-map', '1:a', '-c:a', 'copy'] : ['-an']), '-map', '0:v', '-c:v', 'copy', '-t', String(seconds), target]);
    rmSync(joined, { force: true });
    rmSync(list, { force: true });
  }

  const bytes = statSync(target).size;
  const duration = probe(target);
  const mbps = (bytes * 8) / duration / 1e6;
  if (mbps > PREVIEW_MAX_MBPS) refuse(`The preview is ${mbps.toFixed(2)} Mbps, over the ${PREVIEW_MAX_MBPS} Mbps a preview may be; it was not handed on.`);

  let version = null;
  if (parentFile) {
    const parent = JSON.parse(readFileSync(parentFile, 'utf8'));
    version = {
      protocol: 'edit-version/1',
      edit: { file: resolve(editFile), identity: makeHashCodeHexFromBytes(readFileSync(editFile)) },
      parent: { file: resolve(parentFile), identity: makeHashCodeHexFromBytes(readFileSync(parentFile)) },
      operations: diffEdits(previewEdit(parent, previewEncode), edl, resolveFile),
    };
    if (versionOut) writeFileSync(versionOut, `${JSON.stringify(version, null, 2)}\n`);
  }
  return {
    out: target,
    files_used: [...state.map(item => item.file), ...(sound.file ? [sound.file] : []), target],
    flat_key: flat,
    sound_made: sound.made,
    flat_reused: flatReused,
    seconds: Math.round(duration * 1000) / 1000,
    bytes,
    mbps: Math.round(mbps * 100) / 100,
    segments: state.length,
    segments_rendered: rendered.length,
    segments_reused: state.length - rendered.length,
    rendered: rendered.sort((a, b) => a.id.localeCompare(b.id)),
    reused: state.filter(item => item.reused).map(item => ({ id: item.id, key: item.key })),
    segment_files_in_cache: readdirSync(cache).filter(name => name.endsWith('.mp4') && !name.startsWith('flat-')).length,
    layers_not_in_flat_file: ['video_overlays', 'image_overlays'].filter(layer => (edit[layer] ?? []).length),
    render_seconds: Math.round((Date.now() - started)) / 1000,
    timing_ms: { keys: keyedAt - started, probe_cached_segments: probedAt - keyedAt, render_segments: segmentsDone - probedAt, keys_and_segments: segmentsDone - started, sound: soundDone - segmentsDone, join: Date.now() - soundDone },
    version,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Map();
  for (let at = 2; at < process.argv.length; at += 2) args.set(process.argv[at].replace(/^--/, ''), process.argv[at + 1]);
  try {
    const dryRun = args.get('dry-run') === 'true';
    for (const name of dryRun ? ['edit'] : ['edit', 'cache']) if (!args.get(name)) refuse('usage: preview-segments.mjs --edit EDIT.json --cache DIR [--out FILE.mp4] [--root DIR] [--parent PARENT_EDIT.json] [--version-out FILE.json] [--dry-run true]');
    const editFile = resolve(args.get('edit'));
    if (dryRun && !args.get('parent')) refuse('A dry run compares with the head the edit continues: add --parent HEAD_EDIT.json.');
    const result = dryRun ? dryRunOfFiles({ editFile, parentFile: resolve(args.get('parent')), cache: args.get('cache') ? resolve(args.get('cache')) : null, root: resolve(args.get('root') ?? dirname(dirname(editFile))) }) : await previewSegments({
      editFile,
      cache: resolve(args.get('cache')),
      out: args.get('out') ? resolve(args.get('out')) : null,
      root: resolve(args.get('root') ?? dirname(dirname(editFile))),
      parentFile: args.get('parent') ? resolve(args.get('parent')) : null,
      versionOut: args.get('version-out') ? resolve(args.get('version-out')) : null,
    });
    process.stdout.write(`${JSON.stringify({ result })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    process.exit(1);
  }
}
