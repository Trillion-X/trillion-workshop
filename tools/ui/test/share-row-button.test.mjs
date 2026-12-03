import assert from 'node:assert/strict';
import test from 'node:test';
import { launchChromium } from '../../../test-helpers/chromium.mjs';
import { buttonFaceCss } from '../show/button/button-face-css.mjs';
import { documentPageHtml } from '../show/document-page/document-page-html.mjs';

const share = { url: 'https://example.test/articles/a?first=one&second=two', text: 'A shareable article' };
const article = { title: share.text, markdown: 'A page with a share row.', share };
const blocks = [{ heading: 'Also share this section', share: { ...share, compact: true } }];
const header = { brand: { name: 'Example' }, button_face: true };
const lookCss = ':root{--button-primary-bg:#476f8b;--button-primary-text:#fff;--button-secondary-bg:#e9f2f9;--button-secondary-text:#141c24;--radius-control:13px}';

test('the document applies shared Button roles to full and compact share rows only when it has the face sheet', () => {
  const marked = documentPageHtml({ article, blocks, header });
  const legacy = documentPageHtml({ article, blocks });
  for (const [role, count] of [['primary', 2], ['secondary', 6]]) {
    assert.equal((marked.match(new RegExp(`data-button-face="${role}"`, 'g')) ?? []).length, count);
  }
  assert.doesNotMatch(legacy, /data-button-face="/);
  assert.match(marked, /data-share-native aria-label="More ways to share"[^>]* hidden>/);
  assert.match(marked, /target="_blank" rel="noopener noreferrer" aria-label="Post on X"/);
  assert.match(marked, /<span class="share-row__copy-label" aria-live="polite">Copy link<\/span>/);
});

test('shared share controls keep their touch layout, tokens and actions', async () => {
  const browser = await launchChromium();
  try {
    const face = await buttonFaceCss({ lookCss });
    const pageHtml = documentPageHtml({ article, blocks, header, stylesheets: ['/button.css'] });
    for (const phone of [false, true]) {
      const context = await browser.newContext({
        viewport: { width: phone ? 390 : 1440, height: 900 },
        isMobile: phone,
        hasTouch: phone,
        reducedMotion: 'reduce',
      });
      await context.route('https://example.test/article', route => route.fulfill({ contentType: 'text/html', body: pageHtml }));
      await context.route('https://example.test/button.css', route => route.fulfill({ contentType: 'text/css', body: face }));
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: async url => { document.body.dataset.clipboardProof = url; } },
        });
        Object.defineProperty(navigator, 'share', {
          value: async ({ title, text, url }) => {
            document.body.dataset.shareProof = JSON.stringify({ title, text, url });
          },
        });
      });
      const page = await context.newPage();
      await page.goto('https://example.test/article');
      const rows = page.locator('[data-share-row]');
      assert.equal(await rows.count(), 2);
      for (const [at, height] of [[0, 44], [1, 36]]) {
        const row = rows.nth(at);
        const copy = row.getByRole('button', { name: 'Copy link' });
        const icon = row.getByRole('link', { name: 'Share on LinkedIn' });
        const measure = element => element.evaluate(control => {
          const css = getComputedStyle(control);
          return { height: control.getBoundingClientRect().height, radius: css.borderTopLeftRadius, fill: css.backgroundColor };
        });
        assert.deepEqual(await measure(copy), { height, radius: '13px', fill: 'rgb(71, 111, 139)' });
        assert.deepEqual(await measure(icon), { height, radius: '13px', fill: 'rgb(233, 242, 249)' });
        assert.equal((await icon.boundingBox()).width, height);
        const shareLink = new URL(await icon.getAttribute('href'));
        assert.ok([...shareLink.searchParams.values()].includes(share.url));
        assert.equal(await row.locator('[data-share-native]').isVisible(), phone);
        await copy.click();
        await row.getByRole('button', { name: 'Link copied' }).waitFor();
        assert.equal(await page.locator('body').getAttribute('data-clipboard-proof'), share.url);
      }
      if (phone) {
        await rows.first().getByRole('button', { name: 'More ways to share' }).click();
        const shareProof = await page.locator('body').getAttribute('data-share-proof');
        assert.deepEqual(JSON.parse(shareProof), { title: share.text, text: share.text, url: share.url });
      }
      await context.close();
    }
  } finally { await browser.close(); }
});
