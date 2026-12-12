/**
 * file: tools/media-composition/do-work/edit-cuts.mjs
 *
 * PURPOSE: The one reading of an edit's cuts: each spine segment as a cut with its place on the timeline (start and end, in
 * seconds and in frames) and the source ranges it shows. The dry-run diff of play-an-edit-from-its-recipe and the exports of
 * export-editor-timeline (edl_json, otio) both read cuts here, so a time range means one thing everywhere. Pure: it reads no
 * file and writes nothing.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. A segment's length in frames is its own `frames` when it has one, else the rounded seconds from `duration` or from its
 *    source range over its speed; cuts follow each other with no gap, and a cut's start is the sum of the frames before it, so
 *    rounding never drifts.
 * 2. A source is named by what the edit names (`source`) and its `identity` when the edit gives one; nothing here opens it.
 */
import { isAbsolute, join } from 'node:path';

/** The frame rate the encode declares, as a number from `30/1` or 30; null when it declares none, or one that is not a positive rate. */
export function declaredFramesPerSecond(encode) {
  const fps = encode?.fps;
  if (typeof fps === 'number') return Number.isFinite(fps) && fps > 0 ? fps : null;
  const fraction = typeof fps === 'string' ? fps.match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/) : null;
  if (fraction) return Number(fraction[2]) > 0 ? Number(fraction[1]) / Number(fraction[2]) : null;
  const plain = typeof fps === 'string' ? Number(fps) : NaN;
  return Number.isFinite(plain) && plain > 0 ? plain : null;
}

/** The frame rate of the edit's encode: what it declares, else 30. */
export function framesPerSecond(encode) {
  return declaredFramesPerSecond(encode) ?? 30;
}

/** The seconds a segment is on screen. */
export function secondsOf(segment, fps) {
  if (Number.isFinite(segment.frames)) return segment.frames / fps;
  if (Number.isFinite(segment.duration)) return segment.duration;
  return (segment.out - (segment.in ?? 0)) / (segment.speed > 0 ? segment.speed : 1);
}

/**
 * The fields of a clip or a split cell that set how its picture looks (its grade and the table it reads, its crop, and how it is
 * placed in the frame). An export carries them under these names, so a reader compares them with the edit by name.
 */
export const LOOK_FIELDS = ['grade', 'grade_lut_ref', 'crop', 'crop_rect', 'reframe', 'framing'];

/** The look fields an item holds, with the edit's own values; null when it holds none. */
export function looksOf(item) {
  const looks = Object.fromEntries(LOOK_FIELDS.filter(field => item[field] !== undefined).map(field => [field, item[field]]));
  return Object.keys(looks).length ? looks : null;
}

/** The source ranges one segment shows: one for a clip, one per cell for a split, none for any other kind. */
export function sourcesOf(segment) {
  const range = item => {
    const looks = looksOf(item);
    return {
      source: item.source,
      ...(item.identity ? { identity: item.identity } : {}),
      in: item.in ?? 0,
      out: item.out,
      ...(looks ? { looks } : {}),
    };
  };
  if (segment.kind === 'clip') return [range(segment)];
  if (segment.kind === 'split') return (segment.sources ?? []).map(range);
  return [];
}

const round = value => Math.round(value * 1e6) / 1e6;

/**
 * The edit as a list of cuts on one timeline: `{fps, width, height, frames, seconds, cuts: [{index, id, kind, speed,
 * start_frame, end_frame, start, end, sources}]}`. `start` and `end` are seconds on the timeline.
 */
export function cutsOf(edl) {
  const fps = framesPerSecond(edl.encode);
  let at = 0;
  const cuts = (edl.spine?.segments ?? []).map((segment, index) => {
    const frames = Math.round(secondsOf(segment, fps) * fps);
    const cut = {
      index,
      id: segment.id ?? `segment-${index + 1}`,
      kind: segment.kind,
      ...(segment.speed !== undefined ? { speed: segment.speed } : {}),
      start_frame: at,
      end_frame: at + frames,
      start: round(at / fps),
      end: round((at + frames) / fps),
      sources: sourcesOf(segment),
    };
    at += frames;
    return cut;
  });
  return { fps, width: edl.encode?.width, height: edl.encode?.height, frames: at, seconds: round(at / fps), cuts };
}

/**
 * A copy of the edit whose relative file names (segment and split sources, image and video overlays, narration and music)
 * are made absolute against `root`, for a file that names sources as an editor finds them. Absolute names stay as they are.
 */
export function withAbsoluteSources(edl, root) {
  const copy = structuredClone(edl);
  const absolute = name => (typeof name === 'string' && name && !isAbsolute(name) ? join(root, name) : name);
  for (const segment of copy.spine?.segments ?? []) {
    if (segment.source !== undefined) segment.source = absolute(segment.source);
    for (const item of segment.sources ?? []) item.source = absolute(item.source);
  }
  for (const item of copy.image_overlays ?? []) item.image_path = absolute(item.image_path);
  for (const item of copy.video_overlays ?? []) item.source_path = absolute(item.source_path);
  for (const item of copy.audio_graph?.narration ?? []) if (item.artifact !== undefined) item.artifact = absolute(item.artifact);
  if (copy.audio_graph?.music_bed?.artifact !== undefined) copy.audio_graph.music_bed.artifact = absolute(copy.audio_graph.music_bed.artifact);
  return copy;
}
