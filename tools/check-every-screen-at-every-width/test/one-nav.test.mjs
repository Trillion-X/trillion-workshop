import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeOneNav } from '../one-nav.mjs';

const nav = (over = {}) => ({ height: 90, logo: { width: 44, height: 44 }, toggle: null, position: 'sticky', moves: '', markup: ['a.site-nav__brand /', 'a.site-nav__link /courses'], ...over });

test('the same nav on every page passes', () => {
  const pages = ['/', '/articles', '/about'].map(page => ({ page, width: 1440, nav: nav() }));
  assert.deepEqual(judgeOneNav(pages), { ok: true, failures: [] });
});

// The defect a person found (Dec 3 2026): the articles index drew a 168x168 logo in a 214 px nav beside 44x44 and 90 px.
test('a page whose logo and nav are larger fails, naming the page it differs from', () => {
  const { ok, failures } = judgeOneNav([{ page: '/', width: 1440, nav: nav() }, { page: '/articles', width: 1440, nav: nav({ height: 214, logo: { width: 168, height: 168 } }) }]);
  assert.equal(ok, false);
  assert.deepEqual(failures.map(f => [f.probe, f.page, f.against]), [['nav-height', '/articles', '/'], ['nav-logo', '/articles', '/']]);
});

test('a different toggle, different markup, a nav that scrolls away or slides, and a missing nav each fail', () => {
  const { failures } = judgeOneNav([
    { page: '/', width: 390, nav: nav({ toggle: { width: 75, height: 42 } }) },
    { page: '/articles', width: 390, nav: nav({ toggle: { width: 67, height: 36 } }) },
    { page: '/about', width: 390, nav: nav({ toggle: { width: 75, height: 42 }, markup: ['a.site-nav__brand /'] }) },
    { page: '/problems', width: 390, nav: nav({ toggle: { width: 75, height: 42 }, position: 'relative', moves: '0.3s' }) },
    { page: '/courses', width: 390, nav: null },
  ]);
  assert.deepEqual(failures.map(f => [f.probe, f.page]), [['nav-toggle', '/articles'], ['nav-markup', '/about'], ['nav-moves', '/problems'], ['nav-missing', '/courses']]);
});

test('pages are compared only with pages at the same width', () => {
  const { ok } = judgeOneNav([{ page: '/', width: 1440, nav: nav() }, { page: '/', width: 390, nav: nav({ height: 70, toggle: { width: 75, height: 42 } }) }]);
  assert.equal(ok, true);
});

import { judgeOneFrame } from '../one-nav.mjs';

const frame = (over = {}) => ({
  nav: nav(),
  footer: { height: 534, look: ['ground rgb(17, 17, 17)', 'inner 1240', 'columns 170px 170px', 'heading 400 11px mono uppercase', 'link 400 13px'], markup: ['footer.site-footer__inner', 'a.site-footer__link /about'] },
  ...over,
});

// The defect a person found (Dec 3 2026): one site's footer was drawn in a different style from another site's.
test('a footer drawn in another look or with other markup fails, and a page with no footer fails', () => {
  const plain = frame({ footer: { ...frame().footer, look: ['ground rgb(245, 245, 245)', ...frame().footer.look.slice(1)] } });
  const fewer = frame({ footer: { ...frame().footer, markup: ['footer.site-footer__inner'] } });
  const { failures } = judgeOneFrame([
    { page: '/', width: 1440, frame: frame() },
    { page: '/articles', width: 1440, frame: plain },
    { page: '/about', width: 1440, frame: fewer },
    { page: '/problems', width: 1440, frame: { nav: nav(), footer: null } },
  ]);
  assert.deepEqual(failures.map(f => [f.probe, f.page]), [['footer-look', '/articles'], ['footer-markup', '/about'], ['footer-missing', '/problems']]);
});

test('the same frame on every page passes', () => {
  assert.equal(judgeOneFrame(['/', '/a', '/b'].map(page => ({ page, width: 390, frame: frame() }))).ok, true);
});

// The defect a person found (Dec 4 2026): at 1440 px a site's dark nav bar was a 1360 px box in the middle of the
// page, its background stopping 40 px short of each edge of the window.
test('a nav whose painted ground stops short of either edge of the window fails, at every width it is read', () => {
  const ground = over => ({ layer: 'nav', left: 0, right: 1440, rounded: false, window: 1440, ...over });
  const { failures } = judgeOneNav([
    { page: '/', width: 1440, nav: nav({ ground: ground({ layer: 'bar', left: 40, right: 1400 }) }) },
    { page: '/', width: 1920, nav: nav({ ground: ground({ layer: 'bar', left: 280, right: 1640, window: 1920 }) }) },
    { page: '/about', width: 1440, nav: nav({ ground: ground({ right: 1400 }) }) },
  ]);
  assert.deepEqual(failures.map(f => [f.probe, f.page, f.width]), [['nav-ground', '/', 1440], ['nav-ground', '/', 1920], ['nav-ground', '/about', 1440]]);
  assert.match(failures[0].detail, /x=40 to x=1400 of a 1440 px window/);
});

test('a nav ground edge to edge, an unpainted nav and a rounded island the look asked for pass', () => {
  const { ok } = judgeOneNav([
    { page: '/', width: 1920, nav: nav({ ground: { layer: 'nav', left: 0, right: 1920, rounded: false, window: 1920 } }) },
    { page: '/a', width: 1920, nav: nav({ ground: null }) },
    { page: '/b', width: 1920, nav: nav({ ground: { layer: 'bar', left: 280, right: 1640, rounded: true, window: 1920 } }) },
  ]);
  assert.equal(ok, true);
});
