// No word of a quote, a name or a video title is cut off by its own box, and a length is said with the title it belongs to,
// not as a label line under it (the design judge's page-copy-cut-off and page-copy-label-line rules on
// ethosschooloftennis.com, Dec 3 2026: twelve clamped quotes and names at 390 px, four clamped video titles, "60 minutes").
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';

const css = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const rule = (sheet: string, selector: string) => {
  const found = [...sheet.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(([, head]) => head.split(',').map(part => part.trim()).includes(selector));
  return found.map(([, , body]) => body).join(';');
};

test('a quote card shows its whole quote and its whole name', () => {
  const sheet = css('../../screen-look/show/adaptive-program-landing/ProgramTestimonialMarquee.module.css');
  for (const selector of ['.quote', '.attribution', '.card']) {
    const body = rule(sheet, selector);
    assert.doesNotMatch(body, /line-clamp/, `${selector} clamps its lines`);
    assert.doesNotMatch(body, /text-overflow:\s*ellipsis/, `${selector} ends in an ellipsis`);
    assert.doesNotMatch(body, /white-space:\s*nowrap/, `${selector} never wraps`);
    assert.doesNotMatch(body, /(^|;)\s*height:/, `${selector} has a fixed height`);
  }
  assert.match(rule(sheet, '.card'), /min-height:\s*var\(--proof-card-height/);
});

test('a video title in the library list shows in full', () => {
  const sheet = css('../../screen-look/show/adaptive-program-landing/ComparisonLibrarySection.module.css');
  const body = rule(sheet, '.itemCopy strong');
  assert.doesNotMatch(body, /line-clamp/);
  assert.doesNotMatch(body, /overflow:\s*hidden/);
});

test('the large entry says its length with its title, never as a line under it', async () => {
  const entry = new URL('../show/marketing-page/Library.tsx', import.meta.url).pathname;
  const html = await renderAView(entry, {
    tabs: [{ id: 'fh', label: 'Master Class' }],
    entries: [{ id: 'e1', tab: 'fh', title: 'Two Lenses to Interpret First Directive', duration: '60 minutes', still: '/e1.jpg' }],
    countLabel: '{count} entries',
  });
  assert.match(html, /<strong[^>]*>Two Lenses to Interpret First Directive, 60 minutes<\/strong>/);
  assert.doesNotMatch(html, /<small[^>]*>60 minutes<\/small>/);
});
