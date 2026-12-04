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
