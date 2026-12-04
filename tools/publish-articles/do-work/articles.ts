// tools/publish-articles/do-work/articles.ts
//
// PURPOSE
//   The reads of the published articles of one pursuit: the list (newest first) and one article with its sections, the
//   articles to read next and the course it points to. These answers are the props of show/ArticleList.tsx and
//   show/Article.tsx, so a page and an AI's call draw the same thing.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Only a row whose status is `published` and whose published_at has passed is answered. A draft is never read here.
//   2. Table and column names live in TABLES below and nowhere else.
//   3. Markdown is turned into data (sections of paragraphs, lists and quotes); no HTML is made here, so none can be injected.
//   5. A date in words is the day in the site owner's time zone (siteTimeZone), never the day in UTC.
//   4. An article's reading minutes are counted here from the words it answers (READING_WORDS_PER_MINUTE), so a page and an
//      AI's call name the same length.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import type { Reader } from '../../run-sql-in-my-database/do-work/serve-a-read.ts';

export const TABLES = {
  articles: 'articles',
  courses: 'courses',
  look: 'site_look',
  published: "status = 'published' AND published_at IS NOT NULL AND published_at <= now()",
} as const;

export type Paragraph = { text: string } | { items: string[] } | { quote: string };
export type Section = { heading: string | null; paragraphs: Paragraph[] };
// A source that quotes a passage of a video names it (`passage`, the passage row's id), so a page can open that video from the
// cited second (show/Article.tsx).
export type Source = { n: number; title: string; label: string; excerpt: string; href: string; passage?: string };
export type Card = { slug: string; title: string; description: string; category: string; published_at: string | null };
export type Article = {
  slug: string; title: string; description: string; category: string; image: string | null; canonical: string | null;
  course: { slug: string; title: string } | null; course_cta: string | null;
  sections: Section[]; short_version: { text: string }[]; sources: Source[]; related: Card[]; reading_minutes: number;
  published_at: string | null; updated_at: string | null;
};
// `time_zone` is the site owner's time zone (site_look `site.time_zone`, an IANA name): every date a page shows in words is the day
// in that zone, so a page published at 8:49 PM CST on December 3 says December 3, not December 4 (the day in UTC).
export type ArticleListAnswer = { articles: Card[]; time_zone: string };
export type ArticleAnswer = { article: Article | null; time_zone: string };

const iso = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : typeof value === 'string' && value ? value : null);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = <T>(value: unknown): T[] => {
  const parsed = typeof value === 'string' ? safeJson(value) : value;
  return Array.isArray(parsed) ? parsed as T[] : [];
};
const safeJson = (value: string): unknown => { try { return JSON.parse(value); } catch { return null; } };

// Markdown to sections: "## Heading" opens a section, a blank line ends a paragraph, "- item" lines make one list and
// "> words" lines make one quote.
export function toSections(markdown: string): Section[] {
  const sections: Section[] = [];
  let current: Section = { heading: null, paragraphs: [] };
  let paragraph: string[] = [];
  let items: string[] = [];
  let quote: string[] = [];
  const endParagraph = () => { if (paragraph.length) current.paragraphs.push({ text: paragraph.join(' ') }); paragraph = []; };
  const endItems = () => { if (items.length) current.paragraphs.push({ items }); items = []; };
  const endQuote = () => { if (quote.length) current.paragraphs.push({ quote: quote.join(' ') }); quote = []; };
  const endBlock = () => { endParagraph(); endItems(); endQuote(); };
  const endSection = () => { endBlock(); if (current.heading !== null || current.paragraphs.length) sections.push(current); };
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const item = /^[-*]\s+(.+)$/.exec(line);
    const quoted = /^>\s?(.*)$/.exec(line);
    if (heading) { endSection(); current = { heading: heading[1], paragraphs: [] }; }
    else if (item) { endParagraph(); endQuote(); items.push(item[1]); }
    else if (quoted) { endParagraph(); endItems(); if (quoted[1]) quote.push(quoted[1]); }
    else if (line === '') endBlock();
    else { endItems(); endQuote(); paragraph.push(line); }
  }
  endSection();
  return sections;
}

/** How many words a minute a reader reads; an article's reading minutes are its words over this, at least 1. */
export const READING_WORDS_PER_MINUTE = 230;

const wordsIn = (words: string): number => words.split(/\s+/).filter(Boolean).length;

/** The reading minutes of an article's sections and short version. */
export function readingMinutes(sections: readonly Section[], shortVersion: readonly { text: string }[]): number {
  const words = sections.reduce((sum, section) => sum + wordsIn(section.heading ?? '') + section.paragraphs.reduce((inner, paragraph) => inner + (
    'items' in paragraph ? paragraph.items.reduce((all, item) => all + wordsIn(item), 0) : wordsIn('quote' in paragraph ? paragraph.quote : paragraph.text)
  ), 0), 0) + shortVersion.reduce((sum, line) => sum + wordsIn(line.text), 0);
  return Math.max(1, Math.round(words / READING_WORDS_PER_MINUTE));
}

/** The site owner's time zone, from its settings row; UTC only when the row is missing or names no real zone. */
export async function siteTimeZone(rows: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>): Promise<string> {
  const [row] = await rows(`SELECT value FROM ${TABLES.look} WHERE name = 'site.time_zone'`);
  const zone = text(row?.value).trim();
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone || 'UTC' }); return zone || 'UTC'; } catch { return 'UTC'; }
}

const cardOf = (row: Record<string, unknown>): Card => ({
  slug: text(row.slug), title: text(row.title), description: text(row.description), category: text(row.category), published_at: iso(row.published_at),
});

export const readArticleList: Reader<{ database: string; limit?: number }, ArticleListAnswer> = async (input, rows) => {
  const limit = Number.isInteger(input.limit) && input.limit! > 0 && input.limit! <= 500 ? input.limit : 100;
  const found = await rows(
    `SELECT slug, title, description, category, published_at FROM ${TABLES.articles} WHERE ${TABLES.published} AND listed IS NOT FALSE ORDER BY published_at DESC, slug LIMIT $1`, [limit]);
  return { articles: found.map(cardOf), time_zone: await siteTimeZone(rows) };
};

export const readArticle: Reader<{ database: string; slug: string }, ArticleAnswer> = async (input, rows) => {
  const [row] = await rows(`SELECT * FROM ${TABLES.articles} WHERE slug = $1 AND ${TABLES.published}`, [input.slug]);
  const time_zone = await siteTimeZone(rows);
  if (!row) return { article: null, time_zone };
  const stored = list<Section>(row.sections);
  const sections = stored.length ? stored : toSections(text(row.body_markdown));
  const shortVersion = list<{ text: string }>(row.short_version);
  const relatedSlugs = list<unknown>(row.related).map(one => (typeof one === 'string' ? one : text((one as { slug?: unknown })?.slug))).filter(Boolean);
  const related = relatedSlugs.length
    ? await rows(`SELECT slug, title, description, category, published_at FROM ${TABLES.articles} WHERE slug = ANY($1::text[]) AND ${TABLES.published} AND slug <> $2`, [relatedSlugs, input.slug])
    : [];
  const courseSlug = text(row.course_slug);
  const [course] = courseSlug ? await rows(`SELECT slug, title FROM ${TABLES.courses} WHERE slug = $1`, [courseSlug]) : [];
  return {
    time_zone,
    article: {
      ...cardOf(row),
      image: text(row.image) || text(row.picture) || null,
      canonical: text(row.canonical) || null,
      course: course ? { slug: text(course.slug), title: text(course.title) } : null,
      course_cta: text(row.course_cta) || null,
      sections,
      short_version: shortVersion,
      sources: list<Source>(row.sources),
      related: related.map(cardOf),
      reading_minutes: readingMinutes(sections, shortVersion),
      updated_at: iso(row.updated_at),
    },
  };
};
