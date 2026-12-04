import test from 'node:test';
import assert from 'node:assert/strict';
import { courseBlock, articleIndexParts, articlePageParts, articleShelves, bylineOf, DEFAULT_ORDER, readingMinutes, relatedArticles, signupBlock, withoutDeadLinks } from '../do-work/article-pages.mjs';
import { SIGNUP, WORDS } from './site-words.mjs';

const article = (slug, more = {}) => ({ slug, title: `Title ${slug}`, description: `About ${slug}.`, markdown: `Words of ${slug}.`, published_at: '2026-11-20T10:00:00Z', ...more });
const ALL = [
  article('a', { shelf: 'Decisions', meaning: [1, 0, 0], picture: { src: '/a.png', alt: 'A', width: 1200, height: 630 } }),
  article('b', { shelf: 'Decisions', meaning: [0.9, 0.1, 0] }),
  article('c', { shelf: 'Tools', meaning: [0, 1, 0] }),
  article('d', { meaning: [0, 0, 1] }),
  article('e', { meaning: [0.5, 0.5, 0] }),
  article('f'),
];
const page = (one, options = {}) => articlePageParts({ article: one, articles: ALL, url: `https://example.test/articles/${one.slug}`, words: WORDS, ...options });
const headings = (blocks) => blocks.map((block) => block.heading ?? null);

test('the index is the site\'s heading and lead, then shelves as filters and every article as a card, then the sign-up offer', () => {
  const parts = articleIndexParts({ articles: ALL, words: WORDS, signup: SIGNUP });
  assert.deepEqual(parts.article, { title: WORDS.index_title, lead: WORDS.index_lead, markdown: '' });
  const [grid, signup] = parts.blocks;
  assert.equal(grid.filters.label, WORDS.shelves_label);
  assert.deepEqual(grid.filters.items.map((item) => [item.label, item.href, item.current, item.count]), [
    [WORDS.all_label, '/articles', true, 6], ['Decisions', '/articles?shelf=decisions', false, 2], ['Tools', '/articles?shelf=tools', false, 1],
  ]);
  assert.equal(grid.cards.length, 6);
  assert.deepEqual(grid.cards[0], { title: 'Title a', href: '/articles/a', detail: 'About a.', meta: 'November 20, 2026 · Decisions', image: { src: '/a.png', alt: 'A', width: 1200, height: 630 } });
  assert.equal(grid.cards[1].image, null, 'a card without a picture names none');
  assert.equal(grid.cards[3].meta, 'November 20, 2026', 'a card with no shelf names only its date');
  assert.equal(signup.heading, SIGNUP.heading);
});

test('the index narrows to an asked shelf, shows all for an unknown one, and has no filters or offer when there are none', () => {
  const narrowed = articleIndexParts({ articles: ALL, shelf: 'decisions', words: WORDS });
  assert.equal(narrowed.shelf.label, 'Decisions');
  assert.deepEqual(narrowed.blocks[0].cards.map((card) => card.href), ['/articles/a', '/articles/b']);
  assert.equal(narrowed.blocks[0].cards[0].meta, 'November 20, 2026', 'inside a shelf a card does not repeat it');
  assert.equal(narrowed.blocks[0].filters.items.find((item) => item.current).label, 'Decisions');
  assert.equal(narrowed.blocks.length, 1, 'no signup words: no offer');
  const unknown = articleIndexParts({ articles: ALL, shelf: 'nope', words: WORDS });
  assert.equal(unknown.shelf, null);
  assert.equal(unknown.blocks[0].cards.length, 6);
  const unshelved = articleIndexParts({ articles: [article('x'), article('y')], words: WORDS });
  assert.equal(unshelved.blocks[0].filters, null);
  assert.deepEqual(articleShelves([article('x')]), []);
});

test('an article page is its title, lead, byline, body, contents rail and share row, with the site\'s words', () => {
  const parts = page(ALL[0]);
  assert.deepEqual(parts.article, {
    title: 'Title a', lead: 'About a.', byline: 'Published November 20, 2026 · 1 min read', markdown: 'Words of a.', toc: true,
    share: { url: 'https://example.test/articles/a', text: 'Title a' },
    image: { src: '/a.png', alt: 'A', width: 1200, height: 630 },
  }, 'the article carries its own picture');
  const labelled = page(ALL[0], { words: { ...WORDS, contents_label: 'In this article' } });
  assert.equal(labelled.article.contents_label, 'In this article');
});

test('the byline names the category first, the date after the site\'s prefix and the minutes only when the site words them', () => {
  const words = { ...WORDS, byline_prefix: undefined };
  assert.equal(bylineOf(article('x', { category: 'Serve' }), words), 'Serve · November 20, 2026 · 1 min read');
  assert.equal(bylineOf(article('x'), { ...WORDS, reading_time: undefined }), 'Published November 20, 2026');
  assert.equal(bylineOf(article('x', { published_at: null }), WORDS), '1 min read');
  assert.equal(readingMinutes({ words: 920 }), 4, 'a stored count is used');
  assert.equal(readingMinutes({ words: 0, markdown: 'many '.repeat(900) }), 1, 'a stored count of 0 is still the count');
  assert.equal(readingMinutes({ markdown: 'word '.repeat(460), short_version: ['two words'] }), 2, 'else the words are counted');
});

test('a link to an article that is not live reads as its words; a live one stays a link', () => {
  const live = new Set(['here']);
  assert.equal(withoutDeadLinks('See [this](/articles/here) and [that](/articles/gone).', live), 'See [this](/articles/here) and that.');
  assert.equal(withoutDeadLinks('See [that](/guides/gone).', live, '/guides'), 'See that.');
  assert.equal(page(article('x', { markdown: '[a](/articles/a) [z](/articles/zzz)' })).article.markdown, '[a](/articles/a) z');
});

test('related articles are the row\'s own list in its order, else the nearest four by meaning; an empty list shows none', () => {
  assert.deepEqual(relatedArticles(ALL, article('x', { related: ['c', 'missing', 'x', 'a'] })).map((a) => a.slug), ['c', 'a']);
  assert.deepEqual(relatedArticles(ALL, ALL[0]).map((a) => a.slug), ['b', 'e', 'c', 'd']);
  assert.deepEqual(relatedArticles(ALL, article('x', { related: [] })), []);
  const parts = page(article('x', { related: ['b'] }));
  const block = parts.blocks.find((one) => one.heading === WORDS.related_heading);
  assert.deepEqual(block.cards, [{ title: 'Title b', href: '/articles/b', detail: 'About b.', meta: 'November 20, 2026 · Decisions', image: null }]);
  const pictured = page(article('x', { related: ['a'] })).blocks[0].cards[0];
  assert.deepEqual(pictured.image, { src: '/a.png', alt: 'A', width: 1200, height: 630 }, 'a related card shows its article\'s own picture');
  assert.equal(page(article('x', { related: [] })).blocks.some((one) => one.heading === WORDS.related_heading), false);
});

test('every block an article can have, present: short version, sources, questions, signup, related and course, in order', () => {
  const full = article('x', {
    short_version: ['First point.', 'Second point.'],
    sources: [{ n: 1, title: 'A study', label: 'Journal, 2024', excerpt: 'It held.', href: 'https://example.test/study' }, { n: 2, title: 'A book', label: 'Press', excerpt: '', href: '' }],
    questions: [{ question: 'Why?', answer: 'Because.' }],
    related: ['a'],
    course: { title: 'The course', href: '/courses/the-course', cta: 'Learn it step by step.' },
  });
  const { blocks } = page(full, { signup: SIGNUP });
  assert.deepEqual(headings(blocks), [WORDS.short_version_heading, WORDS.sources_heading, WORDS.questions_heading, SIGNUP.heading, WORDS.related_heading, WORDS.course_heading]);
  const [short, sources, questions, signup, , course] = blocks;
  assert.equal(short.tone, 'callout');
  assert.equal(short.markdown, '- First point.\n- Second point.');
  assert.equal(sources.tone, 'quiet');
  assert.deepEqual(sources.links, [
    { id: 'source-1', title: 'A study', href: 'https://example.test/study', detail: 'Journal, 2024. “It held.”' },
    { id: 'source-2', title: 'A book', href: '', detail: 'Press' },
  ]);
  assert.equal(questions.markdown, '### Why?\n\nBecause.');
  assert.equal(signup.form.fields.find((field) => field.name === 'source').value, '/articles/x');
  assert.deepEqual(course, { heading: WORDS.course_heading, markdown: 'Learn it step by step.', links: [{ title: 'The course', href: '/courses/the-course' }] });
});

test('every block an article can have, absent: an article with none of them has no blocks', () => {
  assert.deepEqual(page(article('x', { related: [] })).blocks, []);
  assert.deepEqual(page(article('x', { related: [], course: { title: 'No address' } })).blocks, [], 'a course with no address is no card');
});

test('a site orders the blocks and adds its own by name; a word left out leaves out the heading, not the block', () => {
  const mine = { heading: 'Make it yours' };
  const { blocks } = page(article('x', { questions: [{ question: 'Q', answer: 'A' }], related: ['a'] }), {
    signup: SIGNUP, order: ['mine', 'questions', 'signup', 'related', 'later'], blocks: { mine, later: { heading: 'Later' } },
  });
  assert.deepEqual(headings(blocks), ['Make it yours', WORDS.questions_heading, SIGNUP.heading, WORDS.related_heading, 'Later']);
  const unworded = page(article('x', { questions: [{ question: 'Q', answer: 'A' }], related: [] }), { words: { ...WORDS, questions_heading: undefined } });
  assert.equal(unworded.blocks.length, 1);
  assert.equal(unworded.blocks[0].heading, undefined);
  assert.deepEqual(DEFAULT_ORDER, ['short-version', 'sources', 'questions', 'signup', 'related', 'course']);
});

test('the sign-up block carries the site\'s words, its trap field only when the site names one, and the page it came from last', () => {
  const block = signupBlock(SIGNUP, '/articles/x');
  assert.equal(block.tone, 'callout');
  assert.deepEqual(block.form.fields.map((field) => field.name), ['email', 'website', 'source']);
  assert.equal(block.form.fields[0].placeholder, SIGNUP.email_placeholder);
  const bare = signupBlock({ ...SIGNUP, trap_field: undefined }, '/subscribe', { bare: true, email: 'typed@example.test' });
  assert.equal(bare.heading, undefined);
  assert.deepEqual(bare.form.fields.map((field) => field.name), ['email', 'source']);
  assert.equal(bare.form.fields[0].value, 'typed@example.test');
});

test('the sign-up block with an offer is a lead magnet: the offer\'s heading, what the reader gets and its button, the same form', () => {
  const offer = { heading: 'Five free lessons', markdown: 'Start today.', gets: ['Lesson 1: the grip', 'Lesson 2: the stance'], button: 'Send me the lessons' };
  const block = signupBlock({ ...SIGNUP, offer }, '/articles/x');
  assert.equal(block.heading, 'Five free lessons');
  assert.equal(block.markdown, 'Start today.\n\n- Lesson 1: the grip\n- Lesson 2: the stance');
  assert.equal(block.form.submit_label, 'Send me the lessons');
  assert.equal(block.form.note, SIGNUP.note);
  assert.deepEqual(block.form.fields.map((field) => field.name), ['email', 'website', 'source']);
  const plain = signupBlock(SIGNUP, '/articles/x');
  assert.equal(plain.heading, SIGNUP.heading);
  assert.equal(plain.form.submit_label, SIGNUP.submit_label);
  const onlyGets = signupBlock({ ...SIGNUP, offer: { heading: 'Free', gets: ['One'] } }, '/x');
  assert.equal(onlyGets.markdown, '- One');
  assert.equal(onlyGets.form.submit_label, SIGNUP.submit_label, 'an offer with no button keeps the form\'s');
});

test('a source\'s preview data rides on its item under its own anchor, for an inline cite; a source without one carries none', () => {
  const preview = { title: 'The grip', excerpt: 'Hold it loose.', preview_url: '/previews/grip-15s.mp4', thumbnail_url: '/previews/grip.jpg' };
  const { blocks } = page(article('x', { related: [], markdown: 'Hold it loose [1](#source-1).', sources: [{ n: 1, title: 'Lesson', label: 'Video lessons', excerpt: '', href: '/lessons/grip', preview }, { n: 2, title: 'Book', label: 'Press', excerpt: '', href: '' }] }));
  assert.deepEqual(blocks[0].links[0], { id: 'source-1', title: 'Lesson', href: '/lessons/grip', detail: 'Video lessons', preview });
  assert.equal('preview' in blocks[0].links[1], false);
});

test('a source naming a cited passage carries it, and the document page draws its title and each body link to it as the passage marker', async () => {
  const { documentPageHtml } = await import('../../ui/show/document-page/document-page-html.mjs');
  const passage = 'record:lesson-passage:transcript:grip-03@254';
  const parts = page(article('x', { related: [], markdown: 'The racket [points at zero degrees](#source-1).', sources: [{ n: 1, title: 'Over-Rotation Error', label: 'Video lessons', excerpt: '', href: '/courses/diag', passage }, { n: 2, title: 'Book', label: 'Press', excerpt: '', href: '' }] }));
  assert.equal(parts.blocks[0].links[0].passage, passage);
  assert.equal('passage' in parts.blocks[0].links[1], false);
  const html = documentPageHtml({ article: parts.article, blocks: parts.blocks });
  assert.ok(html.includes(`<a class="doc-link source-citation__trigger" data-passage="${passage}" href="#source-1">points at zero degrees</a>`));
  assert.ok(html.includes(`<a class="doc-links-title source-citation__trigger" data-passage="${passage}" href="/courses/diag">Over-Rotation Error</a>`));
  assert.match(html, /<script data-cited-path="\/target\/cited-video">/);
});

test('related articles are drawn from each related article\'s own row, so a stored copy of its title or words is never shown', () => {
  const { blocks } = page(article('x', { related: ['b'] }), { articles: ALL.map((a) => (a.slug === 'b' ? { ...a, title: 'New title of b', description: 'New words.' } : a)) });
  assert.deepEqual(blocks[0].cards.map((card) => [card.title, card.detail]), [['New title of b', 'New words.']]);
});

test('the course an article points to is a link, or a picture card with a price line and a button when the site gives them', () => {
  const link = courseBlock({ title: 'Serve', href: '/courses/serve', cta: 'Build a serve' }, 'Go further');
  assert.deepEqual(link.links, [{ title: 'Serve', href: '/courses/serve' }]);
  assert.equal(link.cards, undefined);
  const card = courseBlock({ title: 'Serve', href: '/courses/serve', cta: 'Build a serve', image: '/still.jpg', detail: 'Six lessons', meta: 'From $19 a month', button: 'See the course' }, 'Go further');
  assert.deepEqual(card.cards, [{ title: 'Serve', href: '/courses/serve', detail: 'Six lessons', meta: 'From $19 a month', image: { src: '/still.jpg' } }]);
  assert.deepEqual(card.action, { href: '/courses/serve', label: 'See the course' });
  assert.equal(card.links, undefined);
});

test('a site with no course heading gets the article\'s words as the course block\'s heading, not a line above a heading-less card', () => {
  const block = courseBlock({ title: 'Serve', href: '/courses/serve', cta: 'Build a serve', image: '/still.jpg' }, undefined);
  assert.equal(block.heading, 'Build a serve');
  assert.equal(block.markdown, undefined);
});
