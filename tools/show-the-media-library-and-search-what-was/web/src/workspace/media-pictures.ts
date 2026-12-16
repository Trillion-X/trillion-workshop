// src/workspace/media-pictures.ts
//
// PURPOSE
//   A file's picture on the Media screen: the thumbnail its files owner keeps under the file's content identity (the Files result
//   of kind `thumbnail_kind`, field `size_<thumbnail_size>`, made once per identity off the request path by tool:live-namespace
//   do-work/make-thumbnails.mjs: a video's frame, a picture drawn smaller, a sound's waveform, a document's first page), as a data
//   address the shared picture draws. A file with no kept picture answers null, and its tile shows its kind's icon.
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

type Kept = Record<string, unknown> & { media_type?: string };
type Many = { results?: Record<string, { value?: Kept } | Kept | null> };

const field = `size_${owner.thumbnail_size}`;
const pictures = new Map<string, Promise<string | null>>();
const waiting = new Map<string, (picture: string | null) => void>();
let circuitOpenUntil = 0;
let flushQueued = false;

// The picture inside one kept result, as a data address, or null.
const addressOf = (found: { value?: Kept } | Kept | null | undefined): string | null => {
  const value = (found && typeof found === 'object' && 'value' in found ? found.value : found) as Kept | null | undefined;
  const picture = value?.[field];
  return typeof picture === 'string' && picture ? `data:${value?.media_type ?? 'image/jpeg'};base64,${picture}` : null;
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
      for (const [identity, answer] of batch) answer(addressOf(many.results?.[identity]));
    } catch {
      circuitOpenUntil = Date.now() + owner.thumbnail_retry_seconds * 1000;
      for (const [identity, answer] of batch) { pictures.delete(identity); answer(null); }
    }
  }
}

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
