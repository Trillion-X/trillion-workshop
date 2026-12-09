// do-work/read-published-clips-run.mjs: the export tool:read-published-clips runs through records-door's run-an-export.mjs, which calls
// readPublishedClips(input). The fenced select runs in the named database as the use the caller sends (input.use, set by the
// site route from its own whitelist: publish/site or members/members-page). The engine's under_use mount hands the reader login and
// the use ticket for that use (run-sql-in-my-database: descriptors 4 and 5). Each row's files are answered at the site's own
// addresses, the names the publish step kept (/published-clips/<hex>.mp4 and its stills); the site serves those bytes itself from
// its store, with Range, only for a row its own list answers (the site's published file route). No share is made:
// a share is a door out of Files that needs the file's saved verdict (live-namespace share_files, Dec 8 2026), and a link per page
// view decided the same published file again on every read; the publish step decided it once.
//   single clip or reel: cut_url (the file) and picture_url (its cover, <hex>.jpg)
//   comparison: cut_url (the combined render, played on tap across the card) and pair.left/right.picture_url (each side's still)
import { readFileSync } from 'node:fs';
import { CLIPS_SQL, clipsOf, clipsParams, clipsRequest } from '../read-data/clips-query.mjs';

const CONNECTION_DESCRIPTOR = 4;
const TICKET_DESCRIPTOR = 5;
// A published name: the folder and the file's content BLAKE3, so an address never answers other bytes.
const PUBLISHED = /^\/published-clips\/[0-9a-f]{64}(\.mp4|\.jpg|-left\.jpg|-right\.jpg)$/;

const held = descriptor => {
  try { return readFileSync(descriptor, 'utf8').trim(); } catch { return ''; }
};

// Every name a clip's answer needs: its file, and its cover or its two still names.
const namesOf = clip => clip.still_names ? [clip.file_name, clip.still_names.left, clip.still_names.right] : [clip.file_name, clip.cover_name];

// A clip is answered only when each of its names is a published file's shape, the names the site's file route serves; any other
// row is left out (the site's own list asks the same shape of published_file_name).
const servable = clip => namesOf(clip).every(name => typeof name === 'string' && PUBLISHED.test(name));

// The clips the site shows, with their site addresses. `runQuery` is the database read (run-sql's runSql in the container, a test's own here).
export async function readPublishedClips(input, { runQuery } = {}) {
  if (typeof input?.database !== 'string' || input.database === '') throw new Error('Give database: the name of the pursuit database the clips are in.');
  if (!input.use || typeof input.use !== 'object' || typeof input.use.purpose !== 'string' || typeof input.use.surface !== 'string') {
    throw new Error('Give use: { purpose, surface }, the use the clips are shown for.');
  }
  const request = clipsRequest({ purpose: input.use.purpose, surface: input.use.surface, kind: input.kind, limit: input.limit });
  const query = runQuery ?? (async () => (await import(new URL('../../run-sql-in-my-database/do-work/run-sql.mjs', import.meta.url).href)).runSql({
    connection: held(CONNECTION_DESCRIPTOR),
    ticket: held(TICKET_DESCRIPTOR),
    input: { database: input.database, sql: CLIPS_SQL, params: clipsParams(request), use: { purpose: request.purpose, surface: request.surface } },
  }));
  const { rows } = await query(CLIPS_SQL);
  const clips = clipsOf(rows).filter(servable);
  return {
    clips: clips.map(clip => ({
      id: clip.id,
      moment: clip.moment,
      kind: clip.kind,
      aspect: clip.aspect,
      captured_day: clip.captured_day,
      cut_url: clip.file_name,
      picture_url: clip.cover_name ? clip.cover_name : null,
      ...(clip.still_names ? { pair: {
        left: { person: clip.pair.left.person ?? null, day: clip.pair.left.day ?? null, picture_url: clip.still_names.left },
        right: { person: clip.pair.right.person ?? null, day: clip.pair.right.day ?? null, picture_url: clip.still_names.right },
      } } : {}),
    })),
  };
}
