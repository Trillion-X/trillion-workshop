/**
 * file: packages/media-composition/do-work/render-an-edit.mjs
 *
 * PURPOSE: Render one edit (an EDL, the package's `contract::edl`) to a video file and report what was made: the
 * one place every authoring script (cut-and-caption, change-speed-over-a-range, reframe-to-a-size, arranged layouts)
 * hands its edit to video-compose.mjs, so they all render the same way and report the same measured facts.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. The render is video-compose.mjs, run as its own process; this file adds no filter and no look. An edit that
 *    names no picture size renders at its first clip's own size (editWithItsOwnSize).
 * 2. What is reported is MEASURED from the written file (ffprobe), never copied from the edit.
 * 3. Failures carry video-compose's own words and exit non-zero.
 *
 * Usage: node render-an-edit.mjs --edl JSON --output FILE [--workdir DIR] [--preview true]
 * --workdir names an existing folder video-compose makes its pieces in (kept after the render); without it a new temporary folder.
 * --preview true renders the budget size (540 rows, at most 2 Mbps) instead of the edit's own size.
 * Output (stdout, JSON, last line): { result: { duration_seconds, width, height, has_audio, bytes, segments } }; a preview adds mbps, preview: true, render_seconds.
 */
import { execFileSync } from 'node:child_process';
import { statSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A cut shown before the person accepts it is one 540p file at no more than 2 Mbps (grade_rule:previews-are-played-not-exported);
// a final is made only when the person accepts and keeps the video's own size. These numbers are the one owner of that budget:
// cut-and-caption and continue-an-existing-cut both render a preview through renderPreview and keep no constant of their own.
export const PREVIEW_HEIGHT = 540;
export const PREVIEW_MAX_MBPS = 2;
const PREVIEW_CRF = 28;
const PREVIEW_CRF_TIGHTER = 34;

const COMPOSE = join(dirname(fileURLToPath(import.meta.url)), 'video-compose.mjs');

/** The measured facts of a written video file. */
export function measureVideo(file) {
  const probed = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file], { encoding: 'utf8' }));
  const picture = (probed.streams ?? []).find(stream => stream.codec_type === 'video');
  return {
    duration_seconds: Math.round(Number(probed.format?.duration) * 1000) / 1000,
    width: picture?.width ?? null,
    height: picture?.height ?? null,
    has_audio: (probed.streams ?? []).some(stream => stream.codec_type === 'audio'),
    bytes: statSync(file).size,
  };
}

/**
 * The edit as it is rendered: one that names no picture size (`encode.resolution`, `width` or `height`) and opens on
 * a clip of a video keeps that clip's own size, so a portrait phone video stays portrait instead of being stretched
 * onto video-compose's landscape default. An edit that names a size, or opens on something that is not a video
 * clip, is returned unchanged.
 */
export function editWithItsOwnSize(edl) {
  const encode = edl?.encode ?? {};
  if (['resolution', 'width', 'height'].some(name => encode[name] !== undefined)) return edl;
  const first = edl?.spine?.segments?.[0];
  if (first?.kind !== 'clip' || typeof first.source !== 'string') return edl;
  return { ...edl, encode: { ...encode, resolution: 'source' } };
}

/**
 * The edit with each source named by an identity of `files` (the account files the run was given, each copied into
 * `folder` under its name) replaced by that file's local path. A source the files do not name is left as it is.
 */
export function withFilePaths(edl, files, folder) {
  const paths = new Map((files ?? []).map(file => [file.identity, join(folder, file.name)]));
  const walk = value => {
    if (typeof value === 'string') return paths.get(value) ?? value;
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    return value;
  };
  return walk(edl);
}

/** The encode of a preview: 540 rows tall (never enlarged), an even width in the video's shape, a rate the crf keeps low. */
export function previewEncode(width, height, crf = PREVIEW_CRF) {
  const rows = Math.min(PREVIEW_HEIGHT, height);
  return { width: 2 * Math.round((width * rows / height) / 2), height: rows, crf, audio_bitrate: '96k' };
}

/** The picture size of an edit as it would be rendered: the size its encode names, else its first clip's own size (read from the file). */
function sizeOfEdit(edl) {
  const { width, height } = edl?.encode ?? {};
  if (width > 0 && height > 0) return { width, height };
  const first = edl?.spine?.segments?.[0];
  if (first?.kind !== 'clip' || typeof first.source !== 'string') throw new Error('A preview needs the edit to name its picture size (encode.width and encode.height) or to open on a clip that has one.');
  const probed = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', first.source], { encoding: 'utf8' }));
  const picture = probed.streams?.[0] ?? {};
  if (!(picture.width > 0 && picture.height > 0)) throw new Error('The first clip of the edit has no picture size ffprobe can read.');
  return { width: picture.width, height: picture.height };
}

/** The same edit at the preview budget: only its picture size, rate and audio rate change; every span, overlay and sound stays as written. */
export function previewEdl(edl, crf = PREVIEW_CRF) {
  const { width, height } = sizeOfEdit(edl);
  const encode = { ...edl.encode, ...previewEncode(width, height, crf) };
  delete encode.resolution;
  return { ...edl, encode };
}

/**
 * Render `edl` as a preview: 540 rows, no more than 2 Mbps. A preview over the rate is made once more at a tighter crf and is
 * never handed on over it. Returns the measured render with mbps, preview: true and render_seconds.
 */
export function renderPreview(edl, output, options = {}) {
  const started = Date.now();
  const attempt = crf => {
    const rendered = renderEdl(previewEdl(edl, crf), output, options);
    return { rendered, mbps: rendered.bytes * 8 / rendered.duration_seconds / 1e6 };
  };
  let { rendered, mbps } = attempt(PREVIEW_CRF);
  if (mbps > PREVIEW_MAX_MBPS) ({ rendered, mbps } = attempt(PREVIEW_CRF_TIGHTER));
  if (mbps > PREVIEW_MAX_MBPS) throw new Error(`The preview is ${mbps.toFixed(2)} Mbps, over the ${PREVIEW_MAX_MBPS} Mbps a preview may be; it was not handed on.`);
  return { ...rendered, mbps: Math.round(mbps * 100) / 100, preview: true, render_seconds: Math.round((Date.now() - started) / 10) / 100 };
}

/** Render `edl` to `output` with video-compose (its pieces made in `workdir` when given) and return the measured result. */
export function renderEdl(edl, output, { workdir } = {}) {
  try {
    execFileSync(process.execPath, [COMPOSE, '--edl', JSON.stringify(editWithItsOwnSize(edl)), '--out', output, ...(workdir ? ['--workdir', resolve(workdir)] : [])], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    // Node's stack trace and version line close every crash, so the words kept are the lines that say what failed.
    const said = String(error.stderr || error.message).split('\n').filter(line => line.trim() && !/^\s+at |^Node\.js v|^\s*\^+\s*$/.test(line));
    throw new Error(`The edit could not be rendered: ${said.slice(-3).join(' ').slice(0, 2000)}`);
  }
  return { ...measureVideo(output), segments: edl?.spine?.segments?.length ?? 0 };
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  const args = new Map();
  for (let at = 2; at < process.argv.length; at += 2) args.set(process.argv[at].replace(/^--/, ''), process.argv[at + 1]);
  // Diagnostic: what the run's /input folder holds before any render, so a missing copy shows in the error.
  let inputListing = '';
  try { inputListing = execFileSync('ls', ['-la', '/input'], { encoding: 'utf8' }).trim(); } catch (error) { inputListing = `no /input folder: ${error.message}`; }
  try {
    if (!args.get('edl') || !args.get('output')) throw new Error('usage: render-an-edit.mjs --edl JSON --output FILE [--workdir DIR] [--preview true]');
    let edl;
    try { edl = JSON.parse(args.get('edl')); } catch { throw new Error('The edit is not JSON.'); }
    let files = [];
    try { files = args.get('files') ? JSON.parse(args.get('files')) : []; } catch { throw new Error('The files are not JSON.'); }
    edl = withFilePaths(edl, files, '/input');
    const render = args.get('preview') === 'true' ? renderPreview : renderEdl;
    process.stdout.write(`${JSON.stringify({ result: render(edl, args.get('output'), { workdir: args.get('workdir') }) })}\n`);
  } catch (error) {
    process.stderr.write(`${error.message} [/input listing: ${inputListing}]\n`);
    process.exit(1);
  }
}
