import test from 'node:test';
import assert from 'node:assert/strict';
import { documentPageHtml } from '../show/document-page/document-page-html.mjs';

const article = { title: 'A title', lead: 'A lead.', byline: 'Published November 1, 2026', markdown: 'Words.\n\n> A quote.' };
const styleOf = (html) => html.match(/<style>([\s\S]*?)<\/style>/)[1];

test('a page that asks for no reading column, quiet block or link anchor is drawn exactly as before: no new class, rule or id', () => {
  const html = documentPageHtml({ article, blocks: [{ heading: 'More', links: [{ title: 'One', href: '/one', detail: 'Detail' }] }] });
  assert.match(html, /<main class="doc-main">/);
  assert.equal(styleOf(html).includes('doc-main--reading'), false);
  assert.equal(styleOf(html).includes('doc-block--quiet'), false);
  assert.match(html, /<li class="doc-links-item"><a class="doc-links-title" href="\/one">One<\/a>/);
});

test('the reading column sets the main column and sends its look, a quote card and a smaller callout, with every colour a role token', () => {
  const html = documentPageHtml({ article, reading_column: true, blocks: [{ tone: 'callout', heading: 'The short version', markdown: '- One' }] });
  assert.match(html, /<main class="doc-main doc-main--reading">/);
  const style = styleOf(html);
  assert.match(style, /\.doc-main--reading\{max-width:680px;padding:40px 16px 72px;overflow-wrap:anywhere\}/);
  assert.match(style, /\.doc-main--reading \.doc-quote\{margin:1\.6em 0;padding:20px 24px;/);
  assert.match(style, /\.doc-main--reading \.doc-byline\{[^}]*border-top:1px solid var\(--grey-soft\)/);
  assert.match(style, /\.doc-main--reading \.doc-block--callout\{margin-top:2\.25em;padding:20px 24px 4px/);
  assert.match(style, /@media \(min-width:768px\)\{\n\.doc-main--reading\{padding:64px 24px 96px\}/);
  const reading = style.slice(style.indexOf('.doc-main--reading{'));
  assert.equal(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(reading), false, 'the reading look names no colour value');
  assert.match(html, /<blockquote class="doc-quote">A quote\.<\/blockquote>/);
});

test('a quiet block is drawn in small type with its look sent only with it, and a link may carry its own anchor', () => {
  const html = documentPageHtml({ article, blocks: [{ tone: 'quiet', heading: 'Sources', links: [{ id: 'source-1', title: 'A study', href: 'https://example.test/s', detail: 'Journal.' }, { id: '"><script>', title: 'Bad id', href: '/b' }] }] });
  assert.match(html, /<section class="doc-block doc-block--quiet"><h2 class="doc-h2" id="sources">Sources<\/h2>/);
  assert.match(html, /<li class="doc-links-item" id="source-1"><a class="doc-links-title" href="https:\/\/example\.test\/s">A study<\/a><span class="doc-links-detail">Journal\.<\/span><\/li>/);
  assert.match(html, /<li class="doc-links-item" id="script">/, 'an id is made an anchor word, never written as given');
  const style = styleOf(html);
  assert.match(style, /\.doc-block\.doc-block--quiet\{font-size:\.875rem;line-height:1\.6;color:var\(--words-secondary, var\(--grey-strong\)\)\}/);
  assert.equal(style.includes('.doc-main--reading{'), false);
});

test('the layer diagram\'s look is still sent only with a page that draws one', () => {
  const without = documentPageHtml({ article });
  assert.equal(styleOf(without).includes('.layer-diagram'), false);
});
