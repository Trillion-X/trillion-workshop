// tools/lessons-and-learning-paths/do-work/courses.ts
//
// PURPOSE
//   The reads behind the course screen (show/Course.tsx) and the lesson screen (show/Lesson.tsx). Each reader answers the
//   exact props of its screen, so a page and an AI's call get the same answer and the same screen. A reader holds no login
//   and no client: it is handed `rows(sql, params)` by run-sql-in-my-database/do-work/serve-a-read.ts, which runs every
//   statement of one read in one read-only transaction on the connection the engine mounts for the named database.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The only names of tables and columns are in SOURCE below, and every table or column name a caller gives
//      (input.tables, input.columns) is a plain identifier that is quoted before it reaches a statement; no caller text is
//      ever part of a statement.
//   2. A lesson with no timed words answers no segments, never invented ones; a video the lesson has no address for is
//      answered as null, so the screen draws the lesson's words without a player.
//   3. The learner's done marks are read only when a person is named and the done table exists; a missing table is an
//      empty set, not a failure, so a course page opens before any lesson has been marked done.
//   4. Passages are cut from the words by pauses and sentence ends only (passagesFromWords); the words, their times and
//      their order are the stored ones.
//   5. A lesson belongs to the course whose id (courses.id) its course column names; a page names the course by its slug.
//      A lesson plays the video row its video column names (videos.lesson): its own, or, for a lesson that is one stretch
//      of a longer video (lessons.start and lessons.end), that video's row. Its address then carries the stretch as the
//      W3C media fragment #t=start,end, its words are the ones that start inside the stretch, and its length is the
//      stretch's; a whole video's length is its row's (videos.length).
//   6. A course with no place in the order (courses.order is null) is not offered: it is not in the catalogue, and its
//      page and lessons are refused as not there.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Reader, Rows } from '../../run-sql-in-my-database/do-work/serve-a-read.ts';

// The one block that names tables and columns. A name here is the default; input.tables replaces any table name and
// input.columns any column name (columnsOf).
export const SOURCE = {
  tables: {
    courses: 'courses',
    lessons: 'lessons',
    videos: 'lesson_videos',
    words: 'lesson_video_words',
    done: 'lesson_done',
  },
  courses: { id: 'id', slug: 'slug', title: 'title', description: 'description', short_description: 'short_description', order: 'sort_order', category: 'category', image: 'first_lesson_image_id', features: 'features', objectives: 'learning_objectives', requirements: 'requirements', preview: 'preview_video_id' },
  lessons: { course: 'course_id', id: 'lesson_id', position: 'position', title: 'title', video: 'video_id', start: 'start_s', end: 'end_s' },
  videos: { lesson: 'lesson_id', url: 'video_url', length: 'length_seconds' },
  words: { video: 'video_id', n: 'n', word: 'word', start: 'start_s', end: 'end_s' },
  done: { person: 'person', course: 'course_id', lesson: 'lesson_id', at: 'done_at' },
} as const;

// A pause this long ends a passage; so does a sentence end once the passage holds enough words; no passage holds more.
export const PASSAGE = { pauseSeconds: 1.2, sentenceMinimumWords: 8, mostWords: 40 } as const;

export type Tables = Record<keyof typeof SOURCE.tables, string>;
type ColumnGroups = Omit<typeof SOURCE, 'tables'>;
export type Columns = { [G in keyof ColumnGroups]: Record<keyof ColumnGroups[G], string> };
export type GivenColumns = { [G in keyof ColumnGroups]?: Partial<Columns[G]> };
export type Timed = { word: string; start: number; end: number };
export type Passage = { id: string; start: number; end: number; speaker?: string; text: string; words: Timed[] };
// A lesson as its course lists it: video_url is the address it plays (with its stretch, if it is one), null for a lesson
// with no video; length_seconds is the video's or the stretch's length, null when the video row holds none.
export type LessonLink = { id: string; position: number; title: string; href: string; done: boolean; video_url: string | null; length_seconds: number | null; image?: string };
// What a course page says of the course itself: the lists are the course row's own (a list column may be empty or missing).
export type CourseHead = {
  slug: string; title: string; description: string; image?: string;
  category?: string; short_description?: string; features?: string[]; learning_objectives?: string[]; requirements?: string[]; preview_video_id?: string;
};
export type CourseAnswer = {
  course: CourseHead;
  lessons: LessonLink[];
  doneCount: number;
};
export type VideoAnswer = { kind: 'youtube'; embedUrl: string } | { kind: 'file'; url: string } | null;
export type LessonAnswer = {
  course: { slug: string; title: string };
  lesson: { id: string; position: number; title: string; done: boolean };
  video: VideoAnswer;
  segments: Passage[];
  previous: { title: string; href: string } | null;
  next: { title: string; href: string } | null;
};
type Given = { database: string; course: string; person?: string; tables?: Partial<Tables>; columns?: GivenColumns; lesson_path?: string };

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const quote = (name: string) => `"${name}"`;

export function tablesOf(given: Partial<Tables> | undefined): Tables {
  const tables: Tables = { ...SOURCE.tables };
  for (const [key, name] of Object.entries(given ?? {})) {
    if (!(key in tables)) throw new Error(`tables.${key} is not a table this tool reads.`);
    if (typeof name !== 'string' || !IDENTIFIER.test(name)) throw new Error(`tables.${key} must be a plain table name (lower case letters, digits and _).`);
    tables[key as keyof Tables] = name;
  }
  return tables;
}

// The column names to read: SOURCE's, with any a caller gives in their place (each a known column of a known table, and a
// plain identifier).
export function columnsOf(given: GivenColumns | undefined): Columns {
  const columns = Object.fromEntries(Object.entries(SOURCE).filter(([group]) => group !== 'tables').map(([group, names]) => [group, { ...names }])) as Record<string, Record<string, string>>;
  for (const [group, names] of Object.entries(given ?? {})) {
    if (!(group in columns)) throw new Error(`columns.${group} is not a table this tool reads.`);
    for (const [role, name] of Object.entries(names ?? {})) {
      if (!(role in columns[group])) throw new Error(`columns.${group}.${role} is not a column this tool reads.`);
      if (typeof name !== 'string' || !IDENTIFIER.test(name)) throw new Error(`columns.${group}.${role} must be a plain column name (lower case letters, digits and _).`);
      columns[group][role] = name;
    }
  }
  return columns as Columns;
}

// One stretch of a longer video, in seconds from its start.
export type Part = { start: number; end: number };

/** The stretch a lesson's start and end name, or null for the whole video: either bound missing or not a number, a start
 *  before zero, or an end not after the start. pg answers numeric columns as strings. */
export function partOf(start: unknown, end: unknown): Part | null {
  if (start == null || end == null) return null;
  const from = Number(start);
  const to = Number(end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) return null;
  return { start: from, end: to };
}

/** The address to play: the video's own, with the stretch as #t=start,end in place of any fragment it had. */
export function partAddress(address: string, part: Part | null): string;
export function partAddress(address: string | null | undefined, part: Part | null): string | null;
export function partAddress(address: string | null | undefined, part: Part | null): string | null {
  if (!address || !part) return address ?? null;
  return `${address.split('#')[0]}#t=${part.start},${part.end}`;
}

/** Whether a word that starts at `start` is in the stretch: it starts at or after the stretch's start and before its end. No
 *  stretch holds every word. */
export const inPart = (start: unknown, part: Part | null): boolean => !part || (Number(start) >= part.start && Number(start) < part.end);

// A path template such as /courses/{course}/lessons/{lesson}; with none, the address is the bare id.
export function lessonHref(template: string | undefined, course: string, lesson: string): string {
  if (template === undefined) return lesson;
  return template.replace('{course}', encodeURIComponent(course)).replace('{lesson}', encodeURIComponent(lesson));
}

export function embedUrlOf(url: string): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  const host = parsed.hostname.replace(/^www\./, '');
  let id: string | null = null;
  if (host === 'youtu.be') id = parsed.pathname.slice(1);
  else if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
    id = parsed.pathname === '/watch' ? parsed.searchParams.get('v') : /^\/(embed|shorts)\/([^/]+)/.exec(parsed.pathname)?.[2] ?? null;
  }
  return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null;
}

export function videoOf(url: string | null | undefined, filesBase: string | undefined): VideoAnswer {
  if (!url) return null;
  const embedUrl = embedUrlOf(url);
  if (embedUrl) return { kind: 'youtube', embedUrl };
  if (/^https?:\/\//.test(url)) return { kind: 'file', url };
  return filesBase ? { kind: 'file', url: `${filesBase.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}` } : null;
}

export function passagesFromWords(words: readonly Timed[]): Passage[] {
  const passages: Passage[] = [];
  let open: Timed[] = [];
  const close = () => {
    if (!open.length) return;
    passages.push({ id: `p${passages.length}`, start: open[0].start, end: open[open.length - 1].end, text: open.map(item => item.word).join(' '), words: open });
    open = [];
  };
  words.forEach((item, index) => {
    open.push(item);
    const next = words[index + 1];
    const paused = next !== undefined && next.start - item.end >= PASSAGE.pauseSeconds;
    const sentence = /[.!?]["')\]]?$/.test(item.word) && open.length >= PASSAGE.sentenceMinimumWords;
    if (paused || sentence || open.length >= PASSAGE.mostWords) close();
  });
  close();
  return passages;
}

const number = (value: unknown) => Number(value);

async function doneIds(rows: Rows, tables: Tables, columns: Columns, person: string | undefined, course: string): Promise<Set<string>> {
  if (!person) return new Set();
  const present = await rows('select to_regclass($1) is not null as present', [quote(tables.done)]);
  if (present[0]?.present !== true) return new Set();
  const { done } = columns;
  const found = await rows(`select ${quote(done.lesson)} as lesson from ${quote(tables.done)} where ${quote(done.person)} = $1 and ${quote(done.course)} = $2`, [person, course]);
  return new Set(found.map(row => String(row.lesson)));
}

// The lessons of the course a slug names, in order, each with the address and length of the video it plays (invariant 5).
async function lessonRows(rows: Rows, tables: Tables, columns: Columns, course: string) {
  const { courses, lessons, videos } = columns;
  const found = await rows(`select l.${quote(lessons.id)} as id, l.${quote(lessons.position)} as position, l.${quote(lessons.title)} as title, l.${quote(lessons.video)} as video, l.${quote(lessons.start)} as start, l.${quote(lessons.end)} as "end", v.${quote(videos.url)} as url, v.${quote(videos.length)} as length from ${quote(tables.lessons)} l join ${quote(tables.courses)} c on c.${quote(courses.id)} = l.${quote(lessons.course)} left join ${quote(tables.videos)} v on v.${quote(videos.lesson)} = l.${quote(lessons.video)} where c.${quote(courses.slug)} = $1 order by l.${quote(lessons.position)}`, [course]);
  return found.map(row => {
    const part = partOf(row.start, row.end);
    const length = part ? part.end - part.start : row.length == null ? null : number(row.length);
    return { id: String(row.id), position: number(row.position), title: String(row.title), video: row.video == null ? null : String(row.video),
      url: row.url == null ? null : String(row.url), part, length };
  });
}

const listOf = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

async function courseRow(rows: Rows, tables: Tables, columns: Columns, course: string) {
  const { courses } = columns;
  const found = await rows(`select ${quote(courses.slug)} as slug, ${quote(courses.title)} as title, coalesce(${quote(courses.description)}, ${quote(courses.short_description)}, '') as description, coalesce(${quote(courses.image)}, '') as image, coalesce(${quote(courses.category)}, '') as category, coalesce(${quote(courses.short_description)}, '') as short_description, ${quote(courses.features)} as features, ${quote(courses.objectives)} as objectives, ${quote(courses.requirements)} as requirements, coalesce(${quote(courses.preview)}, '') as preview from ${quote(tables.courses)} where ${quote(courses.slug)} = $1 and ${quote(courses.order)} is not null`, [course]);
  if (!found[0]) throw new Error(`There is no course ${course}.`);
  return { slug: String(found[0].slug), title: String(found[0].title), description: String(found[0].description), image: found[0].image == null ? '' : String(found[0].image),
    category: String(found[0].category ?? ''), short_description: String(found[0].short_description ?? ''), features: listOf(found[0].features), learning_objectives: listOf(found[0].objectives),
    requirements: listOf(found[0].requirements), preview_video_id: String(found[0].preview ?? '') };
}

export type CourseCard = { slug: string; title: string; short_description: string; category: string; image: string; lesson_count?: number };
export type CatalogueAnswer = { courses: CourseCard[] };

// Every course the pursuit offers (invariant 6), in its own order: what a catalogue page draws as one card each.
export const readCourses: Reader<{ database: string; tables?: Partial<Tables>; columns?: GivenColumns }, CatalogueAnswer> = async (input, rows) => {
  const tables = tablesOf(input.tables);
  const { courses, lessons } = columnsOf(input.columns);
  // The lesson count is answered only where the pursuit has the lessons table: a pursuit without one still gets its catalogue.
  const present = await rows('select to_regclass($1) is not null as present', [quote(tables.lessons)]);
  const counted = present[0]?.present === true
    ? `, (select count(*) from ${quote(tables.lessons)} where ${quote(lessons.course)} = ${quote(tables.courses)}.${quote(courses.id)}) as lesson_count`
    : '';
  const found = await rows(`select ${quote(courses.slug)} as slug, ${quote(courses.title)} as title, coalesce(${quote(courses.short_description)}, '') as short_description, coalesce(${quote(courses.category)}, '') as category, coalesce(${quote(courses.image)}, '') as image${counted} from ${quote(tables.courses)} where ${quote(courses.order)} is not null order by ${quote(courses.order)}, ${quote(courses.slug)}`);
  return { courses: found.map(row => ({ slug: String(row.slug), title: String(row.title), short_description: String(row.short_description), category: String(row.category), image: String(row.image), ...(row.lesson_count == null ? {} : { lesson_count: number(row.lesson_count) }) })) };
};

export const readCourse: Reader<Given, CourseAnswer> = async (input, rows) => {
  const tables = tablesOf(input.tables);
  const columns = columnsOf(input.columns);
  const course = await courseRow(rows, tables, columns, input.course);
  const done = await doneIds(rows, tables, columns, input.person, input.course);
  const lessons = (await lessonRows(rows, tables, columns, input.course)).map(row => ({
    id: row.id, position: row.position, title: row.title,
    href: lessonHref(input.lesson_path, input.course, row.id), done: done.has(row.id),
    video_url: partAddress(row.url, row.part), length_seconds: row.length,
  }));
  return { course, lessons, doneCount: lessons.filter(lesson => lesson.done).length };
};

export const readLesson: Reader<Given & { lesson: string; files_base_url?: string }, LessonAnswer> = async (input, rows) => {
  const tables = tablesOf(input.tables);
  const columns = columnsOf(input.columns);
  const course = await courseRow(rows, tables, columns, input.course);
  const all = await lessonRows(rows, tables, columns, input.course);
  const at = all.findIndex(row => row.id === input.lesson);
  if (at < 0) throw new Error(`There is no lesson ${input.lesson} in course ${input.course}.`);
  const current = all[at];
  const done = await doneIds(rows, tables, columns, input.person, input.course);
  const { words } = columns;
  const spoken = current.video === null ? [] : await rows(`select ${quote(words.word)} as word, ${quote(words.start)} as start, ${quote(words.end)} as "end" from ${quote(tables.words)} where ${quote(words.video)} = $1 order by ${quote(words.n)}`, [current.video]);
  const around = (row: { id: string; title: string } | undefined) => row ? { title: row.title, href: lessonHref(input.lesson_path, input.course, row.id) } : null;
  const video = videoOf(current.url, input.files_base_url);
  return {
    course: { slug: course.slug, title: course.title },
    lesson: { id: current.id, position: current.position, title: current.title, done: done.has(current.id) },
    video: video === null ? null : video.kind === 'youtube' ? { kind: 'youtube', embedUrl: partAddress(video.embedUrl, current.part) } : { kind: 'file', url: partAddress(video.url, current.part) },
    segments: passagesFromWords(spoken.filter(row => inPart(row.start, current.part)).map(row => ({ word: String(row.word), start: number(row.start), end: number(row.end) }))),
    previous: around(all[at - 1]),
    next: around(all[at + 1]),
  };
};

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const { serveARead } = await import('../../run-sql-in-my-database/do-work/serve-a-read.ts');
  await serveARead({ readCourse, readLesson, readCourses });
}
