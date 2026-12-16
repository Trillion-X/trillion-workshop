// src/workspace/media-next-edit-owner.ts
//
// PURPOSE
//   The Media screen's one suggestion, wired to where its parts live now. The ranking and the choices are
//   read-data/media-next-edit.mjs (moved byte for byte, moved-from.json); this file gives it what it asks for:
//   the library (media-library-read.ts, the person's own files rows), what is said in a recording (its kept transcript,
//   media-transcribe.ts), and the person's choices (Not now, how far Another moved, the destination, the recordings
//   just put into an edit), kept as the record `media-next-edit` of the workspace's records (sql-records.ts, the table
//   the page already keeps its records in).
//
// NON-NEGOTIABLE INVARIANTS
//   1. No model runs here: no pursuit is read and nothing scores, so the ranking shares the pursuit weight over words,
//      length and recency, and the reason names no pursuit (media-next-edit.mjs invariant 3).
//   2. Only recordings the library read lists as stored videos with a measured length that this page can play are
//      candidates; a recording whose use is not known counts as unused (its `edits` is 0).
//   3. The person's choices are read again from the records at every ask and written to them at every change, so a
//      second window sees Not now and Another; a write that fails is an error the caller shows, never a silent loss.
//   4. The record is the same object the old fact held: dismissed_on, shown { day, destination_id, index },
//      destination_id and started.
//   5. The destinations are the person's post destinations when this page has them; it has none, so the card offers no
//      destination choice.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { makeMediaNextEdit, pickCandidates } from '#tools/show-the-media-library-and-search-what-was/read-data/media-next-edit.mjs';
import settings from '#tools/show-the-media-library-and-search-what-was/read-data/media-next-edit.json' with { type: 'json' };
import { activeRecordsSource } from '../../../../records-door/show/records-source';
import { readMediaLibrary } from './media-library-read';
import { canPlay } from './media-playback';
import { wordsOfRecording } from './media-transcribe';

/** The record the person's choices are kept in (their workspace records). */
export const NEXT_EDIT_RECORD = 'media-next-edit';
// The library view whose rows are the recordings with their bytes here (media-library-owner.json views).
const VIEW = 'ready';

export type NextEditClip = { identity: string; file: string | null; name: string; title: string; duration: number | null; words: number; captured_ms: number | null; bytes: string | null; media_type: string | null; media_kind: string | null };
export type NextEditPick = { title: string; reason: string; format: { id: string; label: string }; destination: { id: string; label: string } | null; clips: NextEditClip[] };
export type NextEditDestination = { id: string; label: string; providerSlug?: string };
export type NextEdit = { state: 'ready'; pick: NextEditPick; index: number; count: number; destination: NextEditDestination | null; destinations: NextEditDestination[] }
  | { state: 'not-now' | 'nothing-unused'; destination: NextEditDestination | null; destinations: NextEditDestination[]; candidates?: number }
  | { state: 'failed' };
export type NextEditAction = { action: 'another' | 'not-now' } | { action: 'destination'; id: string } | { action: 'started'; identities: string[] };

type State = Record<string, unknown>;
type LibraryRow = Awaited<ReturnType<typeof readMediaLibrary>>['rows'][number];

/** The fields the suggestion reads of one library row. */
const candidateOf = (row: LibraryRow) => ({
  media_kind: row.media_kind, stored: row.stored, duration: row.duration, edits: row.edits ?? 0, identity: row.identity, file: row.file,
  name: row.name, title: row.title, words: row.words ?? 0, captured_ms: row.captured_ms, bytes: null, media_type: row.media_type,
});

/** The newest playable, unused recordings (at most `candidate_window`, read `candidate_pages` pages deep), or only the
 *  library's revision when it is the one `known`. The revision is the first page's own. */
export async function readCandidates(known: string | null) {
  let page = await readMediaLibrary(VIEW, null);
  const revision = page.revision;
  if (known && known === revision) return { revision, unchanged: true as const };
  const rows: ReturnType<typeof candidateOf>[] = [];
  for (let pages = 1; ; pages += 1) {
    for (const row of page.rows) {
      const candidate = candidateOf(row);
      if (canPlay(row.identity) && pickCandidates([candidate]).length) rows.push(candidate);
    }
    if (!page.next_after || pages >= settings.candidate_pages || rows.length >= settings.candidate_window) break;
    page = await readMediaLibrary(VIEW, page.next_after);
  }
  return { revision, rows };
}

/** The start of what is said in each recording, from its kept transcript; one that cannot be read has no words. */
export async function readSaid(identities: string[]): Promise<Record<string, string>> {
  const said: Record<string, string> = {};
  await Promise.all(identities.map(async identity => {
    try {
      const words = await wordsOfRecording(identity, null);
      said[identity] = words.state === 'ready' ? words.transcript.text.slice(0, settings.candidate_characters) : '';
    } catch { said[identity] = ''; }
  }));
  return said;
}

/** The suggestion for this page: `read` answers it, `act` changes it (Another, Not now, a destination, started) and answers it again. */
export function mediaNextEdit() {
  let state: State = {};
  let saving: Promise<unknown> = Promise.resolve();
  const refresh = async () => {
    const held = (await activeRecordsSource().read([NEXT_EDIT_RECORD], { fresh: true })).records?.[NEXT_EDIT_RECORD];
    state = held && typeof held === 'object' && !Array.isArray(held) ? held as State : {};
  };
  const owner = makeMediaNextEdit({
    readLibrary: readCandidates,
    readSaid,
    pursuits: async () => [],
    readState: () => state,
    writeState: (next: State) => {
      state = next;
      saving = activeRecordsSource().write({ writes: [{ address_label: NEXT_EDIT_RECORD, payload: next }] });
      // `act` waits on it and throws its refusal; this keeps the wait from being an unhandled rejection meanwhile.
      saving.catch(() => {});
    },
    destinations: async () => [],
  });
  return {
    read: async (): Promise<NextEdit> => { await refresh(); return owner.read(); },
    act: async (input: NextEditAction): Promise<NextEdit> => {
      await refresh();
      const reply = await owner.act(input);
      await saving;
      return reply;
    },
  };
}
