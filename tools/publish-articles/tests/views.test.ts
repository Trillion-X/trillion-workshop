// The two Views drawn to static markup. Node cannot read JSX, so the Views are bundled by esbuild (as the neighbouring tools'
// tests do) with a small entry that renders each one from fixture props and answers the markup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import type { Article as ArticleData } from '../do-work/articles.ts';

const here = new URL('..', import.meta.url).pathname;

const article: ArticleData = {
  slug: 'a', title: 'A fine title', description: 'About it', category: 'Cat', image: null, canonical: null,
  course: { slug: 'c', title: 'See the course' }, course_cta: 'Keep going',
  sections: [{ heading: 'Why', paragraphs: [{ text: 'Plain **bold** [site](https://example.com) [bad](javascript:alert(1)) [n](#source-1) <script>x</script>' }, { items: ['one'] }, { quote: 'Said **plainly**' }] }],
  short_version: [{ text: 'short' }], sources: [{ n: 1, title: 'S', label: 'L', excerpt: 'E', href: 'https://example.com/s' }],
  related: [{ slug: 'b', title: 'Next', description: 'nd', category: '', published_at: null }], published_at: '2026-01-02T00:00:00Z', updated_at: null, reading_minutes: 3,
};

const entry = (show: string) => `
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { View as Article } from '${show}/Article.tsx';
import { View as ArticleList } from '${show}/ArticleList.tsx';
export const draw = (name, props) => renderToStaticMarkup(createElement(name === 'article' ? Article : ArticleList, props));
`;

const built = await build({
  stdin: { contents: entry(`${here}show`), resolveDir: here, loader: 'js' }, bundle: true, write: false, format: 'cjs', platform: 'node',
  jsx: 'automatic', logLevel: 'silent',
});
const loaded = { exports: {} as { draw: (name: string, props: unknown) => string } };
new Function('module', 'exports', 'require', built.outputFiles[0].text)(loaded, loaded.exports, createRequire(import.meta.url));
const { draw } = loaded.exports;

test('an article draws its words, sources, related and course; markup and unsafe links are text or dropped', () => {
  const html = draw('article', { article });
  for (const part of ['About it', 'Why', '>bold</strong>', 'href="https://example.com"', 'The short version', 'id="source-1"', 'Read next', 'href="/articles/b"', 'href="/courses/c"', 'January 2, 2026</time>', '3 min read', 'Cat']) assert.ok(html.includes(part), part);
  assert.ok(!html.includes('javascript:'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

// The opening tag of the link to `href`, with its classes.
const linkTo = (html: string, href: string) => html.match(new RegExp(`<a[^>]*href="${href}"[^>]*>`))?.[0] ?? '';

// A title names content, so it is never a Button: the list, the articles to read next and the course are link cards (the
// shared Card drawn as a link) with the title as a heading, held inside their column; a link in the words and a source's
// address wrap inside their column.
test('every title is a link card with its title as a heading, never a button, and no link makes a phone page wider than the screen', () => {
  const html = draw('article', { article });
  const list = draw('list', { heading: 'All articles', articles: [{ slug: 'x', title: 'A title much longer than a phone screen is wide', description: 'D', category: '', published_at: null }] });
  for (const [where, page, href, title] of [['related', html, '/articles/b', 'Next'], ['course', html, '/courses/c', 'See the course'], ['list', list, '/articles/x', 'A title much longer than a phone screen is wide']] as const) {
    const tag = linkTo(page, href);
    assert.ok(tag, `${where} link drawn`);
    assert.doesNotMatch(tag, /data-button-face/, `${where} title is not a button`);
    assert.match(tag, /\bglass-surface\b/, `${where} is a card`);
    assert.match(tag, /\bmax-w-full\b/, `${where} card is never wider than its column`);
    assert.match(tag, /focus-visible:outline-solid/, `${where} card shows the focus ring`);
    assert.match(page, new RegExp(`href="${href}"[^>]*>\\s*<h[23][^>]*>${title}</h[23]>`), `${where} title is a heading inside the link`);
  }
  for (const [where, tag] of [['words', linkTo(html, 'https://example.com')], ['source', linkTo(html, 'https://example.com/s')]]) {
    assert.ok(tag, `${where} link drawn`);
    assert.match(tag, /\bwhitespace-normal\b/, `${where} label may wrap`);
    assert.match(tag, /\bmax-w-full\b/, `${where} link is never wider than its column`);
  }
  assert.match(linkTo(html, 'https://example.com/s'), /overflow-wrap:anywhere/, 'an address may break anywhere');
});

// An article reads as an article: one column with its own stylesheet, the title as the page's one h1, each section heading
// an h2 in the body, a quote a blockquote, the short version an aside, and the picture a figure.
test('an article is laid out to be read: one h1, h2 section headings, a blockquote, the short version aside and the picture figure', () => {
  const html = draw('article', { article: { ...article, image: '/p.jpg' } });
  assert.match(html, /<style>[^<]*\.article-reading \{[^}]*max-width: 960px/);
  assert.doesNotMatch(html, /\.article-reading__figure \{[^}]*(transform|min\()/, 'the picture fills the same column as the words');
  assert.equal(html.match(/<h1/g)?.length, 1);
  // The look's Text draws an empty class on an element given none; the markup below reads past it.
  const bare = html.replace(/ class=""/g, '');
  assert.match(bare, /class="article-reading__body"><section><h2>Why<\/h2>/);
  assert.match(bare, /<blockquote><p>Said <strong>plainly<\/strong><\/p><\/blockquote>/);
  assert.match(bare, /<aside class="article-reading__summary" aria-label="The short version"><h2>The short version<\/h2>/);
  assert.match(bare, /<figure class="article-reading__figure"><img alt="" src="\/p.jpg"\/><\/figure>/);
});

test('a list card names its category and date under its description', () => {
  const html = draw('list', { heading: 'All articles', articles: [{ slug: 'x', title: 'T', description: 'D', category: 'Technique', published_at: '2026-12-02T15:00:00Z' }] });
  assert.ok(html.includes('Technique · December 2, 2026'));
  assert.match(html, /\.article-reading \{/);
});

// 8:49 PM CST on December 3 is already December 4 in UTC; the owner's day is the one the page names.
test('a published date is the day in the site owner\'s time zone, not the day in UTC', () => {
  const late = '2026-12-04T02:49:00Z';
  const list = (time_zone?: string) => draw('list', { heading: 'All articles', time_zone, articles: [{ slug: 'x', title: 'T', description: 'D', category: 'Technique', published_at: late }] });
  assert.ok(list('America/Chicago').includes('Technique · December 3, 2026'));
  assert.ok(list('UTC').includes('Technique · December 4, 2026'));
  assert.ok(list().includes('Technique · December 4, 2026'));
  assert.ok(list('Not/AZone').includes('Technique · December 4, 2026'));
  const html = draw('article', { article: { ...article, published_at: late }, time_zone: 'America/Chicago' });
  assert.ok(html.includes('December 3, 2026</time>') && html.includes('dateTime="2026-12-04T02:49:00Z"'));
});

test('a missing article draws only the not-found words', () => {
  assert.ok(draw('article', { article: null, not_found: 'Gone' }).includes('Gone'));
});

test('the list links each article and shows the empty words when there are none', () => {
  const html = draw('list', { heading: 'All articles', articles: [{ slug: 'x y', title: 'T', description: 'D', category: '', published_at: null }] });
  assert.ok(html.includes('href="/articles/x%20y"'));
  assert.ok(draw('list', { heading: 'All articles', articles: [], empty: 'Nothing yet' }).includes('Nothing yet'));
});
