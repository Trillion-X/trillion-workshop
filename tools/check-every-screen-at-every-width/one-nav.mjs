// tools/check-every-screen-at-every-width/one-nav.mjs
//
// One site frame on every page: a site's top navigation and its footer are the same on every page of the site, at every
// width (the shared ui/show/site-nav and ui/show/site-footer, drawn from the site's rows). `readFrame` runs in the page and
// reads both: the nav's height, its logo's box, its position and transition, the box of its Menu toggle and its markup; the
// footer's height, ground, inner width, column grid, heading and link type and its markup. Markup is a list of the frame's
// elements (tag, the site-nav / site-footer classes, the destination, the Button face). `judgeOneFrame(pages)` holds every
// page to the first page read at the same width and names each difference as a failure:
//   - `nav-missing` / `footer-missing`  a page draws no site nav / no site footer;
//   - `nav-height`, `nav-logo`, `nav-toggle`, `nav-markup`  the nav differs in height, logo box, Menu toggle box or markup;
//   - `nav-moves`   the nav is not fixed at the top (position other than sticky or fixed) or carries a transition or an
//                   animation on itself, so it would slide when the reader scrolls;
//   - `nav-ground`  the nav's painted ground (the widest of the nav and its bar that paints a background or a border) stops
//                   short of the window's left edge (x=0) or its right edge, so the bar looks like a box floating in the
//                   page (Dec 4 2026: a site's dark bar stopped 40 px short of each edge at 1440 px). A look that
//                   asks for a floating island (the bar rounded by --site-nav-island-radius, the nav itself unpainted) is
//                   drawn as asked and passes;
//   - `footer-look`, `footer-markup`  the footer differs in ground, width, grid or type, or in markup.
// Boxes are compared within `tolerance_px` (1 by default). It judges nothing else and passes nothing it did not read.
// `checkOneSiteFrame({ origin, paths, widths })` opens each path at each width (1440, 1920 and 390 unless named) and answers
// { passed, findings: [{ path, width, says }] } (tool:check-one-site-frame); `node one-nav.mjs --origin URL PATH...` prints
// it and exits 1 on a finding.

/** Runs inside the page (pass it to page.evaluate). Reads only. */
export function readFrame() {
  const box = element => {
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null;
  };
  const markupOf = (root, prefix) => [...root.querySelectorAll(`[class*="${prefix}__"], [data-nav-item]`)].map(element => {
    const classes = [...element.classList].filter(name => name.startsWith(`${prefix}__`)).sort().join(' ');
    const href = element.getAttribute('data-nav-item') ?? element.getAttribute('href') ?? '';
    const face = element.getAttribute('data-button-face') ?? '';
    return `${element.tagName.toLowerCase()}.${classes} ${href} ${face}`.trim();
  });
  const type = element => {
    if (!element) return null;
    const style = getComputedStyle(element);
    return `${style.fontWeight} ${style.fontSize}/${style.lineHeight} ${style.fontFamily.split(',')[0]} ${style.textTransform} ${style.color}`;
  };
  // The nav's painted ground: of the nav and its bar, the widest that paints a background or a border, with its left and
  // right edges against the window's (clientWidth: the window without a scrollbar), and whether it is a rounded island.
  const groundOf = navElement => {
    const painted = [navElement, navElement.querySelector('.site-nav__bar')].filter(Boolean).map(element => {
      const style = getComputedStyle(element);
      const fill = style.backgroundImage !== 'none' || !/^(transparent|rgba\([^)]*,\s*0\))$/.test(style.backgroundColor);
      const edge = ['Top', 'Right', 'Bottom', 'Left'].some(side => parseFloat(style[`border${side}Width`]) > 0 && style[`border${side}Style`] !== 'none');
      if (!fill && !edge) return null;
      const rect = element.getBoundingClientRect();
      return { layer: element === navElement ? 'nav' : 'bar', left: Math.round(rect.left), right: Math.round(rect.right), rounded: parseFloat(style.borderTopLeftRadius) > 0 };
    }).filter(Boolean);
    if (!painted.length) return null;
    const widest = painted.reduce((one, two) => (two.right - two.left > one.right - one.left ? two : one));
    return { ...widest, window: document.documentElement.clientWidth };
  };
  const navElement = document.querySelector('header.site-nav, [data-site-nav]');
  const nav = navElement ? (() => {
    const style = getComputedStyle(navElement);
    return {
      ground: groundOf(navElement),
      height: box(navElement)?.height ?? 0,
      logo: box(navElement.querySelector('.site-nav__brand img, .site-nav__brand svg')),
      toggle: box(navElement.querySelector('.site-nav__toggle')),
      position: style.position,
      moves: [style.transitionDuration, style.animationName].filter(value => value && value !== '0s' && value !== 'none').join(' '),
      markup: markupOf(navElement, 'site-nav'),
    };
  })() : null;
  const footerElement = document.querySelector('footer.site-footer, [data-site-footer]');
  const footer = footerElement ? (() => {
    const inner = footerElement.querySelector('.site-footer__inner');
    const columns = footerElement.querySelector('.site-footer__columns');
    return {
      height: box(footerElement)?.height ?? 0,
      look: [
        `ground ${getComputedStyle(footerElement).backgroundColor}`,
        `inner ${box(inner)?.width ?? 'none'} ${inner ? getComputedStyle(inner).padding : ''}`,
        `columns ${columns ? getComputedStyle(columns).gridTemplateColumns.replace(/\d+(\.\d+)?px/g, n => `${Math.round(parseFloat(n))}px`) : 'none'}`,
        `heading ${type(footerElement.querySelector('.site-footer__heading'))}`,
        `link ${type(footerElement.querySelector('.site-footer__link'))}`,
      ],
      markup: markupOf(footerElement, 'site-footer'),
    };
  })() : null;
  return { nav, footer };
}

const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;
const sameBox = (a, b, tolerance) => (!a && !b) || (a && b && near(a.width, b.width, tolerance) && near(a.height, b.height, tolerance));
const said = value => (value ? `${value.width}x${value.height}` : 'none');
const firstDifference = (one, two) => {
  const at = one.findIndex((line, index) => line !== two[index]);
  const index = at < 0 ? Math.min(one.length, two.length) : at;
  return `item ${index + 1}: ${one[index] ?? 'none'} against ${two[index] ?? 'none'}`;
};

/**
 * pages: [{ page, width, frame }] (frame as readFrame answers, or null); bar: { tolerance_px = 1 }.
 * -> { ok, failures: [{ probe, page, width, against, detail }] }
 */
export function judgeOneFrame(pages, bar = {}) {
  const tolerance = Number.isFinite(bar.tolerance_px) ? bar.tolerance_px : 1;
  const failures = [];
  const first = new Map();
  for (const { page, width, frame } of pages) {
    const fail = (probe, detail, against = null) => failures.push({ probe, page, width, against, detail });
    const nav = frame?.nav ?? null;
    const footer = frame?.footer ?? null;
    if (!nav) fail('nav-missing', 'no site nav on the page');
    if (!footer) fail('footer-missing', 'no site footer on the page');
    if (nav && (!['sticky', 'fixed'].includes(nav.position) || nav.moves)) fail('nav-moves', `position ${nav.position}${nav.moves ? `, moves ${nav.moves}` : ''}`);
    const ground = nav?.ground;
    if (ground && !(ground.layer === 'bar' && ground.rounded) && (ground.left > tolerance || ground.right < ground.window - tolerance)) {
      fail('nav-ground', `the ${ground.layer}'s painted ground spans x=${ground.left} to x=${ground.right} of a ${ground.window} px window, not edge to edge`);
    }
    const base = first.get(width);
    if (!base) { first.set(width, { page, nav, footer }); continue; }
    const against = base.page;
    if (nav && base.nav) {
      if (!near(nav.height, base.nav.height, tolerance)) fail('nav-height', `${nav.height} px against ${base.nav.height} px`, against);
      if (!sameBox(nav.logo, base.nav.logo, tolerance)) fail('nav-logo', `${said(nav.logo)} against ${said(base.nav.logo)}`, against);
      if (!sameBox(nav.toggle, base.nav.toggle, tolerance)) fail('nav-toggle', `${said(nav.toggle)} against ${said(base.nav.toggle)}`, against);
      if (nav.markup.join('\n') !== base.nav.markup.join('\n')) fail('nav-markup', firstDifference(nav.markup, base.nav.markup), against);
    }
    if (footer && base.footer) {
      if (footer.look.join('\n') !== base.footer.look.join('\n')) fail('footer-look', firstDifference(footer.look, base.footer.look), against);
      if (footer.markup.join('\n') !== base.footer.markup.join('\n')) fail('footer-markup', firstDifference(footer.markup, base.footer.markup), against);
    }
  }
  return { ok: failures.length === 0, failures };
}

/** Opens each path at each width in a headless browser and judges the frame: { origin, paths, widths = [1440, 1920, 390] }. */
export async function checkOneSiteFrame({ origin, paths, widths = [1440, 1920, 390], tolerance_px }) {
  if (typeof origin !== 'string' || !/^https?:\/\//.test(origin)) throw new Error('checkOneSiteFrame: origin must be an http(s) address');
  if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string' || !path.startsWith('/'))) throw new Error('checkOneSiteFrame: paths must be site paths starting with /');
  const { launchChromium, onThisPath } = await import('../headless-browser/launch.mjs');
  const browser = await launchChromium({ headless: true, executablePath: onThisPath('chrome-headless-shell') });
  const read = [];
  try {
    for (const width of widths) for (const path of paths) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const tab = await context.newPage();
      const answer = await tab.goto(new URL(path, origin).href, { waitUntil: 'networkidle' });
      read.push({ page: path, width, status: answer?.status() ?? 0, frame: await tab.evaluate(readFrame) });
      await context.close();
    }
  } finally {
    await browser.close();
  }
  const { ok, failures } = judgeOneFrame(read, { tolerance_px });
  const findings = failures.map(({ probe, page, width, against, detail }) => ({
    path: page, width, check: probe, against, says: `${probe} at ${width}px on ${page}${against ? ` against ${against}` : ''}: ${detail}`,
  }));
  return { passed: ok, findings, read: read.map(({ page, width, status, frame }) => ({ path: page, width, status, nav_height: frame?.nav?.height ?? null, logo: said(frame?.nav?.logo), footer_height: frame?.footer?.height ?? null })) };
}

// Kept names for callers of the nav-only check.
export const readNav = () => readFrame().nav;
export const judgeOneNav = (pages, bar) => judgeOneFrame(pages.map(({ page, width, nav }) => ({ page, width, frame: { nav, footer: { look: [], markup: [] } } })), bar);

// node one-nav.mjs --origin https://example.com /a /b /c   (exits 1 when any two pages' frames differ)
if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--origin');
  const origin = at >= 0 ? args.splice(at, 2)[1] : null;
  if (!origin || !args.length) { console.error('usage: node one-nav.mjs --origin URL PATH...'); process.exit(2); }
  const result = await checkOneSiteFrame({ origin, paths: args });
  for (const row of result.read) console.log(JSON.stringify(row));
  for (const finding of result.findings) console.log('FAIL', finding.says);
  process.exit(result.passed ? 0 : 1);
}
