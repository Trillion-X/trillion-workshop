/**
 * file: tools/play-an-edit-from-its-recipe/do-work/recipe.mjs
 *
 * PURPOSE: The one reading of an edit (edit.json, the EDL the compositor renders) that the live player and the segment
 * cache both use, so they can never disagree about what a segment is. Pure apart from reading file sizes: it renders
 * nothing and writes nothing.
 *
 * - segmentKeys: each spine segment's key, the BLAKE3 identity of its own recipe (the segment, the preview encode, and
 *   the size and time of every file the segment names). A segment whose recipe did not change keeps its key.
 * - diffEdits: what changed between a parent edit and its child, named by segment id, as operations.
 * - mediaOf: the layer files (images, caption layers) an edit names, resolved to one path.
 * - playPlan: the edit as the player shows it: the segment list and the layers over the picture.
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';

/** The folders a relative path in an edit is looked for in, first match wins: the render root, the edit's folder, its parent. */
export function searchFolders(editFile, root) {
  return [...new Set([root, dirname(editFile), dirname(dirname(editFile))].filter(Boolean).map(folder => resolve(folder)))];
}

/** One resolver for every path an edit names: an absolute path as it is, a relative one in the first folder that holds it. */
export function pathResolver(editFile, root) {
  const folders = searchFolders(editFile, root);
  return name => {
    if (typeof name !== 'string' || !name) return null;
    if (isAbsolute(name)) return existsSync(name) ? name : null;
    for (const folder of folders) if (existsSync(join(folder, name))) return join(folder, name);
    return null;
  };
}

/** The file names inside a grade filter text (`lut3d=file=a.cube,...`). */
function gradeFiles(grade) {
  return typeof grade === 'string' ? [...grade.matchAll(/file=([^,:\s]+)/g)].map(match => match[1]) : [];
}

/** Every string in `value` that names a file, in reading order. */
function namedFiles(value, resolveFile, found = []) {
  if (typeof value === 'string') {
    const direct = resolveFile(value);
    if (direct && statSync(direct).isFile()) found.push([value, direct]);
    for (const file of gradeFiles(value)) {
      const path = resolveFile(file);
      if (path) found.push([file, path]);
    }
  } else if (Array.isArray(value)) value.forEach(item => namedFiles(item, resolveFile, found));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => namedFiles(item, resolveFile, found));
  return found;
}

/** A file as the recipe knows it: its name in the edit, its size and its time, never its bytes. */
function fingerprint([name, path]) {
  const stat = statSync(path);
  return { name, bytes: stat.size, modified_ms: Math.round(stat.mtimeMs) };
}

/** The encode every segment of a preview is rendered with: the edit's own, at the preview size and rate. */
export function previewEdit(edl, previewEncode) {
  const own = edl.encode ?? {};
  const { target_bitrate: _rate, quality: _quality, bit_depth: _depth, ...kept } = own;
  const encode = previewEncode(own.width ?? 1080, own.height ?? 1920);
  return { ...edl, encode: { ...kept, ...encode, deterministic: false, video_encoder: 'libx264', preset: 'veryfast' } };
}

/** The recipe of one segment: what a render of that segment alone depends on. */
export function segmentRecipe(edl, segment, resolveFile) {
  return {
    protocol: 'segment-picture/1',
    segment,
    encode: edl.encode,
    files: namedFiles(segment, resolveFile).map(fingerprint),
  };
}

/** Each spine segment with its key. */
export function segmentKeys(edl, resolveFile) {
  return (edl.spine?.segments ?? []).map((segment, index) => ({
    index,
    id: segment.id,
    key: makeHashCodeHexFromJson(segmentRecipe(edl, segment, resolveFile)),
  }));
}

/** The operations that turn the parent edit into the child edit, per segment id and per layer. */
export function diffEdits(parent, child, resolveFile) {
  const before = new Map(segmentKeys(parent, resolveFile).map(item => [item.id, item]));
  const after = segmentKeys(child, resolveFile);
  const operations = [];
  const kept = new Set();
  for (const item of after) {
    const old = before.get(item.id);
    if (!old) operations.push({ op: 'add-segment', segment: item.id, at: item.index });
    else {
      kept.add(item.id);
      if (old.key !== item.key) operations.push({ op: 'change-segment', segment: item.id, from_key: old.key, to_key: item.key });
      else if (old.index !== item.index) operations.push({ op: 'move-segment', segment: item.id, from: old.index, to: item.index });
    }
  }
  for (const [id, old] of before) if (!kept.has(id)) operations.push({ op: 'remove-segment', segment: id, was_at: old.index });
  for (const layer of ['image_overlays', 'video_overlays', 'audio_graph']) {
    const same = makeHashCodeHexFromJson(withFiles(parent[layer] ?? null, resolveFile)) === makeHashCodeHexFromJson(withFiles(child[layer] ?? null, resolveFile));
    if (!same) operations.push({ op: 'change-layer', layer });
  }
  return operations;
}

/** A layer with the size and time of every file it names, so a replaced file shows as a change though its name stayed. */
function withFiles(layer, resolveFile) {
  return { layer, files: namedFiles(layer, resolveFile).map(fingerprint) };
}

/** Every layer file the edit names for the player: still images and overlay layers. */
export function mediaOf(edl, resolveFile) {
  const names = new Set();
  for (const image of edl.image_overlays ?? []) if (image.image_path) names.add(image.image_path);
  for (const overlay of edl.video_overlays ?? []) if (overlay.source_path) names.add(overlay.source_path);
  return [...names].map(name => ({ name, path: resolveFile(name) }));
}

/** The size and time of every file a value names, for a key that follows the files as well as the words. */
export function namedFileFingerprints(value, resolveFile) {
  return namedFiles(value, resolveFile).map(fingerprint);
}

/** The seconds a segment is on screen. */
export function secondsOf(segment, fps) {
  if (Number.isFinite(segment.frames)) return segment.frames / fps;
  return (segment.out - (segment.in ?? 0)) / (segment.speed > 0 ? segment.speed : 1);
}

/** The frame rate as a number from `30/1` or 30. */
export function framesPerSecond(encode) {
  const fps = encode?.fps ?? 30;
  const fraction = String(fps).match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
  return fraction ? Number(fraction[1]) / Number(fraction[2]) : Number(fps);
}

/**
 * The edit as the player shows it: the segment list on one timeline (what each is, where it starts, what changed since
 * the parent) and the layers drawn over the picture. The picture and the narration are one file, the joined preview, so
 * they share one clock. `mediaId(name)` gives the address the player fetches a layer file from.
 */
export function playPlan(edl, mediaId, diff = []) {
  const fps = framesPerSecond(edl.encode);
  const changed = new Map(diff.filter(item => item.segment).map(item => [item.segment, item.op]));
  let start = 0;
  const segments = (edl.spine?.segments ?? []).map(segment => {
    const seconds = secondsOf(segment, fps);
    const row = { id: segment.id, kind: segment.kind, start, seconds, change: changed.get(segment.id) ?? null };
    start += seconds;
    return row;
  });
  return {
    width: edl.encode?.width ?? 1080,
    height: edl.encode?.height ?? 1920,
    seconds: start,
    segments,
    removed: diff.filter(item => item.op === 'remove-segment').map(item => item.segment),
    images: (edl.image_overlays ?? []).filter(image => mediaId(image.image_path)).map(image => ({ media: mediaId(image.image_path), x: image.x ?? 0, y: image.y ?? 0, w: image.width ?? null, start: image.start ?? 0, end: image.end ?? start })),
    overlays: (edl.video_overlays ?? []).filter(row => row.source_path && mediaId(row.source_path)).map(row => ({ media: mediaId(row.source_path), start: row.start ?? 0 })),
  };
}
