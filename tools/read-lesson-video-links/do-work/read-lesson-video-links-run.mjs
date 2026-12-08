// do-work/read-lesson-video-links-run.mjs: the export tool:read-lesson-video-links runs through records-door's run-an-export.mjs, which
// calls readLessonVideoLinks(input, { door }). The fenced read answers whether a lesson_videos row lists the identity as a Files
// source; only then is the file shared, once, through the files right the row stores (share_file only), and Files shares it only when
// the file's saved verdict lets it go out. The row check is the fence:
// the right names no folder because identities are not kept under one. The answer is the link and its end; nothing else.
import { readFileSync } from 'node:fs';

const CONNECTION_DESCRIPTOR = 4;
const TICKET_DESCRIPTOR = 5;
const IDENTITY = /^(1f|12):[0-9a-f]{64}$/;
const LEAST_SECONDS = 60;
const MOST_SECONDS = 86400;
const DEFAULT_SECONDS = 3600;

export const LISTED_SQL = "SELECT 1 FROM lesson_videos WHERE sources @> jsonb_build_array(jsonb_build_object('kind', 'files', 'ref', $1::text)) LIMIT 1";

const held = descriptor => {
  try { return readFileSync(descriptor, 'utf8').trim(); } catch { return ''; }
};

// The request, checked before anything is read.
function requestOf(input) {
  if (typeof input?.database !== 'string' || input.database === '') throw new Error('Give database: the name of the pursuit database the lesson videos are in.');
  if (typeof input.identity !== 'string' || !IDENTITY.test(input.identity)) throw new Error('Give identity: a content identity such as 1f: and 64 hex digits.');
  const seconds = input.seconds ?? DEFAULT_SECONDS;
  if (!Number.isInteger(seconds) || seconds < LEAST_SECONDS || seconds > MOST_SECONDS) throw new Error(`Give seconds as a whole number from ${LEAST_SECONDS} to ${MOST_SECONDS}.`);
  if (!input.use || typeof input.use.purpose !== 'string' || typeof input.use.surface !== 'string') throw new Error('Give use: { purpose, surface }, the use this read is made for.');
  return { database: input.database, identity: input.identity, seconds, use: { purpose: input.use.purpose, surface: input.use.surface } };
}

// The link for one lesson video. `runQuery` is the database read (run-sql's runSql in the container, a test's own here); `door` is the run's door.
export async function readLessonVideoLinks(input, { door, runQuery } = {}) {
  const request = requestOf(input);
  const query = runQuery ?? (async () => (await import(new URL('../../run-sql-in-my-database/do-work/run-sql.mjs', import.meta.url).href)).runSql({
    connection: held(CONNECTION_DESCRIPTOR),
    ticket: held(TICKET_DESCRIPTOR),
    input: { database: request.database, sql: LISTED_SQL, params: [request.identity], use: request.use },
  }));
  const { rows } = await query(LISTED_SQL, [request.identity]);
  if (!rows?.length) throw new Error('That file is not a lesson video.');
  const answer = await door.files('share_file', { name_or_identity: request.identity, seconds: request.seconds });
  // Files makes the link only for a file whose saved verdict lets it go out (live-namespace share_files, Dec 8 2026: a video,
  // sound or picture needs a passed gate-decision or kept-original result); a refusal's own words are answered as they are, so
  // the reader never decides that again and never makes a link another way.
  if (typeof answer?.url !== 'string' || !answer.url.startsWith('https://')) {
    const words = answer?.detail?.words ?? answer?.cause?.words ?? answer?.words;
    throw new Error(`The Files session gave no link for the lesson video${typeof words === 'string' && words ? `: ${words}` : '.'}`);
  }
  return { url: answer.url, expires_at: answer.expires_at };
}
