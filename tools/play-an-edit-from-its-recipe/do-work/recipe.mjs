/**
 * file: tools/play-an-edit-from-its-recipe/do-work/recipe.mjs
 *
 * PURPOSE: The one reading of an edit (edit.json, the EDL the compositor renders) that the live player and the segment
 * cache both use, so they can never disagree about what a segment is. Pure apart from reading file sizes: it renders
 * nothing and writes nothing.
 *
 * - segmentKeys: each spine segment's key, the BLAKE3 identity of its own recipe (the segment, the preview encode, and
 *   the exact byte identity of every file the segment names). A segment whose recipe did not change keeps its key.
 * - diffEdits: what changed between a parent edit and its child, named by segment id, as operations.
 * - mediaOf: the layer files (images, caption layers) an edit names, resolved to one path.
 * - playPlan: the edit as the player shows it: the segment list and the layers over the picture.
 */
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { cutsOf, framesPerSecond, secondsOf } from '../../media-composition/do-work/edit-cuts.mjs';
import { zoneOf } from '../../media-composition/do-work/safe-zone.mjs';
import { projectSplitFits } from '../../media-composition/do-work/split-cells.mjs';
import { createStageHashSession } from '../../media-composition/do-work/stage-reuse.mjs';

// The existing render-stage identity owner bounds this digest cache and checks the opened file's device, inode, size,
// nanosecond mtime and ctime on every lookup. Local bytes that change with size and mtime restored therefore lose their key,
// while repeated picture/sound/dry-run reads of an unchanged large file reuse its digest. Held Files identity remains a
// separate resolver fact: a local digest does not make a location-based source a file kept in the version's Files map.
let localInputHashes = createStageHashSession();
let digestsKeptIn = null;

/** The file that keeps the digests of local inputs for a cache folder: beside the folder, never in it, because the cache holds
 *  only what the recipe makes (its budget and its readers count every file in it). */
export const localDigestsFileOf = cache => join(dirname(resolve(cache)), `${basename(resolve(cache))}.local-input-digests.json`);

/**
 * Keep the digests of local inputs beside the player's cache folder, so a later process (every preview pass is one) reuses the
 * digest of a file whose device, inode, size and times are unchanged instead of reading all of its bytes again, and an edit naming
 * more than 64 files does not read each of them on every pass. A lost file only costs a new reading.
 */
export function keepLocalDigestsIn(cache) {
  const file = localDigestsFileOf(cache);
  if (digestsKeptIn === file) return;
  digestsKeptIn = file;
  localInputHashes = createStageHashSession({ keptIn: file });
}

/** The folders a relative path in an edit is looked for in, first match wins: the render root, the edit's folder, its parent. */
export function searchFolders(editFile, root) {
  return [...new Set([root, dirname(editFile), dirname(dirname(editFile))].filter(Boolean).map(folder => resolve(folder)))];
}

const isUrl = text => /^https?:\/\//.test(text);

/**
 * One resolver for every path an edit names: a name the Files road serves (`remote`: name -> {identity, url}) as its stream
 * address, an absolute path as it is, a relative one in the first folder that holds it. `identityOf(name)` is the Files
 * identity of a remote name, so a recipe key follows the bytes and not the address.
 */
export function pathResolver(editFile, root, remote = null) {
  const folders = searchFolders(editFile, root);
  const resolveName = name => {
    if (typeof name !== 'string' || !name) return null;
    if (remote?.get(name)?.url) return remote.get(name).url;
    if (isAbsolute(name)) return existsSync(name) ? name : null;
    for (const folder of folders) if (existsSync(join(folder, name))) return join(folder, name);
    return null;
  };
  resolveName.identityOf = name => remote?.get(name)?.identity ?? null;
  resolveName.remote = remote;
  return resolveName;
}

/** The value with every name the Files road serves replaced by its stream address, so a renderer reads the bytes where they are. */
/**
 * The overlay entry a version's caption request draws: the one named `<the request's out folder name>/overlay.mov` (as the keeper names a
 * drawn layer in the version), ending that way when given by path; with no `out`, an edit's only overlay. Any other overlays (a graphic
 * laid over the cut) are laid beside it, so adding a graphic never drops the captions (Dec 11 2026: arm-start's captions disappeared
 * when a ring graphic was added, because only an edit's single overlay was taken for its caption layer). Null when none matches.
 */
export function captionLayerOf(edit, request) {
  const layers = (edit?.video_overlays ?? []).filter(layer => typeof layer?.source_path === 'string');
  if (typeof request?.out !== 'string' || !request.out) return layers.length === 1 ? layers[0] : null;
  const named = `${request.out.replace(/\/+$/, '').split('/').at(-1)}/overlay.mov`;
  return layers.find(layer => layer.source_path === named || layer.source_path.endsWith(`/${named}`)) ?? null;
}

/**
 * A caption request's spec fitted to the layer it is drawn for: the canvas must be the edit's frame; a length that differs from the
 * layer's by at most one frame per second of the layer is set to the layer's (each event's `out` or `until` held inside it), and a larger
 * difference is refused (Dec 11 2026: inside-out's request said 19 s for its 18.5 s layer, and the player refused the whole piece).
 */
export function captionSpecForLayer(spec, layer, encode) {
  const length = layer?.end - layer?.start;
  if (spec?.canvas?.[0] !== encode?.width || spec?.canvas?.[1] !== encode?.height || !Number.isFinite(spec?.duration_s) || spec.duration_s <= 0 ||
      !Number.isFinite(length) || length <= 0) {
    throw new Error('The saved caption recipe does not match the size and time of its layer.');
  }
  const slack = length / framesPerSecond(encode);
  if (Math.abs(spec.duration_s - length) > slack) {
    throw new Error(`The saved caption recipe lasts ${spec.duration_s} s, its layer ${length} s: more than one frame per second (${slack.toFixed(3)} s) apart.`);
  }
  if (spec.duration_s === length) return spec;
  // An event ends at its out, or at its until for the events that hold until a time; either is held inside the layer.
  const held = event => Object.fromEntries(['out', 'until'].filter(end => Number.isFinite(event?.[end]) && event[end] > length).map(end => [end, length]));
  return { ...spec, duration_s: length, events: spec.events.map(event => ({ ...event, ...held(event) })) };
}

export function withStreamAddresses(value, resolveFile) {
  const remote = resolveFile.remote;
  if (!remote || remote.size === 0) return value;
  const walk = item => {
    if (typeof item === 'string') return remote.get(item)?.url ?? item;
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]));
    return item;
  };
  return walk(value);
}

/** The file names inside a grade filter text (`lut3d=file=a.cube,...`). */
function gradeFiles(grade) {
  return typeof grade === 'string' ? [...grade.matchAll(/file=([^,:\s]+)/g)].map(match => match[1]) : [];
}

/** Every string in `value` that names a file, in reading order: [name, resolved path or stream address]. */
export function namedFiles(value, resolveFile, found = []) {
  if (typeof value === 'string') {
    const direct = resolveFile(value);
    if (direct && (isUrl(direct) || statSync(direct).isFile())) found.push([value, direct]);
    for (const file of gradeFiles(value)) {
      const path = resolveFile(file);
      if (path) found.push([file, path]);
    }
  } else if (Array.isArray(value)) value.forEach(item => namedFiles(item, resolveFile, found));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => namedFiles(item, resolveFile, found));
  return found;
}

/** A file as the recipe knows it: its name and exact byte identity, from Files or the existing bounded local digest owner. */
function fingerprint([name, path], resolveFile) {
  const identity = resolveFile.identityOf?.(name);
  if (identity) return { name, identity };
  return { name, identity: localInputHashes.identity(path).bytes };
}

/** The encode every segment of a preview is rendered with: the edit's own, at the preview size and rate. */
export function previewEdit(edl, previewEncode) {
  const own = edl.encode ?? {};
  const { target_bitrate: _rate, quality: _quality, bit_depth: _depth, ...kept } = own;
  const original = { width: own.width ?? 1080, height: own.height ?? 1920 };
  const encode = previewEncode(original.width, original.height);
  const preview = { ...edl, encode: { ...kept, ...encode, deterministic: false, video_encoder: 'libx264', preset: 'veryfast' } };
  const saved = edl.spine?.segments;
  if (Array.isArray(saved)) {
    const segments = saved.map(segment => projectSplitFits(segment, original, encode));
    if (segments.some((segment, index) => segment !== saved[index])) preview.spine = { ...edl.spine, segments };
  }
  return preview;
}

/**
 * A preview's spine read from the smaller copies the Files stream serves its preview reader (`copies`: a recording's name ->
 * {scale}, the copy's height over the original's). A crop is given in the original's pixels, so each crop of a clip or a split
 * cell that reads a copy is scaled to the copy, each edge on an even pixel (the nearest: a 4:2:0 copy is cropped on even
 * pixels, and a crop left to round down drifted 2 copy pixels from the original's, SSIM 0.873 against 0.963, Dec 15 2026).
 * A segment that reads no copy is handed back as it is. Every other geometry an edit names is a fraction of the frame.
 */
export function onCopies(edl, copies) {
  const saved = edl.spine?.segments;
  if (!copies?.size || !Array.isArray(saved)) return edl;
  const scaled = (crop, scale) => Object.fromEntries(Object.entries(crop).map(([edge, value]) => [edge, Number.isFinite(value) ? Math.round((value * scale) / 2) * 2 : value]));
  const onCopy = item => {
    if (!item || typeof item !== 'object' || !copies.has(item.source) || !item.crop) return item;
    return { ...item, crop: scaled(item.crop, copies.get(item.source).scale) };
  };
  const segments = saved.map(segment => {
    const sources = Array.isArray(segment.sources) ? segment.sources.map(onCopy) : segment.sources;
    const next = onCopy(segment);
    return sources === segment.sources || sources.every((cell, at) => cell === segment.sources[at]) ? next : { ...next, sources };
  });
  return segments.every((segment, at) => segment === saved[at]) ? edl : { ...edl, spine: { ...edl.spine, segments } };
}

/**
 * The grade a clip's picture carries, as a graded copy is known by it (live-namespace make-proxies.mjs gradeOf): its filter text and
 * each table it reads, by name, with that table's identity. Null for a segment with no grade, or one whose grade reads a table with no
 * identity, fills a ${...} in at render time, or sits on split cells (those keep rendering their grade).
 */
export function clipGradeOf(segment, resolveFile) {
  if (!segment || typeof segment.grade !== 'string' || !segment.grade.trim() || segment.grade.includes('${') || segment.grade_lut_ref || segment.grade_layers !== undefined) return null;
  if (typeof segment.source !== 'string' || Array.isArray(segment.sources)) return null;
  const tables = {};
  for (const name of gradeFiles(segment.grade)) {
    const identity = resolveFile.identityOf?.(name);
    if (!identity) return null;
    tables[name] = identity;
  }
  return { filter: segment.grade.trim(), tables };
}

/**
 * A preview's spine with each clip whose recording has a graded copy of the clip's own grade (`graded`: `${name}\n${grade identity}` ->
 * the name the copy is read under) reading that copy and rendering no grade of its own. `gradeIdOf(segment)` names a segment's grade
 * identity (or null). A clip with no such copy is handed back as it is, and renders its grade from the plain copy.
 */
export function onGraded(edl, graded, gradeIdOf) {
  const saved = edl.spine?.segments;
  if (!graded?.size || !Array.isArray(saved)) return edl;
  const segments = saved.map(segment => {
    const gradeId = gradeIdOf(segment);
    const name = gradeId && graded.get(`${segment.source}\n${gradeId}`);
    if (!name) return segment;
    const { grade: _grade, ...rest } = segment;
    return { ...rest, source: name };
  });
  return segments.every((segment, at) => segment === saved[at]) ? edl : { ...edl, spine: { ...edl.spine, segments } };
}

// The fields a clip may hold and still be shown by a slice of it: none of them depends on where in the clip a frame is. A clip with
// any other field (a speed, a moving reframe track, a fade, a colour match measured at its in-point, ...) is played whole.
const SLICEABLE = new Set(['kind', 'id', 'source', 'identity', 'muted', 'in', 'out', 'frames', 'duration', 'crop', 'reframe', 'grade', 'bits', 'grade_lut_ref', 'grade_layers', 'duotone']);
/**
 * The part of a clip from frame `at` for `count` frames (the clip's own frames at `fps`), as a clip of its own; null when the clip can
 * not be shown in parts (SLICEABLE). The slice shows the same frames the whole clip shows from `at`, so a page plays it first and lays
 * the whole clip over it when that arrives. Why (Dec 16 2026): a new version's first picture waited for the whole 24.4 s segment under
 * the play position, 6.3 s, when the 3 s from the play position take about a tenth of that.
 */
export function sliceOf(segment, at, count, fps) {
  if (segment?.kind !== 'clip' || !Number.isFinite(segment.in) || !Number.isFinite(segment.out)) return null;
  if (Object.keys(segment).some(field => !SLICEABLE.has(field))) return null;
  if (segment.reframe && (segment.reframe.track !== undefined || segment.reframe.blur !== undefined)) return null;
  const total = Math.round(secondsOf(segment, fps) * fps);
  const first = Math.min(Math.max(0, Math.floor(at)), total - 1);
  const frames = Math.min(count, total - first);
  if (!(frames > 0)) return null;
  const start = segment.in + first / fps;
  const { duration: _duration, ...rest } = segment;
  return { ...rest, id: `${segment.id ?? 'clip'}@${first}`, in: Math.round(start * 1e6) / 1e6, out: Math.round((start + frames / fps) * 1e6) / 1e6, frames };
}

/** The recipe of one segment: what a render of that segment alone depends on. */
export function segmentRecipe(edl, segment, resolveFile) {
  return {
    protocol: 'segment-picture/1',
    segment,
    encode: edl.encode,
    files: namedFiles(segment, resolveFile).map(entry => fingerprint(entry, resolveFile)),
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

/**
 * The operations that turn the parent edit into the child edit, per segment id and per layer. A segment is moved only when
 * its place among the segments both edits hold changed; one that only shifted because another segment was added or removed
 * before it is not moved.
 */
export function diffEdits(parent, child, resolveFile) {
  const before = new Map(segmentKeys(parent, resolveFile).map(item => [item.id, item]));
  const after = segmentKeys(child, resolveFile);
  const rankAmongKept = (items, other) => new Map(items.filter(item => other.has(item.id)).map((item, rank) => [item.id, rank]));
  const rankBefore = rankAmongKept([...before.values()], new Set(after.map(item => item.id)));
  const rankAfter = rankAmongKept(after, before);
  const operations = [];
  const kept = new Set();
  for (const item of after) {
    const old = before.get(item.id);
    if (!old) operations.push({ op: 'add-segment', segment: item.id, at: item.index });
    else {
      kept.add(item.id);
      if (old.key !== item.key) operations.push({ op: 'change-segment', segment: item.id, from_key: old.key, to_key: item.key });
      else if (rankBefore.get(item.id) !== rankAfter.get(item.id)) operations.push({ op: 'move-segment', segment: item.id, from: old.index, to: item.index });
    }
  }
  for (const [id, old] of before) if (!kept.has(id)) operations.push({ op: 'remove-segment', segment: id, was_at: old.index });
  for (const layer of ['image_overlays', 'video_overlays', 'audio_graph']) {
    const same = makeHashCodeHexFromJson(withFiles(parent[layer] ?? null, resolveFile)) === makeHashCodeHexFromJson(withFiles(child[layer] ?? null, resolveFile));
    if (!same) operations.push({ op: 'change-layer', layer });
  }
  return operations;
}

/** A layer with the byte identity of every file it names, so a replaced file shows as a change though its name stayed. */
function withFiles(layer, resolveFile) {
  return { layer, files: namedFiles(layer, resolveFile).map(entry => fingerprint(entry, resolveFile)) };
}

/** The file name a rendered preview segment is kept under in the cache: the one place that names it. */
export function cacheFileOf(key) {
  return `${key.replace(':', '-')}.mp4`;
}

const isScalar = value => value === null || typeof value !== 'object';
const sameJson = (a, b) => makeHashCodeHexFromJson(a ?? null) === makeHashCodeHexFromJson(b ?? null);

/** Every difference between two values as dotted paths: scalars with both values, objects only named. At most `limit` paths. */
function changedFields(from, to, path = '', found = [], limit = 12) {
  if (found.length >= limit) return found;
  if (isScalar(from) || isScalar(to) || Array.isArray(from) !== Array.isArray(to)) {
    if (!sameJson(from, to)) found.push({ field: path, from: isScalar(from) ? from ?? null : 'object', to: isScalar(to) ? to ?? null : 'object' });
    return found;
  }
  const names = Array.isArray(from) ? [...Array(Math.max(from.length, to.length)).keys()] : [...new Set([...Object.keys(from), ...Object.keys(to)])];
  for (const name of names) changedFields(from[name], to[name], path ? `${path}.${name}` : String(name), found, limit);
  return found;
}

/** The name an item of a layer goes by, so an edited item is found again: its id or the file it names, else its place. */
function layerItemName(item, index) {
  return item?.id ?? item?.image_path ?? item?.source_path ?? item?.artifact ?? `#${index}`;
}

/** Which items of a layer (a list, or an object of lists such as the audio graph) were added, removed or changed. */
function layerItems(parentLayer, childLayer) {
  const groups = layer => (Array.isArray(layer) ? { items: layer } : { ...(layer ?? {}) });
  const before = groups(parentLayer);
  const after = groups(childLayer);
  const changes = [];
  for (const group of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[group];
    const now = after[group];
    if (!Array.isArray(old) || !Array.isArray(now)) {
      if (!sameJson(old, now)) changes.push({ item: group, change: 'changed' });
      continue;
    }
    const was = new Map(old.map((item, index) => [layerItemName(item, index), item]));
    const is = new Map(now.map((item, index) => [layerItemName(item, index), item]));
    for (const [name, item] of is) {
      if (!was.has(name)) changes.push({ item: `${group}:${name}`, change: 'added' });
      else if (!sameJson(was.get(name), item)) changes.push({ item: `${group}:${name}`, change: 'changed', fields: changedFields(was.get(name), item) });
    }
    for (const name of was.keys()) if (!is.has(name)) changes.push({ item: `${group}:${name}`, change: 'removed' });
  }
  return changes;
}

const range = cut => ({ start: cut.start, end: cut.end });

/**
 * What keeping `child` as the next version of `parent` would do, before anything is kept or rendered: the operations
 * (add, remove, move or change a segment, change a layer), each with the time range it covers on the timeline of the edit
 * that holds it and, for a change, the fields that differ; and which preview segments would render again. `cached` is the
 * set of segment keys already in the preview cache; left out, the parent's own keys are taken as cached (its preview was
 * played). Pure: it renders nothing and writes nothing.
 */
export function dryRunDiff(parent, child, resolveFile, previewEncode, cached = null) {
  const parentPreview = previewEdit(parent, previewEncode);
  const childPreview = previewEdit(child, previewEncode);
  const before = cutsOf(parent);
  const after = cutsOf(child);
  const parentCuts = new Map(before.cuts.map(cut => [cut.id, cut]));
  const childCuts = new Map(after.cuts.map(cut => [cut.id, cut]));
  const parentSegments = new Map((parent.spine?.segments ?? []).map(segment => [segment.id, segment]));
  const childSegments = new Map((child.spine?.segments ?? []).map(segment => [segment.id, segment]));
  const operations = diffEdits(parentPreview, childPreview, resolveFile).map(operation => {
    const was = parentCuts.get(operation.segment);
    const now = childCuts.get(operation.segment);
    if (operation.op === 'add-segment') return { ...operation, in_child: range(now), sources: now.sources };
    if (operation.op === 'remove-segment') return { ...operation, in_parent: range(was), sources: was.sources };
    if (operation.op === 'move-segment') return { ...operation, in_parent: range(was), in_child: range(now) };
    if (operation.op === 'change-segment') {
      return { ...operation, in_parent: range(was), in_child: range(now), fields: changedFields(parentSegments.get(operation.segment), childSegments.get(operation.segment)) };
    }
    return { ...operation, items: layerItems(parent[operation.layer], child[operation.layer]) };
  });
  const keys = segmentKeys(childPreview, resolveFile);
  const known = cached ?? new Set(segmentKeys(parentPreview, resolveFile).map(item => item.key));
  const rerender = keys.filter(item => !known.has(item.key));
  return {
    protocol: 'edit-dry-run/1',
    empty: operations.length === 0,
    seconds: { parent: before.seconds, child: after.seconds },
    segments: { parent: before.cuts.length, child: after.cuts.length },
    operations,
    preview: {
      cache: cached ? 'read' : 'assumed to hold the parent edit',
      rerender: rerender.map(item => ({ id: item.id, key: item.key, ...range(childCuts.get(item.id)) })),
      reused: keys.length - rerender.length,
    },
  };
}

/** Every layer file the edit names for the player: still images and overlay layers. */
export function mediaOf(edl, resolveFile) {
  const names = new Set();
  for (const image of edl.image_overlays ?? []) if (image.image_path) names.add(image.image_path);
  for (const overlay of edl.video_overlays ?? []) if (overlay.source_path) names.add(overlay.source_path);
  return [...names].map(name => ({ name, path: resolveFile(name) }));
}

/** The byte identity of every file a value names, for a key that follows the files as well as the words. */
export function namedFileFingerprints(value, resolveFile) {
  return namedFiles(value, resolveFile).map(entry => fingerprint(entry, resolveFile));
}

/**
 * The edit as the player shows it: the segment list on one timeline (what each is, where it starts, what changed since
 * the parent) and the layers drawn over the picture. The picture and the narration are one file, the joined preview, so
 * they share one clock. `mediaId(name)` gives the address the player fetches a layer file from. `zone` is the edit's safe_zone in
 * the player's pixels (safe-zone.mjs, the reader the render uses), or null: the player holds each image inside it as the render does.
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
  const width = edl.encode?.width ?? 1080, height = edl.encode?.height ?? 1920;
  return {
    width,
    height,
    zone: zoneOf(edl, width, height),
    seconds: start,
    segments,
    removed: diff.filter(item => item.op === 'remove-segment').map(item => item.segment),
    images: (edl.image_overlays ?? []).filter(image => mediaId(image.image_path)).map(image => ({ media: mediaId(image.image_path), x: image.x ?? 0, y: image.y ?? 0, w: image.width ?? null, start: image.start ?? 0, end: image.end ?? start })),
    overlays: (edl.video_overlays ?? []).filter(row => row.source_path && mediaId(row.source_path)).map(row => ({ media: mediaId(row.source_path), start: row.start ?? 0 })),
  };
}
