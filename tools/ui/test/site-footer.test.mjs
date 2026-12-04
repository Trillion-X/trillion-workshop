// The site footer: one reading of its DATA (siteFooterEntries), two drawers (the React SiteFooter and document-page's
// footerHtml) that put the same words, addresses and classes in the same order, and the layout in a real browser: two
// columns across at 390 wide, the brand block beside three columns at 1440, the bottom bar under them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchChromium } from '../../../test-helpers/chromium.mjs';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';
import { documentBodyHtml } from '../show/document-page/document-page-html.mjs';
import { SITE_FOOTER_CSS, siteFooterEntries } from '../show/site-footer/site-footer-look.mjs';

const entry = new URL('./site-footer-as-view.tsx', import.meta.url).pathname;
const link = (label, href) => ({ label, href });
const footer = {
  brand: { name: 'The School', image: '/assets/mark.png', href: '/', width: 44, height: 44 },
  lines: ['Tennis you can see getting better.'],
  signup: { line: 'New here?', label: 'Start free', href: '/signup' },
  columns: [
    { heading: 'Learn', links: [link('Courses', '/courses'), link('Articles', '/articles'), link('A very long title of a course that has to wrap inside its column and never push it wider', '/courses/long')] },
    { heading: 'Programs', links: [link('Membership', '/programs/membership'), link('Private coaching', '/programs/private')] },
    { heading: 'About', links: [link('Story', '/story'), link('Questions', '/questions')] },
  ],
  legal: { text: '© 2026 The School', links: [link('Privacy', '/privacy'), link('Terms', '/terms')] },
};

// The markup reduced to what a reader meets: each element's class, address, picture, label and words, in order.
function skeleton(html) {
  return [...html.matchAll(/<(\w+)([^>]*)>|([^<]+)/g)].map(([, tag, attrs, words]) => {
    if (words !== undefined) return words.trim();
    const pick = name => attrs.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
    const classes = pick('class')?.split(/\s+/).filter(name => name.startsWith('site-footer')).join(' ');
    if (!classes) return '';
    return [tag, classes, pick('href'), pick('src'), pick('alt'), pick('aria-label')].filter(Boolean).join('|');
  }).filter(Boolean).join('\n');
}

const footerOnly = html => html.match(/<footer class="[^"]*site-footer[^>]*>.*<\/footer>/s)[0];

test('the footer DATA is read into a brand block, headed columns and a bottom bar; a part with no words is left out', () => {
  const entries = siteFooterEntries(footer);
  assert.equal(entries.brand.name, 'The School');
  assert.deepEqual(entries.columns.map(column => column.heading), ['Learn', 'Programs', 'About']);
  assert.equal(entries.legal.links.length, 2);
  const bare = siteFooterEntries({ links: [link('Privacy', '/privacy')], lines: ['Since 2020.'], columns: [{ heading: 'Empty', links: [] }] });
  assert.equal(bare.brand, null);
  assert.equal(bare.signup, null);
  assert.equal(bare.legal, null);
  assert.deepEqual(bare.columns, [{ heading: null, links: [{ label: 'Privacy', href: '/privacy' }] }]);
  assert.equal(siteFooterEntries({ columns: [{ links: [link('Bad', 'javascript:alert(1)')] }] }).columns[0].links[0].href, null);
});

test('the React footer and the server-sent footer show the same words, addresses and classes in the same order', async () => {
  const react = await renderAView(entry, { footer });
  const sent = documentBodyHtml({ footer });
  assert.equal(skeleton(footerOnly(react)), skeleton(footerOnly(sent)));
  assert.match(skeleton(footerOnly(sent)), /Start free/);
});

test('a footer with no words draws nothing in either drawer', async () => {
  assert.equal(await renderAView(entry, { footer: {} }), '');
  assert.doesNotMatch(documentBodyHtml({ footer: {} }), /site-footer/);
});

test('both footer drawers resolve the same typography and borders with their host page styles', async () => {
  const react = footerOnly(await renderAView(entry, { footer }));
  const sent = footerOnly(documentBodyHtml({ footer }));
  const common = `body{margin:0;font-family:sans-serif;--font-size-body:16px;--text-primary:#000;--text-secondary:#444;--border-primary:#bbb}`;
  const textUtilities = `[class~="text-[length:var(--font-size-body)]"]{font-size:var(--font-size-body)}[class~="text-[var(--text-primary)]"]{color:var(--text-primary)}`;
  const documentRoles = `body{--ink:var(--text-primary);--grey-strong:var(--text-secondary);--grey-soft:var(--border-primary)}`;
  const browser = await launchChromium();
  try {
    for (const width of [390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const measurements = [];
      for (const [markup, hostCss] of [[react, textUtilities], [sent, documentRoles]]) {
        await page.setContent(`<style>${common}${hostCss}${SITE_FOOTER_CSS}</style>${markup}`);
        measurements.push(await page.locator('.site-footer').evaluate(root => {
          const link = getComputedStyle(root.querySelector('.site-footer__link'));
          const legal = getComputedStyle(root.querySelector('.site-footer__legal-text'));
          const bar = getComputedStyle(root.querySelector('.site-footer__bar'));
          return [link.fontSize, link.color, legal.fontSize, legal.color, bar.borderTopWidth, bar.borderTopColor];
        }));
      }
      // One look for both drawers: the same type, the island's muted words and the same rule, whatever the host page wears.
      assert.deepEqual(measurements[0], measurements[1], `${width}px`);
      assert.deepEqual([measurements[0][0], measurements[0][2], measurements[0][4]], ['14px', '13px', '1px'], `${width}px`);
      await page.close();
    }
  } finally { await browser.close(); }
});

async function measure(width) {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.setContent(`<style>body{margin:0;font-family:sans-serif}${SITE_FOOTER_CSS}</style>${footerOnly(documentBodyHtml({ footer }))}`);
    return await page.evaluate(() => {
      const box = element => element.getBoundingClientRect();
      const columns = [...document.querySelectorAll('.site-footer__column')].map(box);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        columnLefts: [...new Set(columns.map(rect => Math.round(rect.left)))].length,
        columnTops: [...new Set(columns.map(rect => Math.round(rect.top)))].length,
        laterTops: [...new Set(columns.slice(1).map(rect => Math.round(rect.top)))].length,
        firstColumnTop: columns[0].top,
        laterTop: columns[1]?.top,
        brandTop: box(document.querySelector('.site-footer__brand')).top,
        brandRight: box(document.querySelector('.site-footer__brand')).right,
        firstColumnLeft: columns[0].left,
        barTop: box(document.querySelector('.site-footer__bar')).top,
        columnsBottom: box(document.querySelector('.site-footer__columns')).bottom,
        width: window.innerWidth,
      };
    });
  } finally { await browser.close(); }
}

test('at 390 wide the columns run two across and never push the page wider', async () => {
  const m = await measure(390);
  assert.equal(m.columnLefts, 2);
  assert.equal(m.columnTops, 2);
  assert.ok(m.scrollWidth <= m.width, `page ${m.scrollWidth} wider than ${m.width}`);
  assert.ok(m.barTop >= m.columnsBottom);
});

// The one footer look (Dec 3 2026): the first column's short links sit beside the brand block, and every
// other column runs in one row under them, above the bottom bar.
test('at 1440 wide the first column sits beside the brand block and the other columns run in one row under it, above the bottom bar', async () => {
  const m = await measure(1440);
  assert.ok(m.firstColumnLeft > m.brandRight, 'the first column is beside the brand block');
  assert.ok(Math.abs(m.firstColumnTop - m.brandTop) < 4, 'on the brand block\'s row');
  assert.equal(m.laterTops, 1, 'the other columns share one row');
  assert.ok(m.laterTop > m.firstColumnTop, 'under the first column');
  assert.ok(m.barTop >= m.columnsBottom);
});

// A site with few columns under the short links (three or fewer) gives each of them two tracks, so long titles are not
// squeezed into one narrow track; a site with many keeps one track each.
test('at 1440 wide a few columns under the short links take two tracks each', async () => {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<style>body{margin:0;font-family:sans-serif}${SITE_FOOTER_CSS}</style>${footerOnly(documentBodyHtml({ footer }))}`);
    const widths = await page.evaluate(() => [...document.querySelectorAll('.site-footer__column')].slice(1).map(c => c.getBoundingClientRect().width));
    for (const width of widths) assert.ok(width > 300, `a column ${width}px wide`);
  } finally { await browser.close(); }
});
