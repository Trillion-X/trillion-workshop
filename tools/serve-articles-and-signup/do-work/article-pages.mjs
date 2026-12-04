// tools/serve-articles-and-signup/do-work/article-pages.mjs
//
// The one articles interface: an articles index and one article as the parts document-page draws (tools/ui/show/document-page:
// an `article` and its `blocks`), from articles in one plain shape, for every site that has articles. pursuit-site.mjs draws a
// pursuit's Postgres rows with it, and a site with its own server (a Cloudflare Worker) calls it with its own rows. Pure: no
// database, no network, no clock, no markup. The caller adds its own head (title, canonical, structured data) and frame.
//
// An article, as every function here takes it:
//   { slug, title, description, markdown, published_at, words?, category?, shelf?, picture?, meaning?, related?, questions?,
//     short_version?, sources?, course? }
//   - words: its counted words (a site that stores the count); else the words of its markdown and short version are counted.
//   - category: drawn first in its byline. shelf: the index's filter it sits on, named on its card.
//   - picture: { src, alt, width, height } or null; the index draws it on the article's card.
//   - related: the slugs of the articles to read next, in order (a row's own list). With no list, `meaning` (an embedding)
//     ranks the other articles by likeness and the nearest four are read next.
//   - questions: [{ question, answer }]; short_version: [words]; sources: [{ n, title, label, excerpt, href, preview?, passage? }], where
//     `preview` (a cite's preview data: a picture, a short clip, links) rides on the source's item, under its anchor
//     `source-<n>`, for the inline cite marker that a body's `[n](#source-n)` link opens; `passage` (a cited lesson passage's
//     id) makes the source's title and every body link to `#source-<n>` that passage's card (document-page draws the marker);
//     course: { title, href, cta }.
//
// The articles read next are picture cards, the same card the index draws, each from that article's own row.
//
// The words a reader sees are the site's own, handed in as `words` (none are written here); a word left out leaves its piece
// out: index_title, index_lead, all_label, shelves_label, byline_prefix, reading_time ('{minutes} ...'), related_heading,
// questions_heading, short_version_heading, sources_heading, course_heading, contents_label. `signup` is the sign-up form's
// words (heading, markdown, email_label, email_placeholder, submit_label, note, trap_field, trap_label); none means no form. Its
// optional `offer` ({ heading, markdown, gets: [words], button }) makes the same block a lead magnet: the offer's heading, what
// the reader gets as a list and its button replace the newsletter's heading, words and button; the form and its note stay.
//
// Invariants:
//   - A link to an article that is not live reads as its words (withoutDeadLinks), so removing an article leaves no dead link.
//   - The blocks after an article come in the site's `order` (DEFAULT_ORDER otherwise); a block with nothing to show is left out.
//   - Dates are read in UTC, so the server and a reader's browser name the same day.

/** The order of the blocks after an article; a site names its own with `order`. */
export const DEFAULT_ORDER = Object.freeze(['short-version', 'sources', 'questions', 'signup', 'related', 'course']);

const READING_WORDS_PER_MINUTE = 230;
const RELATED_COUNT = 4;

const list = (value) => (Array.isArray(value) ? value : []);
const fill = (template, values) => String(template).replace(/\{([a-z_]+)\}/g, (whole, name) => (name in values ? String(values[name]) : whole));
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A published date in words ("November 20, 2026"), read in UTC; '' when there is none. */
export function dateLabel(iso, locale = 'en-US') {
  const time = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(time) ? '' : new Date(time).toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/** A shelf's address word: its label in lower case with dashes. */
export const shelfKey = (shelf) => shelf.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * The shelves readers can narrow the index by: every shelf an article sits on, the fullest first, so a shelf added in the rows
 * appears with no site change and an empty one never shows.
 */
export function articleShelves(articles) {
  const counts = new Map();
  for (const a of articles) if (a.shelf) counts.set(a.shelf, (counts.get(a.shelf) ?? 0) + 1);
  return [...counts].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([label, count]) => ({ label, key: shelfKey(label), count }));
}

function cosine(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * The articles to read after `article`: its own `related` list (in its order, the live ones only), else the nearest four by
 * meaning, read at request time, so an older article links forward to newer ones without being rewritten.
 */
export function relatedArticles(all, article) {
  if (Array.isArray(article.related)) {
    const bySlug = new Map(all.map((a) => [a.slug, a]));
    return article.related.map((slug) => bySlug.get(slug)).filter((a) => a && a.slug !== article.slug);
  }
  const others = all.filter((a) => a.slug !== article.slug).sort((a, b) => a.slug.localeCompare(b.slug));
  const scored = others.map((a) => ({ article: a, score: article.meaning && a.meaning ? cosine(article.meaning, a.meaning) : 0 }));
  return scored.sort((a, b) => b.score - a.score).slice(0, RELATED_COUNT).map((item) => item.article);
}

/** A link to an article that is not live reads as its words, so removing an article never leaves a dead link. */
export function withoutDeadLinks(markdown, live, basePath = '/articles') {
  const link = new RegExp(`\\[([^\\]]+)\\]\\(${escapeRegExp(basePath)}/([a-z0-9-]+)\\)`, 'g');
  return markdown.replace(link, (whole, words, slug) => (live.has(slug) ? whole : words));
}

const wordCount = (text) => String(text ?? '').split(/\s+/).filter(Boolean).length;

/** An article's reading minutes: its counted words, else the words of its markdown and short version, over 230 a minute. */
export function readingMinutes(article) {
  const words = Number.isFinite(article.words)
    ? article.words
    : wordCount(article.markdown) + list(article.short_version).reduce((sum, line) => sum + wordCount(line), 0);
  return Math.max(1, Math.round(words / READING_WORDS_PER_MINUTE));
}

/** The line under an article's lead: its category, the published date (after the site's prefix) and its reading minutes. */
export function bylineOf(article, words, locale) {
  const date = dateLabel(article.published_at, locale);
  return [
    article.category,
    date ? [words.byline_prefix, date].filter(Boolean).join(' ') : null,
    words.reading_time ? fill(words.reading_time, { minutes: readingMinutes(article) }) : null,
  ].filter(Boolean).join(' · ');
}

/**
 * The sign-up form as a document block, the same words everywhere it appears. With a heading and markdown it is the offer under
 * an article (a newsletter, or with `signup.offer` a lead magnet: its heading, what the reader gets and its button); `bare`
 * gives the form alone (the page that answers a sign-up), and `email` fills the field with what was typed.
 */
export function signupBlock(signup, source, { email = '', bare = false } = {}) {
  const offer = signup.offer ?? null;
  const words = offer
    ? { heading: offer.heading, markdown: [offer.markdown, list(offer.gets).map((line) => `- ${line}`).join('\n')].filter(Boolean).join('\n\n') }
    : { heading: signup.heading, markdown: signup.markdown };
  return {
    tone: 'callout',
    ...(bare ? {} : words),
    form: {
      action: '/subscribe',
      submit_label: offer?.button ?? signup.submit_label,
      note: signup.note,
      fields: [
        { name: 'email', kind: 'email', label: signup.email_label, placeholder: signup.email_placeholder, required: true, autocomplete: 'email', value: email },
        ...(signup.trap_field ? [{ name: signup.trap_field, kind: 'text', label: signup.trap_label, trap: true }] : []),
        { name: 'source', kind: 'hidden', value: source },
      ],
    },
  };
}

/**
 * The course an article points to, as one block: the site's course heading and the article's own words for it (a site with no
 * course heading gets the article's words as the heading, never a line of words above a heading-less card), then the course as a link, or
 * as a picture card when the site gives the course a picture, a detail line or a price line (`image`, `detail`, `meta`), and a
 * button (`button`, the call to action's label) to the course.
 */
export function courseBlock(course, heading) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const picture = text(course.image);
  const rich = picture || text(course.detail) || text(course.meta);
  return {
    ...(heading ? { heading, markdown: course.cta } : { heading: text(course.cta) }),
    ...(rich
      ? { cards: [{ title: course.title, href: course.href, detail: course.detail, meta: course.meta, image: picture ? { src: picture } : null }] }
      : { links: [{ title: course.title, href: course.href }] }),
    ...(text(course.button) ? { action: { href: course.href, label: course.button } } : {}),
  };
}

const articleHref = (basePath, slug) => `${basePath}/${encodeURIComponent(slug)}`;

/** An article as a picture card, drawn from its own row: its picture, its date and shelf (`shelf: false` leaves the shelf
 *  out), its title and its description. The index and the articles read next draw the same card. */
export function articleCard(a, { basePath = '/articles', locale, shelf = true } = {}) {
  return {
    title: a.title, href: articleHref(basePath, a.slug), detail: a.description,
    meta: [dateLabel(a.published_at, locale), shelf ? a.shelf : null].filter(Boolean).join(' · '),
    image: a.picture ?? null,
  };
}

/**
 * The index: its heading and lead as the page's article, then one block with the shelves as filters (when any article sits on
 * one) and every article as a picture card, then the sign-up offer. `shelf` is the asked shelf's key; an unknown key shows all.
 * Answers { article, blocks, shelf, shelves, articles } (the shelf shown, or null, and the articles shown).
 */
export function articleIndexParts({ articles, shelf: asked = null, words, signup = null, basePath = '/articles', locale }) {
  const shelves = articleShelves(articles);
  const shelf = shelves.find((item) => item.key === asked) ?? null;
  const shown = shelf ? articles.filter((a) => a.shelf && shelfKey(a.shelf) === shelf.key) : articles;
  const blocks = [
    {
      tone: 'index',
      filters: shelves.length ? { label: words.shelves_label, items: [
        { label: words.all_label, href: basePath, current: !shelf, count: articles.length },
        ...shelves.map((item) => ({ label: item.label, href: `${basePath}?shelf=${item.key}`, current: item.key === shelf?.key, count: item.count })),
      ] } : null,
      cards: shown.map((a) => articleCard(a, { basePath, locale, shelf: !shelf })),
    },
    signup ? signupBlock(signup, basePath) : null,
  ].filter(Boolean);
  return { article: { title: words.index_title, lead: words.index_lead, markdown: '' }, blocks, shelf, shelves, articles: shown };
}

/**
 * One article: its title, lead, byline, body (dead article links read as words), contents rail and share row, then its blocks
 * in `order`: the short version (a card), the sources (small type, each with its own anchor), the questions, the sign-up offer,
 * the articles to read next and the course card. `blocks` adds a site's own blocks by name (an order entry of that name places
 * them); `url` is the page's own address, which the share row shares. Answers { article, blocks, related }.
 */
export function articlePageParts({ article, articles, url, words, signup = null, basePath = '/articles', order = DEFAULT_ORDER, blocks = {}, locale }) {
  const related = relatedArticles(articles, article);
  const live = new Set(articles.map((a) => a.slug));
  const questions = list(article.questions);
  const shortVersion = list(article.short_version);
  const sources = list(article.sources);
  const course = article.course;
  const named = {
    'short-version': shortVersion.length ? { tone: 'callout', heading: words.short_version_heading, markdown: shortVersion.map((line) => `- ${line}`).join('\n') } : null,
    sources: sources.length ? {
      tone: 'quiet', heading: words.sources_heading,
      links: sources.map((source) => ({
        id: `source-${source.n}`, title: source.title, href: source.href,
        detail: [source.label, source.excerpt ? `“${source.excerpt}”` : null].filter(Boolean).join('. '),
        ...(source.preview ? { preview: source.preview } : {}),
        ...(source.passage ? { passage: source.passage } : {}),
      })),
    } : null,
    questions: questions.length ? { heading: words.questions_heading, markdown: questions.map((f) => `### ${f.question}\n\n${f.answer}`).join('\n\n') } : null,
    signup: signup ? signupBlock(signup, articleHref(basePath, article.slug)) : null,
    related: related.length ? { heading: words.related_heading, cards: related.map((r) => articleCard(r, { basePath, locale })) } : null,
    course: course?.title && course?.href ? courseBlock(course, words.course_heading) : null,
    ...blocks,
  };
  return {
    article: {
      title: article.title, lead: article.description,
      ...(article.picture?.src ? { image: article.picture } : {}),
      byline: bylineOf(article, words, locale),
      markdown: withoutDeadLinks(article.markdown, live, basePath), toc: true,
      ...(words.contents_label ? { contents_label: words.contents_label } : {}),
      share: { url, text: article.title },
    },
    blocks: order.map((name) => named[name]).filter(Boolean),
    related,
  };
}
