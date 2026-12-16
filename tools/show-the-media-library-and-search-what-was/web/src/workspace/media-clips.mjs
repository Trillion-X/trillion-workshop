// src/workspace/media-clips.mjs
//
// PURPOSE
//   What the Media screen hands on from a recording or a moment, as plain values: the clip an edit takes (old trillion
//   src/workspace/media-screen.tsx@48caeaa747 :249-257, `editItems`), the editor tab that opens with those clips (:92-93,
//   `editTab`), and the item the shared hover preview shows (:229, `recordPreview`: the poster first, the bytes once in hand).
//
// NON-NEGOTIABLE INVARIANTS
//   1. A clip's `out` is a real second: a moment's end, or a recording's measured length. Anything else is no clip.
//   2. A clip is made only from bytes in hand (`bytes`, the address the page plays from); the editor refuses one without.
//   3. The hover item shows the kept picture at once and the recording only when its bytes are in hand; it never waits on
//      the bytes to show something.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

/** Whether an item can go into an edit: a moment, or a recording whose length is known. */
export const editable = item => Boolean(item) && ('start' in item || Number(item.duration) > 0);

/** The clip an edit takes from one item and the address its bytes play from, or null when it cannot be one. */
export function clipOf(item, bytes) {
  if (!editable(item) || typeof bytes !== 'string' || !bytes) return null;
  const moment = 'start' in item;
  return { identity: item.identity, file: item.file ?? null, name: item.name, in: moment ? item.start : 0, out: moment ? item.end : Number(item.duration),
    duration: item.duration ?? null, bytes, media_type: item.media_type ?? null };
}

/** The editor tab with these clips, named for its one clip or for how many there are. */
export function editTab(items, clips, newId = () => globalThis.crypto.randomUUID()) {
  const title = clips.length === 1 ? (items[0]?.title ?? items[0]?.name ?? clips[0].name) : `${clips.length} clips`;
  return { id: 'trillion.media-edit', title, surfaceInput: { editId: newId(), title, clips } };
}

/** The shared hover preview's item for one record: its kept picture as the poster, a video's kept strip of frames to
 *  scrub, its bytes when in hand, and the tab it opens when dragged. Null when there is nothing to show yet. */
export function previewOf(item, { picture, frames = null, url, type, open }) {
  if (!picture && !url) return null;
  return { label: item.title ?? item.name, type, ...(picture ? { poster: picture } : {}), ...(frames ? { frames } : {}), ...(url ? { url } : {}), ...(open ? { open } : {}) };
}
