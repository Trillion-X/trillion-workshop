// tools/check-every-screen-at-every-width/one-nav.mjs
//
// One nav on every page: a site's top navigation is the same on every page of the site, at every width. `readNav` runs in
// the page and reads the nav (`header.site-nav`, the shared site nav both renderers draw): its height, its logo's box, its
// position and transition, the box of its Menu toggle, and its markup as a list of nav elements (tag, the site-nav classes,
// the destination, the Button face). `judgeOneNav(pages)` holds every page to the first page read at the same width and
// names each difference as a failure:
//   - `nav-missing`   a page draws no site nav;
//   - `nav-height`    the nav's height differs by more than `tolerance_px`;
//   - `nav-logo`      the logo's width or height differs by more than `tolerance_px`;
//   - `nav-toggle`    the Menu toggle's box differs (shown on one, hidden or another size on the other);
//   - `nav-markup`    the nav's elements, classes, destinations or faces differ;
//   - `nav-moves`     the nav is not fixed at the top (position other than sticky or fixed) or carries a transition or an
//                     animation on itself, so it would slide when the reader scrolls.
// It judges nothing else and passes nothing it did not read: a page with no measure is `nav-missing`.

/** Runs inside the page (pass it to page.evaluate). Reads only. */
export function readNav() {
  const nav = document.querySelector('header.site-nav, [data-site-nav]');
  if (!nav) return null;
  const box = element => {
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null;
  };
  const style = getComputedStyle(nav);
  const markup = [...nav.querySelectorAll('[class*="site-nav__"], [data-nav-item]')].map(element => {
    const classes = [...element.classList].filter(name => name.startsWith('site-nav__')).sort().join(' ');
    const href = element.getAttribute('data-nav-item') ?? element.getAttribute('href') ?? '';
    const face = element.getAttribute('data-button-face') ?? '';
    return `${element.tagName.toLowerCase()}.${classes} ${href} ${face}`.trim();
  });
  return {
    height: box(nav)?.height ?? 0,
    logo: box(nav.querySelector('.site-nav__brand img, .site-nav__brand svg')),
    toggle: box(nav.querySelector('.site-nav__toggle')),
    position: style.position,
    moves: [style.transitionDuration, style.animationName].filter(value => value && value !== '0s' && value !== 'none').join(' '),
    markup,
  };
}

const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;
const sameBox = (a, b, tolerance) => (!a && !b) || (a && b && near(a.width, b.width, tolerance) && near(a.height, b.height, tolerance));
const said = value => (value ? `${value.width}x${value.height}` : 'none');

/**
 * pages: [{ page, width, nav }] (nav as readNav answers, or null); bar: { tolerance_px = 1 }.
 * -> { ok, failures: [{ probe, page, width, against, detail }] }
 */
export function judgeOneNav(pages, bar = {}) {
  const tolerance = Number.isFinite(bar.tolerance_px) ? bar.tolerance_px : 1;
  const failures = [];
  const first = new Map();
  for (const { page, width, nav } of pages) {
    const fail = (probe, detail, against = null) => failures.push({ probe, page, width, against, detail });
    if (!nav) { fail('nav-missing', 'no header.site-nav on the page'); continue; }
    if (!['sticky', 'fixed'].includes(nav.position) || nav.moves) fail('nav-moves', `position ${nav.position}${nav.moves ? `, moves ${nav.moves}` : ''}`);
    const base = first.get(width);
    if (!base) { first.set(width, { page, nav }); continue; }
    const against = base.page;
    if (!near(nav.height, base.nav.height, tolerance)) fail('nav-height', `${nav.height} px against ${base.nav.height} px`, against);
    if (!sameBox(nav.logo, base.nav.logo, tolerance)) fail('nav-logo', `${said(nav.logo)} against ${said(base.nav.logo)}`, against);
    if (!sameBox(nav.toggle, base.nav.toggle, tolerance)) fail('nav-toggle', `${said(nav.toggle)} against ${said(base.nav.toggle)}`, against);
    const one = nav.markup.join('\n');
    const two = base.nav.markup.join('\n');
    if (one !== two) {
      const at = nav.markup.findIndex((line, index) => line !== base.nav.markup[index]);
      const index = at < 0 ? Math.min(nav.markup.length, base.nav.markup.length) : at;
      fail('nav-markup', `element ${index + 1}: ${nav.markup[index] ?? 'none'} against ${base.nav.markup[index] ?? 'none'}`, against);
    }
  }
  return { ok: failures.length === 0, failures };
}

/** Opens each page at each width in a headless browser and judges them: { origin, pages, widths = [1440, 390] }. */
export async function checkOneNav({ origin, pages, widths = [1440, 390], bar = {} }) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  const read = [];
  try {
    for (const width of widths) for (const page of pages) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const tab = await context.newPage();
      await tab.goto(new URL(page, origin).href, { waitUntil: 'networkidle' });
      read.push({ page, width, nav: await tab.evaluate(readNav) });
      await context.close();
    }
  } finally {
    await browser.close();
  }
  return { ...judgeOneNav(read, bar), read };
}

// node one-nav.mjs --origin https://example.com /a /b /c   (exits 1 when any two pages' navs differ)
if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--origin');
  const origin = at >= 0 ? args.splice(at, 2)[1] : null;
  if (!origin || !args.length) { console.error('usage: node one-nav.mjs --origin URL PAGE...'); process.exit(2); }
  const result = await checkOneNav({ origin, pages: args });
  for (const { page, width, nav } of result.read) console.log(width, page, nav ? `${nav.height}px logo ${said(nav.logo)} toggle ${said(nav.toggle)} ${nav.position}` : 'no nav');
  for (const failure of result.failures) console.log('FAIL', JSON.stringify(failure));
  process.exit(result.ok ? 0 : 1);
}
