/**
 * file: tools/media-composition/do-work/edit-layers.mjs
 *
 * PURPOSE: The one reading of an edit's layers beside its cuts: the music bed, each narration placement (voice lines, the
 * comparison's own sound, recorded speech, the quiet background between lines), the image overlays and the video overlays, each with its place on
 * the timeline and the part of its source it shows, in frames. The editor files of export-editor-timeline (xmeml and otio)
 * both read layers here, so a layer means one thing in every file an editor opens. Pure: it opens no file and writes nothing.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. A layer is placed in the sequence's frame rate from its own `start`, `in`, `out`, `end` seconds; a layer that runs past the
 *    end of the timeline is cut at the end, and one that starts at or after the end, or is shorter than one frame, is refused.
 * 2. A source's length comes only from `sourceMetadata` (keyed by the source's absolute name, from an actual probe) when the edit
 *    does not give the layer its own range. A layer whose length is then unknown is returned in `unplaced`, never guessed.
 * 3. Visual layers are returned in the edit's paint order (visual-overlay-order.mjs), lowest first.
 */
import { framesPerSecond } from './edit-cuts.mjs';
import { visualOverlayOrder } from './visual-overlay-order.mjs';
import soundRoles from '../read-data/sound-roles.json' with { type: 'json' };

/** The quiet background sound of a recording laid under the gaps between spoken lines (its older name: room). */
export const QUIET_BACKGROUND = 'quiet-background-between-lines';
if (!soundRoles.roles[QUIET_BACKGROUND]) throw new Error(`read-data/sound-roles.json has no role ${QUIET_BACKGROUND}.`);

const ROLE_NOW = new Map(Object.entries(soundRoles.roles).flatMap(([name, role]) => [[name, name], ...(role.older_names ?? []).map(old => [old, name])]));

/**
 * What a sound placement is for, by its current plain name (read-data/sound-roles.json): its own role, an older name read as the
 * current one; else the role its fields say it is (a row laid from a recording's background names ambient_from); else null.
 */
export function roleOf(item) {
  if (typeof item?.role === 'string') return ROLE_NOW.get(item.role) ?? item.role;
  const found = Object.entries(soundRoles.roles).find(([, role]) => role.unnamed_when && item?.[role.unnamed_when] != null);
  return found ? found[0] : null;
}

/** A volume as a linear gain: the layer's own when it has one, else the fallback; never negative or not a number. */
export function audioGain(value, fallback) {
  const gain = value ?? fallback;
  if (!Number.isFinite(gain) || gain < 0) throw new Error('Use a finite nonnegative audio volume.');
  return gain;
}

/**
 * `{fps, total_frames, music, narration, visual, unplaced, unknown_role}` for an edit. `elapsed` is the timeline's length in seconds (the
 * cuts' sum), `sourceMetadata` is `{[absolute source]: {duration, ...}}` from a probe. Each layer is `{id, index, source, item,
 * start_frame, end_frame, in_frame, out_frame, ...}`: music and narration carry `gain` and `role` (what the sound is for: the music bed is `music`, a narration row its own `role` read through read-data/sound-roles.json (an older name reads as the current one, and a row laid from a recording's background with no role is `quiet-background-between-lines`), else `unknown`, its index listed in `unknown_role`), an image carries `still: true`.
 * `unplaced` lists `{kind, index, reason}` for a narration item with no file (`generated-audio`) and for a narration or video
 * layer whose length neither the edit nor a probe gives (`length-unknown`).
 */
export function layersOf(edl, { elapsed, sourceMetadata = {} } = {}) {
  const fps = framesPerSecond(edl.encode);
  const totalFrames = Math.round(elapsed * fps);
  const frame = seconds => Math.round(seconds * fps);
  const duration = file => sourceMetadata[file]?.duration;
  const unplaced = [];
  const audio = edl.audio_graph || edl.audio || {};

  let music = null;
  if (audio.music_bed) {
    const bed = audio.music_bed;
    const from = bed.trim?.[0] ?? 0;
    let to = Math.min(bed.trim?.[1] ?? elapsed, from + elapsed);
    if (Number.isFinite(duration(bed.artifact))) to = Math.min(to, duration(bed.artifact));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) throw new Error('Use a valid music source range.');
    const end = Math.min(totalFrames, frame(to - from));
    if (end < 1) throw new Error('Music is shorter than one exportable frame.');
    music = { id: 'music-1', index: 0, role: 'music', source: bed.artifact, item: bed, start_frame: 0, end_frame: end, in_frame: frame(from), out_frame: frame(to), gain: audioGain(bed.volume, 0.9) };
  }

  const narration = [];
  if (Array.isArray(audio.narration)) {
    for (const [index, item] of audio.narration.entries()) {
      if (!item.artifact) { unplaced.push({ kind: 'narration', index, reason: 'generated-audio' }); continue; }
      const from = item.in ?? 0;
      const startSeconds = item.start ?? 0;
      const to = item.out ?? duration(item.artifact);
      if (to === undefined) { unplaced.push({ kind: 'narration', index, reason: 'length-unknown' }); continue; }
      if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(startSeconds) || from < 0 || to <= from || startSeconds < 0 || startSeconds >= elapsed || (Number.isFinite(duration(item.artifact)) && to > duration(item.artifact) + 0.05)) throw new Error('Use valid added audio ranges and placement times.');
      const start = frame(startSeconds);
      const end = Math.min(totalFrames, frame(startSeconds + to - from));
      if (end <= start) throw new Error('Added audio is shorter than one exportable frame.');
      narration.push({ id: `placement-${index + 1}`, index, role: roleOf(item) ?? 'unknown', source: item.artifact, item, start_frame: start, end_frame: end, in_frame: frame(from), out_frame: frame(from) + end - start, gain: audioGain(item.volume, 1) });
    }
  }

  const visual = [];
  for (const row of visualOverlayOrder(edl)) {
    const { item, index } = row;
    if (row.kind === 'image') {
      const startSeconds = item.start ?? 0;
      const finish = item.end ?? elapsed;
      if (!Number.isFinite(startSeconds) || !Number.isFinite(finish) || startSeconds < 0 || startSeconds >= elapsed || finish <= startSeconds) throw new Error('Use valid image placement times.');
      const start = frame(startSeconds);
      const end = Math.min(totalFrames, frame(finish));
      if (end <= start) throw new Error('An image is shorter than one exportable frame.');
      visual.push({ id: `image-placement-${index + 1}`, kind: 'image', index, source: item.image_path, item, start_frame: start, end_frame: end, in_frame: 0, out_frame: end - start, still: true });
      continue;
    }
    const from = item.in ?? 0;
    const to = item.out ?? duration(item.source_path);
    const startSeconds = item.start ?? 0;
    if (to === undefined) { unplaced.push({ kind: 'video', index, reason: 'length-unknown' }); continue; }
    if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(startSeconds) || from < 0 || to <= from || startSeconds < 0 || startSeconds >= elapsed || (Number.isFinite(duration(item.source_path)) && to > duration(item.source_path) + 0.05)) throw new Error('Use valid added video ranges and placement times.');
    const finish = item.end ?? startSeconds + to - from;
    if (!Number.isFinite(finish) || finish <= startSeconds || finish > startSeconds + to - from + 0.05) throw new Error('Added video placement exceeds its selected source range.');
    const start = frame(startSeconds);
    const end = Math.min(totalFrames, frame(finish));
    if (end <= start) throw new Error('Added video is shorter than one exportable frame.');
    visual.push({ id: `visual-placement-${index + 1}`, kind: 'video', index, source: item.source_path, item, start_frame: start, end_frame: end, in_frame: frame(from), out_frame: frame(from) + end - start });
  }

  // A placement that names no role is read as unknown and named here, never guessed (an old edit's music_bed is the placement
  // with role music).
  const unknown_role = narration.filter(layer => layer.role === 'unknown').map(layer => layer.index);
  return { fps, total_frames: totalFrames, music, narration, visual, unplaced, unknown_role };
}
