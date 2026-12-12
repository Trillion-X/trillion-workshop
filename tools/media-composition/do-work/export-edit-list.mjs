/**
 * file: tools/media-composition/do-work/export-edit-list.mjs
 *
 * PURPOSE: An edit's cut list written as a file another program reads: `edl_json` (the cuts of the edit as plain JSON) and
 * `otio` (OpenTimelineIO, which DaVinci Resolve and most editors read). The Premiere copy is export-xmeml.mjs's. All three
 * read the same cuts (edit-cuts.mjs), and otio and the Premiere copy read the same layers (edit-layers.mjs), so the segment
 * count, the layer count and every time agree. Pure: it writes nothing; the caller keeps the file only when a person asks.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. A source is written by its file name and its identity. Its path is written only when the caller asks (`withPaths`), so
 *    an export carries no folder, disk or computer name unless the person chose to send it.
 * 2. Nothing here opens a source or probes a device; what the file could not carry is returned in `limitations`, never hidden.
 */
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cutsOf } from './edit-cuts.mjs';
import { layersOf } from './edit-layers.mjs';

export const EDIT_LIST_FORMATS = ['edl_json', 'otio'];

const LIMITATIONS = {
  edl_json: [],
  otio: [
    { code: 'looks-as-metadata', message: 'Each clip\'s grade, grade table, crop and reframe are carried with the edit\'s own values in the clip\'s metadata, beside its kind, as looks; an editor shows them there but does not apply them as its own effects.' },
    { code: 'looks-not-translated', message: 'Overlay positions and sizes, audio effects beyond a scalar gain, and the split layout stay in the edit; the file holds each layer\'s file, place and range.' },
  ],
};

/** A source as the file writes it: its name and identity, and its path only when asked. */
function sourceRow(item, withPaths) {
  return {
    name: basename(item.source),
    ...(item.identity ? { identity: item.identity } : {}),
    ...(withPaths ? { path: item.source } : {}),
    in: item.in,
    out: item.out,
    ...(item.looks ? { looks: item.looks } : {}),
  };
}

/** The edit's cuts as plain JSON: every cut with its place on the timeline in seconds and in frames, and its source ranges. */
function editListJson({ title, edl, withPaths }) {
  const timeline = cutsOf(edl);
  return {
    protocol: 'edit-list/1',
    title,
    width: timeline.width,
    height: timeline.height,
    fps: timeline.fps,
    frames: timeline.frames,
    seconds: timeline.seconds,
    cuts: timeline.cuts.map(({ sources, ...cut }) => ({ ...cut, sources: sources.map(item => sourceRow(item, withPaths)) })),
    narration: (edl.audio_graph?.narration ?? []).map(item => ({
      name: item.name ?? (item.artifact ? basename(item.artifact) : null),
      ...(withPaths && item.artifact ? { path: item.artifact } : {}),
      start: item.start ?? 0,
    })),
  };
}

const time = (value, rate) => ({ OTIO_SCHEMA: 'RationalTime.1', rate, value });
const range = (start, duration, rate) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: time(start, rate), duration: time(duration, rate) });
const parts = { effects: [], markers: [] };

/** A clip with the source's looks (edit-cuts.mjs looksOf) added to its metadata namespace beside its kind, when it has any. */
function withLooks(clip, looks) {
  if (looks) for (const space of Object.values(clip.metadata)) space.looks = looks;
  return clip;
}

/** One OpenTimelineIO clip for a cut's source: its media, the part of it shown, the retime when the cut has one, and its looks. */
function otioClip(cut, item, rate, withPaths) {
  const row = sourceRow(item, withPaths);
  return withLooks({
    OTIO_SCHEMA: 'Clip.1',
    name: cut.id,
    source_range: range(Math.round(item.in * rate), cut.end_frame - cut.start_frame, rate),
    media_reference: { OTIO_SCHEMA: 'ExternalReference.1', name: row.name, available_range: null, target_url: withPaths ? pathToFileURL(item.source).href : row.name, metadata: { trillion: { ...(row.identity ? { identity: row.identity } : {}), source_in: item.in, source_out: item.out } } },
    markers: [],
    effects: cut.speed !== undefined && cut.speed !== 1 ? [{ OTIO_SCHEMA: 'LinearTimeWarp.1', name: '', effect_name: 'LinearTimeWarp', time_scalar: cut.speed, metadata: {} }] : [],
    metadata: { trillion: { kind: cut.kind } },
  }, item.looks);
}

/** One OpenTimelineIO clip for a layer: its media, the part of it shown, and what kind of layer it is. */
function otioLayerClip(layer, kind, rate, withPaths) {
  const name = basename(layer.source);
  const identity = layer.item.artifact_identity ?? layer.item.identity;
  return {
    OTIO_SCHEMA: 'Clip.1',
    name: layer.id,
    source_range: range(layer.in_frame, layer.end_frame - layer.start_frame, rate),
    media_reference: { OTIO_SCHEMA: 'ExternalReference.1', name, available_range: null, target_url: withPaths ? pathToFileURL(layer.source).href : name, metadata: { trillion: identity ? { identity } : {} } },
    ...parts,
    metadata: { trillion: { kind, ...(layer.gain !== undefined ? { gain: layer.gain } : {}) } },
  };
}

/** One track that holds one layer from its start frame: a gap up to it, then its clip. */
function otioLayerTrack(layer, name, kind, trackKind, rate, withPaths) {
  const lead = layer.start_frame > 0 ? [{ OTIO_SCHEMA: 'Gap.1', name: '', source_range: range(0, layer.start_frame, rate), ...parts, metadata: {} }] : [];
  return { OTIO_SCHEMA: 'Track.1', name, kind: trackKind, ...parts, source_range: null, metadata: {}, children: [...lead, otioLayerClip(layer, kind, rate, withPaths)] };
}

/**
 * The edit as an OpenTimelineIO timeline: video track 1 holds every cut and each further cell of a split is on a track above
 * it; each overlay is on its own video track above those, in paint order; the music bed and each narration placement are on
 * their own audio tracks.
 */
function otioTimeline({ title, edl, withPaths, layers }) {
  const timeline = cutsOf(edl);
  const rate = timeline.fps;
  const tracks = Math.max(1, ...timeline.cuts.map(cut => cut.sources.length));
  const cutTracks = Array.from({ length: tracks }, (_, track) => ({
    OTIO_SCHEMA: 'Track.1',
    name: `V${track + 1}`,
    kind: 'Video',
    ...parts,
    source_range: null,
    metadata: {},
    children: timeline.cuts.map(cut => {
      const item = cut.sources[track];
      if (item) return otioClip(cut, item, rate, withPaths);
      const duration = cut.end_frame - cut.start_frame;
      if (track === 0) return { OTIO_SCHEMA: 'Gap.1', name: cut.id, source_range: range(0, duration, rate), ...parts, metadata: { trillion: { kind: cut.kind } } };
      return { OTIO_SCHEMA: 'Gap.1', name: '', source_range: range(0, duration, rate), ...parts, metadata: {} };
    }),
  }));
  const overlayTracks = layers.visual.map((layer, at) => otioLayerTrack(layer, `V${tracks + at + 1}`, layer.kind === 'image' ? 'image-overlay' : 'video-overlay', 'Video', rate, withPaths));
  const audioLayers = [...(layers.music ? [[layers.music, 'music']] : []), ...layers.narration.map(layer => [layer, 'narration'])];
  const audioTracks = audioLayers.map(([layer, kind], at) => otioLayerTrack(layer, `A${at + 1}`, kind, 'Audio', rate, withPaths));
  const children = [...cutTracks, ...overlayTracks, ...audioTracks];
  return {
    OTIO_SCHEMA: 'Timeline.1',
    name: title,
    global_start_time: null,
    metadata: { trillion: { width: timeline.width, height: timeline.height, fps: rate, frames: timeline.frames } },
    tracks: { OTIO_SCHEMA: 'Stack.1', name: 'tracks', children, source_range: null, ...parts, metadata: {} },
  };
}

/**
 * `{text, support}` for one edit list format. `text` is the file's contents; `support` says the format, the cuts it holds
 * and what it could not carry.
 */
export function exportEditList({ title, edl, format, withPaths = false, sourceMetadata = {} }) {
  if (!EDIT_LIST_FORMATS.includes(format)) throw new Error(`Use one of the formats ${EDIT_LIST_FORMATS.join(', ')}.`);
  if (typeof title !== 'string' || !title.trim()) throw new Error('Name the edit.');
  if (!Array.isArray(edl?.spine?.segments) || !edl.spine.segments.length) throw new Error('Choose an edit with spine segments.');
  const timeline = cutsOf(edl);
  const layers = format === 'otio' ? layersOf(edl, { elapsed: timeline.seconds, sourceMetadata }) : null;
  const body = format === 'otio' ? otioTimeline({ title, edl, withPaths, layers }) : editListJson({ title, edl, withPaths });
  const unplaced = (layers?.unplaced ?? []).map(row => ({
    code: row.reason === 'generated-audio' ? 'generated-audio-not-translated' : 'layer-length-unknown',
    kind: row.kind,
    index: row.index,
    message: row.reason === 'generated-audio' ? 'This narration item names no file, so it has no clip.' : 'Neither the edit nor a probe of the source gives this layer a length, so it is not placed; pass the source metadata to place it.',
  }));
  return {
    text: `${JSON.stringify(body, null, 2)}\n`,
    support: {
      format,
      cuts: timeline.cuts.length,
      frames: timeline.frames,
      seconds: timeline.seconds,
      paths_written: withPaths,
      layers: layers ? { music: layers.music ? 1 : 0, narration: layers.narration.length, overlays: layers.visual.length } : null,
      limitations: [...LIMITATIONS[format], ...unplaced],
    },
  };
}
