import { admit, CoachRefusal, lessonLinkOf, schema } from '../do-work/coach.mjs';

const bad = message => { throw new CoachRefusal(message); };
const f = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const isoAtMicroseconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

async function lessonLinks(ids, held, content, settings) {
  if (!ids.length) return new Map();
  const S = schema(settings);
  const slug = 'slug' in settings.names.courses ? `c.${S.C('courses', 'slug')}` : 'NULL';
  const rows = await content.query(`
    SELECT l.${S.C('lessons', 'lesson_id')} AS id, l.${S.C('lessons', 'title')} AS title,
           ${slug} AS slug, c.${S.C('courses', 'access_refs')} AS access_refs
    FROM ${S.T('lessons')} l JOIN ${S.T('courses')} c
      ON c.${S.C('courses', 'id')} = l.${S.C('lessons', 'course_id')}
    WHERE l.${S.C('lessons', 'lesson_id')} = ANY($1)`, [ids]);
  return new Map(rows.flatMap(row => {
    if (!(row.access_refs ?? []).some(ref => held.has(ref))) return [];
    const link = lessonLinkOf(settings, row.slug, row.id);
    return link ? [[row.id, { title: row.title, link }]] : [];
  }));
}

/** Return only the authenticated learner's derived analyses, with course access checked again for each lesson link. */
export async function readMySwingAnalyses(input, dbs, settings) {
  const { held } = await admit(input, dbs, settings);
  const history = settings.swing_history;
  if (!settings.names.swing_history || typeof history?.kind !== 'string' ||
      !Number.isSafeInteger(history?.page_size) || history.page_size < 1 || history.page_size > 100) {
    bad('This school has not set up swing history yet.');
  }
  const cursor = input.before;
  if (cursor !== undefined && (typeof cursor?.id !== 'string' || !cursor.id || cursor.id.length > 300 ||
      typeof cursor.made_at !== 'string' || !isoAtMicroseconds.test(cursor.made_at) ||
      !Number.isFinite(Date.parse(cursor.made_at)))) {
    bad('Use the next-page cursor from your swing history.');
  }
  const S = schema(settings);
  const c = name => S.C('swing_history', name);
  const made = c('made_at'), id = c('id'), facts = c('facts');
  const rows = await dbs.content.query(`
    SELECT ${id} AS id, ${c('title')} AS title, ${c('state')} AS state,
           to_char(${made} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS made_at,
           ${facts}->>'reference_lesson_id' AS reference_lesson_id,
           ${facts} #> '{differences,channels}' AS channels,
           ${facts}->'lessons_by_difference' AS lessons_by_difference
    FROM ${S.T('swing_history')}
    WHERE ${c('subject')} = $1 AND ${c('kind')} = $2
      AND ($3::timestamptz IS NULL OR (${made}, ${id}) < ($3::timestamptz, $4::text))
    ORDER BY ${made} DESC, ${id} DESC LIMIT $5`,
  [input.grant_person, history.kind, cursor?.made_at ?? null, cursor?.id ?? null, history.page_size + 1]);
  const items = rows.slice(0, history.page_size);
  const ids = new Set();
  const suggested = row => row.lessons_by_difference ?? {};
  for (const row of items) {
    if (row.reference_lesson_id) ids.add(row.reference_lesson_id);
    for (const key of Object.keys(row.channels ?? {})) {
      if (typeof suggested(row)[key] === 'string') ids.add(suggested(row)[key]);
    }
  }
  const links = await lessonLinks([...ids], held, dbs.content, settings);
  const analyses = items.map(row => ({
    id: row.id, title: row.title, state: row.state, made_at: row.made_at,
    reference_lesson: links.get(row.reference_lesson_id) ?? null,
    differences: Object.entries(row.channels ?? {}).map(([key, channel]) => ({
      key, label: typeof channel?.label === 'string' ? channel.label : key,
      distance: f(channel?.dist), within_threshold: typeof channel?.pass === 'boolean' ? channel.pass : null,
      lesson: links.get(suggested(row)[key]) ?? null,
    })),
  }));
  const last = analyses.at(-1);
  return { analyses, next: rows.length > items.length ? { id: last.id, made_at: last.made_at } : null };
}
