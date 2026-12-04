import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';

const entry = new URL('./site-nav-as-view.tsx', import.meta.url).pathname;
const nav = { label: 'Main', items: [{ label: 'Articles', href: '/articles' }], actions: [] };
const brand_image = { src: '/assets/mark.png', alt: 'The school', width: 44, height: 44 };

test('a brand given as plain data is drawn as a linked image at its own width and height', async () => {
  const html = await renderAView(entry, { nav, icons: {}, brand_image });
  assert.match(html, /<a class="site-nav__brand" href="\/"><img class="site-nav__brand-image" src="\/assets\/mark\.png" alt="The school" width="44" height="44"\/><\/a>/);
});

test('without a brand image the brand the caller gives is drawn', async () => {
  const html = await renderAView(entry, { nav, icons: {} });
  assert.match(html, /<a class="site-nav__brand" href="\/"><\/a>/);
  assert.doesNotMatch(html, /site-nav__brand-image"/);
});

test('the nav folds under 1400px unless the page names a width: a short nav stays on the bar at a smaller one', async () => {
  const withActions = { ...nav, actions: [{ label: 'Log in', href: '/in' }, { label: 'Pricing', href: '#pricing', primary: true }] };
  assert.match(await renderAView(entry, { nav: withActions, icons: {} }), /\(max-width:1400px\)/);
  const short = await renderAView(entry, { nav: withActions, icons: {}, foldBelow: 760 });
  assert.match(short, /\(max-width:760px\)/);
  assert.doesNotMatch(short, /\(max-width:1400px\)/);
});

test('the nav\'s bar and actions read the site\'s tokens, and without them draw as they always did', async () => {
  const html = await renderAView(entry, { nav: { ...nav, actions: [{ label: 'Log in', href: '/in' }, { label: 'Go', href: '#p', primary: true }] }, icons: {} });
  for (const token of ['--site-nav-bar-bg', '--site-nav-bar-border', '--site-nav-island-bg', '--site-nav-island-border', '--site-nav-island-radius', '--site-nav-bar-padding', '--site-nav-padding', '--site-nav-action-border', '--site-nav-action-radius', '--site-nav-action-height', '--site-nav-action-padding', '--site-nav-action-size', '--site-nav-action-weight', '--site-nav-primary-radius', '--site-nav-primary-weight']) assert.ok(html.includes(`var(${token},`), token);
});

// The nav draws no button face of its own: its actions and its Menu toggle are the one Button, the call to action the
// primary face and every other action and the toggle the secondary face, so a nav button is never a flat fill, an outline
// or bare words.
test('the nav\'s actions and its Menu toggle are the one Button', async () => {
  const html = await renderAView(entry, { nav: { ...nav, actions: [{ label: 'Log in', href: '/in' }, { label: 'Pricing', href: '#pricing', primary: true }] }, icons: {} });
  assert.match(html, /<a[^>]*data-button-face="secondary"[^>]*>Log in<\/a>/);
  assert.match(html, /<a[^>]*data-button-face="primary"[^>]*>Pricing<\/a>/);
  assert.match(html, /<button[^>]*class="[^"]*site-nav__toggle[^"]*"[^>]*data-button-face="secondary"[^>]*>Menu<\/button>/);
  assert.doesNotMatch(html.slice(html.indexOf('</style>')), /site-nav__action[ "-]/, "no action draws the nav's own face");
});

// A look that names neither --ground-card nor --paper-tint still draws the open panel and a menu card filled: they fall back to
// the screen look's surface, then its page colour, never see-through over the page under them.
test('the open panel and the menu card fall back to the look\'s surface when the site names no card fill', async () => {
  const html = await renderAView(entry, { nav: { ...nav, actions: [{ label: 'Log in', href: '/in' }] }, icons: {} });
  const fills = html.match(/background:var\(--ground-card, var\(--paper-tint[^;}]*/g) ?? [];
  assert.ok(fills.length >= 2, 'the panel and the menu card read a card fill');
  for (const fill of fills) assert.match(fill, /var\(--paper-tint, var\(--bg-surface, var\(--bg-primary\)\)\)/);
});

// Dec 4 2026: the bar's ground was painted on `.site-nav__bar`, which is only --site-nav-width wide, so at 1440 px
// a site's dark bar floated in the middle of the page, short of both edges. The full-width nav paints the ground and
// its bottom edge; the bar only centres its contents, and is painted only by the island tokens a look names.
test('the full-width nav paints the bar\'s ground and bottom edge; the centred bar paints nothing unless a look names an island', async () => {
  const { SITE_NAV_CSS } = await import('../show/site-nav/site-nav-look.mjs');
  const rule = (selector: string) => SITE_NAV_CSS.match(new RegExp(`\\n${selector.replace('.', '\\.')}\\{([^}]*)\\}`))?.[1] ?? '';
  assert.match(rule('.site-nav'), /background:var\(--site-nav-bar-bg,var\(--bg-primary\)\)/);
  assert.match(rule('.site-nav'), /border-bottom:var\(--site-nav-bar-border,0\)/);
  const bar = rule('.site-nav__bar');
  assert.match(bar, /max-width:var\(--site-nav-width,1200px\)/);
  assert.doesNotMatch(bar, /--site-nav-bar-(bg|border|radius)/);
  assert.match(bar, /background:var\(--site-nav-island-bg,none\);border:var\(--site-nav-island-border,0\);border-radius:var\(--site-nav-island-radius,0\)/);
});
