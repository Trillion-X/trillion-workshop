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
 * Usage: node render-an-edit.mjs --edl JSON --output FILE [--workdir DIR]
 * --workdir names an existing folder video-compose makes its pieces in (kept after the render); without it a new temporary folder.
 * Output (stdout, JSON, last line): { result: { duration_seconds, width, height, has_audio, bytes, segments } }
 */
import { execFileSync } from 'node:child_process';
import { statSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
    if (!args.get('edl') || !args.get('output')) throw new Error('usage: render-an-edit.mjs --edl JSON --output FILE [--workdir DIR]');
    let edl;
    try { edl = JSON.parse(args.get('edl')); } catch { throw new Error('The edit is not JSON.'); }
    let files = [];
    try { files = args.get('files') ? JSON.parse(args.get('files')) : []; } catch { throw new Error('The files are not JSON.'); }
    edl = withFilePaths(edl, files, '/input');
    process.stdout.write(`${JSON.stringify({ result: renderEdl(edl, args.get('output'), { workdir: args.get('workdir') }) })}\n`);
  } catch (error) {
    process.stderr.write(`${error.message} [/input listing: ${inputListing}]\n`);
    process.exit(1);
  }
}
