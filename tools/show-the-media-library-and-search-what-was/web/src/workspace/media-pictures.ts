// src/workspace/media-pictures.ts
//
// PURPOSE
//   A file's picture on the Media screen: the thumbnail its files owner keeps under the file's content identity (the Files result
//   of kind `thumbnail_kind`, field `size_<thumbnail_size>`, made once per identity off the request path by tool:live-namespace
//   do-work/make-thumbnails.mjs: a video's frame, a picture drawn smaller, a sound's waveform, a document's first page), as a data
//   address the shared picture draws. A file with no kept picture answers null, and its tile shows its kind's icon. A video's
//   strip of frames kept in the same result (stripOf) is read with it, so its tile scrubs with no further call.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Read only: the page never asks for a picture to be made. The pictures every tile drawn in one turn asks for are read
//      together, `thumbnail_batch` files to one read_file_results_many call, so a page of tiles is a few calls, never one per tile.
//   2. One answer per file for the page's life: a file's answer, picture or null, is kept and never asked again.
//   3. A failed call opens a circuit: for `thumbnail_retry_seconds` (media-library-owner.json) no picture is asked for, and every
//      file answers null at once. The owner's failure is not hammered once per tile.
//   4. The kind, field, batch and interval are DATA; nothing here names a kind of file or a tool.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import owner from './media-library-owner.json' with { type: 'json' };
import { filesRead } from './media-door';
import type { FrameStrip } from '../../../../ui/show/media-preview';

type Kept = Record<string, unknown> & { media_type?: string };
type Many = { results?: Record<string, { value?: Kept } | Kept | null> };

const field = `size_${owner.thumbnail_size}`;
const pictures = new Map<string, Promise<string | null>>();
const waiting = new Map<string, (picture: string | null) => void>();
let circuitOpenUntil = 0;
let flushQueued = false;

const strips = new Map<string, FrameStrip>();

const keptValue = (found: { value?: Kept } | Kept | null | undefined) => (found && typeof found === 'object' && 'value' in found ? found.value : found) as Kept | null | undefined;

// The picture inside one kept result, as a data address, or null.
const addressOf = (found: { value?: Kept } | Kept | null | undefined): string | null => {
  const value = keptValue(found);
  const picture = value?.[field];
  return typeof picture === 'string' && picture ? `data:${value?.media_type ?? 'image/jpeg'};base64,${picture}` : null;
};

// A video's strip of frames kept beside its picture (thumbnails.json `strip`: `frames`, `frames_count`, `frames_width`,
// `frames_height`), which the tile scrubs under the pointer, or null.
const stripIn = (found: { value?: Kept } | Kept | null | undefined): FrameStrip | null => {
  const value = keptValue(found);
  const [count, width, height] = [value?.frames_count, value?.frames_width, value?.frames_height].map(Number);
  return typeof value?.frames === 'string' && value.frames && count > 1 && width > 0 && height > 0
    ? { source: `data:${value.media_type ?? 'image/jpeg'};base64,${value.frames}`, count, width, height } : null;
};

// Every file asked for in this turn, read a batch at a time; a refused batch opens the circuit and answers null for its files.
async function flush() {
  flushQueued = false;
  const asked = [...waiting.entries()];
  waiting.clear();
  for (let at = 0; at < asked.length; at += owner.thumbnail_batch) {
    const batch = asked.slice(at, at + owner.thumbnail_batch);
    if (Date.now() < circuitOpenUntil) {
      for (const [identity, answer] of batch) { pictures.delete(identity); answer(null); }
      continue;
    }
    try {
      const many = await filesRead<Many>('read_file_results_many', { kind: owner.thumbnail_kind, identities: batch.map(([identity]) => identity) });
      for (const [identity, answer] of batch) {
        const strip = stripIn(many.results?.[identity]);
        if (strip) strips.set(identity, strip);
        answer(addressOf(many.results?.[identity]));
      }
    } catch {
      circuitOpenUntil = Date.now() + owner.thumbnail_retry_seconds * 1000;
      for (const [identity, answer] of batch) { pictures.delete(identity); answer(null); }
    }
  }
}

/** A video's kept strip of frames, read with its picture (it is known once `pictureOf` has answered), or null. */
export const stripOf = (identity: string): FrameStrip | null => strips.get(identity) ?? null;

/** The kept picture of one file as a data address, or null when none is kept or the owner is not being asked. */
export function pictureOf(identity: string): Promise<string | null> {
  if (Date.now() < circuitOpenUntil) return Promise.resolve(null);
  let picture = pictures.get(identity);
  if (!picture) {
    picture = new Promise<string | null>(resolve => waiting.set(identity, resolve));
    pictures.set(identity, picture);
    if (!flushQueued) { flushQueued = true; queueMicrotask(() => void flush()); }
  }
  return picture;
}
