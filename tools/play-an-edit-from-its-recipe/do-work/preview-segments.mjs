/**
 * file: tools/play-an-edit-from-its-recipe/do-work/preview-segments.mjs
 *
 * PURPOSE: The flat preview file of an edit, for the moments a file is needed (a phone, a message). Each spine segment
 * is rendered once at the preview size, kept in the cache under the BLAKE3 key of its own recipe, and reused by every
 * later version whose segment recipe is the same. The segments are joined with ffmpeg concat and stream copy, then the edit's
 * own sound (made by the final's renderer) is laid on with the cached picture stream copied. An edit that changed four segments
 * remakes four picture-cache entries. Source-bearing sound can also require one complete preview-sized compositor pass; an
 * explicitly muted spine retains the existing independent audio-graph cache.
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
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes, makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { PREVIEW_MAX_MBPS, previewEncode } from '../../media-composition/do-work/render-an-edit.mjs';
import { framesPerSecond, secondsOf } from '../../media-composition/do-work/edit-cuts.mjs';
import { cacheFileOf, diffEdits, dryRunDiff, keepLocalDigestsIn, namedFileFingerprints, pathResolver, previewEdit, segmentKeys, withStreamAddresses } from './recipe.mjs';
import { soundAddress, streamState } from './files-road.mjs';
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

/** Whether `file` holds a picture stream (a render whose picture reads were refused can hold sound alone). */
function holdsPicture(file) {
  try {
    return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=index', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim() !== '';
  } catch { return false; }
}

/**
 * Render the picture of `segments` (one segment, or the whole spine for a parity check) into `file`; the pieces video-compose
 * makes are in a folder removed after. A render is kept only when the Files stream refused no read while it was made and it
 * holds a picture; otherwise its part is removed and the segment fails by name with the stream's refusal, before any picture
 * is taken from it. A caller whose budget is already spent is refused before anything is rendered.
 * Why (Dec 11 2026): Ethos Part 4's segments were rendered after its label's 200 MB were spent; video-compose took the refused
 * reads for the end of the recordings and wrote a sound-only part, and the player died on an ffmpeg "Stream map '' matches no
 * streams" that named neither the refusal nor the label.
 */
export async function renderSpine(edl, segments, file, root, resolveFile) {
  const label = segments.length === 1 ? `Segment ${segments[0].id}` : 'The whole spine';
  const stream = streamOf(resolveFile);
  const before = stream ? await streamState(stream) : null;
  if (before?.capped.length) refuse(`${label} was not rendered: Files refused the reads of ${before.capped.join(', ')} (read_cap_reached) before it began`);
  const work = `${file}.work`;
  mkdirSync(work, { recursive: true });
  const one = { encode: edl.encode, spine: { segments: segments.map(segment => withStreamAddresses(segment, resolveFile)) } };
  const started = Date.now();
  const part = `${file}.part.mp4`;
  const dropPart = () => { for (const made of [part, `${part}.made-from.json`, `${part}.result.json`]) rmSync(made, { force: true }); };
  const { code, said } = await new Promise(done => {
    const child = spawn(process.execPath, [COMPOSE, '--edl', JSON.stringify(one), '--out', part, '--workdir', work], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    let heard = '';
    child.stderr.on('data', chunk => { heard = (heard + chunk).slice(-1500); });
    child.on('close', exit => done({ code: exit, said: heard }));
  });
  rmSync(work, { recursive: true, force: true });
  const refused = refusedWhileMade(before, stream ? await streamState(stream) : null);
  if (refused) { dropPart(); refuse(`${label} was not kept: ${refused}`); }
  if (code !== 0) { dropPart(); refuse(`${label} could not be rendered: ${said.trim().split('\n').slice(-2).join(' ')}`); }
  if (!holdsPicture(part)) { dropPart(); refuse(`${label} was not kept: its render holds no picture`); }
  // The picture alone: a segment's audio is a little longer than its frames (AAC padding), and the join would carry
  // that surplus into every later segment's time. The narration is laid on after the join.
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', part, '-map', '0:v', '-c:v', 'copy', '-an', file]);
  dropPart();
  return (Date.now() - started) / 1000;
}

/** Run `jobs` `limit` at a time. After a failure stop starting jobs and await every started job before the caller cleans up. */
async function inParallel(jobs, limit) {
  const results = new Array(jobs.length);
  let next = 0, failed = false, failure;
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (!failed && next < jobs.length) {
      const at = next++;
      try { results[at] = await jobs[at](); }
      catch (error) { if (!failed) { failed = true; failure = error; } }
    }
  }));
  if (failed) throw failure;
  return results;
}

/** Keep a verified new picture and its existing made-from record without replacing another writer's cache entry. */
function keepNewPicture(staged, file) {
  const receipt = `${staged}.made-from.json`, heldReceipt = `${file}.made-from.json`;
  let linkedReceipt = false;
  try {
    if (existsSync(receipt)) { linkSync(receipt, heldReceipt); linkedReceipt = true; }
    linkSync(staged, file);
  } catch (error) {
    // Only this run's link may be removed. The picture (if a concurrent writer already kept it) is left untouched.
    if (linkedReceipt) {
      const held = statSync(heldReceipt, { throwIfNoEntry: false }), own = statSync(receipt);
      if (held?.dev === own.dev && held?.ino === own.ino) rmSync(heldReceipt, { force: true });
    }
    if (error.code === 'EEXIST') refuse(`The segment cache entry ${file} already exists or appeared while its picture was rendered; it was not replaced. Read the newest cache before retrying, and move an unreadable entry aside through its owner.`);
    throw error;
  }
}

/**
 * An explicitly muted clip/split spine has no implicit source sound, so its audio graph can still be made over a tiny black
 * picture and cached independently. A spine that may sound must instead pass through the existing full compositor: source
 * trims, split cells, speed, reverse and J/L offsets belong to that owner, as do its replacement, music and master ordering.
 * Only the sound of that render is kept; the already cached preview picture is never encoded again. This costs one canonical
 * preview-sized render for a changed source-bearing sound recipe and is reused when that recipe and its inputs are unchanged.
 */
// The sound is made for the picture's length rounded up to the next step, and the join cuts it to the picture (`-t`). A change
// of a segment by a few frames then keeps the same sound, which is the slowest part of a head (measured Dec 9 2026: 41.9 of 49.8 s
// for a one-segment change); the narration is placed by its own start times, so trailing silence changes nothing before it.
export const SOUND_STEP_SECONDS = 5;

/**
 * The audio graph with each name the Files road serves replaced by where a reader of sound reads it: the recording's sound-only
 * address when the stream has one (files-road.mjs soundAddress), else its stream address. A renderer that makes sound then reads
 * a camera recording's sound and none of its picture.
 */
export async function withSoundAddresses(graph, resolveFile, soundOf = soundAddress) {
  const streamed = new Set([...(resolveFile.remote?.values() ?? [])].map(entry => entry.url).filter(Boolean));
  const walk = async item => {
    if (typeof item === 'string') return streamed.has(item) ? soundOf(item) : item;
    if (Array.isArray(item)) return Promise.all(item.map(walk));
    if (item && typeof item === 'object') return Object.fromEntries(await Promise.all(Object.entries(item).map(async ([key, inner]) => [key, await walk(inner)])));
    return item;
  };
  return walk(withStreamAddresses(graph, resolveFile));
}

/** The stream address of the first name the Files road serves to this edit, where the stream's state is asked; null with none. */
const streamOf = resolveFile => [...(resolveFile.remote?.values() ?? [])].find(entry => entry.url)?.url ?? null;

/**
 * Why a sound file made between `before` and `after` (files-road.mjs streamState) can not be the sound it was meant to hold, or
 * null when it can: a caller's read budget was spent, or a recording failed, while it was made. A renderer reading through the
 * stream does not fail when a read is refused part way; it takes the refusal for the end of the file and lays silence after it.
 * Why (Dec 11 2026): the voice stem of Ethos Part 3 was made while the label's 1.5 GB budget ran out, came out 19,686 bytes of
 * digital silence, was kept, and the next preview played the music and two effects with no voice.
 */
export function refusedWhileMade(before, after) {
  if (!before || !after) return null;
  if (after.capped.length) return `Files refused the reads of ${after.capped.join(', ')} (read_cap_reached) while it was made`;
  if (after.failed > before.failed) return `the Files stream failed ${after.failed - before.failed} recording(s) while it was made`;
  return null;
}

/** The loudest sample of `file` between `from` and `to` seconds (to its end when `to` is null), in dB (-Infinity for digital silence). */
export function peakDbOf(file, from, to) {
  const span = to === null ? `atrim=start=${from}` : `atrim=${from}:${to}`;
  const heard = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-af', `${span},astats=metadata=0:reset=0`, '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const peak = [...heard.matchAll(/Peak level dB:\s*(-?inf|-?[\d.]+)/g)].at(-1)?.[1];
  if (peak === undefined) throw new Error(`The sound of ${basename(file)} could not be measured.`);
  return /inf/.test(peak) ? -Infinity : Number(peak);
}

/** The seconds of a stem in which its one placement plays: from its start to where its file ends (or the stem's end). */
export function playedSpan(row, seconds) {
  const from = Math.max(0, Number(row.start) || 0);
  const inS = Number.isFinite(row.in) ? row.in : 0;
  const length = Number.isFinite(row.out) && row.out > inS ? row.out - inS : null;
  return { from, to: Math.min(seconds, length === null ? seconds : from + length) };
}

/** The address a placement's sound is read from: the stream's address as video-compose was given it, else the local file's path. */
export const sourceAddress = (artifact, resolveFile) => (typeof artifact !== 'string' ? null : /^https?:\/\//.test(artifact) ? artifact : resolveFile(artifact));

/** Whether `source` holds a sound stream: true or false, or null when it can not be read (or none is named). */
export function holdsSound(source) {
  if (!source) return null;
  try {
    return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', source], { encoding: 'utf8' }).trim() !== '';
  } catch { return null; }
}

/**
 * Why the source a placement plays is silent of itself, or null when it sounds or can not be told: it has no sound stream
 * (`source-has-no-sound`), or its sound is digital silence over the span the placement takes from it (`source-is-silent`).
 * `source` is the address the stem was made from (a stream's sound-only address, or a local path). A source that can not be read
 * is never called silent: its stem stays refused, as a read that never arrived.
 */
export function sourceSilence(source, row) {
  const holds = holdsSound(source);
  if (holds === null) return null;
  if (!holds) return 'source-has-no-sound';
  try {
    const inS = Number.isFinite(row.in) ? row.in : 0;
    const outS = Number.isFinite(row.out) && row.out > inS ? row.out : null;
    return peakDbOf(source, inS, outS) === -Infinity ? 'source-is-silent' : null;
  } catch { return null; }
}

/**
 * Whether a kept stem holds sound where its placement plays, measured once and kept beside it (`<stem>.heard.json`). A placement
 * silent on purpose is heard as it is meant: muted, at volume 0, playing for no time, or taking its sound from a source that is
 * silent of itself (sourceSilence of `source`, the address the stem was made from; asked only when the stem is silent). Any other
 * stem that is digital silence over all of that span was made from a read that never arrived, and is made again. Every later
 * head reads the kept answer.
 * Why (Dec 12 2026): Ethos Part 1's approved head shows a muted original beside the cut (original-comparison.mp4); its stem is
 * silent because the original holds no sound, and the player refused the whole head as a read that never arrived.
 */
export function stemIsHeard(file, row, seconds, source = null) {
  const record = `${file}.heard.json`;
  if (existsSync(record)) return JSON.parse(readFileSync(record, 'utf8')).heard === true;
  const { from, to } = playedSpan(row, seconds);
  const meant = row.muted === true ? 'muted' : row.volume === 0 ? 'volume-0' : !(to > from) ? 'plays-for-no-time' : null;
  const peak = meant ? null : peakDbOf(file, from, to);
  const silentOnPurpose = meant ?? (peak === -Infinity ? sourceSilence(source, row) : null);
  const heard = silentOnPurpose !== null || peak > -Infinity;
  if (heard) writeFileSync(record, `${JSON.stringify({ heard, peak_db: peak, from_s: from, to_s: to, ...(silentOnPurpose ? { silent_on_purpose: silentOnPurpose } : {}) })}\n`);
  return heard;
}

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
    audio_graph: await withSoundAddresses(graph, resolveFile),
  };
  const stream = streamOf(resolveFile);
  const before = stream ? await streamState(stream) : null;
  await new Promise((done, fail) => {
    const child = spawn(process.execPath, [COMPOSE, '--edl', JSON.stringify(one), '--out', join(work, 'sound.mp4'), '--workdir', join(work, 'pieces')], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.on('data', chunk => { said = (said + chunk).slice(-1500); });
    child.on('close', code => (code === 0 ? done() : fail(new Error(`The sound could not be made: ${said.trim().split('\n').slice(-2).join(' ')}`))));
  });
  const refused = refusedWhileMade(before, stream ? await streamState(stream) : null);
  if (refused) refuse(`The edit's sound was not kept: ${refused}, so it may hold silence where the recordings play.`);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', join(work, 'sound.mp4'), '-vn', ...audioArguments, `${out}.part${extname(out)}`]);
  renameSync(`${out}.part${extname(out)}`, out);
}

/**
 * One placement's unmastered sound, lossless, `seconds` long: video-compose's own narration chain with no picture (sound_only).
 * It is kept only when no read was refused while it was made and it holds sound where its placement plays; otherwise it is
 * refused by name and nothing is kept. A placement whose source holds no sound stream is mixed as silence by video-compose and
 * kept as silent on purpose (stemIsHeard, `source-has-no-sound`).
 */
async function composeStem({ edl, graph, seconds, resolveFile, root, work, out }) {
  mkdirSync(join(work, 'pieces'), { recursive: true });
  const one = { encode: { width: 64, height: 112, fps: edl.encode.fps ?? framesPerSecond(edl.encode) }, sound_only: true, sound_seconds: seconds, spine: { segments: [] }, audio_graph: await withSoundAddresses(graph, resolveFile) };
  const source = sourceAddress(one.audio_graph.narration[0].artifact, resolveFile);
  const part = `${out}.part.flac`;
  const stream = streamOf(resolveFile);
  const before = stream ? await streamState(stream) : null;
  await new Promise((done, fail) => {
    const child = spawn(process.execPath, [COMPOSE, '--edl', JSON.stringify(one), '--out', part, '--workdir', join(work, 'pieces')], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.on('data', chunk => { said = (said + chunk).slice(-1500); });
    child.on('close', code => (code === 0 ? done() : fail(new Error(`The sound could not be made: ${said.trim().split('\n').slice(-2).join(' ')}`))));
  });
  const [row] = graph.narration;
  const refused = refusedWhileMade(before, stream ? await streamState(stream) : null);
  const heard = !refused && stemIsHeard(part, row, seconds, source);
  if (refused || !heard) {
    rmSync(part, { force: true });
    rmSync(`${part}.heard.json`, { force: true });
    refuse(`The sound of placement ${row.name ?? row.text ?? row.artifact ?? ''} was not kept: ${refused ?? 'it is digital silence everywhere it plays, so its recording was never read'}.`);
  }
  renameSync(part, out);
  renameSync(`${part}.heard.json`, `${out}.heard.json`);
}

/**
 * Narration placements that do not duck are independent: each is its own chain (trim, level, filters, fades, delay, volume) and the
 * mix is their plain sum (amix with normalize=0). So each placement is made once, unmastered, under the key of its own row and
 * the byte identity of its file, the stems are summed, and the master (video-compose's own, through replace_audio) is applied to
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
  // Which stems are already kept: probed together and remembered (42 one-by-one ffprobe calls were 24 s of a head), and holding
  // sound where they play (stemIsHeard: measured once per stem; a silent one kept before this check is made again).
  const present = stems.filter(stem => existsSync(stem.file));
  const checked = await probeAll(present.map(stem => stem.file));
  const sources = await Promise.all(present.map(async stem => sourceAddress((await withSoundAddresses({ narration: [stem.row] }, resolveFile)).narration[0].artifact, resolveFile)));
  const valid = new Set(present.filter((stem, at) => checked[at] && stemIsHeard(stem.file, stem.row, seconds, sources[at])).map(stem => stem.file));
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

/**
 * The existing segment builders explicitly silence ordinary clips and splits with either flag. Other kinds and implicit
 * silence are left to the compositor; inferring soundlessness from a failed source read would lose the original recording.
 */
const spineIsExplicitlySilent = edl => (edl.spine?.segments ?? []).every(segment =>
  ['clip', 'split'].includes(segment.kind) && (segment.muted === true || segment.silent_audio === true));

/**
 * Source-bearing sound uses the full existing compositor and its exact clock. The flat player's individual picture join does
 * not yet implement cross-segment transitions, so a different rendered picture clock is refused before any sound or flat is
 * kept; stretching or trimming source speech to disguise that mismatch would change the approved edit.
 */
async function soundOfSpine(edl, seconds, resolveFile, cache, root) {
  const { video_overlays: _video, image_overlays: _images, ...recipe } = edl;
  const binding = () => makeHashCodeHexFromJson({ protocol: 'sound-with-spine/1', edit: recipe, seconds, files: namedFileFingerprints(recipe, resolveFile) });
  const key = binding();
  const file = join(cache, `spine-sound-${key.replace(':', '-')}.m4a`);
  try { if (existsSync(file) && probe(file) > 0) return { file, key, made: false }; } catch { /* made again below */ }
  const work = `${file}.work`, part = `${file}.part.m4a`, rendered = join(work, 'spine-sound.mp4');
  const stream = streamOf(resolveFile);
  const before = stream ? await streamState(stream) : null;
  if (before?.capped.length) refuse(`The edit's source sound was not rendered: Files refused the reads of ${before.capped.join(', ')} (read_cap_reached) before it began.`);
  mkdirSync(join(work, 'pieces'), { recursive: true });
  try {
    const one = { ...withStreamAddresses(recipe, resolveFile), audio_graph: await withSoundAddresses(recipe.audio_graph ?? {}, resolveFile) };
    const { code, said } = await new Promise((done, fail) => {
      const child = spawn(process.execPath, [COMPOSE, '--edl', JSON.stringify(one), '--out', rendered, '--workdir', join(work, 'pieces')], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
      let heard = '';
      child.stderr.on('data', chunk => { heard = (heard + chunk).slice(-1500); });
      child.on('error', fail);
      child.on('close', exit => done({ code: exit, said: heard }));
    });
    const refused = refusedWhileMade(before, stream ? await streamState(stream) : null);
    if (refused) refuse(`The edit's source sound was not kept: ${refused}.`);
    if (code !== 0) refuse(`The edit's source sound could not be rendered: ${said.trim()}`);
    const picture = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,duration,start_time', '-of', 'json', rendered], { encoding: 'utf8' })).streams?.[0];
    const fps = framesPerSecond(edl.encode), frames = Math.round(seconds * fps);
    const actualFrames = Number(picture?.nb_frames), duration = Number(picture?.duration), start = Number(picture?.start_time);
    if (actualFrames !== frames || !Number.isFinite(duration) || Math.abs(duration - seconds) > 1 / fps || !Number.isFinite(start) || Math.abs(start) > 1 / fps) {
      refuse(`The edit's source sound was not kept: the canonical spine clock (${actualFrames} frames, ${duration} s from ${start} s) differs from the flat preview's ${frames} frames and ${seconds} s. Use the existing render-an-edit preview route for this timeline until the segmented picture producer supports its transitions and clock.`);
    }
    if (binding() !== key) refuse("The edit's source sound was not kept: a named input changed while it was rendered.");
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', rendered, '-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '96k', part]);
    renameSync(part, file);
  } finally {
    for (const temporary of [part, `${part}.made-from.json`, `${part}.result.json`]) rmSync(temporary, { force: true });
    rmSync(work, { recursive: true, force: true });
  }
  return { file, key, made: true, stems_made: null };
}

async function soundOf(edit, edl, pictureSeconds, resolveFile, cache, root) {
  const graph = edit.audio_graph;
  if (!spineIsExplicitlySilent(edl) || (graph && !(graph.narration ?? []).length && Object.keys(graph).length)) {
    return soundOfSpine(edl, pictureSeconds, resolveFile, cache, root);
  }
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
    mkdirSync(cache, { recursive: true });
    keepLocalDigestsIn(cache);
    cached = new Set();
    for (const [edit, file] of [[child, editFile], [parent, parentFile]]) {
      for (const item of segmentKeys(previewEdit(edit, previewEncode), pathResolver(file, root))) if (existsSync(join(cache, cacheFileOf(item.key)))) cached.add(item.key);
    }
  }
  return dryRunDiff(parent, child, pathResolver(editFile, root), previewEncode, cached);
}

export async function previewSegments({ editFile, cache, out, root, parentFile, versionOut, remote = null }) {
  const editBytes = readFileSync(editFile), editIdentity = makeHashCodeHexFromBytes(editBytes);
  const edit = JSON.parse(editBytes.toString('utf8'));
  const resolveFile = pathResolver(editFile, root, remote);
  const edl = previewEdit(edit, previewEncode);
  const segments = edl.spine?.segments ?? [];
  if (!segments.length) refuse('The edit has no spine segments to preview.');
  mkdirSync(cache, { recursive: true });
  keepLocalDigestsIn(cache);
  const started = Date.now();
  const binding = () => makeHashCodeHexFromJson({ edit: makeHashCodeHexFromBytes(readFileSync(editFile)), files: namedFileFingerprints(edl, resolveFile) });
  const inputBinding = makeHashCodeHexFromJson({ edit: editIdentity, files: namedFileFingerprints(edl, resolveFile) });
  const requireSameInputs = stage => {
    if (binding() !== inputBinding) refuse(`The preview's inputs changed ${stage}; its picture and sound were not handed on as one edit. Read the newest edit and sources and try again.`);
  };
  const keyed = segmentKeys(edl, resolveFile);
  const keyedAt = Date.now();
  const files = keyed.map(item => join(cache, cacheFileOf(item.key)));
  const present = files.map(file => existsSync(file));
  const valid = await probeAll(files.filter((file, at) => present[at]));
  let next = 0;
  const state = keyed.map((item, at) => ({ ...item, file: files[at], reused: present[at] ? valid[next++] : false }));
  const probedAt = Date.now();
  const rendered = [];
  const pending = state.filter(item => !item.reused);
  const pictures = pending.length ? mkdtempSync(join(cache, 'preview-pictures-')) : null;
  try {
    await inParallel(pending.map(item => async () => {
      item.staged = join(pictures, `${item.index}.mp4`);
      const seconds = await renderSpine(edl, [segments[item.index]], item.staged, root, resolveFile);
      rendered.push({ id: item.id, key: item.key, bytes: statSync(item.staged).size, seconds });
    }), SEGMENTS_AT_ONCE);
    // An input can change after its key is chosen but before the compositor reads it. Such a picture must never be
    // published under the earlier key: restoring the original input would otherwise reuse the rejected picture.
    requireSameInputs('while its picture was rendered');
    for (const item of pending) keepNewPicture(item.staged, item.file);
  } finally {
    // inParallel has settled every started child before this run-owned folder is removed. Reused pictures are outside it.
    if (pictures) rmSync(pictures, { recursive: true, force: true });
  }

  const fps = framesPerSecond(edl.encode);
  const seconds = Math.round(segments.reduce((sum, segment) => sum + secondsOf(segment, fps), 0) * 1000) / 1000;
  const segmentsDone = Date.now();
  const sound = await soundOf(edit, edl, seconds, resolveFile, cache, root);
  requireSameInputs('while its sound was rendered');
  const soundDone = Date.now();
  const flat = makeHashCodeHexFromJson({ segments: state.map(item => item.key), sound: sound.key });
  const target = out ?? join(cache, `flat-${flat.replace(':', '-')}.mp4`);
  // A flat preview named by its recipe key is made once and never written over: a check that verified it (checks#gather reads it by
  // its identity) must find the same bytes later (Dec 11 2026: the player rewrote Part 3's flat at 15:53:28, after its checks had kept
  // records of it at 15:33:06, and checks#gather refused it as producer-copy-file-changed). It is made under a .part name and moved into
  // place whole, so no reader ever sees a half-written file; one already there that does not read as a video is refused by name.
  const flatReused = !out && existsSync(target);
  let keptLength = 0;
  if (flatReused) { try { keptLength = probe(target); } catch { keptLength = 0; } }
  if (flatReused && !(keptLength > 0)) refuse(`The kept preview ${target} does not read as a video; it is not written over. Move it aside to make it again.`);
  if (!flatReused) {
    const list = join(cache, `join-${basename(target)}.txt`);
    writeFileSync(list, `${state.map(item => `file '${item.file}'`).join('\n')}\n`);
    const joined = `${target}.joined.mp4`, part = `${target}.part.mp4`;
    try {
      execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined]);
      execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', joined, ...(sound.file ? ['-i', sound.file, '-map', '1:a', '-c:a', 'copy'] : ['-an']), '-map', '0:v', '-c:v', 'copy', '-t', String(seconds), part]);
      requireSameInputs('while its picture and sound were joined');
      renameSync(part, target);
    } finally {
      for (const temporary of [list, joined, part]) {
        for (const file of [temporary, `${temporary}.made-from.json`, `${temporary}.result.json`]) rmSync(file, { force: true });
      }
    }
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
      edit: { file: resolve(editFile), identity: editIdentity },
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
