/**
 * file: tools/play-an-edit-from-its-recipe/do-work/preview-segments.mjs
 *
 * PURPOSE: The preview of an edit: the pieces a page plays as they are made (preparePreview: each spine segment and the sound,
 * served to a MediaSource as fragmented mp4 by playableFragment), and the flat file, for the moments a file is needed (a phone,
 * a message, a check). Each spine segment is rendered once at the preview size, kept in the cache under the BLAKE3 key of its
 * own recipe, and reused by every later version whose segment recipe is the same; the segment a page asks for is made first.
 * The flat file joins the segments with ffmpeg concat and stream copy (no picture is encoded twice), then lays on the edit's own
 * sound (made by the final's renderer) with the picture stream copied. An edit that changed four segments renders four segments.
 * A spine that may carry its recordings' own sound has that sound made by one complete preview-sized compositor pass (the
 * final's clock, trims, speed and offsets); an explicitly muted spine keeps the independent audio-graph sound cache.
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
import { cacheFileOf, clipGradeOf, diffEdits, dryRunDiff, keepLocalDigestsIn, namedFileFingerprints, onCopies, onGraded, pathResolver, previewEdit, segmentKeys, sliceOf, withStreamAddresses } from './recipe.mjs';
import { soundAddress, streamState } from './files-road.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';
import { madeFromOf } from '../../content-identity/read-data/made-from.mjs';
import { gradeIdentity, gradeOf } from '../../live-namespace/do-work/make-proxies.mjs';

const COMPOSE = join(dirname(fileURLToPath(import.meta.url)), '../../media-composition/do-work/video-compose.mjs');
const MAKE_COPIES = join(dirname(fileURLToPath(import.meta.url)), '../../live-namespace/do-work/make-proxies.mjs');
const SEGMENTS_AT_ONCE = 4;
// The seconds of a clip a page is shown first from its play position, before the whole clip arrives (sliceOf).
export const SLICE_SECONDS = 3;

/** A clip's grade identity (graded copies), or null when its grade can not be put on a copy (clipGradeOf, gradeOf). */
function gradeIdOf(segment, resolveFile) {
  const grade = clipGradeOf(segment, resolveFile);
  if (!grade) return null;
  try { return gradeIdentity(gradeOf(grade.filter, grade.tables)); } catch { return null; }
}

// The graded copies this program has asked to be made, by recording and grade, so each is asked once while it runs; the copy maker
// answers a kept one at once, so a later program asking again makes nothing.
const gradedAsked = new Set();
/**
 * Ask for each recording's copy with a clip's grade on it (live-namespace make-proxies.mjs --grade), once, off the request path: until
 * it is kept, the clip renders its grade from the plain copy. The ask is written in `cache` and the maker's answer appended to its log.
 */
function askGradedCopies(asks, edl, remote, resolveFile, cache) {
  for (const { name, grade: gradeId } of asks) {
    const identity = remote?.get(name)?.identity;
    if (!identity || gradedAsked.has(`${identity} ${gradeId}`)) continue;
    const segment = edl.spine.segments.find(item => item.source === name && gradeIdOf(item, resolveFile) === gradeId);
    if (!segment) continue;
    gradedAsked.add(`${identity} ${gradeId}`);
    const grade = clipGradeOf(segment, resolveFile);
    const asked = join(cache, 'graded-copies', `${gradeId.replace(':', '-')}.json`);
    mkdirSync(dirname(asked), { recursive: true });
    writeFileSync(asked, `${JSON.stringify(gradeOf(grade.filter, grade.tables))}\n`);
    const log = join(cache, 'graded-copies', 'made.log');
    const maker = spawn(process.execPath, [MAKE_COPIES, '--identity', identity, '--grade', asked], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    maker.stderr.on('data', chunk => { said = (said + chunk).slice(-600); });
    maker.on('close', code => { try { writeFileSync(log, `${JSON.stringify({ identity, grade: gradeId, code, said: said.trim(), at: new Date().toISOString() })}\n`, { flag: 'a' }); } catch {} if (code !== 0) gradedAsked.delete(`${identity} ${gradeId}`); });
    maker.on('error', () => gradedAsked.delete(`${identity} ${gradeId}`));
    maker.unref();
  }
}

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
 * makes are in a folder removed after. A render is kept only when the Files stream refused no read while it was made and it
 * holds a picture; otherwise its part is removed and the segment fails by name with the stream's refusal, before any picture
 * is taken from it. A caller whose budget is already spent is refused before anything is rendered.
 * Why (Dec 11 2026): Ethos Part 4's segments were rendered after its label's 200 MB were spent; video-compose took the refused
 * reads for the end of the recordings and wrote a sound-only part, and the player died on an ffmpeg "Stream map '' matches no
 * streams" that named neither the refusal nor the label.
 * With `playable`, `file` is the picture as the fragment a page appends (playableFragment's form), taken from the render in the
 * same one copy, for a piece only ever played (a slice). Why (Dec 16 2026): a slice's picture was copied out, then copied again
 * into a fragment, then probed: about 0.4 s of a 2.45 s first picture.
 */
export async function renderSpine(edl, segments, file, root, resolveFile, { playable = false } = {}) {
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
  // Where the render's time went, video-compose's own steps (its stages.jsonl), one JSON line for whoever measures the player.
  const stages = existsSync(join(work, 'stages.jsonl')) ? readFileSync(join(work, 'stages.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  process.stderr.write(`${JSON.stringify({ rendered: { segments: segments.map(segment => segment.id), seconds: (Date.now() - started) / 1000, stages: stages.map(step => [step.stage, step.seconds]) } })}\n`);
  rmSync(work, { recursive: true, force: true });
  const refused = refusedWhileMade(before, stream ? await streamState(stream) : null);
  if (refused) { dropPart(); refuse(`${label} was not kept: ${refused}`); }
  if (code !== 0) { dropPart(); refuse(`${label} could not be rendered: ${said.trim().split('\n').slice(-2).join(' ')}`); }
  // The picture alone: a segment's audio is a little longer than its frames (AAC padding), and the join would carry
  // that surplus into every later segment's time. The narration is laid on after the join. A render with no picture has no
  // stream for `-map 0:v`, so this copy is also the check that it holds one.
  // Moved into place whole: a page may be served this segment the moment its file exists.
  const picture = `${file}.picture.mp4`;
  try {
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', part, '-map', '0:v', '-c:v', 'copy', '-an', ...(playable ? FRAGMENT_ARGS : []), picture]);
  } catch (error) {
    dropPart();
    rmSync(picture, { force: true });
    refuse(`${label} was not kept: its render holds no picture to take (${String(error.message).trim().split('\n').at(-1)})`);
  }
  renameSync(madeFromOf(picture), madeFromOf(file));
  renameSync(picture, file);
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

/**
 * Keep a verified new picture and its made-from record without replacing another writer's cache entry. The picture is linked
 * first, so only one writer can win its key; the winner's record then replaces whatever record was left at that name (the
 * cache budget removes files one at a time, and a crash can stop between the two). Why (Dec 16 2026, review of 071383d1): the
 * record linked first refused every later make of a key whose picture the budget had removed before its record.
 */
export function keepNewPicture(staged, file) {
  try {
    linkSync(staged, file);
  } catch (error) {
    if (error.code === 'EEXIST') refuse(`The segment cache entry ${file} already exists or appeared while its picture was rendered; it was not replaced. Read the newest cache before retrying, and move an unreadable entry aside through its owner.`);
    throw error;
  }
  const receipt = `${staged}.made-from.json`;
  if (existsSync(receipt)) renameSync(receipt, `${file}.made-from.json`);
}

/** True when a refusal says the key's cache entry was already there: another making of the same recipe got there first. */
const keptByAnother = error => /^The segment cache entry .* already exists or appeared/.test(String(error?.message));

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
const streamOf = resolveFile => [...(resolveFile.remote?.values() ?? [])].find(entry => entry.url)?.url.split('?')[0] ?? null;

/**
 * The smaller copies of a version's recordings the Files stream serves the preview reader (live-namespace proxies.json
 * `readers.preview`), asked once per recording each time a version is prepared: one HEAD of `?for=preview` says what the stream
 * serves (`x-files-served`, `proxy-KIND IDENTITY` or `original`), and a recording with no copy yet is queued for one by that ask.
 * Answers `remote` (the names, each copy read at its own address and known by its own identity, so a segment's key follows the
 * bytes it reads) and `scales` (name -> {scale}: the copy's height over the original's). Why (Dec 15 2026): a 24.4 s segment of
 * a 10-bit 4:2:2 4K recording took 5.33 s to render, 4.6 s of it decoding; from its 1080p 10-bit copy, 0.70 s.
 */
export const PREVIEW_READER = 'preview';
const STREAMED = /^http:\/\/127\.0\.0\.1:\d+\/[^?]*1f:[0-9a-f]{64}$/;
/**
 * The height of a file's picture: a fact of its identity, so it is asked of ffprobe once and kept (in this process, and in
 * `<cache>/facts/height-<identity>` for every later process with the same cache). Why (Dec 16 2026): asked again by stream address
 * in every new process, each ask read the file's index through Files, part of the 2.6 s a head spent finding its copies.
 */
const heights = new Map();
export function heightOf(identity, address, cache = null) {
  if (!heights.has(identity)) {
    const kept = cache ? join(cache, 'facts', `height-${identity.replace(':', '-')}`) : null;
    const known = kept && existsSync(kept) ? Number(readFileSync(kept, 'utf8')) : NaN;
    heights.set(identity, known > 0 ? Promise.resolve(known) : new Promise((done, fail) => execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height', '-of', 'csv=p=0', address],
      { encoding: 'utf8' }, (error, text) => (error ? fail(error) : done(Number(text.trim().split('\n')[0]))))).then(height => {
      if (kept && height > 0) { mkdirSync(dirname(kept), { recursive: true }); writeFileSync(kept, String(height)); }
      return height;
    }));
    heights.get(identity).catch(() => heights.delete(identity));
  }
  return heights.get(identity);
}
export async function previewCopies(remote, names, ask = fetch, grades = [], cache = null) {
  const copied = new Map(remote ?? []), scales = new Map(), graded = new Map(), ungraded = [];
  const servedAt = async (name, address) => {
    const served = (await ask(address, { method: 'HEAD' }).catch(() => null))?.headers?.get('x-files-served') ?? 'original';
    const [kind, identity] = served.split(' ');
    if (!kind.startsWith('proxy-') || !/^1f:[0-9a-f]{64}$/.test(identity ?? '')) return null;
    const original = remote.get(name);
    const [copyHeight, originalHeight] = await Promise.all([heightOf(identity, address, cache), heightOf(original.identity ?? original.url, original.url, cache)]);
    return copyHeight > 0 && originalHeight > 0 ? { kind: kind.slice('proxy-'.length), identity, scale: copyHeight / originalHeight } : null;
  };
  const streamed = name => { const entry = remote?.get(name); return entry?.url && STREAMED.test(entry.url) ? entry : null; };
  await Promise.all([
    ...[...new Set(names)].map(async name => {
      const entry = streamed(name);
      if (!entry) return;
      const address = `${entry.url}?for=${PREVIEW_READER}`;
      const copy = await servedAt(name, address);
      if (!copy) return;
      copied.set(name, { ...entry, url: address, identity: copy.identity });
      scales.set(name, copy);
    }),
    // A clip's grade, put on its recording's copy once (graded copies): read under its own name `name@grade`, which no edit names.
    ...[...new Map(grades.map(asked => [`${asked.name}\n${asked.grade}`, asked])).values()].map(async ({ name, grade }) => {
      const entry = streamed(name);
      if (!entry) return;
      const address = `${entry.url}?for=${PREVIEW_READER}&grade=${grade}`;
      const copy = await servedAt(name, address);
      if (!copy?.kind.startsWith('graded-')) { ungraded.push({ name, grade }); return; }
      const named = `${name}@${grade}`;
      copied.set(named, { ...entry, url: address, identity: copy.identity });
      scales.set(named, copy);
      graded.set(`${name}\n${grade}`, named);
    }),
  ]);
  return { remote: copied, scales, graded, ungraded };
}
/** The recordings a spine's pictures read: each clip's and each split cell's `source`. */
export const pictureNames = edl => (edl.spine?.segments ?? []).flatMap(segment => [segment.source, ...(Array.isArray(segment.sources) ? segment.sources.map(cell => (typeof cell === 'string' ? cell : cell?.source)) : [])])
  .filter(name => typeof name === 'string');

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
async function composeStem({ edl, graph, seconds, resolveFile, root, work, out, unchanged }) {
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
  const changed = !refused && heard && !unchanged();
  if (refused || !heard || changed) {
    for (const left of [part, `${part}.heard.json`, `${part}.made-from.json`]) rmSync(left, { force: true });
    refuse(`The sound of placement ${row.name ?? row.text ?? row.artifact ?? ''} was not kept: ${refused ?? (changed ? 'a file it names changed while it was made' : 'it is digital silence everywhere it plays, so its recording was never read')}.`);
  }
  renameSync(part, out);
  renameSync(`${part}.heard.json`, `${out}.heard.json`);
  // What made the stem (video-compose's receipt) is kept beside it under its own name, never left beside the part.
  if (existsSync(`${part}.made-from.json`)) renameSync(`${part}.made-from.json`, `${out}.made-from.json`);
}

/**
 * Narration placements that do not duck are independent: each is its own chain (trim, level, filters, fades, delay, volume) and the
 * mix is their plain sum (amix with normalize=0). So each placement is made once, unmastered, under the key of its own row and
 * the byte identity of its file, the stems are summed, and the master (video-compose's own, through replace_audio) is applied to
 * the sum. A change of one placement makes one stem again, not the whole mix. A graph with ducking, a music bed or anything but
 * narration is one mix, because a ducked placement is keyed by the others.
 */
export const independentPlacements = graph => Object.keys(graph).every(name => name === 'narration') && graph.narration.length > 1 && graph.narration.every(row => !row.duck);

/** A file's integrated loudness in LUFS (ebur128), NaN when it holds none. */
export function integratedLoudnessOf(file) {
  const heard = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  return Number([...heard.matchAll(/^\s+I:\s+(-?[\d.]+) LUFS/gm)].at(-1)?.[1]);
}

export const MASTER_PASSES = 4;
export const MASTER_CLOSE_LU = 0.2;

/**
 * The preview's master: one gain to the edit's loudness and a limiter at its true-peak ceiling, then the one lossy encode at `out`.
 * The final's own master (video-compose masterLinear: measure-and-correct passes, 19 s of a head) stays the final's. A limiter takes
 * loudness off a mix whose peaks stand far above its speech: on a tennis lesson short (Dec 15 2026) one gain of the measured
 * shortfall to -16 came out at -17.1 LUFS, outside the cut's loudness check. So the encoded sound is measured again and the gain
 * raised by what is still missing, scaled by how much loudness the last change of gain actually bought (the limiter returns
 * less than a dB a dB, so a plain shortfall step creeps up on the target), up to MASTER_PASSES encodes in all, until it is within
 * MASTER_CLOSE_LU of the target; about a second a pass for a short cut. Returns the passes, the delivered loudness and the gain.
 */
export function masterToLoudness(summed, out, master) {
  const target = typeof master.master_loudnorm === 'number' ? master.master_loudnorm : null;
  const ceiling = typeof master.master_true_peak_dbfs === 'number' ? master.master_true_peak_dbfs : -1.5;
  const encode = gain => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', summed, '-af',
    gain === null ? 'anull' : `volume=${gain.toFixed(2)}dB,alimiter=limit=${(10 ** (ceiling / 20)).toFixed(4)}:level=false`,
    '-ar', '48000', '-ac', '2', '-c:a', 'aac', '-b:a', '96k', out]);
  const loudness = target === null ? NaN : integratedLoudnessOf(summed);
  let gain = Number.isFinite(loudness) ? target - loudness : null;
  encode(gain);
  let passes = 1;
  let heard = gain === null ? null : integratedLoudnessOf(out);
  let before = null;
  while (gain !== null && passes < MASTER_PASSES && Number.isFinite(heard) && Math.abs(target - heard) > MASTER_CLOSE_LU) {
    // dB of gain per LU heard, from the last two passes; 1 before there are two, held between 1 and 4
    const rate = before && heard !== before.heard ? Math.min(4, Math.max(1, (gain - before.gain) / (heard - before.heard))) : 1;
    before = { gain, heard };
    gain += (target - heard) * rate;
    encode(gain);
    passes += 1;
    heard = integratedLoudnessOf(out);
  }
  return { passes, lufs: heard, gain_db: gain };
}

async function soundFromStems({ edl, graph, master, seconds, resolveFile, root, cache, work, out }) {
  const stemKey = row => makeHashCodeHexFromJson({ protocol: 'stem/1', row, seconds, files: namedFileFingerprints({ narration: [row] }, resolveFile) });
  const stems = graph.narration.map(row => {
    const key = stemKey(row);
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
    await composeStem({ edl, graph: { narration: [stem.row] }, seconds, resolveFile, root, work: folder, out: stem.file, unchanged: () => stemKey(stem.row) === stem.key });
    made += 1;
  }), SEGMENTS_AT_ONCE);
  const stemmed = Date.now();
  const summed = join(work, 'sum.flac');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...stems.flatMap(stem => ['-i', stem.file]), '-filter_complex', `amix=inputs=${stems.length}:duration=first:normalize=0`, '-c:a', 'flac', summed]);
  masterToLoudness(summed, `${out}.part.m4a`, master);
  renameSync(`${out}.part.m4a`, out);
  process.stderr.write(`sound from stems: ${made} of ${stems.length} made in ${stemmed - began} ms, sum and master ${Date.now() - stemmed} ms\n`);
  return made;
}

// One making of each cache file at a time in this process, whichever version asks for it (a page's piece, the flat file's
// join, another line's head): a second ask of a file being made waits for that making instead of writing the same file again.
const making = new Map();
function once(file, make) {
  if (!making.has(file)) making.set(file, make().finally(() => making.delete(file)));
  return making.get(file);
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
 * kept; stretching or trimming source speech to disguise that mismatch would change the approved edit. Its key and file are
 * known at once (the recipe without its drawn layers, the picture's length and the identities of the files it names);
 * `make()` renders it when the cache does not hold it yet.
 */
function soundOfSpine(edl, seconds, resolveFile, cache, root) {
  const { video_overlays: _video, image_overlays: _images, ...recipe } = edl;
  const binding = () => makeHashCodeHexFromJson({ protocol: 'sound-with-spine/1', edit: recipe, seconds, files: namedFileFingerprints(recipe, resolveFile) });
  const key = binding();
  const file = join(cache, `spine-sound-${key.replace(':', '-')}.m4a`);
  const make = () => once(file, async () => {
    try { if (existsSync(file) && probe(file) > 0) return { made: false, stems_made: null }; } catch { /* made again below */ }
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
    return { made: true, stems_made: null };
  });
  return { file, key, make };
}

/**
 * The edit's sound: its key and file are known at once; `make()` makes it when the cache does not hold it yet. A spine that may
 * carry its recordings' own sound is soundOfSpine. Otherwise the sound is the audio graph over the muted spine, keyed by the
 * graph, its master settings, the cut's length rounded up to SOUND_STEP_SECONDS and the size and time of the files it names.
 * Null for an explicitly muted spine with no narration.
 */
function soundOf(edit, edl, pictureSeconds, resolveFile, cache, root) {
  const graph = edit.audio_graph;
  if (!spineIsExplicitlySilent(edl) || (graph && !(graph.narration ?? []).length && Object.entries(graph).some(([name, value]) => name !== 'narration' && (Array.isArray(value) ? value.length > 0 : value != null)))) {
    return soundOfSpine(edl, pictureSeconds, resolveFile, cache, root);
  }
  if (!graph || !(graph.narration ?? []).length) return null;
  const seconds = Math.ceil(pictureSeconds / SOUND_STEP_SECONDS) * SOUND_STEP_SECONDS;
  const master = Object.fromEntries(Object.entries(edit).filter(([name]) => name.startsWith('master_')));
  const binding = () => makeHashCodeHexFromJson({ protocol: 'sound/3', audio_graph: graph, master, seconds, files: namedFileFingerprints(graph, resolveFile) });
  const key = binding();
  const file = join(cache, `sound-${key.replace(':', '-')}.m4a`);
  const make = () => once(file, async () => {
    try { if (existsSync(file) && probe(file) > 0) return { made: false, stems_made: null }; } catch { /* made again below */ }
    const work = `${file}.work`, made = join(work, 'sound.m4a');
    mkdirSync(work, { recursive: true });
    try {
      const stemsMade = independentPlacements(graph)
        ? await soundFromStems({ edl, graph, master, seconds, resolveFile, root, cache, work, out: made })
        : (await composeSound({ edl, graph, master, seconds, resolveFile, root, cache, work, out: made, audioArguments: ['-c:a', 'aac', '-b:a', '96k'] }), null);
      // Kept under its key only when the files it names still read as they did when the key was chosen.
      if (binding() !== key) refuse("The edit's sound was not kept: a named input changed while it was rendered.");
      renameSync(made, file);
      return { made: true, stems_made: stemsMade };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
  return { file, key, make };
}

/**
 * A kept picture or sound file as a fragmented mp4, the form a page's MediaSource appends (stream copy, nothing is encoded again),
 * made once beside the file. Its first sample is shown and decoded at zero: the fragment's sample times may run before their
 * decode times (negative_cts_offsets, a version 1 trun), so a picture with B-frames needs no shift on the page. Why (Dec 15 2026,
 * measured in Chrome): without it libx264's first frame was shown at 2 frames, and placing the fragment 2 frames earlier gave the
 * first picture a decode time below zero, so the browser dropped the whole first group of pictures (0 to 8.33 s of the version).
 * `seconds` cuts a sound to the picture's length, so the page's timeline ends where the version ends.
 */
const FRAGMENT_ENDING = '.play.mp4';
const FRAGMENT_ARGS = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof+negative_cts_offsets', '-f', 'mp4'];
export const fragmentOf = (file, seconds = null) => (seconds === null ? `${file}${FRAGMENT_ENDING}` : `${file}.${seconds}s${FRAGMENT_ENDING}`);
export function playableFragment(file, seconds = null) {
  const target = fragmentOf(file, seconds);
  return once(target, async () => {
    if (!existsSync(target)) {
      const part = `${target}.part.mp4`;
      await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', file, ...(seconds === null ? [] : ['-t', String(seconds)]),
        '-c', 'copy', ...FRAGMENT_ARGS, part]);
      renameSync(part, target);
      if (existsSync(madeFromOf(part))) renameSync(madeFromOf(part), madeFromOf(target));
    }
    return target;
  });
}
const runFfmpeg = args => new Promise((done, fail) => execFile(FFMPEG, args, error => (error ? fail(error) : done())));

/**
 * Silence `seconds` long in the sound's own form (AAC, 48 kHz, two channels) as a playable fragment, made once per length in
 * `cache`: a page shows a version's picture with it while the version's sound is still being made, and lays the sound over it
 * when it arrives. Why (Dec 16 2026): opening a version nobody had played waited 24.1 s for its first picture, of which about 19 s
 * was making its sound from four stems.
 */
export function quietSound(seconds, cache) {
  const file = join(cache, `quiet-${seconds}s.m4a`);
  return once(file, async () => {
    if (!existsSync(file)) {
      const part = `${file}.part.m4a`;
      await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(seconds),
        '-c:a', 'aac', '-b:a', '96k', part]);
      renameSync(part, file);
    }
    return playableFragment(file, seconds);
  });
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

/**
 * A version's preview, made in the order its viewers ask. Keying the segments and finding the ones the cache holds renders
 * nothing, so a page is told the version and its pieces (each segment's key, start and length) before any picture is made.
 * `segment(index)` makes one segment now (or hands back the kept one), `sound()` the sound, and `finish()` the rest: the first
 * segment asked for (else the first) alone, so the piece a viewer waits on has the whole computer, then the others
 * SEGMENTS_AT_ONCE at a time, then the sound and the flat file. Why (Dec 15 2026): a head whose three segments changed reached the
 * open page after 16.78 s, because the page could play only the whole joined file.
 * Every key is chosen from the edit and the files it names as they read when the version was prepared. A picture is rendered
 * in a folder of its own and kept under its key only when those inputs still read the same, so a picture made while an input
 * changed is never kept under the earlier key (restoring that input would otherwise reuse the rejected picture).
 */
export async function preparePreview({ editFile, cache, out = null, root, remote = null }) {
  const editBytes = readFileSync(editFile), editIdentity = makeHashCodeHexFromBytes(editBytes);
  const edit = JSON.parse(editBytes.toString('utf8'));
  const resolveFile = pathResolver(editFile, root, remote);
  const edl = previewEdit(edit, previewEncode);
  if (!(edl.spine?.segments ?? []).length) refuse('The edit has no spine segments to preview.');
  mkdirSync(cache, { recursive: true });
  keepLocalDigestsIn(cache);
  const started = Date.now();
  const binding = () => makeHashCodeHexFromJson({ edit: makeHashCodeHexFromBytes(readFileSync(editFile)), files: namedFileFingerprints(edl, resolveFile) });
  const inputBinding = makeHashCodeHexFromJson({ edit: editIdentity, files: namedFileFingerprints(edl, resolveFile) });
  const requireSameInputs = stage => {
    if (binding() !== inputBinding) refuse(`The preview's inputs changed ${stage}; its picture and sound were not handed on as one edit. Read the newest edit and sources and try again.`);
  };
  // The pictures read the recordings' smaller copies where the stream keeps them, and a clip whose recording has a copy with the
  // clip's own grade on it reads that one and renders no grade (graded copies, asked for once when missing); the sound always
  // reads the recordings.
  const grades = edl.spine.segments.map(segment => ({ name: segment.source, grade: gradeIdOf(segment, resolveFile) })).filter(asked => asked.grade);
  const copies = await previewCopies(remote, pictureNames(edl), fetch, grades, cache);
  askGradedCopies(copies.ungraded.filter(asked => copies.scales.has(asked.name)), edl, remote, resolveFile, cache);
  const pictures = pathResolver(editFile, root, copies.remote);
  const pictured = onCopies(onGraded(edl, copies.graded, segment => gradeIdOf(segment, resolveFile)), copies.scales);
  const segments = pictured.spine.segments;
  const copiedAt = Date.now();
  const keyed = segmentKeys(pictured, pictures);
  const keyedAt = Date.now();
  // A segment file in the cache is whole: it is linked into place only after its render held a picture, no read was refused and
  // the inputs read the same, so being there is the answer, and nothing is probed again. Why (Dec 16 2026): probing three made
  // segments with ffprobe was 0.98 s of a 3.70 s head move.
  const files = keyed.map(item => join(cache, cacheFileOf(item.key)));
  const fps = framesPerSecond(edl.encode);
  let start = 0;
  const state = keyed.map((item, at) => {
    const length = secondsOf(segments[at], fps);
    const piece = { ...item, file: files[at], reused: existsSync(files[at]), start: Math.round(start * 1000) / 1000, seconds: length };
    start += length;
    return piece;
  });
  const seconds = Math.round(start * 1000) / 1000;
  const sound = soundOf(edit, edl, seconds, resolveFile, cache, root);
  const rendered = [];
  const asked = [];
  // `render(staged)` makes a picture in a folder of this making's own; it is kept as `file` (keepNewPicture) only when the inputs
  // still read as they did when its key was chosen.
  const keepRendered = async (file, render) => {
    const staging = mkdtempSync(join(cache, 'preview-pictures-'));
    try {
      const took = await render(join(staging, basename(file)));
      requireSameInputs('while its picture was rendered');
      keepNewPicture(join(staging, basename(file)), file);
      return took;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  };
  // The pictures a page is waiting on (a slice, a segment it asked for): finish() renders nothing else until they are made, so the
  // first picture has the whole computer. Why (Dec 16 2026): a 3 s slice asked at once was made while finish() rendered the version's
  // other segments four at a time, and the first new picture came 20.2 s after the head event instead of about 1 s.
  const awaited = new Set();
  const awaitedBy = made => { awaited.add(made); made.catch(() => {}).finally(() => awaited.delete(made)); return made; };
  const segment = (index, { page = true } = {}) => {
    if (!asked.includes(index)) asked.push(index);
    const item = state[index];
    const made = once(item.file, async () => {
      if (item.reused || existsSync(item.file)) return item.file;
      const took = await keepRendered(item.file, staged => renderSpine(pictured, [segments[index]], staged, root, pictures));
      rendered.push({ id: item.id, key: item.key, bytes: statSync(item.file).size, seconds: took });
      return item.file;
    });
    // An entry already kept under the key when a making starts is the cache's ordinary reuse, for every caller. When another
    // making of the same recipe keeps the entry while this one renders, a page plays that entry (its key binds the same inputs),
    // whichever caller started the making; finish() is refused in that race, as keepNewPicture never replaces an entry.
    return page ? awaitedBy(made.catch(error => (keptByAnother(error) ? item.file : Promise.reject(error)))) : made;
  };
  // The SLICE_SECONDS of segment `index` from its frame `at`, made now and kept under its own key (a clip that can not be shown in
  // parts has none: sliceOf): {file (a promise), frame (the segment frame it starts at), frames}. Null when there is none, or when the whole
  // segment is kept already and is the faster answer.
  const sliceFrames = Math.round(SLICE_SECONDS * fps);
  const slices = segments.map(item => sliceOf(item, 0, sliceFrames, fps) !== null);
  const slice = (index, at) => {
    const item = state[index];
    if (item.reused || existsSync(item.file)) return null;
    const part = sliceOf(segments[index], at, sliceFrames, fps);
    if (!part) return null;
    const [{ key }] = segmentKeys({ ...pictured, spine: { ...pictured.spine, segments: [part] } }, pictures);
    // A slice is only ever played, so it is kept as its fragment, made in the render's one copy (renderSpine `playable`).
    const file = fragmentOf(join(cache, cacheFileOf(key)));
    // The whole piece under the position is the one finish() makes first.
    if (!asked.includes(index)) asked.push(index);
    return {
      frame: Math.round((part.in - segments[index].in) * fps),
      frames: part.frames,
      file: awaitedBy(once(file, async () => {
        if (!existsSync(file)) {
          try {
            await keepRendered(file, staged => renderSpine(pictured, [part], staged, root, pictures, { playable: true }));
          } catch (error) {
            if (!keptByAnother(error)) throw error;
          }
        }
        return file;
      })),
    };
  };
  let finished = null;
  const finish = () => (finished ??= (async () => {
    await Promise.allSettled([...awaited]);
    const began = Date.now();
    const order = [...new Set([...asked, ...state.map((item, index) => index)])];
    await segment(order[0], { page: false });
    await inParallel(order.slice(1).map(index => () => segment(index, { page: false })), SEGMENTS_AT_ONCE);
    const segmentsDone = Date.now();
    const soundMade = sound ? await sound.make() : { made: false };
    requireSameInputs('while its sound was rendered');
    const soundDone = Date.now();
    return joinPreview({ edit, state, sound, soundMade, seconds, out, cache, rendered, requireSameInputs, timing: { copies: copiedAt - started, keys: keyedAt - copiedAt, render_segments: segmentsDone - began, sound: soundDone - segmentsDone }, began: soundDone, started });
  })());
  return {
    seconds,
    // The identity of the edit's bytes every key was chosen from, and its preview recipe (a version names both).
    editIdentity,
    edl,
    // Each piece's key, start and length; `slices` when the page may ask for it from a frame first (slice).
    pieces: state.map(({ id, key, start: at, seconds: length }, index) => ({ id, key, start: at, seconds: length, slices: slices[index] })),
    fps,
    sound: sound ? { key: sound.key, file: sound.file } : null,
    // Which recordings the pictures read as copies: name (or name@grade for a graded copy) -> {kind, identity, scale}.
    copies: Object.fromEntries(copies.scales),
    // The files a page plays this version from, made or not yet: kept by the cache budget while a page holds the version.
    used: [...state.flatMap(item => [item.file, fragmentOf(item.file)]), ...(sound ? [sound.file, fragmentOf(sound.file, seconds)] : [])],
    segment,
    slice,
    soundFile: async () => { await sound.make(); return sound.file; },
    finish,
  };
}

/** The flat file of a prepared version: its segments joined by stream copy, its sound laid on, kept under its recipe key. */
function joinPreview({ edit, state, sound, soundMade, seconds, out, cache, rendered, requireSameInputs, timing, began, started }) {
  const flat = makeHashCodeHexFromJson({ segments: state.map(item => item.key), sound: sound?.key ?? null });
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
      execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', joined, ...(sound ? ['-i', sound.file, '-map', '1:a', '-c:a', 'copy'] : ['-an']), '-map', '0:v', '-c:v', 'copy', '-t', String(seconds), part]);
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

  return {
    out: target,
    files_used: [...state.map(item => item.file), ...(sound ? [sound.file] : []), target],
    flat_key: flat,
    sound_made: soundMade.made,
    flat_reused: flatReused,
    seconds: Math.round(duration * 1000) / 1000,
    bytes,
    mbps: Math.round(mbps * 100) / 100,
    segments: state.length,
    segments_rendered: rendered.length,
    segments_reused: state.length - rendered.length,
    rendered: rendered.sort((a, b) => a.id.localeCompare(b.id)),
    reused: state.filter(item => item.reused).map(item => ({ id: item.id, key: item.key })),
    segment_files_in_cache: readdirSync(cache).filter(name => name.endsWith('.mp4') && !name.startsWith('flat-') && !name.endsWith(FRAGMENT_ENDING)).length,
    layers_not_in_flat_file: ['video_overlays', 'image_overlays'].filter(layer => (edit[layer] ?? []).length),
    render_seconds: Math.round((Date.now() - started)) / 1000,
    timing_ms: { ...timing, join: Date.now() - began },
  };
}

/** The whole flat preview of an edit at once (a check, a phone, the command line): its version prepared and finished. */
export async function previewSegments({ editFile, cache, out, root, parentFile, versionOut, remote = null }) {
  const prepared = await preparePreview({ editFile, cache, out, root, remote });
  const made = await prepared.finish();
  let version = null;
  if (parentFile) {
    const resolveFile = pathResolver(editFile, root, remote);
    const parent = JSON.parse(readFileSync(parentFile, 'utf8'));
    version = {
      protocol: 'edit-version/1',
      edit: { file: resolve(editFile), identity: prepared.editIdentity },
      parent: { file: resolve(parentFile), identity: makeHashCodeHexFromBytes(readFileSync(parentFile)) },
      operations: diffEdits(previewEdit(parent, previewEncode), prepared.edl, resolveFile),
    };
    if (versionOut) writeFileSync(versionOut, `${JSON.stringify(version, null, 2)}\n`);
  }
  return { ...made, version };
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
