// One nav, two renderers: the React SiteNav and the server-sent page's header (document-page's documentChromeHtml) are drawn
// from the same nav rows and brand row, and must write the same elements in the same order with the same classes, marks and
// sizes. A difference here is two navs on one site (a 168 px logo on one page and a 44 px logo on the next).
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';
import { documentChromeHtml } from '../show/document-page/document-page-html.mjs';
import { SITE_NAV_CSS } from '../show/site-nav/site-nav-look.mjs';

const entry = new URL('./site-nav-as-view.tsx', import.meta.url).pathname;
const nav = {
  label: 'Main',
  items: [
    { label: 'Courses', href: '/courses' },
    { label: 'Features', menu: { heading: 'What it does', items: [{ id: 'one', name: 'Lessons', line: 'Watch and learn', icon: 'play', href: '/lessons' }], footer: { label: 'All of it', line: 'Every part', href: '/all' } } },
    { label: 'Articles', href: '/articles' },
  ],
  actions: [{ label: 'Log in', href: '/login' }, { label: 'Join', href: '/join', primary: true }],
};
const icons = { play: [['path', { d: 'M5 3l14 9-14 9z' }]] };

// Each element as tag, sorted classes and the attributes that carry meaning; React's own extras (the style sheet, the
// ready mark the server page's script sets) are left out.
function shape(html: string): string[] {
  const out: string[] = [];
  const body = html.replace(/<style>[\s\S]*?<\/style>/g, '').replaceAll('&amp;', '&');
  for (const match of body.matchAll(/<([a-z][a-z0-9]*)([^>]*)>/g)) {
    const [, tag, attributes] = match;
    // React's own preload hint for the logo is not part of the nav.
    if (tag === 'link') continue;
    const value = (name: string) => attributes.match(new RegExp(`\\s${name}(?:="([^"]*)")?(?=[\\s/]|$)`))?.slice(1).map(v => v ?? '')[0];
    // The Button's 24 px least target (control-target) is added by the React Button only; buttonClass, which a server page
    // draws, does not carry it. Under every nav button's own height it changes nothing on screen.
    const classes = (value('class') ?? '').split(/\s+/).filter(name => name && name !== 'min-h-6' && name !== 'min-w-6').sort().join(' ');
    const marks = ['href', 'src', 'width', 'height', 'data-nav-item', 'data-button-face', 'aria-controls', 'aria-expanded', 'data-brand-text', 'data-nav-menu', 'id']
      .map(name => [name, value(name)]).filter(([, v]) => v !== undefined).map(([n, v]) => `${n}=${v}`).join(' ');
    out.push(`${tag}.${classes} ${marks}`.trim());
  }
  return out;
}

for (const [said, brand_image, brand] of [
  ['a sized logo', { src: '/mark.png', alt: 'The school', width: 44, height: 44 }, { name: 'The school', image: '/mark.png', alt: 'The school', width: 44, height: 44 }],
  ['a logo with no size', { src: '/mark.png', alt: 'The school' }, { name: 'The school', image: '/mark.png', alt: 'The school' }],
] as const) {
  test(`the React nav and the server page's nav write the same markup for ${said}`, async () => {
    const react = await renderAView(entry, { nav, icons, brand_image });
    const server = documentChromeHtml({ header: { brand, nav, icons, button_face: true }, footer: null }).before;
    assert.deepEqual(shape(react), shape(server));
  });
}

test('the nav stays at the top of the window with no animation, and no brand width is fixed', () => {
  const rule = SITE_NAV_CSS.match(/\.site-nav\{[^}]*\}/)?.[0] ?? '';
  assert.match(rule, /position:sticky/);
  assert.match(rule, /top:0/);
  assert.match(rule, /transition:none/);
  assert.match(rule, /animation:none/);
  assert.doesNotMatch(SITE_NAV_CSS, /brand-mark|\.site-nav__brand[^{]*\{[^}]*[;{]width:\d/);
  assert.doesNotMatch(SITE_NAV_CSS, /\.site-nav(__bar)?\{[^}]*transition:(?!none)/);
  // No veil (Dec 3 2026: a fade drawn under the stuck bar smeared over the page as it scrolled): nothing is drawn below the bar.
  assert.doesNotMatch(SITE_NAV_CSS, /\.site-nav::(before|after)|linear-gradient/);
});
