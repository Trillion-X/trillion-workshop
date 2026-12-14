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
import { execFileSync, spawn } from 'node:child_process';
import { statSync, realpathSync, openSync, closeSync, fstatSync, readSync } from 'node:fs';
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

const measuredNumber = value => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};
const measuredText = value => typeof value === 'string' && value && value !== 'unknown' && value !== 'N/A' ? value : null;
const measuredRate = value => {
  if (typeof value !== 'string') return measuredNumber(value);
  const parts = value.split('/');
  if (parts.length === 1) return measuredNumber(value);
  if (parts.length !== 2) return null;
  const numerator = measuredNumber(parts[0]);
  const denominator = measuredNumber(parts[1]);
  return numerator !== null && denominator !== null ? measuredNumber(numerator / denominator) : null;
};
const CHROMA = {
  yuv420p: '4:2:0', yuvj420p: '4:2:0', yuv420p10le: '4:2:0', yuv420p10be: '4:2:0',
  p010le: '4:2:0', p010be: '4:2:0', nv12: '4:2:0',
  yuv422p: '4:2:2', yuv422p10le: '4:2:2', yuv444p: '4:4:4', yuv444p10le: '4:4:4',
};

/**
 * Read only MP4/MOV box headers, following the existing pull_window.py walk_boxes size contract.
 * This extends the same measurement owner; it never reads mdat payloads, decodes, rewrites or normalizes media.
 * Only the actual moov/trak/edts/elst path counts as an edit list. Unknown/malformed layouts remain unknown.
 */
export function measureMp4Layout(file) {
  let fd;
  let headers = 0;
  let bytesRead = 0;
  const unknown = error => ({ moov_before_mdat: null, has_edit_lists: null,
    container_layout_probe: { method: 'mp4-box-headers', complete: false, headers_read: headers,
      bytes_read: bytesRead, reason: error.code ?? error.message } });
  try {
    fd = openSync(file, 'r');
    const before = fstatSync(fd);
    if (!before.isFile() || !Number.isSafeInteger(before.size)) throw new Error('A regular file with a safe byte length is required.');
    const header = (offset, size) => {
      const buffer = Buffer.alloc(size);
      if (readSync(fd, buffer, 0, size, offset) !== size) throw new Error('A box header was not read completely.');
      bytesRead += size;
      return buffer;
    };
    const walk = (start, end, visit) => {
      for (let offset = start; offset < end;) {
        // This is a bounded metadata read budget, not a platform media limit.
        if (++headers > 4096) throw new Error('The bounded box-header read budget was exceeded.');
        if (end - offset < 8) throw new Error('A box header extends beyond its parent.');
        const head = header(offset, 8);
        let size = head.readUInt32BE(0);
        let headerSize = 8;
        if (size === 1) {
          if (end - offset < 16) throw new Error('An extended box header extends beyond its parent.');
          const large = header(offset + 8, 8).readBigUInt64BE(0);
          if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('A box size exceeds the safe byte range.');
          size = Number(large); headerSize = 16;
        } else if (size === 0) {
          if (end !== before.size) throw new Error('An open-ended nested box is not established within this parent.');
          size = end - offset;
        }
        if (size < headerSize || size > end - offset) throw new Error('A box size is outside its parent.');
        visit({ kind: head.toString('latin1', 4, 8), offset, size, data: offset + headerSize, end: offset + size });
        offset += size;
      }
    };
    const top = [];
    walk(0, before.size, box => top.push(box));
    const movies = top.filter(box => box.kind === 'moov');
    const media = top.filter(box => box.kind === 'mdat');
    if (movies.length !== 1 || media.length === 0) throw new Error('Exactly one movie header and an actual media-data box are needed for this layout measurement.');
    let editLists = 0;
    const movie = movies[0];
    walk(movie.data, movie.end, track => {
      if (track.kind === 'cmov') throw new Error('Compressed movie metadata is not established by this header probe.');
      if (track.kind !== 'trak') return;
      walk(track.data, track.end, edits => {
        if (edits.kind !== 'edts') return;
        walk(edits.data, edits.end, entry => { if (entry.kind === 'elst') editLists += 1; });
      });
    });
    const after = fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('The file changed while its layout was measured.');
    const firstMedia = Math.min(...media.map(box => box.offset));
    return { moov_before_mdat: movie.offset < firstMedia, has_edit_lists: editLists > 0,
      container_layout_probe: { method: 'mp4-box-headers', complete: true, headers_read: headers,
        bytes_read: bytesRead, moov_offset: movie.offset, first_mdat_offset: firstMedia, edit_list_count: editLists } };
  } catch (error) { return unknown(error); }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Facts read from the written bytes. Stream bit_rate is an average, never a peak/VBR or encoder-setting proof. */
export function factsFromVideoProbe(probed, bytes) {
  const picture = (probed.streams ?? []).find(stream => stream.codec_type === 'video');
  const sound = (probed.streams ?? []).find(stream => stream.codec_type === 'audio');
  const duration = measuredNumber(probed.format?.duration);
  return {
    duration_seconds: duration === null ? null : Math.round(duration * 1000) / 1000,
    width: measuredNumber(picture?.width),
    height: measuredNumber(picture?.height),
    has_audio: Boolean(sound),
    bytes,
    fps: measuredRate(picture?.avg_frame_rate),
    average_frame_rate: measuredText(picture?.avg_frame_rate),
    video_codec: measuredText(picture?.codec_name),
    video_profile: measuredText(picture?.profile),
    video_level: measuredNumber(picture?.level),
    pixel_format: measuredText(picture?.pix_fmt),
    chroma_subsampling: CHROMA[picture?.pix_fmt] ?? null,
    field_order: measuredText(picture?.field_order),
    video_average_bitrate_bps: measuredNumber(picture?.bit_rate),
    audio_codec: measuredText(sound?.codec_name),
    audio_sample_rate_hz: measuredNumber(sound?.sample_rate),
    audio_channels: measuredNumber(sound?.channels),
    audio_average_bitrate_bps: measuredNumber(sound?.bit_rate),
    container_format_name: measuredText(probed.format?.format_name),
    container_major_brand: measuredText(probed.format?.tags?.major_brand),
    total_average_bitrate_bps: measuredNumber(probed.format?.bit_rate),
  };
}

/** The existing ffprobe owner reads metadata only; it does not invent missing GOP, atom-order or peak-rate facts. */
export function measureVideo(file) {
  const entries = 'format=duration,format_name,bit_rate:format_tags=major_brand:stream=codec_type,codec_name,profile,level,width,height,avg_frame_rate,pix_fmt,field_order,bit_rate,sample_rate,channels';
  const probed = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'json', file], { encoding: 'utf8' }));
  return { ...factsFromVideoProbe(probed, statSync(file).size),
    ...(probed.format?.format_name?.split(',').includes('mov') ? measureMp4Layout(file) : {}) };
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

// A pixel length in an overlay (a number, or text that is only a number) moved to the preview's scale. An ffmpeg expression
// ("(W-w)/2", "W-w-24") is left as written: it reads the frame's own size, and a number inside it is not a length to scale.
const scaledPixels = (value, factor) => {
  if (typeof value === 'number') return Math.round(value * factor * 100) / 100;
  if (typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Math.round(Number(value) * factor * 100) / 100;
  return value;
};

// The pixel lengths a text layer keeps in the edit's own pixels (video-compose's drawtextFilter and card builder): a label's or text
// overlay's type size and padding, a card line's type size and outline. A text layer's x and y are shares of the frame (0 to 1), not
// pixels, so they are never scaled.
const TEXT_PIXELS = ['size', 'pad', 'border_px'];

/** `layer` with each pixel length of TEXT_PIXELS it names moved to the preview's scale; the layer itself when it names none. */
function textAtPreviewScale(layer, factor) {
  if (!layer || typeof layer !== 'object') return layer;
  const keys = TEXT_PIXELS.filter(key => Number.isFinite(layer[key]));
  return keys.length === 0 ? layer : { ...layer, ...Object.fromEntries(keys.map(key => [key, scaledPixels(layer[key], factor)])) };
}

/**
 * One picture overlay (video or image) at the preview's scale. A layer drawn at the picture's own size (a caption or mark overlay) is
 * laid on a picture that is `factor` as large, so it is made `factor` as large too: its width, its scale (or, with neither, a scale of
 * factor on the size it has) and its position all move by the same factor as the picture. A blend overlay is scaled to the whole frame
 * by the render itself, so it is left alone.
 */
function overlayAtPreviewScale(overlay, factor) {
  if (!overlay || typeof overlay !== 'object' || overlay.blend) return overlay;
  const scaled = { ...overlay };
  for (const key of ['x', 'y']) if (key in scaled) scaled[key] = scaledPixels(scaled[key], factor);
  if (Number.isFinite(scaled.width)) scaled.width = scaledPixels(scaled.width, factor);
  else if (Number.isFinite(scaled.scale) && scaled.scale > 0) scaled.scale = Math.round(scaled.scale * factor * 1e6) / 1e6;
  else scaled.scale = factor;
  return scaled;
}

/** A spine segment with the text it draws (its own label, each source cell's label, a card's lines) at the preview's scale; the
 * segment itself when it draws none with a pixel length. */
function segmentAtPreviewScale(segment, factor) {
  if (!segment || typeof segment !== 'object') return segment;
  const changes = {};
  const label = textAtPreviewScale(segment.label, factor);
  if (label !== segment.label) changes.label = label;
  const cell = source => {
    const cellLabel = textAtPreviewScale(source?.label, factor);
    return cellLabel === source?.label ? source : { ...source, label: cellLabel };
  };
  for (const [key, each] of [['lines', line => textAtPreviewScale(line, factor)], ['sources', cell]]) {
    if (!Array.isArray(segment[key])) continue;
    const items = segment[key].map(each);
    if (items.some((item, i) => item !== segment[key][i])) changes[key] = items;
  }
  return Object.keys(changes).length === 0 ? segment : { ...segment, ...changes };
}

/**
 * The same edit at the preview budget: the picture's size, rate and audio rate change, and everything drawn over the picture changes
 * with the picture's scale, so a caption, a mark or a label is the same share of the frame as in the final: video and image overlays
 * (width, scale, position), text overlays (type size, padding), and the labels and card lines of the spine. The safe zone and every
 * other frame-relative number (x and y of a text, an expression) are read against the render's own frame size and are left as written.
 * Every span, sound and time stays as written.
 */
export function previewEdl(edl, crf = PREVIEW_CRF) {
  const { width, height } = sizeOfEdit(edl);
  const shown = previewEncode(width, height, crf);
  const encode = { ...edl.encode, ...shown };
  delete encode.resolution;
  // The preview's rate is its crf's: the final's encoder and rate (a VideoToolbox encoder at a target_bitrate, which ignores a crf,
  // and the bit depth only that encoder takes) are the final's, never the preview's. Dec 9 2026: a 35 s vertical edit naming
  // h264_videotoolbox at 40M rendered its 540p preview at 17.76 Mbps twice and was refused.
  for (const key of ['video_encoder', 'target_bitrate', 'bit_depth']) delete encode[key];
  const factor = shown.height / height;
  const out = { ...edl, encode };
  if (factor === 1) return out;
  for (const key of ['video_overlays', 'image_overlays']) {
    if (Array.isArray(edl[key])) out[key] = edl[key].map(overlay => overlayAtPreviewScale(overlay, factor));
  }
  if (Array.isArray(edl.text_overlays)) out.text_overlays = edl.text_overlays.map(overlay => textAtPreviewScale(overlay, factor));
  if (Array.isArray(edl.spine?.segments)) {
    const segments = edl.spine.segments.map(segment => segmentAtPreviewScale(segment, factor));
    if (segments.some((segment, i) => segment !== edl.spine.segments[i])) out.spine = { ...edl.spine, segments };
  }
  return out;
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
export function renderEdl(edl, output, { workdir, cwd } = {}) {
  try {
    // `cwd`: the folder an edit's relative names (a grade table inside a filter) are read from, as the player renders a segment.
    execFileSync(process.execPath, [COMPOSE, '--edl', JSON.stringify(editWithItsOwnSize(edl)), '--out', output, ...(workdir ? ['--workdir', resolve(workdir)] : [])], { ...(cwd ? { cwd } : {}), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    // Node's stack trace and version line close every crash, so the words kept are the lines that say what failed.
    const said = String(error.stderr || error.message).split('\n').filter(line => line.trim() && !/^\s+at |^Node\.js v|^\s*\^+\s*$/.test(line));
    throw new Error(`The edit could not be rendered: ${said.slice(-3).join(' ').slice(0, 2000)}`);
  }
  return { ...measureVideo(output), segments: edl?.spine?.segments?.length ?? 0 };
}

/**
 * The same render with the event loop free. A caller that keeps a child running while it renders (the Files stream a version's
 * recordings are read through, a database reader) must read that child's pipes: renderEdl blocks the loop in execFileSync, so
 * a child that wrote more than a pipe holds (64 KB of stream log) stopped, and the render stopped waiting for its bytes with no
 * error (Dec 9 2026: two renders of a version sat idle for 10 minutes after their first split).
 */
export function renderEdlAsync(edl, output, { workdir, cwd } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [COMPOSE, '--edl', JSON.stringify(editWithItsOwnSize(edl)), '--out', output, ...(workdir ? ['--workdir', resolve(workdir)] : [])], { ...(cwd ? { cwd } : {}), stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.on('data', chunk => { said = (said + chunk).slice(-8000); });
    child.on('error', fail);
    child.on('close', code => {
      if (code !== 0) {
        const lines = said.split('\n').filter(line => line.trim() && !/^\s+at |^Node\.js v|^\s*\^+\s*$/.test(line));
        return fail(new Error(`The edit could not be rendered: ${lines.slice(-3).join(' ').slice(0, 2000)}`));
      }
      try { done({ ...measureVideo(output), segments: edl?.spine?.segments?.length ?? 0 }); } catch (error) { fail(error); }
    });
  });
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
