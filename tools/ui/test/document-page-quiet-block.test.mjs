import test from 'node:test';
import assert from 'node:assert/strict';
import { documentPageHtml } from '../show/document-page/document-page-html.mjs';

const article = { title: 'A title', lead: 'A lead.', byline: 'Published November 1, 2026', markdown: 'Words.\n\n> A quote.' };
const styleOf = (html) => html.match(/<style>([\s\S]*?)<\/style>/)[1];

test('a page that asks for no quiet block or link anchor is drawn exactly as before: no new class, rule or id', () => {
  const html = documentPageHtml({ article, blocks: [{ heading: 'More', links: [{ title: 'One', href: '/one', detail: 'Detail' }] }] });
  assert.match(html, /<main class="doc-main">/);
  assert.equal(styleOf(html).includes('doc-block--quiet'), false);
  assert.match(html, /<li class="doc-links-item"><a class="doc-links-title" href="\/one">One<\/a>/);
});

test('a quiet block is drawn in small type with its look sent only with it, and a link may carry its own anchor', () => {
  const html = documentPageHtml({ article, blocks: [{ tone: 'quiet', heading: 'Sources', links: [{ id: 'source-1', title: 'A study', href: 'https://example.test/s', detail: 'Journal.' }, { id: '"><script>', title: 'Bad id', href: '/b' }] }] });
  assert.match(html, /<section class="doc-block doc-block--quiet"><h2 class="doc-h2" id="sources">Sources<\/h2>/);
  assert.match(html, /<li class="doc-links-item" id="source-1"><a class="doc-links-title" href="https:\/\/example\.test\/s">A study<\/a><span class="doc-links-detail">Journal\.<\/span><\/li>/);
  assert.match(html, /<li class="doc-links-item" id="script">/, 'an id is made an anchor word, never written as given');
  const style = styleOf(html);
  assert.match(style, /\.doc-block\.doc-block--quiet\{font-size:\.875rem;line-height:1\.6;color:var\(--words-secondary, var\(--grey-strong\)\)\}/);
});

test('the layer diagram\'s look is still sent only with a page that draws one', () => {
  const without = documentPageHtml({ article });
  assert.equal(styleOf(without).includes('.layer-diagram'), false);
});
