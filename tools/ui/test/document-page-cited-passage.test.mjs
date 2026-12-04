// tools/ui/test/document-page-cited-passage.test.mjs: a cited passage on a document page (document-page-html.mjs) and its
// card without React (source-citation/cited-passage-card.mjs). A source link naming a `passage` is drawn as the passage's
// marker, as is every link in the article's words to that source's anchor; only a page with a marker carries the card's look
// and script; the card asks the host once per passage, draws a preview locked, and plays only the host's own media address.
import test from 'node:test';
import assert from 'node:assert/strict';
import { citedPassages, documentPageHtml, markdownHtml } from '../show/document-page/document-page-html.mjs';
import { CITED_PASSAGE_CSS, CITED_PASSAGE_SCRIPT } from '../show/source-citation/cited-passage-card.mjs';

const PASSAGE = 'record:lesson-passage:transcript:grip-03@254';
const sources = (passage = PASSAGE) => ({ tone: 'quiet', heading: 'Sources', links: [
  { id: 'source-1', title: 'Over-Rotation Error', href: '/courses/diag', detail: 'Lesson 3.', passage },
  { id: 'source-2', title: 'A study', href: 'https://example.test/s', detail: 'Journal.' },
] });
const article = { title: 'A title', markdown: 'The racket [points at zero degrees](#source-1) and [the study](#source-2) agrees.' };
const styleOf = (html) => html.match(/<style>([\s\S]*?)<\/style>/)[1];

test('a source naming a passage, and each body link to its anchor, is the passage marker; other links are unchanged', () => {
  const html = documentPageHtml({ article, blocks: [sources()] });
  assert.ok(html.includes(`<a class="doc-link source-citation__trigger" data-passage="${PASSAGE}" href="#source-1">points at zero degrees</a>`));
  assert.ok(html.includes(`<a class="doc-links-title source-citation__trigger" data-passage="${PASSAGE}" href="/courses/diag">Over-Rotation Error</a>`));
  assert.ok(html.includes('<a class="doc-link" href="#source-2">the study</a>'), 'a source with no passage stays a plain link');
  assert.ok(html.includes('<a class="doc-links-title" href="https://example.test/s">A study</a>'));
});

test('only a page with a marker carries the card script and look, asking /target/cited-video unless the page names a path', () => {
  const plain = documentPageHtml({ article, blocks: [sources(null)] });
  assert.equal(plain.includes('data-passage'), false);
  assert.equal(plain.includes('source-citation__panel'), false, 'no card look');
  assert.equal(plain.includes('data-cited-path'), false, 'no card script');
  const cited = documentPageHtml({ article, blocks: [sources()] });
  assert.match(cited, /<script data-cited-path="\/target\/cited-video">\(\(\)=>\{/);
  assert.ok(styleOf(cited).includes('.source-citation__panel{'));
  assert.match(documentPageHtml({ article, blocks: [sources()], cited_path: '/answers/cite' }), /<script data-cited-path="\/answers\/cite">/);
  assert.match(documentPageHtml({ article, blocks: [sources()], cited_path: '/\\evil.example/x' }), /<script data-cited-path="\/target\/cited-video">/);
  assert.match(documentPageHtml({ article, blocks: [sources()], cited_path: '//evil.example/x' }), /<script data-cited-path="\/target\/cited-video">/);
  assert.match(documentPageHtml({ article, blocks: [sources()], cited_path: 'https://evil.example/x' }), /<script data-cited-path="\/target\/cited-video">/);
});

test('a passage id is escaped, and one too long or empty names no passage', () => {
  const html = documentPageHtml({ article, blocks: [sources('"><script>alert(1)</script>')] });
  assert.equal(html.includes('<script>alert(1)'), false);
  assert.ok(html.includes('data-passage="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"'));
  assert.equal(citedPassages([sources('x'.repeat(301))]).size, 0);
  assert.equal(citedPassages([sources('  ')]).size, 0);
  assert.deepEqual([...citedPassages([sources()])], [['source-1', PASSAGE]]);
  assert.equal(markdownHtml('[a](#source-1)'), '<p class="doc-p"><a class="doc-link" href="#source-1">a</a></p>', 'no cites given: a plain link');
});

test('the card look names no colour value: the accent is var(--accent-primary), the rest are the page\'s role tokens', () => {
  assert.equal(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|\b(?:white|black)\b/i.test(CITED_PASSAGE_CSS), false);
  assert.match(CITED_PASSAGE_CSS, /\.source-citation__trigger\{color:var\(--accent-primary\)/);
});

// A small stand-in for the browser: enough of the DOM for the card script, which uses only createElement, textContent,
// attributes, dataset, class names, append / replaceWith / replaceChildren / remove, and events.
function page(markers) {
  class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.parentElement = null; this.dataset = {}; this.attributes = {}; this.listeners = {}; this.className = ''; this.text = ''; }
    get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); }
    set textContent(value) { this.text = value; this.children = []; }
    get childNodes() { return this.children; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    append(...nodes) { for (const node of nodes) { node.parentElement?.children.splice(node.parentElement.children.indexOf(node), 1); node.parentElement = this; this.children.push(node); } }
    replaceChildren(...nodes) { this.children = []; this.text = ''; this.append(...nodes); }
    replaceWith(node) { const at = this.parentElement.children.indexOf(this); node.parentElement = this.parentElement; this.parentElement.children[at] = node; this.parentElement = null; }
    remove() { if (this.parentElement) { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; } }
    contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
    addEventListener(name, listener) { (this.listeners[name] ??= []).push(listener); }
    fire(name, event = {}) { let prevented = false; for (const listener of this.listeners[name] ?? []) listener({ target: this, preventDefault: () => { prevented = true; }, ...event }); return prevented; }
    focus() { this.focused = true; this.fire('focus'); }
    all() { return [this, ...this.children.flatMap((child) => child.all())]; }
    find(className) { return this.all().find((node) => node.className.split(' ').includes(className)) ?? null; }
  }
  const body = new Node('body');
  const links = markers.map(({ passage, words }) => { const a = new Node('a'); a.className = 'doc-link source-citation__trigger'; a.dataset.passage = passage; a.text = words; a.href = '#source-1'; body.append(a); return a; });
  const document = new Node('document');
  document.currentScript = Object.assign(new Node('script'), { dataset: { citedPath: '/target/cited-video' } });
  document.createElement = (tag) => new Node(tag);
  document.querySelectorAll = () => links;
  const asked = [];
  return { body, links, document, asked, fetchFor: (answer) => async (address) => { asked.push(address); return { ok: true, json: async () => answer }; } };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const WORDS = { play: 'Play', close: 'Close', sign_in: 'Sign in', sign_up: 'Create an account', full_note: 'The whole lesson', plans_title: 'In these plans', locked_title: 'Sign in to see the rest', preview_note: 'A short preview' };
const run = (dom, answer) => new Function('document', 'fetch', 'URLSearchParams', 'URL', CITED_PASSAGE_SCRIPT)(dom.document, dom.fetchFor(answer), URLSearchParams, URL);

test('a preview is drawn locked with its actions, no play and no player, even when an answer wrongly holds an embed', async () => {
  const dom = page([{ passage: PASSAGE, words: 'points at zero degrees' }]);
  run(dom, { access: 'preview', title: 'Over-Rotation Error', course: 'Diagnostics', excerpt: 'pointing at zero', start_s: 254, still: '/target/video-still?passage=p', preview_seconds: 15, embed: 'https://www.youtube-nocookie.com/embed/abcdefghijk', sign_in: '/sign-in?next=%2Fa', sign_up: '/sign-up?next=%2Fa', plans: [], words: WORDS });
  const [marker] = dom.links;
  assert.equal(marker.parentElement.className, 'source-citation', 'the marker is wrapped in the card host');
  marker.parentElement.fire('mouseenter');
  await settle();
  const panel = marker.parentElement.find('source-citation__panel');
  assert.ok(panel, 'hovering opens the card');
  assert.equal(marker.getAttribute('aria-expanded'), 'true');
  assert.ok(panel.find('source-citation__still--locked'));
  assert.equal(panel.find('source-citation__play'), null, 'no play');
  assert.equal(panel.all().some((node) => node.tagName === 'IFRAME'), false, 'no player');
  assert.equal(panel.all().some((node) => /youtube|abcdefghijk/.test(node.src ?? '') || /youtube|abcdefghijk/.test(node.href ?? '')), false, 'the embed is never set anywhere');
  assert.equal(panel.find('source-citation__locked-title').textContent, 'Sign in to see the rest');
  assert.deepEqual(panel.all().filter((node) => node.className.split(' ').includes('source-citation__action')).map((node) => [node.textContent, node.href]), [['Sign in', '/sign-in?next=%2Fa'], ['Create an account', '/sign-up?next=%2Fa']]);
  assert.equal(panel.find('source-citation__thumbnail').src, '/target/video-still?passage=p');
  assert.equal(panel.find('source-citation__time').textContent, '4:14');
  marker.parentElement.fire('mouseleave');
  assert.ok(marker.parentElement.find('source-citation__panel'), 'the pointer has time to cross the gap');
  marker.parentElement.fire('mouseenter');
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.ok(marker.parentElement.find('source-citation__panel'), 'entering the host again keeps the card open');
  marker.parentElement.fire('mouseleave');
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(marker.parentElement.find('source-citation__panel'), null, 'leaving closes a card opened by hovering');
});

test('a person the host lets watch gets a play link that plays the host\'s media address in the card, never an embed; the answer is asked once', async () => {
  const dom = page([{ passage: PASSAGE, words: 'points' }]);
  run(dom, { access: 'full', title: 'Over-Rotation Error', start_s: 254, still: '/s', preview_seconds: 15, media: '/target/video?passage=k', media_start_s: 254, embed: 'https://www.youtube-nocookie.com/embed/abcdefghijk?start=254', sign_in: null, sign_up: null, plans: [], words: WORDS });
  const [marker] = dom.links;
  assert.equal(marker.fire('click'), true, 'a tap is the card, not a jump');
  await settle();
  const panel = marker.parentElement.find('source-citation__panel');
  assert.equal(panel.find('source-citation__locked'), null);
  assert.equal(panel.find('source-citation__preview-note').textContent, 'The whole lesson');
  const play = panel.find('source-citation__play');
  assert.equal(play.textContent, 'Play');
  play.fire('click');
  assert.equal(panel.all().some((node) => node.tagName === 'IFRAME'), false, 'no frame is drawn');
  const video = panel.all().find((node) => node.tagName === 'VIDEO');
  assert.equal(video.src, '/target/video?passage=k#t=254');
  assert.equal(panel.all().some((node) => /youtube|abcdefghijk/.test(node.src ?? '') || /youtube|abcdefghijk/.test(node.href ?? '')), false, 'an embed in the answer is never set');
  marker.parentElement.fire('mouseleave');
  assert.ok(marker.parentElement.find('source-citation__panel'), 'a tapped card stays open when the pointer leaves');
  marker.fire('click');
  assert.equal(marker.parentElement.find('source-citation__panel'), null, 'a second tap closes it');
  marker.fire('focus');
  await settle();
  assert.deepEqual(dom.asked, [`/target/cited-video?passage=${encodeURIComponent(PASSAGE)}`], 'asked once per passage');
  dom.document.fire('keydown', { key: 'Escape' });
  assert.equal(marker.parentElement.find('source-citation__panel'), null);
  assert.equal(marker.focused, true, 'Escape returns focus without reopening the panel');
});

test('a member without access gets the plans; an address that is not this site or https is never set', async () => {
  const dom = page([{ passage: PASSAGE, words: 'points' }]);
  run(dom, { access: 'preview', title: 'T', start_s: 0, still: 'javascript:alert(1)', preview_seconds: 15, sign_in: null, sign_up: null,
    plans: [{ label: 'Membership', price_text: '$99 /month', href: '/#pricing' }, { label: 'Bad', price_text: '$1', href: 'javascript:alert(1)' }], words: WORDS });
  const [marker] = dom.links;
  marker.fire('focus');
  await settle();
  const panel = marker.parentElement.find('source-citation__panel');
  assert.equal(panel.find('source-citation__thumbnail'), null, 'an unsafe still is not drawn');
  assert.deepEqual(panel.all().filter((node) => node.className.split(' ').includes('source-citation__action')).map((node) => [node.textContent, node.href]), [['Membership · $99 /month', '/#pricing']]);
  assert.equal(panel.find('source-citation__plans').find('source-citation__label').textContent, 'In these plans');
});
