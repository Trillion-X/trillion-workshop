// src/workspace/media-search.ts
//
// PURPOSE
//   The Media screen's search, over three places of the person's own files: what the pictures show (the words turned into
//   a picture-space vector by tool:words-as-picture-vector, the nearest kept frames read from media_index_vectors, the best
//   frame of each file kept), what is said (the words found in each file's kept transcript, the Files result of kind
//   `transcript`), and the file's own name. Each place answers its files; media-search-lanes.mjs makes them one answer, one
//   result per file with every place that found it, in the shape the screen's moments are drawn in (SearchAnswer,
//   search-results.ts). It replaced GET /work/api/search, which nothing answers since the Worker retired, and brings back
//   the old one search's said-words and name places (old trillion src/workspace/media-screen.tsx@48caeaa747 :220-227).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Reading only. The pool of frames read and the number of files each place keeps are DATA (media-library-owner.json
//      `search`); every statement runs under owner.statement_timeout_ms.
//   2. No score cutoff for pictures: files are ranked by their best frame's score. Words and names match exactly.
//   3. A place that failed is named as unavailable with its own words; a search fails only when every place failed, and a
//      failed search is never drawn as "nothing found".
//   4. The words are matched as given (strpos), never as a pattern, so no character in them is read as a wildcard.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import type { SearchAnswer, SearchResult } from '../../../../find-anything-from-one-box/show/workspace/search-results';
import owner from './media-library-owner.json' with { type: 'json' };
import { sqlRows, toolCall } from './media-door';
import { noteLength } from './media-playback';
import { answerFromLanes } from './media-search-lanes.mjs';

const PICTURES = { id: 'pictures', label: 'Pictures' };
const SAID = { id: 'said', label: 'Said' };
const NAMED = { id: 'name', label: 'Name' };
const SOURCE = { id: 'media', label: 'Media' };

// The nearest frames, the best frame of each file, then the newest name of only those files (one ns_name read, not a
// lookup per file). Every statement runs under owner.statement_timeout_ms. The nearest frames are read through the picture
// index media_index_vectors_picture_meaning_hnsw (an HNSW index on vec::vector(512) for result_kind picture-meaning, dims
// 512), so the read names that expression and those rows; NEAREST_SETTINGS lets it read `pool` rows deep. Measured Dec 16
// 2026: without the index the nearest 400 of 142,243 frames was a full scan, 2,234 ms, and on the signed-in page the read was
// cancelled by its statement timeout.
const NEAREST_SQL = `with hits as (
  select m.identity as file, m.at_seconds, 1 - (m.vec::vector(512) <=> $1::vector(512)) as score
  from media_index_vectors m where m.result_kind = 'picture-meaning' and m.dims = 512
  order by m.vec::vector(512) <=> $1::vector(512) limit $2),
best as (select distinct on (file) file, at_seconds, score from hits order by file, score desc),
top as (select file, at_seconds, score from best order by score desc limit $3),
names as (select distinct on (n.file) n.file, n.name from ns_name n join top t on t.file = n.file order by n.file, coalesce(n.modified_at_ms, 0) desc)
select t.file, t.at_seconds, t.score, nm.name, f.media_type, (f.stored_at is not null) as stored, f.byte_length,
  (select max(v.at_seconds) from media_index_vectors v where v.identity = t.file) as duration
from top t join ns_file f on f.id = t.file left join names nm on nm.file = t.file
order by t.score desc`;

// The files whose kept transcript says the words, with the words around the first place they are said. The words are
// matched with ilike ($3: the words with \ % and _ escaped). Measured Dec 16 2026 3:12 AM CST over the 119 kept
// transcripts: ilike answered "forehand" in 237 ms where strpos(lower(value)) took 2,208 ms, and on the signed-in page
// the strpos read was cancelled by its statement timeout ("Some places could not be searched"). Each file's newest name
// is one join over ns_name for all hits (ns_name has no index on `file`, so a lookup per hit read the table once per
// hit: 4,447 ms for 7 hits).
const SAID_SQL = `with hits as (
  select substring(r.scope from length('@account-files/results/') + 1) as file, r.value::jsonb->'value'->>'text' as text
  from ns_record r where r.scope like '@account-files/results/%' and r.id = 'transcript' and r.value ilike '%' || $3 || '%' limit $2),
names as (select distinct on (n.file) n.file, n.name from ns_name n join hits h on h.file = n.file order by n.file, coalesce(n.modified_at_ms, 0) desc)
select h.file, substring(h.text from greatest(strpos(lower(h.text), lower($1)) - 80, 1) for 200) as said, nm.name, f.media_type,
  (f.stored_at is not null) as stored, f.byte_length, (select max(v.at_seconds) from media_index_vectors v where v.identity = h.file) as duration
from hits h join ns_file f on f.id = h.file
left join names nm on nm.file = h.file`;

// The media files whose name holds the words (the kinds and exact types the library lists).
const NAMED_SQL = `select distinct on (n.file) n.file, n.name, f.media_type, (f.stored_at is not null) as stored, f.byte_length,
  (select max(v.at_seconds) from media_index_vectors v where v.identity = n.file) as duration
from ns_name n join ns_file f on f.id = n.file
where strpos(lower(n.name), lower($1)) > 0 and (split_part(f.media_type, '/', 1) = any($2::text[]) or f.media_type = any($3::text[]))
order by n.file, coalesce(n.modified_at_ms, 0) desc limit $4`;

type Hit = { file: string; name: string | null; media_type: string | null; stored: boolean | string; byte_length: number | string | null; duration: number | string | null };

type Nearest = { file: string; at_seconds: number | string; score: number | string; name: string | null; media_type: string | null; stored: boolean | string; byte_length: number | string | null; duration: number | string | null };

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path;

/** The words as a picture-space vector: the one the owner's embedding tool answers for them (media-library-owner.json `search`). */
async function pictureVectorOf(question: string): Promise<number[]> {
  const answer = await toolCall<{ vectors?: number[][] }>(owner.search.embed_tool, owner.search.embed_operation, { texts: [question] });
  const vector = answer?.vectors?.[0];
  if (!Array.isArray(vector) || !vector.length) throw new Error('The words could not be turned into a picture search.');
  return vector;
}

/** One result in the screen's shape: a file, the place that found it, and the moment it found. */
function resultOf(hit: Hit, place: { id: string; label: string }, moment: { at: number; timed: boolean; said: string | null; score: number }): SearchResult {
  if (hit.byte_length !== null) noteLength(hit.file, Number(hit.byte_length));
  const path = hit.name ?? hit.file;
  const mediaType = hit.media_type;
  return {
    id: hit.file, source: SOURCE.id, source_label: SOURCE.label, kind_label: null, title: basename(path), name: basename(path), detail: null,
    identity: hit.file, file: hit.file, stored: hit.stored === true || hit.stored === 'true', bytes: null, media_kind: mediaType?.split('/')[0] ?? null, media_type: mediaType,
    duration: hit.duration === null ? null : Number(hit.duration), path, url: null, open: null, found_in: [place.id],
    places: [{ place: place.id, label: place.label, start: moment.at, said: moment.said, score: moment.score }],
    moments: [{ start: moment.at, end: moment.at, timed: moment.timed, said: moment.said, places: [place.id] }],
    start: moment.at, end: moment.at, timed: moment.timed, said: moment.said, score: moment.score,
  };
}

/** What the pictures show: the best frame of each file nearest the words. */
async function pictureLane(question: string): Promise<SearchResult[]> {
  const vector = await pictureVectorOf(question);
  const nearest = await sqlRows<Nearest>(NEAREST_SQL, [`[${vector.join(',')}]`, owner.search.pool, owner.search.results], [`set local hnsw.ef_search = ${Number(owner.search.pool)}`]);
  return nearest.map(hit => resultOf(hit, PICTURES, { at: Number(hit.at_seconds), timed: true, said: null, score: Number(hit.score) }));
}

/** What is said: the files whose kept transcript holds the words. */
async function saidLane(question: string): Promise<SearchResult[]> {
  const hits = await sqlRows<Hit & { said: string | null }>(SAID_SQL, [question, owner.search.results, question.replace(/[\\%_]/g, held => `\\${held}`)]);
  return hits.map(hit => resultOf(hit, SAID, { at: 0, timed: false, said: hit.said?.trim() ?? null, score: 1 }));
}

/** The file's own name holding the words. */
async function namedLane(question: string): Promise<SearchResult[]> {
  const hits = await sqlRows<Hit>(NAMED_SQL, [question, owner.kinds, owner.media_types, owner.search.results]);
  return hits.map(hit => resultOf(hit, NAMED, { at: 0, timed: false, said: null, score: 1 }));
}

/** The search answer for the words: every place searched at once, one result per file, words and names first. */
export async function searchMedia(question: string): Promise<SearchAnswer> {
  const lanes = [{ place: PICTURES, run: pictureLane }, { place: SAID, run: saidLane }, { place: NAMED, run: namedLane }];
  const settled = await Promise.allSettled(lanes.map(lane => lane.run(question)));
  return answerFromLanes(question, lanes.map((lane, at) => {
    const outcome = settled[at]!;
    return outcome.status === 'fulfilled' ? { place: lane.place, source: SOURCE, found: outcome.value } : { place: lane.place, source: SOURCE, error: outcome.reason };
  })) as SearchAnswer;
}
