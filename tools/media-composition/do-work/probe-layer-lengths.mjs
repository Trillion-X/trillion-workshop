/**
 * file: tools/media-composition/do-work/probe-layer-lengths.mjs
 *
 * PURPOSE: The lengths of the layers an edit places without saying how long they play (a sound with a start and no `out`, an overlay with no
 * `out` and no `end`), read from the files themselves, so the editor export (export-editor-timeline.mjs) places every layer and no caller has to
 * hand in `--source-metadata`. A file on this computer is probed where it is; a file the edit holds by its Files identity and that is small
 * (files-road.mjs readSmall: at most 16 MB, a recording is streamed and never read whole) is read once into a temporary file and probed, then
 * removed. A layer whose file is neither stays unplaced, and the export says so in its limitations.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. Nothing is guessed: a length is what ffprobe reports for the bytes the layer plays, or the layer stays unknown.
 * 2. A layer that already says how long it plays (`out`, or for an overlay `end`) is never probed.
 * 3. Every temporary file is removed, and nothing is kept or sent.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const IDENTITY = /^1f:[0-9a-f]{64}$/;

/** Seconds of a media file, from ffprobe; null when it reports none. */
export function ffprobeSeconds(file, run = spawnSync) {
  const ran = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
  const seconds = Number.parseFloat(String(ran.stdout ?? '').trim());
  return ran.status === 0 && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** The layers of the edit whose length is not said: [{source, identity}] (source the absolute name the export keys it by). */
export function unsaidLayers(edl) {
  const found = [];
  for (const item of edl.audio_graph?.narration ?? []) {
    if (item.artifact && item.out === undefined) found.push({ source: item.artifact, identity: item.artifact_identity ?? item.identity });
  }
  for (const item of edl.video_overlays ?? []) {
    if (item.source_path && item.out === undefined && item.end === undefined) found.push({ source: item.source_path, identity: item.identity ?? item.source_identity });
  }
  return found;
}

/**
 * `{[source]: {duration}}` for every layer whose length is not said and whose file can be read. `readSmall(identity)` answers the bytes of a
 * small file in Files, `probe(file)` the seconds of a file; both are handed in so a test never touches the engine.
 */
export function probeLayerLengths(edl, { readSmall, probe = ffprobeSeconds, exists = existsSync } = {}) {
  const lengths = {};
  let folder = null;
  try {
    for (const { source, identity } of unsaidLayers(edl)) {
      if (lengths[source]) continue;
      let seconds = isAbsolute(source) && exists(source) ? probe(source) : null;
      if (seconds === null && IDENTITY.test(identity ?? '') && readSmall) {
        try {
          folder ??= mkdtempSync(join(tmpdir(), 'layer-length-'));
          const file = join(folder, identity.replace(':', '-'));
          writeFileSync(file, readSmall(identity));
          seconds = probe(file);
        } catch { seconds = null; }
      }
      if (seconds !== null) lengths[source] = { duration: seconds };
    }
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
  return lengths;
}
